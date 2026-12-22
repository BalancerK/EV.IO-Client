// Net worker side of the takeover (M3 step 3.2): our client plays instead of ev.io's.
//
// It runs ev.io's own client loop (1-7-1 NetSyncClientSession.frame / tick):
//   - per drawn frame, time accumulates; while it is over one tick (50 ms + serverSync * 2), a tick
//     runs. The frame's input sample then joins the current tick's frames, with its subtick time
//     (accumulated / 50);
//   - a tick sends one packet with that tick's frames, [serverTick0, tickVer0, serverTick1, tickVer1,
//     clientTick, frames] (the last two consumed states), consumes one queued server state
//     (reconciling against it), and predicts the tick from its frames. A frame that runs several
//     ticks sends its frames with each of them (ev.io keeps them until the frame's last tick);
//   - more than 2 queued states for over 5 ticks: one state is skipped (ev.io's "Skipping a server
//     state to keep up").
// Tick numbers continue ev.io's own (from its last input packet), so the server sees one client.
//
// Prediction runs ev.io's movement code, handed in at runtime as source text (the UI Enhancer's
// sim/physics_extracted.js and the three.js build it imports); see packages/physics.
import { decode as unpack, encode as pack } from "@msgpack/msgpack";
import { readMapFile } from "../../assets/src/evformat.ts";
import { physicsGeometry } from "../../physics/src/geometry.ts";
import { Predictor, type InputFrame, type Physics } from "../../physics/src/predictor.ts";
import { weaponDataById } from "../../physics/src/weapon-data.ts";
import type { InputSample } from "./input.ts";
import type { FpPlayer, PoseMessage } from "../../world/src/snapshot.ts";
import { weaponSpread } from "./spread.ts";

export interface TakeoverStats {
  active: boolean; ready: string; localTick: number; evioTick: number; packetsSent: number; predicted: number;
  checked: number; corrections: number; noMatch: number; maxError: number; lastDiff: string;
  resets: number; skipped: number; starved: number; joinState: unknown;
  /** the last corrections: "echo tick: difference" */
  diffs: string[];
}

/** Loads the movement code from source text: three.core -> three.module -> physics_extracted. */
export async function loadPhysics(src: Record<string, string>): Promise<Physics> {
  const blob = (code: string) => URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  const swap = (code: string, from: string, to: string) => code.replaceAll(`"./${from}"`, JSON.stringify(to)).replaceAll(`'./${from}'`, JSON.stringify(to));
  const core = blob(src["three.core.min.js"]);
  const mod = blob(swap(src["three.module.min.js"], "three.core.min.js", core));
  const phys = blob(swap(src["physics_extracted.js"], "three.module.min.js", mod));
  return (await import(/* @vite-ignore */ phys)).default as Physics;
}

const TICK_MS = 50, SYNC_ADJUST = 2, SKIP_AFTER = 5, SKIP_QUEUE = 2;
const wallClock = () => performance.timeOrigin + performance.now();

type View = { tick?: number; tickVer?: number; fullGameState: Record<string, any> };
interface QueuedState { tick: number; tickVer: number; sync: number; echo: number; players: Record<string, any> }

export class Takeover {
  active = false;
  private phys: Physics | null = null;
  private world: unknown = null;
  private worldUrl = "";
  private weapons: { dataById: Record<number, unknown> } = { dataById: {} };
  private predictor: Predictor | null = null;
  private readonly names: Record<string, string>;
  private localId: string | null = null;
  private evioTick = -1;
  // ev.io's NetSyncClientSession fields
  private prevTime = 0;
  private acc = 0;
  private serverSync = 0;
  private steady = 0;
  private localTick = 0;
  private aheadOfServer = 0;
  private view0 = { tick: 0, tickVer: 0 };
  private view1 = { tick: 0, tickVer: 0 };
  private queue: QueuedState[] = [];
  private frames: InputFrame[] = [];
  private alive = false;
  private prev: FpPlayer | null = null;
  private cur: FpPlayer | null = null;
  readonly stats: TakeoverStats = { active: false, ready: "no movement code", localTick: -1, evioTick: -1, packetsSent: 0, predicted: 0, checked: 0, corrections: 0, noMatch: 0, maxError: 0, lastDiff: "", resets: 0, skipped: 0, starved: 0, joinState: null, diffs: [] };

  private readonly now: () => number;
  /** clock: ms since the epoch (tests pass their own) */
  constructor(names: Record<string, string>, clock: () => number = wallClock) { this.names = names; this.now = clock; }

  async setPhysics(src: Record<string, string>) { await this.usePhysics(await loadPhysics(src)); }

  async usePhysics(phys: Physics) {
    this.phys = phys;
    if (this.worldUrl) await this.setMap(this.worldUrl, true);
    this.updateReady();
  }

  /** A collision world already built (tests). */
  useWorld(url: string, world: unknown) { this.worldUrl = url; this.world = world; this.predictor = null; this.updateReady(); }

  /** The map's collision world (fetched again: the browser's cache usually has it). */
  async setMap(url: string, force = false) {
    if (url === this.worldUrl && !force) return;
    this.worldUrl = url;
    this.world = null;
    this.predictor = null;
    this.updateReady();
    if (!this.phys) return;
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    if (url !== this.worldUrl) return;
    const g = physicsGeometry(readMapFile(bytes));
    this.world = this.phys.buildPhysicsWorld(this.phys.classifyGeometry(g.vertices, g.indices, g.groupIds), 100);
    this.updateReady();
  }

  setWeapons(doc: unknown) { this.weapons = weaponDataById(doc); this.predictor?.setWeapons(this.weapons); this.updateReady(); }

  /** ev.io's own input packet (copied by the socket tap): its tick numbers. */
  onEvioSent(bytes: ArrayBuffer) {
    try {
      const p = unpack(new Uint8Array(bytes));
      if (Array.isArray(p) && typeof p[4] === "number") this.evioTick = this.stats.evioTick = p[4];
    } catch { /* not an input packet */ }
  }

  private updateReady(players?: Record<string, any>) {
    const me = players && this.localId ? players[this.localId] : undefined;
    this.stats.ready = !this.phys ? "no movement code" : !this.worldUrl ? "no map" : !this.world ? "building the map's collision world"
      : !Object.keys(this.weapons.dataById).length ? "no weapon list yet"
      : this.evioTick < 0 ? "ev.io has sent no input yet" : players && me?.joinState !== 1 ? "not in the match yet (click to play)" : "ready";
  }

  /**
   * Take over from ev.io: true when started. Only in the match: ev.io's lobby signals (click to play,
   * respawn) are in its frames' event map, which this client does not send yet.
   */
  start(view: View, localId: string | null): boolean {
    this.localId = localId;
    const players = view.fullGameState.players ?? {};
    this.updateReady(players);
    if (this.stats.ready !== "ready" || !localId || !this.phys) return false;
    this.predictor ??= new Predictor(this.phys, this.world, this.weapons, this.names);
    this.localTick = this.evioTick;
    this.prevTime = 0;
    this.acc = 0;
    this.steady = 0;
    this.queue = [];
    this.frames = [];
    this.aheadOfServer = 0;
    this.view0 = this.view1 = { tick: view.tick ?? 0, tickVer: view.tickVer ?? 0 };
    this.alive = false;
    this.active = this.stats.active = true;
    this.follow(players);
    return true;
  }

  stop() { this.active = this.stats.active = false; }

  /** A decoded state packet: queued, consumed one per tick. */
  onState(view: View, echo: number, sync: number, localId: string | null) {
    const ts = view.fullGameState.roomParams?.timeScale;
    if (typeof ts === "number" && ts > 0) this.timeScale = ts;
    this.localId = localId;
    const players = view.fullGameState.players ?? {};
    this.stats.joinState = localId ? players[localId]?.joinState ?? "absent" : "no id";
    if (!this.active) return;
    this.queue.push({ tick: view.tick ?? 0, tickVer: view.tickVer ?? 0, sync, echo, players });
  }

  /** One drawn frame's input: the packets to send (one per tick that ended), and the camera pose. */
  frame(sample: InputSample): { packets: Uint8Array[]; pose: PoseMessage | null } | null {
    if (!this.active || !this.predictor) return null;
    const t = this.now();
    if (this.prevTime === 0) this.prevTime = t;
    this.acc += t - this.prevTime;
    this.prevTime = t;
    if (this.acc > 1000) this.acc = TICK_MS * 2; // a stall (tab in the background): do not replay seconds
    const period = TICK_MS + this.serverSync * SYNC_ADJUST;
    const packets: Uint8Array[] = [];
    while (this.acc > period) {
      this.acc -= period;
      packets.push(this.tick(this.acc > period));
    }
    this.frames.push({ subtick: this.acc / TICK_MS, held: sample.held, pressed: sample.pressed, released: sample.released, look: sample.look });
    return { packets, pose: this.alive ? this.pose(t, sample.held) : null };
  }

  private tick(more: boolean): Uint8Array {
    const p = this.predictor!;
    const frames = this.frames;
    const clientTick = this.localTick + 1;
    const wire = frames.map((f) => [f.subtick, [f.held, f.pressed, f.released, f.look, null, null]]);
    const packet = pack([this.view0.tick, this.view0.tickVer, this.view1.tick, this.view1.tickVer, clientTick, wire]);
    if (!more) this.frames = [];
    this.stats.packetsSent++;
    // one server state per tick
    if (this.serverSync >= 0) this.steady++; else this.steady = 0;
    if (this.steady > SKIP_AFTER && this.queue.length > SKIP_QUEUE) { this.queue.shift(); this.steady = 0; this.stats.skipped++; }
    const s = this.queue.shift();
    if (s) {
      this.view0 = this.view1;
      this.view1 = { tick: s.tick, tickVer: s.tickVer };
      this.serverSync = s.sync;
      this.follow(s.players);
      const me = this.localId ? s.players[this.localId] : undefined;
      if (this.alive && me && this.serverSync >= 0 && s.echo >= 0) {
        const diff = p.reconcile(s.echo, me);
        if (diff) { this.stats.diffs.push(`${s.echo} (${clientTick - s.echo} behind): ${diff}`); if (this.stats.diffs.length > 40) this.stats.diffs.shift(); }
        this.aheadOfServer = Math.max(0, clientTick - 1 - s.echo);
      }
      this.copyStats();
    } else {
      this.view0 = this.view1;
      this.aheadOfServer++;
      this.stats.starved++;
    }
    if (this.alive) {
      // ev.io runs a tick with no frame on an empty input
      const input = frames.length ? frames : [{ subtick: 1, held: [], pressed: [], released: [], look: [0, 0] as [number, number] }];
      p.step(clientTick, input, this.view1.tick + this.aheadOfServer + 1);
      this.stats.predicted++;
      this.prev = this.cur;
      this.cur = this.snapshot();
    }
    this.localTick = this.stats.localTick = clientTick;
    return packet;
  }

  /** Deaths and respawns: predict from the server's player when it (re)enters the match. */
  private follow(players: Record<string, any>) {
    if (!this.localId) return;
    const me = players[this.localId], p = this.predictor!;
    p.setPeers(players, this.localId);
    const alive = !!me && me.joinState === 1;
    if (alive && !this.alive) {
      p.reset(me);
      this.stats.resets++;
      this.prev = this.cur = this.snapshot();
    }
    this.alive = alive;
  }

  private timeScale = 1;

  private snapshot(): FpPlayer {
    const p = this.predictor!, pos = p.get("position"), num = (k: string) => Number(p.get(k)) || 0;
    const zooming = !!p.get("zooming"), grounded = !!p.get("grounded");
    const weapon = (this.weapons.dataById as Record<number, Record<string, unknown>>)[num("equippedWeaponId")] ?? {};
    const spread = weaponSpread(this.timeScale, weapon, { zooming, grounded, ticksSinceLastMove: num("ticksSinceLastMove"), ticksSinceLastShot: num("ticksSinceLastShot") }, Number(p.heldSlot("tier")) || 0);
    return {
      spread, examining: !!p.get("isExamining"),
      position: [pos.x, pos.y, pos.z], yaw: num("yaw"), pitch: num("pitch"),
      crouching: !!p.get("crouching"), sprinting: !!p.get("sprinting"), grounded: !!p.get("grounded"), zooming: !!p.get("zooming"), justTeleported: !!p.get("justTeleported"),
      ticksSinceSwitchedZoom: num("ticksSinceSwitchedZoom"), ticksSinceBounceGround: num("ticksSinceBounceGround"), lastBounceGroundStrength: num("lastBounceGroundStrength"),
      ticksSinceLastShot: num("ticksSinceLastShot"), health: num("health"), equippedWeaponId: num("equippedWeaponId"),
    };
  }

  /** ev.io draws lerp(previous tick, last tick, accumulated / 50); the look not yet in a tick is added. */
  private pose(t: number, held: number[]): PoseMessage {
    const cur = this.cur!;
    let yaw = cur.yaw, pitch = cur.pitch;
    for (const f of this.frames) { yaw += f.look[0]; pitch += f.look[1]; }
    pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch));
    return { type: "pose", tick: this.localTick, at: t - this.acc, period: TICK_MS, prev: this.prev ?? cur, cur, yaw, pitch, held };
  }

  private copyStats() {
    const s = this.predictor!.stats;
    Object.assign(this.stats, { checked: s.checked, corrections: s.corrections, noMatch: s.noMatch, maxError: +s.maxError.toFixed(4), lastDiff: s.lastDiff });
  }
}

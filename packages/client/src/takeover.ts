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
//   - Ours only (M4 4.4): the tick's length follows the NEWEST state's sync, not the consumed one's. The
//     sync is the server's count of our inputs it holds (0: on time). After a network stall our inputs
//     reach it in a burst; the states it sends meanwhile say +15..+20 (slow down), and they wait in our
//     queue. ev.io slows its ticks by each of them as it consumes them, a second after the server's
//     buffer is empty again: it falls up to 8 ticks behind, the server runs our player before our input
//     for the tick arrives (moves and throws land late), and sync -1 brings it back by 1 tick in 25
//     (~10 s). The newest sync is the server's view now; the skip rule still uses the consumed one.
// Tick numbers continue ev.io's own (from its last input packet), so the server sees one client.
//
// Prediction runs ev.io's movement code, handed in at runtime as source text (the UI Enhancer's
// sim/physics_extracted.js and the three.js build it imports); see packages/physics.
import { decode as unpack, encode as pack } from "@msgpack/msgpack";
import { readMapFile } from "../../assets/src/evformat.ts";
import { physicsGeometry } from "../../physics/src/geometry.ts";
import { Predictor, type InputFrame, type Physics } from "../../physics/src/predictor.ts";
import { weaponDataById } from "../../physics/src/weapon-data.ts";
import { cooldownTicks } from "../../physics/src/weapon-rules.ts";
import { shotRays, shotMessage } from "../../physics/src/shots.ts";
import type { InputSample } from "./input.ts";
import type { FpPlayer, PoseMessage, LookMessage } from "../../world/src/snapshot.ts";
import { weaponSpread } from "./spread.ts";
import { ENERGY_FIELDS, type HudPredicted } from "../../hud/src/state.ts";
import { damageNumber, hitDamage, type DamageNumber } from "../../world/src/damage-numbers.ts";
import { placeSound, playerSounds, weaponSounds, THIRD_PARTY_FIRE_VOLUME, type SoundCue, type SoundPlay, type SoundPlayer } from "../../world/src/sounds.ts";
import type { NewBullet } from "../../world/src/snapshot.ts";
import { beepsAndBlinks, newBeepMemo, projectileLook, type BeepMemo, type ProjectileLook, type ProjectileState } from "../../world/src/projectiles.ts";

export interface TakeoverStats {
  active: boolean; ready: string; localTick: number; evioTick: number; packetsSent: number; predicted: number;
  checked: number; corrections: number; noMatch: number; maxError: number; lastDiff: string;
  resets: number; skipped: number; starved: number; held?: number; heldWhy?: string; joinState: unknown;
  /** shots our prediction fired (fire pulses that canPlayerFire allowed) */
  shots: number;
  /**
   * hits: predicted by our ray test (ev.io's getLocalDamageEvents); confirmed by the server's hit
   * event with the same shot id; serverOnly: the server's hits by us we did not predict; wrong: our
   * predictions the server never confirmed (30 ticks)
   */
  hits: { predicted: number; confirmed: number; serverOnly: number; wrong: number; otherVictim: number };
  /** the last hit disagreements */
  hitDiffs: string[];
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

/**
 * ev.io's combineEventlessInputFrames: a tick's frames are merged into the next one (held, pressed
 * and released joined, look summed; the later frame's time kept) unless either presses or releases
 * a frame-perfect action (the fire pulse, 18), whose frame time the server uses for the shot.
 */
export function combineEventlessFrames(frames: InputFrame[]) {
  const marks = (f: InputFrame) => f.pressed.includes(18) || f.released.includes(18);
  for (let a = 1; a < frames.length;) {
    if (marks(frames[a - 1]) || marks(frames[a])) { a += 2; continue; }
    const prev = frames[a - 1], next = frames[a];
    const join = (x: number[], y: number[]) => [...new Set([...y, ...x])];
    frames[a] = { subtick: next.subtick, held: join(prev.held, next.held), pressed: join(prev.pressed, next.pressed), released: join(prev.released, next.released), look: [next.look[0] + prev.look[0], next.look[1] + prev.look[1]] };
    frames.splice(a - 1, 1);
    a += 1;
  }
}

const TICK_MS = 50, SYNC_ADJUST = 2, SKIP_AFTER = 5, SKIP_QUEUE = 2;
const wallClock = () => performance.timeOrigin + performance.now();

type View = { tick?: number; tickVer?: number; fullGameState: Record<string, any> };
/** ticksLeft: fullGameState.ticksLeftInRound (ev.io compares nothing while it is 0 or less) */
/** The input frame's event map slots ev.io fills from its menu: 0 play, 1 spectate (sim: LOBBY_EVENT_*). */
const LOBBY_EVENTS = [0, 1];
interface QueuedState { tick: number; tickVer: number; sync: number; echo: number; players: Record<string, any>; damage: Record<string, any>; ticksLeft: number; matchState: number }
const CAMERA_HEIGHT = 1.8, CAMERA_HEIGHT_DUCKED = 1, HIT_WAIT_TICKS = 30;
/** One frame's output: input packets, our shots' rays for the server (custom lobbies), the camera pose. */
/** numbers: the damage numbers of this frame's predicted hits (step 3.5b) */
/** sounds: to play now, placed from our camera (step 3.6) */
export interface TakeoverFrame { packets: Uint8Array[]; rays: string[]; bullets: number[]; numbers: DamageNumber[]; sounds: SoundPlay[]; pose: PoseMessage | LookMessage | null }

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
  /** ev.io's lobby signals waiting for our next packet */
  private readonly lobbyEvents = new Set<number>();
  /** ev.io's idleKeepAlive (InputReader): a new random 0-255 at each mouse move, sent in every frame's event map slot 4 */
  private keepAlive = 0;
  // ev.io's NetSyncClientSession fields
  private prevTime = 0;
  private acc = 0;
  private serverSync = 0;
  /** the newest state's sync: what the tick's length follows */
  private latestSync = 0;
  /** harness: time ticks by the consumed state's sync, as ev.io does (tools/headless.ts EVIO_SYNC=consumed) */
  evioClockRule = false;
  private steady = 0;
  private localTick = 0;
  private aheadOfServer = 0;
  private view0 = { tick: 0, tickVer: 0 };
  private view1 = { tick: 0, tickVer: 0 };
  private queue: QueuedState[] = [];
  private frames: InputFrame[] = [];
  // ev.io's InputReader fire pulse (action 18 while fire is held, one per time between shots) and
  // LocalWeaponHandler (a frame's shot lands on the next tick)
  private fireWait = 0;
  private autoFire = 0;
  private forceFire = false;
  private lastHeld = new Set<number>();
  private firedThisTick = false;
  private ticksPerSec = 20;
  private noShooting = false;
  private alive = false;
  /** the players of the latest state (whom a predicted hit can hurt) */
  private players: Record<string, any> = {};
  /** our predicted hits, by shot id, until the server's event (or HIT_WAIT_TICKS) */
  private readonly predictedHits = new Map<string, { tick: number; victim: string; note: string }>();
  /** server hit events already counted */
  private readonly seenHits = new Set<string>();
  private prev: FpPlayer | null = null;
  private cur: FpPlayer | null = null;
  readonly stats: TakeoverStats = { active: false, ready: "no movement code", localTick: -1, evioTick: -1, packetsSent: 0, predicted: 0, checked: 0, corrections: 0, noMatch: 0, maxError: 0, lastDiff: "", resets: 0, skipped: 0, starved: 0, joinState: null, shots: 0, hits: { predicted: 0, confirmed: 0, serverOnly: 0, wrong: 0, otherVictim: 0 }, hitDiffs: [], diffs: [] };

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
      // its lobby signals (step 3.7b): an input frame's event map, slot 0 "play" (set when ev.io takes the
      // pointer lock from its menu), 1 "spectate". Its packets are held back while we play, so ours carry them.
      if (Array.isArray(p) && Array.isArray(p[5])) for (const f of p[5]) {
        const m = Array.isArray(f) && Array.isArray(f[1]) ? f[1][5] : null;
        if (m && typeof m === "object") for (const k of LOBBY_EVENTS) if ((m as Record<number, unknown>)[k]) this.lobbyEvents.add(k);
      }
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
    this.predictor.timeScale = this.timeScale;
    this.localTick = this.evioTick;
    this.prevTime = 0;
    this.acc = 0;
    this.steady = 0;
    this.queue = [];
    this.frames = [];
    this.aheadOfServer = 0;
    this.latestSync = 0;
    this.view0 = this.view1 = { tick: view.tick ?? 0, tickVer: view.tickVer ?? 0 };
    this.alive = false;
    this.active = this.stats.active = true;
    this.follow(players);
    return true;
  }

  stop() { this.active = this.stats.active = false; }

  /** A decoded state packet: queued, consumed one per tick. */
  onState(view: View, echo: number, sync: number, localId: string | null) {
    const room = view.fullGameState.roomParams;
    if (typeof room?.timeScale === "number" && room.timeScale > 0) { this.timeScale = room.timeScale; if (this.predictor) this.predictor.timeScale = room.timeScale; }
    if (typeof room?.ticksPerSec === "number" && room.ticksPerSec > 0) this.ticksPerSec = room.ticksPerSec;
    if (room && "noShooting" in room) this.noShooting = !!room.noShooting;
    if (typeof room?.dmgMultiplier === "number") this.dmgMultiplier = room.dmgMultiplier;
    this.localId = localId;
    const players = view.fullGameState.players ?? {};
    this.stats.joinState = localId ? players[localId]?.joinState ?? "absent" : "no id";
    if (!this.active) return;
    this.latestSync = sync;
    this.queue.push({ tick: view.tick ?? 0, tickVer: view.tickVer ?? 0, sync, echo, players, damage: view.fullGameState.events?.damageEvents ?? {}, ticksLeft: Number(view.fullGameState.ticksLeftInRound ?? 1), matchState: Number(view.fullGameState.matchState ?? 0) });
  }

  /** One drawn frame's input: the packets to send (one per tick that ended), and the camera pose. */
  frame(sample: InputSample): TakeoverFrame | null {
    if (!this.active || !this.predictor) return null;
    const t = this.now();
    if (this.prevTime === 0) this.prevTime = t;
    const dt = t - this.prevTime;
    this.acc += dt;
    this.prevTime = t;
    if (this.acc > 1000) this.acc = TICK_MS * 2; // a stall (tab in the background): do not replay seconds
    const period = TICK_MS + (this.evioClockRule ? this.serverSync : this.latestSync) * SYNC_ADJUST;
    const packets: Uint8Array[] = [], rays: string[] = [], bullets: number[] = [], numbers: DamageNumber[] = [];
    while (this.acc > period) {
      this.acc -= period;
      packets.push(this.tick(this.acc > period));
    }
    // ev.io's sampleGameInputs: the fire pulse; extendInputSample: pressed and released are the held
    // actions against the previous frame's
    if (this.fireWait > 0 && (this.fireWait -= dt / 1000) <= 0) this.fireWait = 0;
    const held = sample.held.slice();
    if ((held.includes(5) || this.forceFire) && this.fireWait === 0) { this.fireWait = this.autoFire; held.push(18); }
    const pressed = held.filter((a) => !this.lastHeld.has(a)), released = [...this.lastHeld].filter((a) => !held.includes(a));
    this.lastHeld = new Set(held);
    this.frames.push({ subtick: this.acc / TICK_MS, held, pressed, released, look: sample.look });
    // ev.io's LocalWeaponHandler.onFrame: the pulse fires if the predicted player can
    if (this.alive && pressed.includes(18)) {
      const p = this.predictor!, code = p.canFire(this.noShooting);
      if (code === 0) { this.firedThisTick = true; this.stats.shots++; this.shoot(rays, bullets, numbers); }
      else if (code === 4) this.fireWait = Number(p.get("switchWeaponCountdown")) / this.ticksPerSec;
      else if (code === 5) this.fireWait = Number(p.get("weaponReloadingCooldownCountdown")) / this.ticksPerSec;
    }
    return { packets, rays, bullets, numbers, sounds: this.placeSounds(), pose: this.alive ? this.pose(t, held, period) : { type: "look", look: sample.look, held: [...new Set([...held, ...sample.pressed])] } }; // a press and release within one frame still counts
  }

  /**
   * ev.io's LocalWeaponHandler.onFrame for a shot that fires: its rays from the eye between the last
   * two predicted ticks, looking where the camera looks now (pitch with this subtick's recoil), and
   * getLocalDamageEvents: each ray tested against the players between the last two server states.
   */
  private shoot(rays: string[], bullets: number[], numbers: DamageNumber[]) {
    const p = this.predictor!, cur = this.cur, prev = this.prev ?? cur;
    if (!cur || !prev || !this.localId) return;
    const c = this.acc / TICK_MS;
    let yaw = cur.yaw, pitch = c * (Number(p.get("pitchOffset")) || 0) + cur.pitch;
    for (const f of this.frames) { yaw += f.look[0]; pitch += f.look[1]; }
    pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch));
    const scale = Number(p.get("scale")) || 1, h = (cur.crouching ? CAMERA_HEIGHT_DUCKED : CAMERA_HEIGHT) * scale;
    const lerp = (i: number) => prev.position[i] + (cur.position[i] - prev.position[i]) * c;
    const origin = { x: lerp(0), y: lerp(1) + h, z: lerp(2) };
    const weapon = (this.weapons.dataById as Record<number, Record<string, unknown>>)[cur.equippedWeaponId];
    if (!weapon) return;
    // ev.io's renderFrame: the shot's sound (a primary weapon's "_me" one)
    const ws = weaponSounds(weapon);
    if (ws.shoot) this.sounds.push({ name: ws.shoot + (ws.primary ? "_me" : ""), volume: ws.shootVolume });
    const damage: { victim: any; damage: number; mult: number }[] = [];
    for (const r of shotRays(weapon, this.localId, this.view1.tick, origin, yaw, pitch, cur.spread, cur.zooming)) {
      rays.push(shotMessage(r));
      bullets.push(r.origin.x, r.origin.y, r.origin.z, r.direction.x, r.direction.y, r.direction.z);
      const hit = p.shoot(r.origin, r.direction, c, !!weapon.melee);
      const victim = hit ? this.players[hit.victimSid] : undefined, me = this.players[this.localId];
      // ev.io: no damage to the dead, a teammate or a player still invincible
      if (!hit || !victim || !(victim.health > 0) || (me?.team && me.team === victim.team) || victim.invincibleCountdown > 0) continue;
      const at = hit.point ? ` at ${hit.point.x.toFixed(2)},${hit.point.y.toFixed(2)},${hit.point.z.toFixed(2)}` : "";
      this.predictedHits.set(r.id, { tick: this.localTick, victim: hit.victimSid, note: `subtick ${c.toFixed(2)}, victim health ${victim.health}${hit.headshot ? ", head" : ""}${at}` });
      this.stats.hits.predicted++;
      damage.push({ victim, ...hitDamage(cur.equippedWeaponId, weapon, cur.zooming, hit.headshot, this.dmgMultiplier) });
      // ev.io: each local hit's sound 200 ms later (critical for a headshot), at volume 3 (so 1)
      this.sounds.push({ name: hit.headshot ? "enemyHitCritical" : "enemyHit", volume: 1, delayMs: 200 });
    }
    // ev.io's _handleMultipleEvents: more than one hit, one number per target, their sum, unmultiplied
    const byVictim = new Map<any, { damage: number; mult: number }>();
    for (const d of damage) { const e = byVictim.get(d.victim); if (e) { e.damage += d.damage; e.mult = 1; } else byVictim.set(d.victim, { damage: d.damage, mult: damage.length > 1 ? 1 : d.mult }); }
    for (const [v, d] of byVictim) if (v.position) numbers.push(damageNumber(v.position.x, v.position.y, v.position.z, Number(v.scale) || 1, d.damage, d.mult, Number(v.armor) || 0));
  }

  /** The server's hit events by us against our predicted hits (by shot id). */
  private checkHits(damage: Record<string, any>) {
    const h = this.stats.hits, note = (s: string) => { this.stats.hitDiffs.push(s); if (this.stats.hitDiffs.length > 20) this.stats.hitDiffs.shift(); };
    for (const [key, ev] of Object.entries(damage)) {
      if (!ev || ev.originId !== this.localId || this.seenHits.has(key)) continue;
      this.seenHits.add(key);
      const mine = this.predictedHits.get(key);
      if (!mine) { h.serverOnly++; note(`server hit ${key} on ${ev.targetId}, not predicted`); continue; }
      this.predictedHits.delete(key);
      h.confirmed++;
      if (mine.victim !== ev.targetId) { h.otherVictim++; note(`${key}: predicted ${mine.victim}, server ${ev.targetId}`); }
    }
    if (this.seenHits.size > 512) { const keep = [...this.seenHits].slice(-256); this.seenHits.clear(); for (const k of keep) this.seenHits.add(k); }
    for (const [key, mine] of this.predictedHits) {
      if (this.localTick - mine.tick < HIT_WAIT_TICKS) continue;
      this.predictedHits.delete(key);
      h.wrong++;
      note(`predicted ${key} on ${mine.victim} (${mine.note}), no server hit`);
    }
  }

  private tick(more: boolean): Uint8Array {
    const p = this.predictor!;
    const frames = this.frames;
    const clientTick = this.localTick + 1;
    combineEventlessFrames(frames);
    // each frame as ev.io's: [held, pressed, released, look, analog values (none: []), event map {4: idleKeepAlive, ...}]
    const wire: unknown[][] = frames.map((f) => {
      if (f.look[0] || f.look[1]) this.keepAlive = Math.floor(256 * Math.random());
      return [f.subtick, [f.held, f.pressed, f.released, f.look, [], { 4: this.keepAlive }]];
    });
    if (this.lobbyEvents.size) {
      if (!wire.length) wire.push([1, [[], [], [], [0, 0], [], { 4: this.keepAlive }]]);
      const events = (wire[0][1] as unknown[])[5] as Record<number, unknown>;
      for (const k of this.lobbyEvents) events[k] = true;
      this.lobbyEvents.clear();
    }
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
      this.players = s.players;
      this.checkHits(s.damage);
      const me = this.localId ? s.players[this.localId] : undefined;
      if (this.alive && me && this.serverSync >= 0 && s.echo >= 0) {
        // ev.io's validateAgainstServer: no check while the round's time is out (between rounds and in the
        // freeze before one, when the server holds everyone still: step 3.7b)
        const diff = s.ticksLeft > 0 && p.reconcile(s.echo, me) && p.stats.lastDiff;
        if (diff) { this.stats.diffs.push(`${s.echo} (${clientTick - s.echo} behind): ${diff}`); if (this.stats.diffs.length > 40) this.stats.diffs.shift(); }
        this.aheadOfServer = Math.max(0, clientTick - 1 - s.echo);
      }
      // the server's view the next ticks are predicted under (ev.io's serverView1)
      p.server = me ? { player: me, ticksLeft: s.ticksLeft, tick: s.tick, matchState: s.matchState } : null;
      this.copyStats();
    } else {
      this.view0 = this.view1;
      this.aheadOfServer++;
      this.stats.starved++;
    }
    if (this.alive) {
      // ev.io runs a tick with no frame on an empty input
      const input = frames.length ? frames : [{ subtick: 1, held: [], pressed: [], released: [], look: [0, 0] as [number, number] }];
      const switchBefore = Number(p.get("switchWeaponCountdown"));
      p.step(clientTick, input, this.view1.tick + this.aheadOfServer + 1, this.firedThisTick);
      this.firedThisTick = false;
      this.fireTiming(switchBefore);
      this.stats.predicted++;
      this.prev = this.cur;
      this.cur = this.snapshot();
      this.tickSounds(clientTick);
    }
    this.localTick = this.stats.localTick = clientTick;
    return packet;
  }

  /** The queued sounds, placed from our camera (its last tick: sounds are short). */
  private placeSounds(): SoundPlay[] {
    if (!this.sounds.length) return [];
    const c = this.cur, cues = this.sounds.splice(0);
    if (!c) return [];
    const h = (c.crouching ? CAMERA_HEIGHT_DUCKED : CAMERA_HEIGHT) * (Number(this.predictor?.get("scale")) || 1);
    const out: SoundPlay[] = [];
    for (const cue of cues) { const s = placeSound(cue, c.position[0], c.position[1] + h, c.position[2], -Math.sin(c.yaw), -Math.cos(c.yaw)); if (s) out.push(s); }
    return out;
  }

  /**
   * ev.io's onTick for a new server state while we play: others' shots (their weapon's sound at the
   * bullet's start, × 0.35, heard to 70 m; one per shot, not per pellet), others' steps, jumps and
   * landings (playAllPlayerSounds), and our "got hit" (a damage event on us without a number).
   */
  stateSounds(state: Record<string, any>, bullets: NewBullet[], localId: string | null, projectiles: ProjectileState[] = []) {
    if (!this.active || !this.alive) return;
    const players = state.players ?? {}, data = this.weapons.dataById as Record<number, Record<string, unknown>>;
    for (const b of bullets) {
      if (b.owner === localId || b.index !== 0) continue;
      const w = data[Number(players[b.owner]?.equippedWeaponId)], ws = w ? weaponSounds(w) : null;
      if (ws?.shoot) this.sounds.push({ name: ws.shoot, volume: ws.shootVolume * THIRD_PARTY_FIRE_VOLUME, x: b.origin[0], y: b.origin[1], z: b.origin[2], falloff: 70 });
    }
    const tick = Number(state.tick) || 0;
    if (tick !== this.soundTick) {
      this.soundTick = tick;
      for (const [id, q] of Object.entries<any>(players)) {
        if (id === localId || !q?.position) continue;
        const w = q.lastWallJumpAngle;
        const cur: SoundPlayer = {
          id, health: Number(q.health) || 0, joinState: Number(q.joinState) || 0, position: { x: q.position.x, y: q.position.y, z: q.position.z }, velocity: { y: Number(q.velocity?.y) || 0 },
          grounded: !!q.grounded, sprinting: !!q.sprinting, crouching: !!q.crouching, zooming: !!q.zooming, justTeleported: !!q.justTeleported,
          ticksSinceLastJump: q.ticksSinceLastJump === undefined ? -1 : Number(q.ticksSinceLastJump), lastWallJumpAngle: w ? { x: w.x, y: w.y, z: w.z } : undefined,
        };
        this.sounds.push(...playerSounds(this.othersPrev.get(id), cur, tick, false, this.timeScale, this.regenAt));
        this.othersPrev.set(id, cur);
      }
      for (const id of this.othersPrev.keys()) if (!(id in players)) this.othersPrev.delete(id);
      this.projectileSounds(projectiles, tick, localId, players[localId ?? ""]);
    }
    const all = state.events?.damageEvents ?? {};
    for (const [key, e] of Object.entries<any>(all)) {
      if (this.seenHurt.has(key)) continue;
      this.seenHurt.add(key);
      if (String(e?.targetId) === localId && !e.renderNumber) this.sounds.push({ name: "get_hit", volume: 1 });
    }
    if (this.seenHurt.size > 256) for (const k of this.seenHurt) if (!(k in all)) this.seenHurt.delete(k);
  }

  /**
   * ev.io's ProjectileRenderer's sounds for a new tick: the throw, the rocket's flight (again every
   * 0.9 s), a hard bounce, the smoke, the beeps (a mine's, a sticky's, the homing lock), the flash
   * grenade's warning; on removal its dieSound (half as loud for a dud), the flash, and the ear ring
   * when the flash caught us.
   */
  private projectileSounds(list: ProjectileState[], tick: number, localId: string | null, me: any) {
    const data = this.weapons.dataById as Record<number, Record<string, unknown>>, now = Date.now(), seen = new Set<string>();
    const at = (p: ProjectileState) => ({ x: p.x, y: p.y, z: p.z });
    for (const p of list) {
      seen.add(p.id);
      let s = this.shells.get(p.id);
      if (!s) {
        const look = data[p.weaponId] ? projectileLook(data[p.weaponId]) : undefined;
        if (!look) continue;
        s = { look, p, memo: newBeepMemo(p), flyAt: -1e9, smoke: false };
        this.shells.set(p.id, s);
        if (look.gravity !== undefined) this.sounds.push({ name: "grenadeThrow", volume: 1, ...at(p) });
      }
      const look = s.look;
      if (look.flyingSound && now - s.flyAt > 900) { s.flyAt = now; this.sounds.push({ name: look.flyingSound, volume: 1, ...at(p) }); }
      if (p.bounces !== s.p.bounces && p.bounceLen > 0.5) this.sounds.push({ name: "grenadeBounce", volume: (0.8 + 0.2 * Math.random()) * Math.min(p.bounceLen, 1), ...at(p) });
      if (p.smokeSince !== null && !s.smoke) { s.smoke = true; this.sounds.push({ name: "smoke", volume: 1, ...at(p) }); }
      const b = beepsAndBlinks(p, look, s.memo, tick, this.timeScale);
      const onUs = p.stickTo !== null && p.stickTo === localId;
      for (let i = 0; i < b.beep; i++) this.sounds.push(onUs ? { name: "beep", volume: 1 } : { name: "beep", volume: 1, ...at(p), falloff: 25 });
      if (b.flashStart) this.sounds.push({ name: "flash_start", volume: 1, ...at(p) });
      if (b.rocketBeep) this.sounds.push({ name: "rocketBeep", volume: 1, ...at(p) });
      s.p = p;
    }
    for (const [id, s] of this.shells) {
      if (seen.has(id)) continue;
      this.shells.delete(id);
      if (s.look.dieSound) this.sounds.push({ name: s.look.dieSound, volume: s.p.noDmg ? 0.5 : 1, ...at(s.p) });
      if (s.look.flash) {
        this.sounds.push({ name: "flash", volume: 1, ...at(s.p) });
        const strength = Number(me?.lastFlashStrength) || 0, since = Number(me?.ticksSinceLastFlash);
        if (strength > 0.01 && since < 5) this.sounds.push({ name: "ear_ring", volume: 0.5 * strength });
      }
    }
  }

  /**
   * ev.io's playLocalPlayerSounds and playAllPlayerSounds for us after a predicted tick, and the
   * HUD's reload sound: steps, jumps and landings; the weapon switch (a melee weapon's unsheathing at
   * 5 ticks left); the shotgun's pump 9 ticks after a shot with rounds left; the reload's sound from
   * its first tick, stopped when it ends.
   */
  private tickSounds(tick: number) {
    const p = this.predictor!, num = (k: string) => Number(p.get(k)) || 0;
    const pos = p.get("position"), vel = p.get("velocity"), wall = p.get("lastWallJumpAngle");
    const me: SoundPlayer = {
      id: this.localId ?? "", health: num("health"), joinState: 1, position: { x: pos.x, y: pos.y, z: pos.z }, velocity: { y: Number(vel?.y) || 0 },
      grounded: !!p.get("grounded"), sprinting: !!p.get("sprinting"), crouching: !!p.get("crouching"), zooming: !!p.get("zooming"),
      justTeleported: !!p.get("justTeleported"), ticksSinceLastJump: num("ticksSinceLastJump"), lastWallJumpAngle: wall ? { x: wall.x, y: wall.y, z: wall.z } : undefined,
    };
    for (const c of playerSounds(this.soundPrev, me, tick, true, this.timeScale, this.regenAt)) {
      // ev.io plays regeneration at the player's place, even ours
      this.sounds.push(c.name === "regen" ? { ...c, x: me.position.x, y: me.position.y, z: me.position.z } : c);
    }
    this.soundPrev = me;
    const c = this.cur!, data = (this.weapons.dataById as Record<number, Record<string, unknown>>)[c.equippedWeaponId], ws = data ? weaponSounds(data) : null;
    if (c.switchCountdown === c.switchDuration && c.switchDuration > 0 && !ws?.melee) this.sounds.push({ name: "switch_weapon", volume: 1, tag: "switch" });
    else if (c.switchCountdown === 5 && ws?.melee) this.sounds.push({ name: "sword_unsheath", volume: 1, tag: "switch" });
    if (Math.round(this.timeScale * c.ticksSinceLastShot) === 9 && ws?.pump && c.clip > 0) this.sounds.push({ name: "shotgun_reload_short", volume: 0.5 });
    const left = Math.max(0, c.reloadCountdown);
    if (!this.reloading && left === c.lastReloadDuration && left > 0 && c.health > 0) {
      this.reloading = true;
      if (ws?.reload) this.sounds.push({ name: ws.reload, volume: 1, tag: "reload" });
    } else if (this.reloading && (left < 1 || !(c.health > 0))) {
      this.reloading = false;
      this.sounds.push({ name: "", volume: 0, tag: "reload", stop: true });
    }
  }

  /**
   * ev.io's game frame after a predicted tick: a switch that just started holds the fire pulse back;
   * the time between pulses is the weapon's cooldown (a burst weapon's burst cooldown, and its burst
   * forces the pulse until done).
   */
  private fireTiming(switchBefore: number) {
    const p = this.predictor!, sw = Number(p.get("switchWeaponCountdown"));
    if (sw > switchBefore) this.fireWait = sw / this.ticksPerSec;
    const w = (this.weapons.dataById as Record<number, Record<string, unknown>>)[Number(p.get("equippedWeaponId"))];
    if (!w) return;
    let between = cooldownTicks(w, this.timeScale, !!p.get("zooming")) / this.ticksPerSec;
    const bq = w.burstQuantity, bc = w.burstCooldown, burst = typeof bq === "number" && typeof bc === "number";
    if (burst) between = bc / this.timeScale / this.ticksPerSec;
    this.forceFire = burst && Number(p.get("ticksSinceLastBurst")) < ((bq as number) * (bc as number)) / this.timeScale;
    this.autoFire = between;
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
      this.fireTiming(Infinity); // the time between pulses from the first frame (ev.io sets it every tick)
      this.firedThisTick = false;
    }
    this.alive = alive;
  }

  private timeScale = 1;
  private dmgMultiplier = 1;
  // our sounds (step 3.6): queued by the ticks and shots of a frame; the last tick's player for steps
  private sounds: SoundCue[] = [];
  private soundPrev: SoundPlayer | undefined;
  private reloading = false;
  private readonly regenAt = new Map<string, number>();
  private readonly othersPrev = new Map<string, SoundPlayer>();
  private readonly seenHurt = new Set<string>();
  private soundTick = -1;
  private readonly shells = new Map<string, { look: ProjectileLook; p: ProjectileState; memo: BeepMemo; flyAt: number; smoke: boolean }>();

  /** The predicted values the HUD shows while we play (null: not playing). */
  hud(): HudPredicted | null {
    if (!this.active || !this.alive || !this.predictor || !this.cur) return null;
    const p = this.predictor, c = this.cur, energy: Record<string, number> = {};
    for (const k of ENERGY_FIELDS) energy[k] = Number(p.get(k)) || 0;
    return { equippedWeaponId: c.equippedWeaponId, clip: c.clip, reloadCountdown: c.reloadCountdown, lastReloadDuration: c.lastReloadDuration, health: c.health, energy };
  }

  private snapshot(): FpPlayer {
    const p = this.predictor!, pos = p.get("position"), num = (k: string) => Number(p.get(k)) || 0;
    const zooming = !!p.get("zooming"), grounded = !!p.get("grounded");
    const weapon = (this.weapons.dataById as Record<number, Record<string, unknown>>)[num("equippedWeaponId")] ?? {};
    const spread = weaponSpread(this.timeScale, weapon, { zooming, grounded, ticksSinceLastMove: num("ticksSinceLastMove"), ticksSinceLastShot: num("ticksSinceLastShot") }, Number(p.heldSlot("tier")) || 0);
    return {
      spread, examining: !!p.get("isExamining"),
      switchCountdown: num("switchWeaponCountdown"), oldEquippedWeaponId: num("oldEquippedWeaponId"),
      switchDuration: Math.floor((Number(p.get("attributes")?.[this.names.weaponSwitchDurationTicks]) || 0) / this.timeScale),
      reloadCountdown: num("weaponReloadingCooldownCountdown"), lastReloadDuration: num("lastWeaponReloadDuration"), clip: Number(p.heldSlot("clip")) || 0,
      position: [pos.x, pos.y, pos.z], yaw: num("yaw"), pitch: num("pitch"),
      crouching: !!p.get("crouching"), sprinting: !!p.get("sprinting"), grounded: !!p.get("grounded"), zooming: !!p.get("zooming"), justTeleported: !!p.get("justTeleported"),
      ticksSinceSwitchedZoom: num("ticksSinceSwitchedZoom"), ticksSinceBounceGround: num("ticksSinceBounceGround"), lastBounceGroundStrength: num("lastBounceGroundStrength"),
      ticksSinceLastShot: num("ticksSinceLastShot"), health: num("health"), equippedWeaponId: num("equippedWeaponId"),
    };
  }

  /** ev.io draws lerp(previous tick, last tick, accumulated / 50); the look not yet in a tick is added. */
  // at: when the last tick should have run (the frame that ran it came up to a frame later); period: the
  // tick length in use (ev.io's 50 ms, stretched or shortened by the server's sync)
  private pose(t: number, held: number[], period: number): PoseMessage {
    const cur = this.cur!;
    let yaw = cur.yaw, pitch = cur.pitch;
    for (const f of this.frames) { yaw += f.look[0]; pitch += f.look[1]; }
    pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch));
    return { type: "pose", tick: this.localTick, at: t - this.acc, period, prev: this.prev ?? cur, cur, yaw, pitch, held, shots: this.stats.shots };
  }

  private copyStats() {
    const s = this.predictor!.stats;
    Object.assign(this.stats, { checked: s.checked, corrections: s.corrections, noMatch: s.noMatch, maxError: +s.maxError.toFixed(4), lastDiff: s.lastDiff, held: s.held, heldWhy: s.heldWhy });
  }
}

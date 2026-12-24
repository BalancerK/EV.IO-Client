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
import { portalsOf, type Portal } from "../../physics/src/portals.ts";
import { readMapFile } from "../../assets/src/evformat.ts";
import { physicsGeometry } from "../../physics/src/geometry.ts";
import { Predictor, type InputFrame, type Physics, type ServerContext } from "../../physics/src/predictor.ts";
import { weaponDataById } from "../../physics/src/weapon-data.ts";
import { useEvioAbilityRules, type AbilityModule } from "../../physics/src/ability-rules.ts";
import { ABILITIES, canUseAbility } from "../../physics/src/abilities.ts";
import { SoundLoop, isLightningStrikeTick } from "../../world/src/sounds.ts";
import { cooldownTicks } from "../../physics/src/weapon-rules.ts";
import { shotRays, shotMessage } from "../../physics/src/shots.ts";
import { modeRules, setModes, tickMillis, type ModeRules } from "../../world/src/modes.ts";
import type { InputSample } from "./input.ts";
import type { FpPlayer, PoseMessage, LookMessage } from "../../world/src/snapshot.ts";
import { weaponSpread } from "./spread.ts";
import { ENERGY_FIELDS, type HudPredicted } from "../../hud/src/state.ts";
import { damageNumber, hitDamage, type DamageNumber } from "../../world/src/damage-numbers.ts";
import { skinSoundsFor, type SkinSounds } from "../../world/src/weapons.ts";
import { placeSound, playerSounds, weaponSounds, THIRD_PARTY_FIRE_VOLUME, type SoundCue, type SoundPlay, type SoundPlayer } from "../../world/src/sounds.ts";
import type { NewBullet } from "../../world/src/snapshot.ts";
import { beepsAndBlinks, newBeepMemo, projectileLook, type BeepMemo, type ProjectileLook, type ProjectileState } from "../../world/src/projectiles.ts";

export interface TakeoverStats {
  /** times the server started our connection over ("!0") while we played */ restarts?: number;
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
  /** what the prediction plays by now: the room's settings and its mode (this.setRoom) */
  room?: { gravity: unknown; timeScale: number; dmgMultiplier: number; tickMs: number; mode: string };
  /** the last corrections: "echo tick: difference" */
  diffs: string[];
  /** maps changed while we played */
  maps?: number;
  /** the longest an input sample waited for this worker, ms, since the start */ inputLate?: number;
  /** the last fire pulses: wall clock ms, ev.io's canPlayerFire code (0: fired) */ fires?: [number, number][];
  /** states by their sync value: how often the server lengthened or shortened our ticks */ syncs?: Record<number, number>;
}

/** Loads the movement code from source text: three.core -> three.module -> physics_extracted. */
export async function loadPhysics(src: Record<string, string>): Promise<Physics> {
  const blob = (code: string) => URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  const swap = (code: string, from: string, to: string) => code.replaceAll(`"./${from}"`, JSON.stringify(to)).replaceAll(`'./${from}'`, JSON.stringify(to));
  const core = blob(src["three.core.min.js"]);
  const mod = blob(swap(src["three.module.min.js"], "three.core.min.js", core));
  // its ability rules are reached through a global for the moment of the import (ability-rules.ts)
  const code = src["physics_extracted.js"].replace("var ed = {", "var ed = globalThis.__evioClientEd = {")
    // and ev.io's game mode table (modes.ts)
    .replace("t.Qaan90x = {", "t.Qaan90x = globalThis.__evioClientModes = {");
  const phys = blob(swap(code, "three.module.min.js", mod));
  const g = globalThis as { __evioClientEd?: AbilityModule; __evioClientModes?: Record<string, ModeRules> };
  try {
    const out = (await import(/* @vite-ignore */ phys)).default as Physics;
    if (g.__evioClientEd) out.abilities = g.__evioClientEd;
    if (g.__evioClientModes) out.modes = g.__evioClientModes;
    return out;
  } finally { delete g.__evioClientEd; delete g.__evioClientModes; }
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

const SYNC_ADJUST = 2, SKIP_AFTER = 5, SKIP_QUEUE = 2;
const wallClock = () => performance.timeOrigin + performance.now();

/** Search and destroy's bomb as the prediction needs it. */
const bombOf = (g: Record<string, any>) => ({ planted: g.bombHasBeenPlantedAt !== null && g.bombHasBeenPlantedAt !== undefined,
  at: g.bombPosX === null || g.bombPosX === undefined ? null : { x: Number(g.bombPosX), y: Number(g.bombPosY), z: Number(g.bombPosZ) } });
/** The dead of our team (ev.io's getClosestDeadPlayerInResurrectionRange). */
const downedOf = (players: Record<string, any>, me: Record<string, any>) =>
  Object.entries(players).filter(([, q]) => q?.position && q.health <= 0 && q.team === me.team).map(([id, q]) => ({ id, at: { x: q.position.x, y: q.position.y, z: q.position.z } }));

type View = { tick?: number; tickVer?: number; fullGameState: Record<string, any> };
/** ticksLeft: fullGameState.ticksLeftInRound (ev.io compares nothing while it is 0 or less) */
/** The input frame's event map slots that are ours, not ev.io's to say while we play: 4 the idle keep-alive, 5 its homing
 *  lock (from its own sleeping view; no weapon homes now). The rest are its page's signals: 0 play, 1 spectate, 2 respawn,
 *  8 its third-person setting (true or false), 9-19 a private room's settings. */
const OWN_EVENTS = [4, 5];
/** ev.io's BULLET_DIE_SOUND_VOLUE; its shotgun sounds only the first pellets' */
const BULLET_DIE_VOLUME = 0.2, BULLET_DIE_PELLETS = 2;
/** ev.io's GameConstants: a slide is crouching at 1.1 × the move speed; gliding below -1.4, falls at most 1.6 */
const SLIDE_SPEED_THRESHOLD = 1.1, GLIDING_THRESHOLD = 1.4, MAX_FALL_SPEED = 1.6;
interface QueuedState { tick: number; tickVer: number; sync: number; echo: number; players: Record<string, any>; bomb: ServerContext["bomb"]; damage: Record<string, any>; ticksLeft: number; matchState: number }
const CAMERA_HEIGHT = 1.8, CAMERA_HEIGHT_DUCKED = 1, HIT_WAIT_TICKS = 30;
/** One frame's output: input packets, our shots' rays for the server (custom lobbies), the camera pose. */
/** numbers: the damage numbers of this frame's predicted hits (step 3.5b) */
/** sounds: to play now, placed from our camera (step 3.6) */
/** speedLines: ev.io's speed lines' strength now (0: none; the page shows them, at most 0.3 opaque) */
export interface TakeoverFrame { packets: Uint8Array[]; rays: string[]; bullets: number[]; numbers: DamageNumber[]; sounds: SoundPlay[]; pose: PoseMessage | LookMessage | null; speedLines: number;
  /** our predicted hits' points this frame, x y z each (ev.io's hit sparks) */
  hits: number[];
  /** the ability actions usable now, when that changed (ev.io's pressButton checks) */
  usable?: number[];
  /** screen effects for the page: hit directions this frame, outside the zone, a zombie (the last two when changed) */
  screen?: { shots?: number[]; outside?: boolean; zombie?: boolean } }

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
  private readonly lobbyEvents = new Map<number, unknown>();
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
  /** our shots, hits and damage since the page loaded, as ev.io counts them for its results (no shotgun) */
  readonly tally = { shots: 0, hits: 0, damage: 0 };
  private ticksPerSec = 20;
  /** the room's mode's rules, and its tick length (ms) */
  private mode: ModeRules = modeRules("");
  private tickMs = 50;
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
    if (phys.modes) setModes(phys.modes);
    if (phys.abilities) useEvioAbilityRules(phys.abilities, this.names);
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
    const res = await fetch(url);
    if (!res.ok) throw new Error(res.status + " " + url);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (url !== this.worldUrl) return;
    const file = readMapFile(bytes);
    // ev.io mirrors the map's x when it loads it (its teleporters, spawns)
    this.teleporters = portalsOf(file.teleporters);
    this.bombSites = (file.bombSites ?? []).map((b) => ({ x: -b.position.x, y: b.position.y, z: b.position.z }));
    this.tpUsed = null;
    const g = physicsGeometry(file);
    this.world = this.phys.buildPhysicsWorld(this.phys.classifyGeometry(g.vertices, g.indices, g.groupIds), 100);
    this.updateReady();
    if (this.active) this.resume();
  }

  setWeapons(doc: unknown) { this.weapons = weaponDataById(doc); this.predictor?.setWeapons(this.weapons); this.updateReady(); }

  /** ev.io's own input packet (copied by the socket tap): its tick numbers. held: not sent (we play), so its signals go
   *  with ours; sent ones are not repeated. Returns the server tick it has got to. */
  onEvioSent(bytes: ArrayBuffer, held = false): number | null {
    let at: number | null = null;
    try {
      const p = unpack(new Uint8Array(bytes));
      if (Array.isArray(p) && typeof p[4] === "number") { this.evioTick = this.stats.evioTick = p[4]; if (typeof p[2] === "number") at = p[2]; }
      // its lobby signals (step 3.7b): an input frame's event map, slot 0 "play" (set when ev.io takes the
      // pointer lock from its menu), 1 "spectate". Its packets are held back while we play, so ours carry them.
      if (held && Array.isArray(p) && Array.isArray(p[5])) for (const f of p[5]) {
        const m = Array.isArray(f) && Array.isArray(f[1]) ? f[1][5] : null;
        if (m && typeof m === "object") for (const [k, v] of Object.entries(m)) if (!OWN_EVENTS.includes(Number(k)) && v !== undefined && v !== null) this.lobbyEvents.set(Number(k), v);
      }
    } catch { /* not an input packet */ }
    return at;
  }

  private updateReady(players?: Record<string, any>) {
    const me = players && this.localId ? players[this.localId] : undefined;
    this.stats.ready = !this.phys ? "no movement code" : !this.worldUrl ? "no map" : !this.world ? "building the map's collision world"
      : !Object.keys(this.weapons.dataById).length ? "no weapon list yet"
      : this.evioTick < 0 ? "ev.io has sent no input yet" : players && !(me?.joinState === 1 || this.settings.whole && (me?.joinState === 2 || me?.joinState === 3)) ? "not in the match yet (click to play)" : "ready";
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
    if (!this.predictor) this.newPredictor();
    this.setRoom(view.fullGameState.roomParams);
    this.localTick = this.evioTick;
    this.lobbyEvents.clear();
    this.prevTime = 0;
    this.acc = 0;
    this.steady = 0;
    this.queue = [];
    this.frames = [];
    this.aheadOfServer = 0;
    this.latestSync = 0;
    this.view0 = this.view1 = { tick: view.tick ?? 0, tickVer: view.tickVer ?? 0 };
    this.alive = false;
    this.predictedHits.clear(); // their ticks were the last takeover's
    this.run++; this.hurtTick = -99999; this.earRing = null; this.usableKey = ""; this.screenSent = { outside: false, zombie: false }; this.shotAngles = []; this.loops.clear(); this.bombSounds.clear(); this.windAt = -Infinity;
    this.active = this.stats.active = true;
    this.follow(players);
    return true;
  }

  /** The next map is ready while we play (a rotation, a vote): play on in it, from the newest state. */
  private resume() {
    if (!this.phys || !this.world) return;
    this.newPredictor();
    this.predictor!.setRoom(this.room, this.mode);
    this.prevTime = 0; this.acc = 0; this.steady = 0; this.aheadOfServer = 0;
    this.queue = this.queue.slice(-1); this.frames = [];
    this.predictedHits.clear(); this.firedThisTick = false;
    this.run++; this.alive = false;
    this.stats.maps = (this.stats.maps ?? 0) + 1;
    this.follow(this.queue[0]?.players ?? this.players ?? {});
  }
  /** connected to ev.io's own server (not the UI Enhancer's): Predictor.official */
  official = false;
  private newPredictor() {
    this.predictor = new Predictor(this.phys!, this.world, this.weapons, this.names);
    this.predictor.portals = this.teleporters;
    this.predictor.official = this.official;
    this.predictor.bombSites = this.bombSites;
  }

  stop() { this.active = this.stats.active = false; }
  /** takeovers started (the pose's run) */
  private run = 0;

  /** The room's own settings and its mode's rules: read from every state (a rotation or a vote changes them). */
  private setRoom(room: Record<string, any> | undefined) {
    if (!room) return;
    // what the server leaves out is at ev.io's default
    this.timeScale = typeof room.timeScale === "number" && room.timeScale > 0 ? room.timeScale : 1;
    this.ticksPerSec = typeof room.ticksPerSec === "number" && room.ticksPerSec > 0 ? room.ticksPerSec : 20;
    this.dmgMultiplier = typeof room.dmgMultiplier === "number" ? room.dmgMultiplier : 1;
    this.tickMs = tickMillis(room);
    this.mode = modeRules(room.gameModeId);
    this.predictor?.setRoom(room, this.mode);
    this.stats.room = { gravity: room.gravity ?? "default", timeScale: this.timeScale, dmgMultiplier: this.dmgMultiplier, tickMs: this.tickMs, mode: this.mode.name ?? String(room.gameModeId) };
  }

  /** The server started our connection over (its "!0"): what it sent before is not played on. Our own ticks go on. */
  serverRestarted() { this.queue = []; this.latestSync = 0; this.stats.restarts = (this.stats.restarts ?? 0) + 1; }

  /** A decoded state packet: queued, consumed one per tick. */
  onState(view: View, echo: number, sync: number, localId: string | null) {
    this.setRoom(view.fullGameState.roomParams);
    this.localId = localId;
    this.matchState = Number(view.fullGameState.matchState ?? 0);
    this.room = view.fullGameState.roomParams ?? this.room;
    { const g = view.fullGameState as Record<string, any>; this.zoneState = { tick: Number(view.tick ?? g.tick) || 0, gameStartedAt: Number(g.gameStartedAt) || 0, zoneStartTime: Number(g.zoneStartTime) || 0,
      zoneStartX: Number(g.zoneStartX) || 0, zoneStartZ: Number(g.zoneStartZ) || 0, zoneStartRadius: Number(g.zoneStartRadius) || 0, zoneEndX: Number(g.zoneEndX) || 0, zoneEndZ: Number(g.zoneEndZ) || 0,
      zoneEndRadius: Number(g.zoneEndRadius) || 0, ship: [Number(g.shipCenterX) || 0, Number(g.shipCenterY) || 0, Number(g.shipCenterZ) || 0] }; }
    const players = view.fullGameState.players ?? {};
    this.stats.joinState = localId ? players[localId]?.joinState ?? "absent" : "no id";
    if (!this.active) return;
    this.latestSync = sync; { const n = (this.stats.syncs ??= {}); n[sync] = (n[sync] ?? 0) + 1; }
    if (!this.predictor && this.queue.length > 2) this.queue.shift(); // the next map is loading
    this.queue.push({ tick: view.tick ?? 0, tickVer: view.tickVer ?? 0, sync, echo, players, damage: view.fullGameState.events?.damageEvents ?? {}, bomb: bombOf(view.fullGameState), ticksLeft: Number(view.fullGameState.ticksLeftInRound ?? 1), matchState: Number(view.fullGameState.matchState ?? 0) });
  }

  /** One drawn frame's input: the packets to send (one per tick that ended), and the camera pose. */
  /** armed: ev.io's lookingTo from the page (the teleport 0, a held throwable's ability id) */
  /** filler: made up while the page is busy (live-worker): what was held still is, but nothing new is fired blindly */
  frame(sample: InputSample, armed: number[] = [], filler = false): TakeoverFrame | null {
    this.armed = armed;
    if (!this.active || !this.predictor) return null;
    const t = this.now();
    if (this.prevTime === 0) this.prevTime = t;
    const dt = t - this.prevTime;
    this.acc += dt;
    this.prevTime = t;
    if (this.acc > 1000) this.acc = this.tickMs * 2; // a stall (tab in the background): do not replay seconds
    const period = this.tickMs + (this.evioClockRule ? this.serverSync : this.latestSync) * SYNC_ADJUST;
    const packets: Uint8Array[] = [], rays: string[] = [], bullets: number[] = [], numbers: DamageNumber[] = [], hits: number[] = [];
    while (this.acc > period) {
      this.acc -= period;
      packets.push(this.tick(this.acc > period));
    }
    // ev.io's sampleGameInputs: the fire pulse; extendInputSample: pressed and released are the held
    // actions against the previous frame's
    if (this.fireWait > 0 && (this.fireWait -= dt / 1000) <= 0) this.fireWait = 0;
    const held = sample.held.slice();
    if ((held.includes(5) || this.forceFire) && this.fireWait === 0 && !filler) { this.fireWait = this.autoFire; held.push(18); }
    const pressed = held.filter((a) => !this.lastHeld.has(a)), released = [...this.lastHeld].filter((a) => !held.includes(a));
    this.lastHeld = new Set(held);
    this.frames.push({ subtick: this.acc / this.tickMs, held, pressed, released, look: sample.look });
    // ev.io's LocalWeaponHandler.onFrame: the pulse fires if the predicted player can
    if (this.alive && pressed.includes(18)) {
      const p = this.predictor!, code = p.canFire(!!this.mode.noShooting);
      { const f = (this.stats.fires ??= []); f.push([wallClock(), code]); if (f.length > 160) f.shift(); }
      if (code === 0) { this.firedThisTick = true; this.stats.shots++; this.shoot(rays, bullets, numbers, hits); }
      else if (code === 2) this.sounds.push({ name: "emptyClip", volume: 0.5 });
      else if (code === 4) this.fireWait = Number(p.get("switchWeaponCountdown")) / this.ticksPerSec;
      else if (code === 5) this.fireWait = Number(p.get("weaponReloadingCooldownCountdown")) / this.ticksPerSec;
    }
    this.frameSounds();
    // examining: the mouse turns the camera alone (ev.io's spectator camera), the wheel moves it
    if (this.alive && this.cur?.examining) {
      const v = this.view ??= [this.cur.yaw, this.cur.pitch];
      v[0] += sample.look[0]; v[1] = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, v[1] + sample.look[1]));
    } else this.view = null;
    this.leash = this.view ? sample.leash : undefined;
    return { packets, rays, bullets, numbers, sounds: this.placeSounds(), speedLines: this.speedLines(), hits, ...this.usableChange(), ...this.screenChange(), pose: this.alive ? this.pose(t, held, period) : { type: "look", look: sample.look, held: [...new Set([...held, ...sample.pressed])], ...(sample.leash ? { leash: sample.leash } : {}) } }; // a press and release within one frame still counts
  }

  /**
   * ev.io's LocalWeaponHandler.onFrame for a shot that fires: its rays from the eye between the last
   * two predicted ticks, looking where the camera looks now (pitch with this subtick's recoil), and
   * getLocalDamageEvents: each ray tested against the players between the last two server states.
   */
  private shoot(rays: string[], bullets: number[], numbers: DamageNumber[], hits: number[]) {
    const p = this.predictor!, cur = this.cur, prev = this.prev ?? cur;
    if (!cur || !prev || !this.localId) return;
    const c = this.acc / this.tickMs;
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
    const skin = this.localId ? skinSoundsFor(cur.equippedWeaponId, this.profiles[this.localId], this.skinSounds) : null;
    if (skin?.shoot) this.sounds.push({ name: skin.shoot, volume: ws.shootVolume });
    else if (ws.shoot) this.sounds.push({ name: ws.shoot + (ws.primary ? "_me" : ""), volume: ws.shootVolume });
    let pellet = 0;
    const damage: { victim: any; damage: number; mult: number }[] = [], counts = cur.equippedWeaponId !== 7; // (7: the shotgun)
    for (const r of shotRays(weapon, this.localId, this.view1.tick, origin, yaw, pitch, cur.spread, cur.zooming)) {
      rays.push(shotMessage(r));
      this.impactSound(weapon, r.origin, r.direction, pellet++);
      if (counts) this.tally.shots++;
      bullets.push(r.origin.x, r.origin.y, r.origin.z, r.direction.x, r.direction.y, r.direction.z);
      const hit = p.shoot(r.origin, r.direction, c, !!weapon.melee);
      const victim = hit ? this.players[hit.victimSid] : undefined, me = this.players[this.localId];
      // ev.io: no damage to the dead, a teammate or a player still invincible
      if (!hit || !victim || !(victim.health > 0) || (me?.team && me.team === victim.team) || victim.invincibleCountdown > 0) continue;
      const at = hit.point ? ` at ${hit.point.x.toFixed(2)},${hit.point.y.toFixed(2)},${hit.point.z.toFixed(2)}` : "";
      this.predictedHits.set(r.id, { tick: this.localTick, victim: hit.victimSid, note: `subtick ${c.toFixed(2)}, victim health ${victim.health}${hit.headshot ? ", head" : ""}${at}` });
      this.stats.hits.predicted++;
      if (hit.point) hits.push(hit.point.x, hit.point.y, hit.point.z);
      const done = { victim, ...hitDamage(cur.equippedWeaponId, weapon, cur.zooming, hit.headshot, this.dmgMultiplier, { instagib: this.room.gameModeId === "instagib", godMode: !!victim.godMode }, { battleRoyale: this.mode.battleRoyale, useWeaponTiers: this.mode.useWeaponTiers, tier: Number(p.heldSlot("tier")) || 0 }) };
      damage.push(done);
      if (counts) { this.tally.hits++; this.tally.damage += 100 * done.damage; }
      // ev.io: each local hit's sound 200 ms later (critical for a headshot), at volume 3 (so 1)
      this.sounds.push({ name: hit.headshot ? "enemyHitCritical" : "enemyHit", volume: 1, delayMs: 200 });
    }
    // ev.io's _handleMultipleEvents: more than one hit, one number per target, their sum, unmultiplied
    const byVictim = new Map<any, { damage: number; mult: number }>();
    for (const d of damage) { const e = byVictim.get(d.victim); if (e) { e.damage += d.damage; e.mult = 1; } else byVictim.set(d.victim, { damage: d.damage, mult: damage.length > 1 ? 1 : d.mult }); }
    for (const [v, d] of byVictim) if (v.position) numbers.push(damageNumber(v.position.x, v.position.y, v.position.z, Number(v.scale) || 1, d.damage, d.mult, Number(v.armor) || 0));
  }

  /** ev.io's BulletRenderer: a bullet's dieSound (the laser rifle's sizzle) where it meets the map, once it has flown there. */
  private impactSound(weapon: Record<string, unknown>, from: { x: number; y: number; z: number }, dir: { x: number; y: number; z: number }, pellet: number) {
    const speed = Number(weapon.pseudoProjectileSpeed) * this.timeScale;
    if (typeof weapon.dieSound !== "string" || !(speed > 0) || pellet > BULLET_DIE_PELLETS || !this.world) return;
    const at = this.phys?.raycastWorld?.(this.world, from.x, from.y, from.z, dir.x, dir.y, dir.z, 200, 9);
    if (at) this.sounds.push({ name: weapon.dieSound, volume: BULLET_DIE_VOLUME, x: at.x, y: at.y, z: at.z, delayMs: (Math.hypot(at.x - from.x, at.y - from.y, at.z - from.z) / speed) * this.tickMs });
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
      for (const [k, v] of this.lobbyEvents) events[k] = v;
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
      p.server = me ? { player: me, ticksLeft: s.ticksLeft, tick: s.tick, matchState: s.matchState, ship: this.zoneState?.ship, bomb: s.bomb, downed: downedOf(s.players, me) } : null;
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
    for (const cue of cues) { const s = placeSound(cue, c.position[0], c.position[1] + h, c.position[2], -Math.sin(c.yaw), -Math.cos(c.yaw), this.mode.distanceFalloffMultiplier); if (s) out.push(s); }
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
      if (b.owner === localId) continue;
      const wid = Number(players[b.owner]?.equippedWeaponId), w = data[wid], ws = w ? weaponSounds(w) : null;
      if (w) this.impactSound(w, { x: b.origin[0], y: b.origin[1], z: b.origin[2] }, { x: b.direction[0], y: b.direction[1], z: b.direction[2] }, b.index);
      if (b.index !== 0) continue;
      const shoot = skinSoundsFor(wid, this.profiles[b.owner], this.skinSounds)?.shoot ?? ws?.shoot;
      if (ws?.shoot && shoot) this.sounds.push({ name: shoot, volume: ws.shootVolume * THIRD_PARTY_FIRE_VOLUME, x: b.origin[0], y: b.origin[1], z: b.origin[2], falloff: 70 });
    }
    const tick = Number(state.tick) || 0;
    if (tick !== this.soundTick) {
      this.soundTick = tick;
      // a map teleporter used (ev.io's TeleporterRenderer: "tp" at the pad, volume 1, its pitch 0.8-1.25
      // not copied). ev.io also plays the uses it first sees on joining; we skip those
      const used = state.lastTickTeleportersUsed;
      if (used && typeof used === "object") {
        const seen = this.tpUsed;
        this.tpUsed = { ...used };
        if (seen) for (const [k, v] of Object.entries<any>(used)) {
          const pad = this.teleporters[Number(k)];
          if (pad && v !== seen[k]) this.sounds.push({ name: "tp", volume: 1, x: pad.x, y: pad.y, z: pad.z });
        }
      }
      this.tickOneShots(state, tick, localId);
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
      if (String(e?.targetId) === localId && !e.renderNumber) {
        this.sounds.push({ name: "get_hit", volume: 1 });
        // ev.io's _handleGettingHit: the shooter's direction from our yaw (-π … π), and the camera's roll
        const c = this.cur, o = e.originPos;
        if (c && o) {
          let a = -Math.PI / 2 + (Math.PI / 2 - Math.atan2(o.z - c.position[2], o.x - c.position[0]) - c.yaw);
          if (a < -Math.PI) a += 2 * Math.PI;
          if (a > Math.PI) a -= 2 * Math.PI;
          this.shotAngles.push(a);
        }
        this.hurtTick = this.localTick;
      }
      // ev.io: a hit of ours with a melee weapon in hand, twice, 100 ms apart (volume 3, so 1)
      const held = localId ? (this.weapons.dataById as Record<number, Record<string, unknown>>)[Number(players[localId]?.equippedWeaponId)] : undefined;
      if (localId && String(e?.originId) === localId && held?.melee) this.sounds.push({ name: "enemyHitCritical", volume: 1 }, { name: "enemyHitCritical", volume: 1, delayMs: 100 });
    }
    if (this.seenHurt.size > 256) for (const k of this.seenHurt) if (!(k in all)) this.seenHurt.delete(k);
  }

  private readonly healthBefore = new Map<string, number>();
  private lockedBefore = "";
  /**
   * ev.io's sounds of a new state: a resurrection's end (survival 10 s, last team standing 3 s), the
   * zone's horn every zoneInterval (battle royale), the round's start, a zombie's death, a death by a
   * shocking weapon (ev.io's model renderer), our homing lock on a new target.
   */
  private tickOneShots(state: Record<string, any>, tick: number, localId: string | null) {
    const players = state.players ?? {}, room = state.roomParams ?? this.room, tps = Number(room.ticksPerSec) > 0 ? Number(room.ticksPerSec) : 20;
    const resurrection = this.mode.resurrectionTime;
    const data = this.weapons.dataById as Record<number, Record<string, unknown>>;
    for (const [id, q] of Object.entries<any>(players)) {
      if (!q?.position) continue;
      const at = id === localId ? {} : { x: q.position.x, y: q.position.y, z: q.position.z }, health = Number(q.health) || 0, before = this.healthBefore.get(id);
      if (resurrection !== undefined && Number(q.resurrectingTimer) === Math.floor(resurrection * tps - 1) && health > 0) this.sounds.push({ name: "resurrect_finish", volume: 1, x: q.position.x, y: q.position.y, z: q.position.z });
      if (before !== undefined && before > 0 && health <= 0 && Number(q.joinState) === 1) {
        if (q.isZombie) this.sounds.push({ name: "zombie_death", volume: 0.5, ...at });
        if (q.isBoss) this.sounds.push({ name: "explosion", volume: 1, x: q.position.x, y: q.position.y, z: q.position.z });
        if (data[Number(q.lastHitByWeaponId)]?.shockDeath) this.sounds.push({ name: "shock", volume: 1, x: q.position.x, y: q.position.y, z: q.position.z });
      }
      this.healthBefore.set(id, health);
    }
    for (const id of this.healthBefore.keys()) if (!(id in players)) this.healthBefore.delete(id);
    const zone = this.mode.zoneInterval ?? 0, started = Number(state.gameStartedAt);
    if (Number(state.matchState ?? 0) === 0 && zone > 0 && tick > 0 && (tick - started) % (zone * tps) === 0) this.sounds.push({ name: "zoneHorn", volume: 0.2 });
    if (started === tick) this.sounds.push({ name: "br_start", volume: 0.1 });
    // search and destroy (ev.io's BombRenderer): the planted bomb beeps each second, higher near the end, then goes off
    const planted = state.bombHasBeenPlantedAt, fuse = (this.mode.bombDetonationSec ?? 0) * tps;
    if (planted !== null && planted !== undefined && !state.bombHasBeenDefused && fuse > 0 && state.bombPosX !== null) {
      const at = { x: Number(state.bombPosX), y: Number(state.bombPosY), z: Number(state.bombPosZ) }, part = (tick - planted) / fuse;
      if (tick % Math.floor(20 / this.timeScale) === 0 && Number(state.matchState ?? 0) === 0 && part < 1) this.sounds.push({ name: part >= 0.8 ? "beep2" : "beep", volume: 1, ...at, falloff: 200 });
      if (tick === planted + fuse) this.sounds.push({ name: "explosion_big", volume: 1, ...at, falloff: 350 });
    }
    const locked = localId ? String(players[localId]?.lockedTargetId ?? "") : "";
    if (locked !== "" && locked !== this.lockedBefore) this.sounds.push({ name: "lock", volume: 0.8 });
    this.lockedBefore = locked;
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
        if (strength > 0.01 && since < 5) { this.sounds.push({ name: "ear_ring", volume: 0.5 * strength, tag: "ear_ring" }); this.earRing = { volume: 0.5 * strength, at: Date.now() }; }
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
    // ev.io's sliding test, for the slide loop (frameSounds)
    const attr = p.get("attributes") ?? {};
    this.sliding = me.crouching && Math.hypot(Number(vel?.x) || 0, Number(vel?.z) || 0) >= (Number(attr[this.names.maxMoveSpeed]) || 0) * SLIDE_SPEED_THRESHOLD && me.health > 0;
    // lightning (ev.io: a room with lightning, on its strike ticks, at most every 10 s)
    if (this.room.lightning && isLightningStrikeTick(tick, 1) && this.lightningAt + 10_000 < Date.now()) { this.sounds.push({ name: "lightning", volume: 0.2 }); this.lightningAt = Date.now(); }
    const c = this.cur!, data = (this.weapons.dataById as Record<number, Record<string, unknown>>)[c.equippedWeaponId], ws = data ? weaponSounds(data) : null;
    if (c.switchCountdown === c.switchDuration && c.switchDuration > 0 && !ws?.melee) this.sounds.push({ name: "switch_weapon", volume: 1, tag: "switch" });
    else if (c.switchCountdown === 5 && ws?.melee) this.sounds.push({ name: "sword_unsheath", volume: 1, tag: "switch" });
    if (Math.round(this.timeScale * c.ticksSinceLastShot) === 9 && ws?.pump && c.clip > 0) this.sounds.push({ name: "shotgun_reload_short", volume: 0.5 });
    const left = Math.max(0, c.reloadCountdown);
    if (!this.reloading && left === c.lastReloadDuration && left > 0 && c.health > 0) {
      this.reloading = true;
      const skinReload = this.localId ? skinSoundsFor(c.equippedWeaponId, this.profiles[this.localId], this.skinSounds)?.reload : null;
      if (skinReload ?? ws?.reload) this.sounds.push({ name: (skinReload ?? ws?.reload)!, volume: 1, tag: "reload" });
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
  private matchState = 0;
  private usableKey = "";
  private shotAngles: number[] = [];
  /** our last tick hit by someone (ev.io's _lastTakingDmgTick: the camera's roll) */
  private hurtTick = -99999;
  private zoneState: { tick: number; gameStartedAt: number; zoneStartTime: number; zoneStartX: number; zoneStartZ: number; zoneStartRadius: number; zoneEndX: number; zoneEndZ: number; zoneEndRadius: number; ship: [number, number, number] } | null = null;
  private screenSent = { outside: false, zombie: false };
  private zoneHurtTick = -100;
  private fizzleAt = -Infinity;

  /**
   * ev.io's ZoneRenderer test (battle royale): alive and outside the zone circle now (getZoneInfoAtTime,
   * the zone moving for zoneDuration 25 s from zoneStartTime), or within 120 of the ship once it
   * burns (15 s after the start). Outside: "get_hit" every 20 ticks, "fizzle" at most every second.
   */
  private screenChange(): { screen?: { shots?: number[]; outside?: boolean; zombie?: boolean } } {
    const p = this.predictor, z = this.zoneState, mode = this.mode;
    let outside = false;
    if (p && z && (mode.zoneInterval ?? 0) > 0 && this.alive && Number(p.get("health")) > 0) {
      const tps = Number(this.room.ticksPerSec) > 0 ? Number(this.room.ticksPerSec) : 20;
      const k = Math.min(Math.max((z.tick - z.gameStartedAt - z.zoneStartTime) / ((mode.zoneDuration ?? 25) * tps), 0), 1);
      const cx = z.zoneStartX + (z.zoneEndX - z.zoneStartX) * k, cz = z.zoneStartZ + (z.zoneEndZ - z.zoneStartZ) * k, r = z.zoneStartRadius + (z.zoneEndRadius - z.zoneStartRadius) * k;
      const pos = p.get("position");
      const ship = mode.shipDealsDmgAfter !== undefined && mode.shipDealsDmgAfter >= 0 && z.tick >= z.gameStartedAt + mode.shipDealsDmgAfter * tps && Math.hypot(pos.x - z.ship[0], pos.y - z.ship[1], pos.z - z.ship[2]) < 120;
      outside = (pos.x - cx) ** 2 + (pos.z - cz) ** 2 > r * r || ship;
    }
    if (outside) {
      if (this.localTick - this.zoneHurtTick >= 20) { this.zoneHurtTick = this.localTick; this.sounds.push({ name: "get_hit", volume: 1 }); }
      if (this.fizzleAt + 1000 < Date.now()) { this.fizzleAt = Date.now(); this.sounds.push({ name: "fizzle", volume: 1, tag: "fizzle" }); }
    } else if (this.screenSent.outside) this.sounds.push({ name: "", volume: 0, tag: "fizzle", stop: true });
    const zombie = !!p?.get("isZombie") && this.alive;
    const out: { shots?: number[]; outside?: boolean; zombie?: boolean } = {};
    if (this.shotAngles.length) out.shots = this.shotAngles.splice(0);
    if (outside !== this.screenSent.outside) out.outside = this.screenSent.outside = outside;
    if (zombie !== this.screenSent.zombie) out.zombie = this.screenSent.zombie = zombie;
    return Object.keys(out).length ? { screen: out } : {};
  }
  /** the room's params of the latest state */
  private room: Record<string, any> = {};

  /** ev.io's playerCanUseAbility for each ability key, from our prediction; only when it changed */
  private usableChange(): { usable?: number[] } {
    const p = this.predictor;
    if (!p || !this.alive) return {};
    const data = this.weapons.dataById as Record<number, Record<string, unknown>>, get = (k: string) => p.get(k);
    const list = ABILITIES.filter((a) => canUseAbility(get, a, this.mode, data, this.names)).map((a) => a.action);
    const key = list.join(",");
    if (key === this.usableKey) return {};
    this.usableKey = key;
    return { usable: list };
  }
  /** the map's teleporter pads, and the last state's lastTickTeleportersUsed (null: none seen yet) */
  private teleporters: Portal[] = [];
  /** the map's bomb sites (search and destroy) */
  bombSites: { x: number; y: number; z: number }[] = [];
  private tpUsed: Record<string, unknown> | null = null;
  private sliding = false;
  private lightningAt = -Infinity;
  /** ev.io's AudioLoops by tag (slide, rain, resurrections, dance music) */
  private readonly loops = new Map<string, SoundLoop>();
  /** plant / defuse sounds playing, by tag */
  private readonly bombSounds = new Set<string>();
  private windAt = -Infinity;
  /** the takeover's settings from the page (ev.io's PlayerSettings) */
  /** whole: ev.io's client is only a helper: spectating is ours from the start too, not only what follows a match played */
  settings = { disableFairy: false, whole: false };

  /** a loop by tag: kept going while on, faded out (then dropped) when not */
  private runLoop(tag: string, on: boolean, make: () => SoundLoop, at: { x: number; y: number; z: number } | null, now: number) {
    let l = this.loops.get(tag);
    if (on) {
      if (!l) { l = make(); this.loops.set(tag, l); } else l.revive(now);
      this.sounds.push(...l.frame(now, at));
    } else if (l) {
      const r = l.fadeOut(now);
      this.sounds.push(...r.cues);
      if (!r.alive) this.loops.delete(tag);
    }
  }

  /**
   * ev.io's per-frame sounds (AudioPlayer.renderFrame and onTick's loops): the slide, the rain, the
   * gliding wind (its volume by the fall speed), resurrections, the dance music, bomb planting and
   * defusing. (The map's ambient track is ev.io's: it plays on while its game sleeps.)
   */
  /** the ear ring playing (ev.io's _refresEarringSound: 0.125 quieter a second, then stopped) */
  private earRing: { volume: number; at: number } | null = null;
  /** players' user info (their skins' model URLs), and the skins' own sounds (ev.io's all-skins) */
  profiles: Record<string, Record<string, string>> = {};
  skinSounds = new Map<string, SkinSounds>();
  private frameSounds() {
    const now = Date.now(), p = this.predictor, players = this.players ?? {}, me = this.localId ? players[this.localId] : undefined;
    if (this.earRing) {
      const v = this.earRing.volume - (0.001 * (now - this.earRing.at)) / 8;
      if (v <= 0) { this.earRing = null; this.sounds.push({ name: "", volume: 0, tag: "ear_ring", stop: true }); }
      else this.sounds.push({ name: "", volume: v, tag: "ear_ring", update: true });
    }
    const pos = p?.get("position"), mine = pos ? { x: pos.x, y: pos.y, z: pos.z } : null;
    this.runLoop("slide", this.alive && this.sliding, () => new SoundLoop("slide", null, 0, "slide", 1300, mine, 0.45, now), mine, now);
    this.runLoop("rain", !!this.room.rain && !this.settings.disableFairy, () => new SoundLoop("rain", null, 0, "rain", 28200, null, 0.2, now), null, now);
    // gliding: ev.io starts "wind" again every 920 ms and sets the playing one's volume each frame
    const vy = Number(p?.get("velocity")?.y) || 0, gliding = this.alive && vy < -GLIDING_THRESHOLD && !!p?.get("canUseGlideNow");
    if (gliding) {
      const f = Math.min(Math.max(-(vy + GLIDING_THRESHOLD) / (MAX_FALL_SPEED - GLIDING_THRESHOLD), 0), 1);
      if (this.windAt + 920 < now) { this.sounds.push({ name: "wind", volume: 1, tag: "wind" }); this.windAt = now; }
      this.sounds.push({ name: "", volume: 0.5 * f, tag: "wind", update: true });
    }
    const playing = this.matchState !== 1 && this.matchState !== 2;
    let dance: { x: number; y: number; z: number } | null = null, best = 1000;
    for (const [id, q] of Object.entries<any>(players)) {
      const at = q?.position ? { x: q.position.x, y: q.position.y, z: q.position.z } : null;
      if (!at) continue;
      const alive = Number(q.health) > 0;
      this.runLoop("res" + id, playing && Number(q.resurrectingTimer) > 0 && alive, () => new SoundLoop("res" + id, "resurrect_start", 4800, "resurrect_loop", 2800, at, 0.7, now), at, now);
      if (playing && q.isDancing && mine) { const d = Math.hypot(at.x - mine.x, at.y - mine.y, at.z - mine.z); if (d < best) { best = d; dance = at; } }
      for (const [kind, timer] of [["plant_bomb", q.plantingBombTimer], ["defuse_bomb", q.defuseTimer]] as const) {
        const tag = kind + id, on = Number(timer) > 0 && alive && Number(q.joinState) === 1;
        if (on && !this.bombSounds.has(tag)) { this.bombSounds.add(tag); this.sounds.push({ name: kind, volume: 0.8, tag, ...at }); }
        else if (on) this.sounds.push({ name: "", volume: 0.8, tag, update: true, ...at });
        else if (this.bombSounds.delete(tag)) this.sounds.push({ name: "", volume: 0, tag, stop: true });
      }
    }
    for (const tag of this.loops.keys()) if (tag.startsWith("res") && !(tag.slice(3) in players)) { this.sounds.push({ name: "", volume: 0, tag, stop: true }); this.loops.delete(tag); }
    this.runLoop("dance", !!dance, () => new SoundLoop("dance", "dance1", 8400, "dance1", 8400, dance, 0.7, now), dance, now);
  }

  /**
   * ev.io's PersonalEffectsRenderer._refreshSpeedLines for our predicted player: in a running match,
   * alive, faster on the ground than the sprint speed less 0.07 (a slide's boost), or gliding.
   */
  private speedLines(): number {
    const p = this.predictor;
    if (!this.alive || !p || this.matchState !== 0) return 0;
    const vel = p.get("velocity"), attr = p.get("attributes") ?? {}, num = (k: string) => Number(attr[this.names[k]]) || 0;
    if (!(Number(p.get("health")) > 0)) return 0;
    const a = Math.hypot(Number(vel?.x) || 0, Number(vel?.z) || 0), over = num("maxSprintSpeed") - 0.07;
    let t = a > over ? Math.min(2 * (a - over), 0.56) : 0;
    const vy = Number(vel?.y) || 0;
    if (vy < -GLIDING_THRESHOLD && p.get("canUseGlideNow")) t = Math.min(Math.max(t, -(vy + GLIDING_THRESHOLD) / (MAX_FALL_SPEED - GLIDING_THRESHOLD)), 0.56);
    return t;
  }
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
    return { equippedWeaponId: c.equippedWeaponId, clip: c.clip, reloadCountdown: c.reloadCountdown, lastReloadDuration: c.lastReloadDuration, health: c.health, energy,
      planting: Number(p.get("plantingBombTimer")) || 0, defusing: Number(p.get("defuseTimer")) || 0, reviving: Number(p.get("resurrectingTimer")) || 0, revivingId: String(p.get("resurrectingPlayerId") ?? "") };
  }

  private snapshot(): FpPlayer {
    const p = this.predictor!, pos = p.get("position"), num = (k: string) => Number(p.get(k)) || 0;
    const zooming = !!p.get("zooming"), grounded = !!p.get("grounded");
    const weapon = (this.weapons.dataById as Record<number, Record<string, unknown>>)[num("equippedWeaponId")] ?? {};
    const spread = weaponSpread(this.timeScale, weapon, { zooming, grounded, ticksSinceLastMove: num("ticksSinceLastMove"), ticksSinceLastShot: num("ticksSinceLastShot") }, Number(p.heldSlot("tier")) || 0);
    const vel = p.get("velocity"), vy = Number(vel?.y) || 0, dancing = !!p.get("isDancing"), examining = !!p.get("isExamining");
    return {
      spread, examining, dancing,
      // ev.io's isUsing3rdPersonCam (its setting: the server's copy on our player) and isGliding
      thirdPerson: this.mode.allow3rdPersonCam === true && (dancing || examining || !!(this.localId && this.players[this.localId]?.isUsing3rdPersonCam)),
      gliding: vy < -GLIDING_THRESHOLD && !!p.get("canUseGlideNow"),
      velocity: [Number(vel?.x) || 0, vy, Number(vel?.z) || 0], scale: num("scale") || 1, maxMoveSpeed: Number(p.get("attributes")?.[this.names.maxMoveSpeed]) || 0,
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
    // ev.io's onFrame: the tick's yaw and pitch plus the frames' look since it, and the recoil's kick
    // (pitchOffset) over the tick by the frame's subtick; clamped to MAX_VIEW_PITCH (pi / 2)
    let yaw = cur.yaw, pitch = (this.acc / this.tickMs) * (Number(this.predictor?.get("pitchOffset")) || 0) + cur.pitch;
    if (!cur.examining) for (const f of this.frames) { yaw += f.look[0]; pitch += f.look[1]; }
    pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch));
    return { type: "pose", tick: this.localTick, at: t - this.acc, period, prev: this.prev ?? cur, cur, yaw, pitch, held, shots: this.stats.shots, run: this.run, ...this.previews(yaw, pitch), hurtTick: this.hurtTick, flinch: this.flinch(cur.equippedWeaponId), ...(this.view ? { view: [this.view[0], this.view[1]] as [number, number] } : {}), ...(this.leash ? { leash: this.leash } : {}) };
  }

  private armed: number[] = [];
  private view: [number, number] | null = null;
  private leash: number[] | undefined;
  private flinch(weaponId: number): number {
    const m = Number((this.weapons.dataById as Record<number, Record<string, unknown>>)[weaponId]?.getHitFlinchMultiplier);
    return weaponId && m && !Number.isNaN(m) ? m : 1;
  }
  /**
   * While an ability is armed: ev.io's teleport landing (the world's getTeleportTargetPosition from
   * our place towards the aim, teleportRange far, 1 m up) and a throwable's path (from 2 m ahead of
   * the eye at its speed along the aim, 25 steps falling by its gravity, stopped by the world; drawn
   * 0.5 m to the right). The path is traced with rays where ev.io moves a 0.1 m ball.
   */
  private previews(yaw: number, pitch: number): { tp?: [number, number, number]; arc?: number[] } {
    const phys = this.phys, world = this.world as any, p = this.predictor, cur = this.cur;
    if (!this.armed.length || !phys?.aimDirection || !world || !p || !cur || !(Number(p.get("health")) > 0)) return {};
    const prev = this.prev ?? cur, c = this.acc / this.tickMs;
    const at = (i: number) => prev.position[i] + (cur.position[i] - prev.position[i]) * c;
    const aim = phys.aimDirection(yaw, pitch), V = phys._THREE.Vector3;
    const out: { tp?: [number, number, number]; arc?: number[] } = {};
    if (this.armed.includes(0) && typeof world.Qi9m618 === "function") {
      const range = Number(p.get("attributes")?.[this.names.teleportRange]) || 0;
      const r = world.Qi9m618(new V(at(0), at(1), at(2)), new V(aim.x * range, aim.y * range, aim.z * range), new V());
      if (r) out.tp = [r.x, r.y + 1, r.z];
    }
    const ability = ABILITIES.find((a) => a.grenade && this.armed.includes(a.id));
    const w = ability?.weaponId !== undefined ? (this.weapons.dataById as Record<number, Record<string, unknown>>)[ability.weaponId] : undefined;
    if (ability && w && phys.raycastWorld) {
      const h = (cur.crouching ? CAMERA_HEIGHT_DUCKED : CAMERA_HEIGHT) * (Number(p.get("scale")) || 1);
      const v = { x: aim.x * 1.5, y: aim.y * 1.5, z: aim.z * 1.5 };
      const pos = { x: at(0) + aim.x * 2, y: at(1) + h + aim.y * 2, z: at(2) + aim.z * 2 };
      const n = Math.hypot(v.z, v.x) || 1, side = { x: (-v.z / n) * 0.5, z: (v.x / n) * 0.5 };
      const fall = (Number(w.gravity) || 0) * (Number(this.room.gravity) || 0.07) / 0.07;
      const pts: number[] = [];
      for (let k = 0; k < 25; k++) {
        const len = Math.hypot(v.x, v.y, v.z);
        if (len > 0 && phys.raycastWorld(world, pos.x, pos.y, pos.z, v.x, v.y, v.z, len, 9)) break;
        pos.x += v.x; pos.y += v.y; pos.z += v.z;
        if (k > 1) pts.push(pos.x + side.x, pos.y, pos.z + side.z);
        v.y -= fall;
      }
      if (pts.length >= 9) out.arc = pts;
    }
    return out;
  }

  private copyStats() {
    const s = this.predictor!.stats;
    Object.assign(this.stats, { checked: s.checked, corrections: s.corrections, noMatch: s.noMatch, maxError: +s.maxError.toFixed(4), lastDiff: s.lastDiff, held: s.held, heldWhy: s.heldWhy });
  }
}

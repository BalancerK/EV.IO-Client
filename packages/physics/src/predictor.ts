// Local player prediction and reconciliation (research-notes docs/NETCODE.md).
//
// Movement runs ev.io's own movement code, the UI Enhancer sim's physics_extracted.js, handed in at
// runtime (`Physics`); nothing of it is in this repository. The steps around it mirror the sim's
// per-tick player update (sim/game_server.js _integrateWithExtractedPhysics), so the client predicts
// what the sim computes:
//   the tick's frames merged (held, pressed: union) -> counters -> zoom -> look folded into
//   yaw/pitch -> recoil curve -> weapon switch -> ONE movement step -> the shot decided in a frame
//   of the tick (applied here, as ev.io's LocalWeaponHandler.tick) -> reloading -> recoil arm.
// The weapon rules are ev.io's own (weapon-rules.ts): physics_extracted.js has movement and the
// recoil curve only.
//
// Reconciliation as ev.io's client (handleStateDivergence): each state echoes one of our ticks; the
// prediction for that tick is compared with the server's on the 14 reconciler fields at 1e-4. On a
// divergence the player becomes the server's (wholesale) and the ticks after it are replayed.
//
// The prediction state is a physics player (obfuscated names, as the movement code wants). Decoded
// players (readable names) convert through the name table (names/<build>.json).

import { ABILITIES, canUseAbility, energyCost } from "./abilities.ts";
import { portalAt, stepPortals, type Portal } from "./portals.ts";
import { applyShot, armRecoil, canFire, handleReloading, switchWeapons, syncWeapons, tickWeaponCounters, type WeaponTable } from "./weapon-rules.ts";

/** The parts of the sim's physics_extracted.js module used here. */
export interface Physics {
  _THREE: { Vector3: new (x?: number, y?: number, z?: number) => Vec3 };
  createPlayerState(id: unknown, position: XYZ, yaw: number): Ps;
  makeRawFrames(frames: { held: Set<number>; pressed: Set<number> }[]): unknown;
  makeGameSettings(): Record<string, unknown>;
  /** ev.io's game mode table, when the loader could reach it (world/src/modes.ts) */
  modes?: Record<string, import("../../world/src/modes.ts").ModeRules>;
  classifyGeometry(v: Float32Array, i: Uint32Array, g: Uint32Array): unknown;
  buildPhysicsWorld(geom: unknown, resolution: number): unknown;
  tickMovement(settings: unknown, ps: Ps, frames: unknown, world: unknown, gs: unknown, cfg: unknown, weapons: unknown): void;
  tickRecoilPitch(ps: Ps, gs: unknown): void;
  /** the shot tests ev.io's client runs (the sim runs the same ones) */
  hitscanPlayers?(world: unknown, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, shooter: unknown): RayHit | null;
  aimDirection?(yaw: number, pitch: number): XYZ;
  raycastWorld?(world: unknown, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDist: number, mask?: number): XYZ | null;
  /** the movement code's ability rules, when the loader could reach them (ability-rules.ts) */
  abilities?: import("./ability-rules.ts").AbilityModule;
  meleeHit?(world: unknown, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, shooter: unknown): RayHit | null;
}
export interface RayHit { victimSid: string; headshot: boolean; point: XYZ | null }
interface XYZ { x: number; y: number; z: number }
interface Vec3 extends XYZ { clone(): Vec3 }
type Ps = Record<string, any>;

/** One input frame as sent (docs PROTOCOL.md "Input packet"). */
export interface InputFrame { subtick: number; held: number[]; pressed: number[]; released: number[]; look: [number, number] }

/** The fields ev.io's reconciler compares (verifyPlayerStatePrediction), tolerance 1e-4. */
export const COMPARED = ["equippedWeaponId", "position", "grounded", "yaw", "pitch", "pitchOffset", "crouching", "sprinting",
  "zooming", "airJumps", "isDancing", "isExamining", "justUsedActiveAbility", "justTeleported"] as const;
const TOLERANCE = 1e-4;
/** shown with a position correction */
const motion = (p: Record<string, any>) => { const f = (n: unknown) => (Number(n) || 0).toFixed(3); return `yaw ${f(p.yaw)}, at ${f(p.position?.x)} ${f(p.position?.y)} ${f(p.position?.z)}, velocity ${f(p.velocity?.x)} ${f(p.velocity?.y)} ${f(p.velocity?.z)}`; };
/** ev.io's GameConstants.MANA_REG_RATE: stamina back per tick while not sprinting */
const MANA_REG_RATE = 0.0045;
// RING: ticks kept to correct against, as many as ev.io (its tickHistory): at 20, answers over a second old could not
const RING = 100, SHIP_GLIDE_RANGE = 120;
// ev.io's GameConstants for planting, defusing and reviving (metres; ticks at time scale 1), and its input actions
export const PLANT_TICKS = 80, DEFUSE_TICKS = 200, BOMB_PLANT_DISTANCE = 16, BOMB_DEFUSE_DISTANCE = 3, RESURRECTION_RANGE = 3;
const BOMB_PLANT_LEASH = 18, BOMB_DEFUSE_LEASH = 5, RESURRECTION_LEASH = 5, WPN_BOMB = 635, WPN_SWORD = 262, WPN_LASER = 9;
const FIRE = 5, DEFUSE = 40, REVIVE = 37, MOVE_ACTIONS = [0, 1, 2, 3], JUMP = 4, TELEPORT = 9;
export const distance = (a: XYZ, b: XYZ) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
/** The nearest of the places within range, −1 none. */
export function nearest(list: XYZ[], from: XYZ, range: number): number {
  let best = -1;
  list.forEach((p, i) => { const d = distance(p, from); if (d < range) { range = d; best = i; } });
  return best;
}

const VECTORS = new Set(["position", "velocity", "lastWallJumpAngle", "lastHitOrigin", "lastHitVec", "lastHitMyPosition", "lastHitPosition"]);
const NESTED = new Set(["attributes", "lastDamageActor"]);

/**
 * The server's view a tick was predicted under (ev.io's serverView1): its local player and the round.
 * ticksLeft: fullGameState.ticksLeftInRound; tick: that state's tick; matchState 1 and 2: between rounds.
 */
export interface ServerContext { player: Record<string, any>; ticksLeft: number; tick: number; matchState: number; /** battle royale: the ship's middle */ ship?: [number, number, number];
  /** search and destroy: planted, and where the bomb lies */ bomb?: { planted: boolean; at: XYZ | null };
  /** dead players of our team, to revive */ downed?: { id: string; at: XYZ }[] }
interface Entry { tick: number; serverTick: number; frames: InputFrame[]; fired: boolean; after: Record<string, unknown>; server: ServerContext | null }

/** ev.io's applyServerPlayerState: the fields the server owns, copied into the predicted player every tick. */
export const SERVER_OWNED = ["joinState", "abilityBuild", "attributes", "primaryWeaponId", "currentPrimaryWeaponId", "ticksSinceLastDeath",
  "items", "scale", "collisionScale", "mana", "mana2", "mana3", "mana4", "mana5", "mana6", "mana7", "mana8", "health", "armor",
  "deadCounter", "lastDamageActor", "ticksSinceLastDamage", "lastHitOrigin", "lastHitByWeaponId", "lastHitVec", "lastHitMyPosition",
  "lastHitPosition", "invincibleCountdown", "joinCounter", "dmagedByPerc", "lastTickBuildChange", "ticksSinceLastFlash",
  "lastFlashStrength", "godMode", "displayName", "name", "playerScore", "uid", "team", "roles", "clanInsignia", "clanDeployed",
  "isBot", "botStrength", "isBoss", "isZombie", "fractalUid", "elo", "bonusNFTMultiplier"] as const;

/** maxError: the largest distance between our position and the server's for the same tick */
export interface PredictorStats { ticks: number; checked: number; corrections: number; noMatch: number; replayed: number; lastDiff: string; maxError: number; /** ticks not simulated (round not running), and why the last one */ held: number; heldWhy: string }

export class Predictor {
  /** The predicted local player (physics names). */
  ps: Ps | null = null;
  readonly stats: PredictorStats = { ticks: 0, checked: 0, corrections: 0, noMatch: 0, replayed: 0, lastDiff: "", maxError: 0, held: 0, heldWhy: "" };
  private readonly ring: Entry[] = [];
  private readonly toQ: Record<string, string>;
  /** ev.io's roomParams as the movement code reads them: setRoom */
  private readonly settings: Record<string, unknown>;
  private readonly defaults: Record<string, unknown>;
  /** the mode's rules (sprint cost, jumps while waiting, the teleport's cost); undefined: a plain deathmatch */
  private mode: import("../../world/src/modes.ts").ModeRules | undefined = undefined;
  /** the map's teleporters (portals.ts) */
  portals: Portal[] = [];
  /** the map's bomb sites (search and destroy) */
  bombSites: XYZ[] = [];
  private readonly phys: Physics;
  private readonly world: unknown;
  private weapons: { dataById: Record<number, unknown> };
  /** other players' capsules (physics players), as of the latest server state */
  private peers: Record<string, Ps> = {};
  /** and as of the state before (a shot is tested between the two, as ev.io's collider pool does) */
  private prevPeers: Record<string, Ps> = {};
  /** reused per tick (the sim pools these too) */
  private readonly held = new Set<number>();
  private readonly pressed = new Set<number>();

  /**
   * On ev.io's own servers, whose tick differs from the movement code as the UI Enhancer's server runs it (and as
   * we load it) in two places:
   * - stamina is refilled before the movement decides on sprinting, not after: a sprint waiting for its 0.15
   *   starts a tick earlier;
   * - the slide's speed boost asks whether the player stood on the ground two ticks before, not one: a slide
   *   started the moment of landing gets none (six recorded sessions: 292 boosts, all after two ticks on the
   *   ground or more; 127 slides one tick after landing, none boosted).
   */
  official = false;
  /** the room's time scale (roomParams.timeScale): weapon timings are in ticks at scale 1 */
  timeScale = 1;

  /** A newer weapon list (the movement code reads weapons' speed, jump and zoom data). */
  setWeapons(weapons: { dataById: Record<number, unknown> }) { this.weapons = weapons; }

  constructor(phys: Physics, world: unknown, weapons: { dataById: Record<number, unknown> }, names: Record<string, string>) {
    this.phys = phys; this.world = world; this.weapons = weapons; this.toQ = names;
    this.settings = phys.makeGameSettings(); this.defaults = { ...this.settings };
  }

  /** The room's own movement settings and its mode's rules (ev.io: roomParams and gameModes[gameModeId]). */
  setRoom(room: { gravity?: unknown; timeScale?: unknown; dmgMultiplier?: unknown; ticksPerSec?: unknown }, mode?: import("../../world/src/modes.ts").ModeRules): void {
    // a setting the server leaves out is at ev.io's default (its state packets only carry what differs)
    const set = (k: string, v: unknown, min: number) => { this.settings[k] = typeof v === "number" && Number.isFinite(v) && v >= min ? v : this.defaults[k]; };
    set("Qn0kxxb", room.gravity, 0); set("Qq5sl76", room.timeScale, 1e-3); set("Qbb5ka8", room.dmgMultiplier, 0); set("Qdh8um3", room.ticksPerSec, 1);
    this.timeScale = typeof room.timeScale === "number" && room.timeScale > 0 ? room.timeScale : 1;
    this.mode = mode;
  }

  /** The physics player for a decoded player: the movement code's defaults, then every decoded field. */
  fromDecoded(p: Record<string, any>): Ps {
    const V = this.phys._THREE.Vector3;
    const ps = this.phys.createPlayerState(p.id, p.position ?? { x: 0, y: 0, z: 0 }, p.yaw ?? 0);
    for (const [k, v] of Object.entries(p)) this.assign(ps, k, v, V);
    return ps;
  }

  /**
   * The local player as the server has it. The portal it stands in follows from where it is: a server that
   * does not send lastCollidingTP (our sim) would otherwise have us step into the exit's portal again.
   */
  private fromServer(p: Record<string, any>): Ps {
    const ps = this.fromDecoded(p);
    if (this.portals.length && p.position) ps[this.toQ.lastCollidingTP] = portalAt(p.position, this.portals);
    return ps;
  }

  /** One decoded field into a physics player (vectors and nested objects copied). */
  private assign(ps: Ps, k: string, v: any, V: new (x: number, y: number, z: number) => unknown): void {
    const q = this.toQ[k];
    if (!q || v === undefined) return;
    if (VECTORS.has(k) && v && typeof v === "object") ps[q] = new V(v.x, v.y, v.z);
    else if (NESTED.has(k) && v && typeof v === "object") ps[q] = this.translate(v, ps[q]);
    else if (k === "weapons" && v && typeof v === "object") {
      const w: Record<string, unknown> = {};
      for (const [id, slot] of Object.entries(v as Record<string, any>)) w[id] = this.translate(slot, {});
      ps[q] = w;
    } else if (Array.isArray(v)) ps[q] = v.slice();
    else if (v && typeof v === "object") ps[q] = { ...v };
    else ps[q] = v;
  }

  private translate(o: Record<string, unknown>, into: Record<string, unknown> | undefined): Record<string, unknown> {
    const out: Record<string, unknown> = { ...(into ?? {}) };
    for (const [k, v] of Object.entries(o)) { const q = this.toQ[k]; if (q) out[q] = v; }
    return out;
  }

  /**
   * The other players, from the latest server state: their capsules collide with ours. (ev.io's client
   * registers its peers each tick too; the sim uses its own current positions, so a collision with a
   * moving player can still differ, as in ev.io.)
   */
  setPeers(players: Record<string, Record<string, any>>, localId: string): void {
    const peers: Record<string, Ps> = {};
    for (const [id, p] of Object.entries(players)) if (id !== localId && p?.position && p.joinState === 1) peers[id] = this.fromDecoded(p);
    this.prevPeers = this.peers;
    this.peers = peers;
  }

  /**
   * A shot's ray against the players (ev.io's getLocalDamageEvents: the collider pool loaded at
   * lerp(state before, latest state)): the player hit, if any (a closer wall stops the ray).
   */
  shoot(origin: XYZ, dir: XYZ, lerp: number, melee: boolean): RayHit | null {
    const ps = this.ps;
    if (!ps || !this.phys.hitscanPlayers) return null;
    const me = ps.Q7q6byi;
    const a = { Qa7phk3: { ...this.prevPeers, [me]: ps }, Qbu40n9: 1 }, b = { Qa7phk3: { ...this.peers, [me]: ps }, Qbu40n9: 1 };
    (this.world as { Qcw4fab(s: unknown[], t: number, id: unknown): void }).Qcw4fab([a, b], lerp, me);
    const test = melee ? this.phys.meleeHit : this.phys.hitscanPlayers;
    return test?.call(this.phys, this.world, origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, me) ?? null;
  }

  /** Start (or restart) predicting from a server state of the player. */
  /** The latest server view (step 3.7b): its owned fields go into each tick predicted from now on. */
  server: ServerContext | null = null;

  /** ev.io's applyServerPlayerState then its round gate: false when the player does not tick (ev.io's
   *  onTick returns before PlayerState.tick between rounds, and skips it while the round's time is out). */
  private applyServer(ps: Ps, c: ServerContext | null, serverTick: number): boolean {
    if (!c) return true;
    const V = this.phys._THREE.Vector3;
    // Our own difference from ev.io: the sprint's stamina (mana) of a living player is predicted, not taken. The
    // server's is as old as the connection is slow, and a sprint starts only above 0.15: slide jumping, which
    // lives near that limit, started its sprints on other ticks than the server. reconcile() keeps it right.
    const alive = Number(c.player.health) > 0 && !(Number(c.player.deadCounter) > 0) && Number.isFinite(ps[this.toQ.mana]);
    for (const k of SERVER_OWNED) if (k !== "mana" || !alive) this.assign(ps, k, c.player[k], V);
    if (c.matchState === 1 || c.matchState === 2) { this.stats.held++; this.stats.heldWhy = `matchState ${c.matchState}`; return false; }
    syncWeapons(ps, c.player, serverTick - c.tick, (slot) => this.translate(slot, {}));
    // held only when the round's time is known to be out (an unknown tick does not stop the player)
    const run = !(c.ticksLeft - (serverTick - c.tick) <= 0);
    if (!run) { this.stats.held++; this.stats.heldWhy = `ticksLeft ${c.ticksLeft} - (serverTick ${serverTick} - state tick ${c.tick})`; }
    return run;
  }

  reset(player: Record<string, any>): void {
    this.ps = this.fromServer(player);
    this.standOn(this.ps);
    this.ring.length = 0;
  }

  /**
   * Predict one client tick from its frames. serverTick: the server tick that will simulate it
   * (the game state's tick, which movement uses for the slide boost cooldown).
   */
  step(tick: number, frames: InputFrame[], serverTick: number, fired = false): void {
    if (!this.ps) return;
    const server = this.server;
    if (this.applyServer(this.ps, server, serverTick)) this.simulate(this.ps, frames, serverTick, fired, server);
    this.stats.ticks++;
    this.ring.push({ tick, serverTick, frames, fired, after: this.snapshot(this.ps), server });
    if (this.ring.length > RING) this.ring.shift();
  }

  /**
   * A server state answering our tick `echo`: compare, and correct on a divergence.
   * Returns the first diverging field (or "" when the prediction matched, or nothing was checked).
   */
  reconcile(echo: number, server: Record<string, any>): string {
    if (!this.ps || echo < 0) return "";
    const i = this.ring.findIndex((e) => e.tick === echo);
    if (i < 0) { this.stats.noMatch++; return ""; }
    this.stats.checked++;
    const mine = this.ring[i].after.position as XYZ | undefined, theirs = server.position as XYZ | undefined;
    if (mine && theirs) this.stats.maxError = Math.max(this.stats.maxError, Math.hypot(mine.x - theirs.x, mine.y - theirs.y, mine.z - theirs.z));
    const diff = this.compare(this.ring[i].after, server);
    if (!diff) {
      // stamina changed by the server (a pickup, a tick it ran alone): only the difference is taken over
      const off = Number(server.mana) - Number(this.ring[i].after.mana), mana = this.toQ.mana;
      if (Math.abs(off) > 1e-6) {
        for (let j = i; j < this.ring.length; j++) this.ring[j].after.mana = Math.min(1, Number(this.ring[j].after.mana) + off);
        this.ps[mana] = Math.min(1, this.ps[mana] + off);
      }
      return "";
    }
    this.stats.corrections++;
    this.stats.lastDiff = diff.startsWith("pitchOffset")
      ? `${diff} (shot counter ${this.ring[i].after.ticksSinceLastShot} vs ${server.ticksSinceLastShot}, recoil max ${this.ring[i].after.camKnockbackMax} vs ${server.camKnockbackMax})`
      : diff.startsWith("sprinting") ? `${diff} (stamina ${this.ring[i].after.mana} vs ${server.mana}, before ${this.ring[i - 1]?.after.mana} ${this.ring[i - 1]?.after.sprinting} ${this.ring[i - 1]?.after.crouching}, crouching ${this.ring[i].after.crouching}, grounded ${this.ring[i].after.grounded}, weapon ${server.equippedWeaponId}, keys ${this.ring.slice(Math.max(0, i - 1), i + 2).map((e) => e.frames.map((f) => f.held.join(".")).join(",")).join(" | ")})`
      : diff.startsWith("position") && diff.length < 90 ? `${diff} (${motion(this.ring[i].after)} vs ${motion(server)})` : diff;
    // ev.io: take the server's player wholesale, then replay the inputs after the echoed tick
    this.ps = this.fromServer(server);
    this.standOn(this.ps);
    this.ps.groundedBefore = this.ring[i - 1]?.after.grounded;
    this.ring[i].after = this.snapshot(this.ps);
    for (let j = i + 1; j < this.ring.length; j++) {
      const e = this.ring[j];
      if (this.applyServer(this.ps, e.server, e.serverTick)) this.simulate(this.ps, e.frames, e.serverTick, e.fired, e.server);
      e.after = this.snapshot(this.ps);
      this.stats.replayed++;
    }
    return diff;
  }

  /**
   * The slope a player stands on is not in their state: the collision world's capsule keeps it from their last step,
   * and the next step down a hill follows it. Set back to an older tick, the capsule still had our newest place's: the
   * replay went down where the server had us fall for a tick, one correction after the other. So: the slope at that place.
   */
  private slope: { x: number; y: number; z: number } | null = null;
  private standOn(ps: Ps) {
    const at = ps[this.toQ.position] as XYZ | undefined;
    const g = at && ps[this.toQ.grounded] ? this.phys.raycastWorld?.(this.world, at.x, at.y + 1, at.z, 0, -1, 0, 2) as { nx?: number; ny?: number; nz?: number } | null | undefined : null;
    this.slope = g && Number(g.ny) > 0 ? { x: Number(g.nx) || 0, y: Number(g.ny), z: Number(g.nz) || 0 } : null;
  }

  /** A field of the held weapon's slot (readable name), e.g. its battle-royale tier. */
  heldSlot(field: string): unknown {
    const ps = this.ps;
    if (!ps) return undefined;
    const slots = ps[this.toQ.weapons];
    return slots?.[ps[this.toQ.equippedWeaponId]]?.[this.toQ[field]];
  }

  /** The predicted value of a decoded-player field (readable name). */
  get(field: string): any {
    const v = this.ps?.[this.toQ[field]];
    return v && typeof v === "object" && "x" in v ? { x: v.x, y: v.y, z: v.z } : v;
  }

  private snapshot(ps: Ps): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const k of COMPARED) {
      const v = ps[this.toQ[k]];
      out[k] = v && typeof v === "object" ? { x: v.x, y: v.y, z: v.z } : v;
    }
    // not compared: shown with a pitchOffset correction (the recoil's state)
    out.ticksSinceLastShot = ps[this.toQ.ticksSinceLastShot];
    out.camKnockbackMax = ps[this.toQ.camKnockbackMax];
    out.mana = ps[this.toQ.mana]; // the sprint's stamina
    const v = ps[this.toQ.velocity]; if (v) out.velocity = { x: v.x, y: v.y, z: v.z };
    return out;
  }

  private compare(mine: Record<string, any>, server: Record<string, any>): string {
    for (const k of COMPARED) {
      const a = mine[k], b = server[k];
      if (k === "position") {
        if (!b) continue;
        for (const c of ["x", "y", "z"] as const) if (!(Math.abs(a[c] - b[c]) <= TOLERANCE)) return `position.${c} ${a[c]} vs ${b[c]}`;
      } else if (typeof a === "number" || typeof b === "number") {
        if (!(Math.abs((a ?? 0) - (b ?? 0)) <= TOLERANCE)) return `${k} ${a} vs ${b}`;
      } else if (!!a !== !!b) return `${k} ${a} vs ${b}`;
    }
    return "";
  }

  /**
   * ev.io's PlayerState.tick, before the look and the movement: planting the bomb (fire held with it in
   * hand near a site), defusing it (team 1), reviving a teammate. True while one of them goes on, which
   * holds the player still. The server ends a defusing and a revival; a planting we end too (the bomb
   * leaves our hands).
   */
  private channel(ps: Ps, held: Set<number>, weapon: { zoom?: unknown; isBomb?: unknown } | undefined, server: ServerContext | null): boolean {
    const N = this.toQ, at = ps[N.position] as XYZ, num = (k: string) => Number(ps[N[k]]) || 0;
    const before = [num("plantingBombTimer"), num("defuseTimer"), num("resurrectingTimer")];
    const bomb = server?.bomb;
    if (weapon?.isBomb && held.has(FIRE) && bomb && !bomb.planted && this.bombSites.length) {
      const site = this.bombSites[ps[N.plantingBombSiteId] ?? -1];
      if (site && distance(site, at) <= BOMB_PLANT_LEASH) ps[N.plantingBombTimer] = before[0] + 1;
      else { const i = nearest(this.bombSites, at, BOMB_PLANT_DISTANCE); if (i >= 0) { ps[N.plantingBombSiteId] = i; ps[N.plantingBombTimer] = 1; } }
      if (ps[N.plantingBombTimer] >= PLANT_TICKS * this.timeScale) {
        delete ps[N.weapons]?.[WPN_BOMB];
        ps[N.equippedWeaponId] = WPN_SWORD; ps[N.plantingBombSiteId] = -1; ps[N.plantingBombTimer] = 0;
      }
    } else { ps[N.plantingBombSiteId] = -1; ps[N.plantingBombTimer] = 0; }
    if (ps[N.team] === 1 && bomb?.planted && bomb.at && held.has(DEFUSE)) {
      const d = distance(bomb.at, at);
      ps[N.defuseTimer] = before[1] > 0 && d <= BOMB_DEFUSE_LEASH ? before[1] + 1 : d <= BOMB_DEFUSE_DISTANCE ? 1 : 0;
    } else ps[N.defuseTimer] = 0;
    if ((this.mode?.resurrectionTime ?? 0) > 0 && held.has(REVIVE)) {
      const list = server?.downed ?? [], target = list.find((q) => q.id === String(ps[N.resurrectingPlayerId]));
      if (target && distance(target.at, at) <= RESURRECTION_LEASH) ps[N.resurrectingTimer] = before[2] + 1;
      else { const i = nearest(list.map((q) => q.at), at, RESURRECTION_RANGE); if (i >= 0) { ps[N.resurrectingPlayerId] = list[i].id; ps[N.resurrectingTimer] = before[2] + 1; } }
    } else { ps[N.resurrectingPlayerId] = -1; ps[N.resurrectingTimer] = 0; }
    return num("plantingBombTimer") > before[0] || num("defuseTimer") > before[1] || num("resurrectingTimer") > before[2];
  }

  /** One tick of the sim's player update, on `ps`. */
  private simulate(ps: Ps, frames: InputFrame[], serverTick: number, fired: boolean, server: ServerContext | null): void {
    const held = this.held, pressed = this.pressed;
    held.clear(); pressed.clear();
    for (const f of frames) { for (const k of f.held) held.add(k); for (const k of f.pressed) pressed.add(k); }
    const weapons = this.weapons as WeaponTable;
    // ev.io refills these every tick (by the mode's name)
    const N = this.toQ, endless = () => ({ [N.ammo]: 9999, [N.clip]: 99, [N.tier]: 0 });
    if (this.mode?.name === "Instagib") { ps[N.weapons] = { [WPN_LASER]: endless() }; ps[N.equippedWeaponId] = WPN_LASER; }
    else if (this.mode?.name === "Mayhem" && ps[N.weapons]) ps[N.weapons][6] = endless();
    tickWeaponCounters(ps); // switch and reload countdowns (ev.io: first in the tick, before zoom)
    // zoom (ev.io's PlayerState.tick; sim preTickFire), before movement, which slows a zooming player:
    // alive, aim held, a weapon that zooms, not reloading. ticksSinceSwitchedZoom steps, then restarts
    // on a change; zooming ends dancing and examining.
    const wasZoom = ps.Qgk2mcg;
    const weapon = (this.weapons.dataById as Record<number, { zoom?: unknown; isBomb?: unknown }>)[ps.Qslw9vf];
    ps.Qgk2mcg = !!(ps.Qq7zdfv > 0 && held.has(6) && Number.isFinite(weapon?.zoom) && !(ps.Qv7w1q0 >= 1));
    if (Number.isFinite(ps.Qcqj5jb)) ps.Qcqj5jb = Math.min(9999, ps.Qcqj5jb + 1);
    if (wasZoom !== ps.Qgk2mcg) ps.Qcqj5jb = 0;
    if (ps.Qgk2mcg) { ps.Qcdx4mh = false; ps.Qkno30b = false; }
    // counters the full client tick advances before movement (sim: Qezbnmf, then the six it owns)
    if (Number.isFinite(ps.Qezbnmf)) ps.Qezbnmf++;
    if (Number.isFinite(ps.Qalaptp)) ps.Qalaptp--; // invincibleCountdown
    if (Number.isFinite(ps.Q5vx943)) ps.Q5vx943--; // joinCounter
    if (Number.isFinite(ps.Qwx5aeh)) ps.Qwx5aeh++; // ticksSinceLastBurst
    if (Number.isFinite(ps.Qezdgca)) ps.Qezdgca++; // ticksSinceLastMove
    if (Number.isFinite(ps.Qd2e7ku)) ps.Qd2e7ku++; // ticksSinceBounceGround
    if (Number.isFinite(ps.Qett9p1)) ps.Qett9p1++; // ticksSinceRespawn
    // look: summed per frame, pitch clamped to +-pi/2 per frame (sim foldInputFrameIntoSim)
    // ev.io: the look turns only the camera while examining
    if (!ps.Qkno30b) for (const f of frames) {
      ps.Qqg4go0 += f.look[0] || 0;
      ps.Qcrzrpr = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, ps.Qcrzrpr + (f.look[1] || 0)));
    }
    // ev.io's PlayerState.tick acts only for a player alive and not held: deadCounter > 0 (dead, or the
    // server's freeze before and between rounds, step 3.7b) or no health stops everything below
    if (ps.Qpjho15 > 0 || ps.Qq7zdfv <= 0) return;
    const busy = this.channel(ps, held, weapon, server);
    // matchState 4: the wait before a battle royale (no jump or sprint, by the mode's rule)
    const gs = { Qbu40n9: server?.matchState ?? 1, Qwhlcfo: serverTick, Qsvkg5s: this.settings };
    // every player's capsule into the collision world (sim: _syncPhysWorldCapsules)
    const all = { ...this.peers, [ps.Q7q6byi]: ps };
    // (with the round's state: in 4, battle royale's countdown, the ship's doors are solid)
    const sync = { Qa7phk3: all, Qbu40n9: server?.matchState === 4 ? 4 : 1 };
    (this.world as { Qcw4fab(s: unknown[], t: number, id: unknown): void }).Qcw4fab([sync, sync], 0, ps.Q7q6byi);
    if (this.slope) { (this.world as { Qvq3qq?: Record<string, { Q5qhxmr?: { set(x: number, y: number, z: number): void } }> }).Qvq3qq?.[ps.Q7q6byi]?.Q5qhxmr?.set(this.slope.x, this.slope.y, this.slope.z); this.slope = null; }
    const refill = this.official && Number.isFinite(ps[N.mana]);
    if (refill && !ps[N.sprinting]) ps[N.mana] = Math.min(ps[N.mana] + MANA_REG_RATE * this.timeScale, 1);
    const refilled = ps[N.mana];
    this.phys.tickRecoilPitch(ps, gs);
    switchWeapons(ps, held, pressed, weapons, this.timeScale);
    const wasGrounded = !!ps[N.grounded];
    // planting, defusing or reviving: no steps, jump or teleport
    const input = busy ? { held: new Set([...held].filter((a) => !MOVE_ACTIONS.includes(a))), pressed: new Set([...pressed].filter((a) => a !== JUMP && a !== TELEPORT)) } : { held, pressed };
    // no boost: its cooldown (from the tick of the last one) made to run for this tick
    const boost = N.tickOfLastSlideSpeedBoost, last = ps[boost], refuse = this.official && ps.groundedBefore === false;
    if (refuse) ps[boost] = Infinity;
    this.phys.tickMovement(this.settings, ps, this.phys.makeRawFrames([input]), this.world, gs, this.mode, this.weapons);
    if (refuse) ps[boost] = last;
    ps.groundedBefore = wasGrounded; // (ours, not a field of ev.io's)
    if (refill && !ps[N.sprinting]) ps[N.mana] = refilled; // (its own refill, after the movement, taken back)
    if (this.portals.length && !this.mode?.disableMapTeleporters) {
      const m = { position: ps[N.position], velocity: ps[N.velocity], yaw: ps[N.yaw] };
      const r = stepPortals(m, ps[N.lastCollidingTP], this.portals, !!this.mode?.battleRoyale);
      ps[N.lastCollidingTP] = r.inside;
      if (r.moved) { ps[N.yaw] = m.yaw; ps[N.collisionScale] = 1; }
      if (r.teleported) ps[N.justTeleported] = true;
    }
    // may the player glide (ev.io's updateCanUseGlideNow): off once on the ground; in battle royale on
    // when leaving the ground near the ship, and after a portal's throw
    const at = ps[N.position], ship = server?.ship;
    if (!this.mode?.enableGlide) ps[N.canUseGlideNow] = false;
    else {
      if (ps[N.grounded]) ps[N.canUseGlideNow] = false;
      else if (wasGrounded && this.mode.battleRoyale && ship && Math.hypot(at.x - ship[0], at.y - ship[1], at.z - ship[2]) < SHIP_GLIDE_RANGE) ps[N.canUseGlideNow] = true;
      if (ps[N.justTeleported] && this.mode.battleRoyale) ps[N.canUseGlideNow] = true;
    }
    this.throwGrenade(ps, frames);
    if (fired) applyShot(ps, weapons, this.timeScale);
    handleReloading(ps, weapons, this.timeScale, held.has(30));
    armRecoil(ps, weapons);
  }

  /**
   * ev.io's handleGrenades: a throwable whose key was let go in this tick is thrown, when it can be. Only that it was
   * (the server compares it) and its energy: the grenade itself is the server's. Not predicted, every throw was a
   * correction, with the last ticks run again.
   */
  private throwGrenade(ps: Ps, frames: InputFrame[]): void {
    const N = this.toQ, get = (k: string) => ps[N[k]];
    for (const a of ABILITIES) {
      if (!a.grenade || !frames.some((f) => f.released.includes(a.action))) continue;
      if (!canUseAbility(get, a, this.mode, this.weapons.dataById as Record<number, Record<string, unknown>>, N)) continue;
      ps[N.justUsedActiveAbility] = true;
      ps[N[a.energyType]] -= energyCost(get, a, this.mode);
      return;
    }
  }

  /** ev.io's canPlayerFire for the predicted player now (0: a shot). */
  canFire(noShooting = false): number { return this.ps ? canFire(this.ps, this.weapons as WeaponTable, this.timeScale, noShooting) : 9; }
}

// What the net worker sends the render worker each tick: one Float32Array, transferred (no copy,
// no shared memory). Players sit in stable slots; the roster (slot -> id, name, team) is sent only
// when it changes.
import { modeRules, tickMillis } from "./modes.ts";
import { damageNumber, type DamageNumber } from "./damage-numbers.ts";

export const PLAYER_STRIDE = 54;
export const P = {
  X: 0, Y: 1, Z: 2, YAW: 3, PITCH: 4, VX: 5, VZ: 6, SCALE: 7, HEALTH: 8, FLAGS: 9,
  TICKS_SINCE_RESPAWN: 10, BOUNCE_STRENGTH: 11, TICKS_SINCE_LAST_SHOT: 12, EQUIPPED_WEAPON: 13,
  /** jump effects: ticksSinceLastJump, airJumps, lastWallJumpAngle (zero unless a wall jump) */
  TICKS_SINCE_LAST_JUMP: 14, AIR_JUMPS: 15, WALL_X: 16, WALL_Y: 17, WALL_Z: 18,
  /** name tag and health bar: armor, attributes.maxHealth, joinState */
  ARMOR: 19, MAX_HEALTH: 20, JOIN_STATE: 21,
  /** ragdoll impulse at death: lastHitVec, lastHitOrigin, lastHitMyPosition, lastHitByWeaponId,
   * lastDamageActor.damage, ticksSinceLastDeath, the slot of lastDamageActor.playerIDDoingDamage (-1 none) */
  HIT_VEC_X: 22, HIT_VEC_Y: 23, HIT_VEC_Z: 24, HIT_ORIGIN_X: 25, HIT_ORIGIN_Y: 26, HIT_ORIGIN_Z: 27,
  HIT_MY_X: 28, HIT_MY_Y: 29, HIT_MY_Z: 30, HIT_WEAPON: 31, HIT_DAMAGE: 32, TICKS_SINCE_DEATH: 33, DAMAGER_SLOT: 34,
  /** the death camera (step 3.7b): deadCounter, lastDamageActor.weaponID (-1 none) */
  DEAD_COUNTER: 35, KILL_WEAPON: 36,
  /** the victory camera: playerScore.score */
  SCORE: 37,
  /** player effects: invincibleCountdown (the spawn shield), lastFlashStrength and ticksSinceLastFlash
   * (the blind sprite), resurrectingTimer and the slot of resurrectingPlayerId (-1 none) */
  INVINCIBLE: 38, FLASH_STRENGTH: 39, TICKS_SINCE_FLASH: 40, RESURRECTING: 41, RESURRECTING_SLOT: 42,
  /** the slot of lockedTargetId (a homing weapon's lock; -1 none) */
  LOCKED_SLOT: 43,
  /** poses: velocity.y (gliding), attributes.maxMoveSpeed (sliding) */
  VY: 44, MAX_MOVE_SPEED: 45,
  /** spectating them in first person: ticksSinceSwitchedZoom, ticksSinceLastMove, ticksSinceBounceGround, the reload
   * and the weapon switch counting down with their lengths, oldEquippedWeaponId */
  TICKS_SINCE_ZOOM: 46, TICKS_SINCE_MOVE: 47, TICKS_SINCE_BOUNCE: 48, RELOAD: 49, RELOAD_LENGTH: 50, SWITCH: 51, SWITCH_LENGTH: 52, OLD_WEAPON: 53,
} as const;
export const F = {
  PRESENT: 1, IN_GAME: 2, CROUCHING: 4, GROUNDED: 8, SPRINTING: 16, JUST_TELEPORTED: 32, IS_BOT: 64, ZOMBIE: 128, BOSS: 256,
  /** lastDamageActor.playerIDDoingDamage is "" (killed by the rules: fall, zone...) */
  RULES_DAMAGE: 512,
  /** isDancing; carrying the flag (weapons[523].clip > 0, ev.io's playerHasFlag) */
  DANCING: 1024, HAS_FLAG: 2048,
  /** canUseGlideNow (ev.io's isGliding: and falling faster than 1.4, joinState 1) */
  CAN_GLIDE: 4096,
  /** carrying the bomb (weapons[635].clip > 0, ev.io's playerHasBomb) */
  HAS_BOMB: 8192,
  ZOOMING: 16384,
} as const;
/**
 * Header: [tick, timeScale, playerCount (slots used), room flags (RF), ticksLeftInRound, ticksPerSec,
 * showEnemyBarsAfter (seconds; -1 = off), roomParams.gravity, matchState (1: the match is over),
 * tick length (ms), minimap zoom]. The flags and bar settings are the mode's rules (modes.ts).
 */
export const HEADER = 11;
/** RESURRECTION: the mode revives dead teammates (ev.io's resurrectionTime: survival, last team standing) */
export const RF = { TEAMS: 1, HIDE_HEALTH_BARS: 2, HIDE_ENEMY_NON_BOSS_BARS: 4, SURVIVAL: 8, ONLY_TEAM_SPEC: 16, FREE_SPEC_CAM: 32, RESURRECTION: 64, MINIMAP: 128, SNOW: 256, RAIN: 512, LIGHTNING: 1024,
  /** the mode: no first-person gun, no guns in players' hands, unarmed running poses, the third-person camera allowed, always on */
  HIDE_FP_GUN: 2048, HIDE_HELD: 4096, UNARMED_POSES: 8192, THIRD_PERSON: 16384, SOCIAL_CAM: 32768,
  /** the room's drifting dust; the mode has no shooting (no crosshair) */
  DUST: 65536, NO_SHOOTING: 131072, /** the bomb is planted */ BOMB_PLANTED: 262144, /** zombies wear the zombie skin (in survival: their own) */ INFECTION: 524288 } as const;
/** The spectator rules of ev.io's game modes (roomParams.gameModeId), step 3.7b: survival (a dead player
 *  spectates, humans only), onlyTeamSpec, allowFreeSpecCam (every other mode allows it). */
export function spectatorRules(gameModeId: unknown): number {
  const m = modeRules(gameModeId);
  return (m.survival ? RF.SURVIVAL : 0) | (m.onlyTeamSpec ? RF.ONLY_TEAM_SPEC : 0) | (m.allowFreeSpecCam ? RF.FREE_SPEC_CAM : 0);
}

/** renamed: name ≠ displayName (ev.io then shows no colour shaders on the player). */
export interface RosterEntry { slot: number; id: string; name: string; team: number; isBot: boolean; renamed: boolean }

/** One server state. sync: the packet's clock channel ([sync, echoTick, body]); 0 when unknown. */
/** numbers: the server's damage numbers first seen in this state (step 3.5b), each shown only if the
 *  camera sees the point eye (the target's middle: ev.io's 1 m above its feet) */
/** projectiles: the state's (none: an empty list; step 3.7a) */
export interface TickMessage { type: "tick"; tick: number; buffer: Float32Array; sync: number; bullets?: NewBullet[]; numbers?: ServerNumber[]; projectiles?: import("./projectiles.ts").ProjectileState[];
  /** a damage event of ours is new in this state (ev.io's melee hit sparks, PersonalEffectsRenderer) */
  myHit?: boolean;
  /** the map teleporters used in this state (lastTickTeleportersUsed changed), by index */
  pads?: number[];
  /** capture the flag: teams 1 and 2's flags (where they are, null: none; who carries them, a slot or −1) */
  flags?: [FlagState, FlagState];
  /** search and destroy: the bomb where it lies, dropped or planted */
  bomb?: [number, number, number];
  /** the planted bomb blinks (each beep) or goes off in this state */
  bombFx?: "blink" | "explode" }
export interface FlagState { at: [number, number, number] | null; carrier: number }
export interface ServerNumber { n: DamageNumber; eye: [number, number, number] }
/**
 * A bullet the server announced in this state (events.newBullets), first seen now: its owner and
 * ray (the shooter's eye and aim). Drawn when the view reaches the state (ev.io: on the new tick).
 */
export interface NewBullet { owner: string; origin: [number, number, number]; direction: [number, number, number]; index: number }
/** Our own shot's rays this frame (the takeover): eye x, y, z, direction x, y, z per ray. */
/** numbers: our predicted hits' damage numbers (step 3.5b) */
export interface ShotsMessage { type: "shots"; rays: number[]; numbers?: DamageNumber[]; /** our predicted hits, x y z each */ hits?: number[] }
export interface RosterMessage { type: "roster"; roster: RosterEntry[] }
export interface MapMessage { type: "map"; url: string; name: string }
/** The id of the player this client plays (the game socket's "ID" message). */
export interface LocalMessage { type: "local"; id: string | null }
/**
 * Per-player skins by player id (ev.io's per-user info, from the "~2"/"~3" notifications): the
 * character's "skinUrl" and the weapon skins ("autoRifleSkinUrl", ...), as model URLs, and the colour
 * shaders ("allColorShaders", see color-shaders.ts).
 */
export interface ProfilesMessage { type: "profiles"; profiles: Record<string, Record<string, string>> }
/** Where guns with a skin are held, by the skin's model address (weapons.ts, parseSkinPoses). */
export interface SkinPosesMessage { type: "skinPoses"; poses: Record<string, import("./weapons.ts").SkinPose> }
/** ev.io's weapon list, reduced to what drawing needs (see weapons.ts). */
export interface WeaponsMessage { type: "weapons"; weapons: import("./weapons.ts").WeaponTable; projectiles?: Record<number, import("./projectiles.ts").ProjectileLook> }
/** The weapon spawns' state, by map spawn index, and the game mode; sent when it changes. */
/**
 * The battle royale zone (modes with a zoneInterval: last_man_standing), sent when it changes; zone
 * null when the mode has none. ev.io's getZoneInfoAtTime: k = clamp((serverTick − gameStartedAt + lerp
 * − startTime) / (duration × ticksPerSec), 0, 1); the centre and radius go from start to end by k.
 * shipFrom: the tick the ship starts to burn (shipDealsDmgAfter); colour: the wall's.
 */
export interface ZoneInfo { gameStartedAt: number; startTime: number; duration: number; ticksPerSec: number; start: [number, number, number]; end: [number, number, number]; ship: [number, number, number]; shipFrom: number; color: number }
export interface ZoneMessage { type: "zone"; zone: ZoneInfo | null }
/** The zone's centre (x, z) and radius at serverTick + lerp. */
export function zoneAt(z: ZoneInfo, tickExact: number): [number, number, number] {
  const k = Math.min(Math.max((tickExact - z.gameStartedAt - z.startTime) / (z.duration * z.ticksPerSec), 0), 1);
  return [z.start[0] + (z.end[0] - z.start[0]) * k, z.start[1] + (z.end[1] - z.start[1]) * k, z.start[2] + (z.end[2] - z.start[2]) * k];
}
export interface SpawnsMessage { type: "spawns"; spawns: Record<number, import("./weapons.ts").SpawnState>; gameModeId: string; /** the mode's players start without a gun (else primary weapons lie as ammo boxes) */ noGun: boolean }
/** The predicted local player at the end of a tick: what the first-person camera and gun read. */
export interface FpPlayer {
  position: [number, number, number]; yaw: number; pitch: number;
  crouching: boolean; sprinting: boolean; grounded: boolean; zooming: boolean; justTeleported: boolean;
  ticksSinceSwitchedZoom: number; ticksSinceBounceGround: number; lastBounceGroundStrength: number; ticksSinceLastShot: number;
  health: number; equippedWeaponId: number;
  /** ev.io's weapon spread now (its crosshair's gap: 312 px per unit); examining hides the crosshair */
  spread: number; examining: boolean;
  /** the third-person view (ev.io: dancing, examining, its third-person setting, gliding) and the body it shows */
  dancing: boolean; thirdPerson: boolean; gliding: boolean; velocity: [number, number, number]; scale: number; maxMoveSpeed: number;
  /** weapons: a switch counting down (the old weapon shows for its first half), a reload counting down, rounds in the clip */
  switchCountdown: number; switchDuration: number; oldEquippedWeaponId: number;
  reloadCountdown: number; lastReloadDuration: number; clip: number;
}
/**
 * The predicted local player during a takeover (M3), for first person: the last two predicted ticks
 * (tick = cur's), drawn at lerp(prev, cur, (now - at) / period) with times in ms since the epoch
 * (performance.timeOrigin + now). yaw and pitch include the look not yet in a tick; held: the
 * actions held in the latest frame; shots: our shots so far (a new one: the gun fires this frame).
 */
/** While we are not playing (dead, spectating): this frame's mouse look and held actions (step 3.7b). */
/** leash: wheel steps while spectating (−1 up, +1 down; ev.io's decrease and increaseLeashDist) */
export interface LookMessage { type: "look"; look: [number, number]; held: number[]; leash?: number[] }
export interface PoseMessage { type: "pose"; tick: number; at: number; period: number; prev: FpPlayer; cur: FpPlayer; yaw: number; pitch: number; held: number[]; shots: number;
  /** the takeover this pose belongs to (counts up at each start): its ticks continue ev.io's count, which
   * restarts after ev.io's menu, so a new takeover's ticks can be lower than the last one's */
  run: number;
  /** the armed teleport's landing (ev.io's _refreshTPIndication: the figure's place) */
  tp?: [number, number, number];
  /** a held throwable's path, x y z each (ev.io's _refreshThrowingPrediction), 3 points or more */
  arc?: number[];
  /** our last tick hit, and the held weapon's getHitFlinchMultiplier (ev.io's camera roll when hit) */
  hurtTick?: number; flinch?: number;
  /** examining: the camera's own yaw and pitch (we do not turn); wheel steps for its distance */
  view?: [number, number]; leash?: number[] }
export type WorldMessage = TickMessage | RosterMessage | MapMessage | LocalMessage | ProfilesMessage | SkinPosesMessage | WeaponsMessage | SpawnsMessage | ZoneMessage | PoseMessage | LookMessage | ShotsMessage;

/** Packs ev.io's fullGameState.players into a snapshot. Slots are kept per id across calls. */
export class SnapshotPacker {
  private readonly slots = new Map<string, number>();
  private free: number[] = [];
  private rosterKey = "";
  private spawnsKey = "";
  private readonly seenBullets = new Set<string>();
  private readonly seenDamage = new Set<string>();

  /** The state's bullets not seen in an earlier one (a bullet event stays a few states). */
  bullets(state: Record<string, any>): NewBullet[] {
    const out: NewBullet[] = [];
    const all = state.events?.newBullets ?? {};
    for (const [key, b] of Object.entries<any>(all)) {
      if (this.seenBullets.has(key) || !b?.origin || !b?.direction) continue;
      this.seenBullets.add(key);
      out.push({ owner: String(b.ownerId), origin: [b.origin.x, b.origin.y, b.origin.z], direction: [b.direction.x, b.direction.y, b.direction.z], index: Number(b.multiProjectileIndex) || 0 });
    }
    // forget keys the state dropped (ids are not reused while listed)
    if (this.seenBullets.size > 256) for (const k of this.seenBullets) if (!(k in all)) this.seenBullets.delete(k);
    return out;
  }

  /**
   * The state's damage events to show as numbers (renderNumber), first seen now: not on the local
   * player, not "for spectators" while it plays, only on an enemy of the shooter (ev.io's renderer).
   */
  /** Both teams' flags, when the mode has them (team1FlagPosX in the state). */
  flags(state: Record<string, any>): [FlagState, FlagState] | undefined {
    if (state.team1FlagPosX === undefined && state.team2FlagPosX === undefined) return undefined;
    const one = (k: 1 | 2): FlagState => {
      const x = state[`team${k}FlagPosX`], carrier = state[`team${k}FlagCarriedByPlId`];
      return { at: x === null || x === undefined ? null : [Number(x), Number(state[`team${k}FlagPosY`]), Number(state[`team${k}FlagPosZ`])], carrier: carrier ? this.slots.get(String(carrier)) ?? -1 : -1 };
    };
    return [one(1), one(2)];
  }

  /** ev.io's BombRenderer: the planted bomb blinks with each beep (every 20 / timeScale ticks), and goes off when its time is up. */
  bombFx(state: Record<string, any>): "blink" | "explode" | undefined {
    const planted = state.bombHasBeenPlantedAt, rp = state.roomParams ?? {}, tick = Number(state.tick);
    const fuse = (modeRules(rp.gameModeId).bombDetonationSec ?? 0) * (rp.ticksPerSec ?? 20);
    if (planted === null || planted === undefined || state.bombHasBeenDefused || !(fuse > 0)) return undefined;
    if (tick === planted + fuse) return "explode";
    return tick % Math.floor(20 / (rp.timeScale || 1)) === 0 && Number(state.matchState ?? 0) === 0 && tick - planted < fuse ? "blink" : undefined;
  }
  /** The bomb on the ground (bombPosX in the state), when there is one. */
  bomb(state: Record<string, any>): [number, number, number] | undefined {
    const x = state.bombPosX;
    return x === null || x === undefined || !Number.isFinite(Number(x)) ? undefined : [Number(x), Number(state.bombPosY), Number(state.bombPosZ)];
  }

  private padsUsed: Record<string, unknown> | null = null;
  /** the teleporters whose last use changed since the last state (none on the first) */
  pads(state: Record<string, any>): number[] {
    const used = state.lastTickTeleportersUsed;
    if (!used || typeof used !== "object") return [];
    const before = this.padsUsed, out: number[] = [];
    this.padsUsed = { ...used };
    if (before) for (const [k, v] of Object.entries(used)) if (v !== before[k]) out.push(Number(k));
    return out;
  }

  /** set by numbers(): a new damage event in that state was the local player's */
  localHit = false;
  numbers(state: Record<string, any>, localId: string | null): ServerNumber[] {
    const out: ServerNumber[] = [];
    this.localHit = false;
    const all = state.events?.damageEvents ?? {}, players = state.players ?? {};
    const playing = localId != null && players[localId]?.joinState === 1;
    for (const [key, e] of Object.entries<any>(all)) {
      if (this.seenDamage.has(key)) continue;
      this.seenDamage.add(key);
      if (localId != null && e && String(e.originId) === localId) this.localHit = true;
      if (!e?.renderNumber || String(e.targetId) === localId || (e.renderOnlyToSpecs && playing)) continue;
      const target = players[e.targetId], shooter = players[e.originId];
      if (!target?.position || !shooter || (shooter.team !== 0 && shooter.team === target.team)) continue;
      const p = target.position;
      out.push({ n: damageNumber(p.x, p.y, p.z, Number(target.scale) || 1, Number(e.damage) || 0, Number(e.damageMultiplier) || 1, Number(target.armor) || 0), eye: [p.x, p.y + 1, p.z] });
    }
    if (this.seenDamage.size > 256) for (const k of this.seenDamage) if (!(k in all)) this.seenDamage.delete(k);
    return out;
  }

  private zoneKey = "";
  /** The zone message when the zone changed since the last call, else null. */
  zone(state: Record<string, any>): ZoneMessage | null {
    const rp = state.roomParams ?? {};
    const mode = modeRules(rp.gameModeId), br = (mode.zoneInterval ?? 0) > 0;
    const n = (v: unknown) => Number(v) || 0;
    const zone: ZoneInfo | null = br ? {
      gameStartedAt: n(state.gameStartedAt), startTime: n(state.zoneStartTime), duration: mode.zoneDuration ?? 25, ticksPerSec: n(rp.ticksPerSec) || 20,
      start: [n(state.zoneStartX), n(state.zoneStartZ), n(state.zoneStartRadius)], end: [n(state.zoneEndX), n(state.zoneEndZ), n(state.zoneEndRadius)],
      ship: [n(state.shipCenterX), n(state.shipCenterY), n(state.shipCenterZ)], shipFrom: n(state.gameStartedAt) + (mode.shipDealsDmgAfter ?? Infinity) * (n(rp.ticksPerSec) || 20),
      color: rp.mapName === "Issitoq" ? 14804464 : 10617087,
    } : null;
    const key = JSON.stringify(zone);
    if (key === this.zoneKey) return null;
    this.zoneKey = key;
    return { type: "zone", zone };
  }

  /** The spawns message when the weapon spawns (or the mode) changed since the last call, else null. */
  spawns(state: Record<string, any>): SpawnsMessage | null {
    const spawns: SpawnsMessage["spawns"] = {};
    for (const [k, v] of Object.entries<any>(state.weaponSpawns ?? {}))
      spawns[+k] = { weaponId: v?.weaponId ?? -1, itemId: v?.itemId ?? -1, spawnTick: v?.spawnTick ?? 0, tier: v?.tier ?? 0, nftNid: v?.nftNid ?? null, nftModelPath: v?.nftModelPath, nftTier: v?.nftTier };
    const gameModeId = String(state.roomParams?.gameModeId ?? ""), noGun = !!modeRules(gameModeId).playersSpawnWithNoGun;
    const key = gameModeId + noGun + JSON.stringify(spawns);
    if (key === this.spawnsKey) return null;
    this.spawnsKey = key;
    return { type: "spawns", spawns, gameModeId, noGun };
  }

  pack(state: Record<string, any>): { buffer: Float32Array; roster: RosterEntry[] | null } {
    const players: Record<string, any> = state.players ?? {};
    for (const [id, slot] of this.slots) if (!(id in players)) { this.slots.delete(id); this.free.push(slot); }
    for (const id of Object.keys(players)) if (!this.slots.has(id)) this.slots.set(id, this.free.length ? this.free.pop()! : this.slots.size);
    const used = Math.max(0, ...[...this.slots.values()].map((s) => s + 1));
    const b = new Float32Array(HEADER + used * PLAYER_STRIDE);
    b[0] = state.tick ?? 0; b[1] = state.roomParams?.timeScale ?? 1; b[2] = used;
    const rp = state.roomParams ?? {}, mode = modeRules(rp.gameModeId);
    b[3] = (mode.teams ? RF.TEAMS : 0) | (mode.hideHealthBars ? RF.HIDE_HEALTH_BARS : 0) | (mode.hideEnemyNonBossHealthBars ? RF.HIDE_ENEMY_NON_BOSS_BARS : 0) | spectatorRules(rp.gameModeId)
      | ((mode.resurrectionTime ?? 0) > 0 ? RF.RESURRECTION : 0)
      | (mode.minimap ? RF.MINIMAP : 0) | (mode.dontShowFPWeapons ? RF.HIDE_FP_GUN : 0) | (mode.dontShowWeaponsOnPlayers ? RF.HIDE_HELD : 0)
      | (mode.alwaysUseSprintAnim ? RF.UNARMED_POSES : 0) | (mode.allow3rdPersonCam ? RF.THIRD_PERSON : 0) | (mode.useSocialCam ? RF.SOCIAL_CAM : 0)
      | (rp.snow ? RF.SNOW : 0) | (rp.rain ? RF.RAIN : 0) | (rp.lightning ? RF.LIGHTNING : 0) | (rp.dust ? RF.DUST : 0) | (mode.noShooting ? RF.NO_SHOOTING : 0) | (mode.isInfection ? RF.INFECTION : 0) | (state.bombHasBeenPlantedAt != null && !state.bombHasBeenDefused ? RF.BOMB_PLANTED : 0);
    b[4] = state.ticksLeftInRound ?? 0; b[5] = rp.ticksPerSec ?? 20;
    b[6] = typeof mode.showEnemyBarsAfter === "number" ? mode.showEnemyBarsAfter : -1;
    b[7] = typeof rp.gravity === "number" ? rp.gravity : 0.07;
    b[8] = state.matchState ?? 0;
    b[9] = tickMillis(rp); b[10] = mode.minimapZoom ?? 3;
    const roster: RosterEntry[] = [];
    const v3 = (b: Float32Array, o: number, v: any) => { b[o] = v?.x ?? 0; b[o + 1] = v?.y ?? 0; b[o + 2] = v?.z ?? 0; };
    for (const [id, slot] of this.slots) {
      const p = players[id], o = HEADER + slot * PLAYER_STRIDE;
      const pos = p.position ?? { x: 0, y: 0, z: 0 }, vel = p.velocity ?? { x: 0, y: 0, z: 0 };
      b[o + P.X] = pos.x; b[o + P.Y] = pos.y; b[o + P.Z] = pos.z;
      b[o + P.YAW] = p.yaw ?? 0; b[o + P.PITCH] = p.pitch ?? 0;
      b[o + P.VX] = vel.x; b[o + P.VZ] = vel.z;
      b[o + P.SCALE] = p.scale ?? 1; b[o + P.HEALTH] = p.health ?? 0;
      b[o + P.TICKS_SINCE_RESPAWN] = p.ticksSinceRespawn ?? 0;
      b[o + P.BOUNCE_STRENGTH] = p.lastBounceGroundStrength ?? 0;
      b[o + P.TICKS_SINCE_LAST_SHOT] = p.ticksSinceLastShot ?? 0;
      b[o + P.EQUIPPED_WEAPON] = p.equippedWeaponId ?? -1;
      b[o + P.TICKS_SINCE_LAST_JUMP] = p.ticksSinceLastJump ?? 99999;
      b[o + P.AIR_JUMPS] = p.airJumps ?? 0;
      const wall = p.lastWallJumpAngle ?? { x: 0, y: 0, z: 0 };
      v3(b, o + P.HIT_VEC_X, p.lastHitVec); v3(b, o + P.HIT_ORIGIN_X, p.lastHitOrigin); v3(b, o + P.HIT_MY_X, p.lastHitMyPosition);
      b[o + P.HIT_WEAPON] = p.lastHitByWeaponId ?? -1; b[o + P.HIT_DAMAGE] = p.lastDamageActor?.damage ?? 0;
      b[o + P.TICKS_SINCE_DEATH] = p.ticksSinceLastDeath ?? 9999;
      b[o + P.DEAD_COUNTER] = p.deadCounter ?? 0; b[o + P.KILL_WEAPON] = p.lastDamageActor?.weaponID ?? -1;
      b[o + P.SCORE] = p.playerScore?.score ?? 0;
      const damager = p.lastDamageActor?.playerIDDoingDamage;
      b[o + P.DAMAGER_SLOT] = damager ? this.slots.get(damager) ?? -1 : -1;
      b[o + P.ARMOR] = p.armor ?? 0; b[o + P.MAX_HEALTH] = p.attributes?.maxHealth ?? 1; b[o + P.JOIN_STATE] = p.joinState ?? 0;
      b[o + P.WALL_X] = wall.x; b[o + P.WALL_Y] = wall.y; b[o + P.WALL_Z] = wall.z;
      b[o + P.INVINCIBLE] = Number(p.invincibleCountdown) || 0;
      b[o + P.FLASH_STRENGTH] = Number(p.lastFlashStrength) || 0; b[o + P.TICKS_SINCE_FLASH] = p.ticksSinceLastFlash ?? 99999;
      b[o + P.RESURRECTING] = Number(p.resurrectingTimer) || 0;
      const reviving = p.resurrectingPlayerId;
      b[o + P.VY] = vel.y; b[o + P.MAX_MOVE_SPEED] = Number(p.attributes?.maxMoveSpeed) || 0;
      b[o + P.TICKS_SINCE_ZOOM] = p.ticksSinceSwitchedZoom ?? 99; b[o + P.TICKS_SINCE_MOVE] = p.ticksSinceLastMove ?? 99; b[o + P.TICKS_SINCE_BOUNCE] = p.ticksSinceBounceGround ?? 99;
      b[o + P.RELOAD] = Number(p.weaponReloadingCooldownCountdown) || 0; b[o + P.RELOAD_LENGTH] = Number(p.lastWeaponReloadDuration) || 0;
      b[o + P.SWITCH] = Number(p.switchWeaponCountdown) || 0; b[o + P.SWITCH_LENGTH] = Number(p.attributes?.weaponSwitchDurationTicks) || 0; b[o + P.OLD_WEAPON] = p.oldEquippedWeaponId ?? -1;
      b[o + P.LOCKED_SLOT] = p.lockedTargetId ? this.slots.get(String(p.lockedTargetId)) ?? -1 : -1;
      b[o + P.RESURRECTING_SLOT] = reviving !== undefined && reviving !== -1 && reviving !== "" ? this.slots.get(String(reviving)) ?? -1 : -1;
      b[o + P.FLAGS] = F.PRESENT
        | (p.joinState === 1 || p.joinState === 4 ? F.IN_GAME : 0)
        | (p.crouching ? F.CROUCHING : 0) | (p.grounded ? F.GROUNDED : 0) | (p.sprinting ? F.SPRINTING : 0)
        | (p.justTeleported ? F.JUST_TELEPORTED : 0) | (p.isBot ? F.IS_BOT : 0) | (p.isZombie ? F.ZOMBIE : 0) | (p.isBoss ? F.BOSS : 0) | (p.lastDamageActor && p.lastDamageActor.playerIDDoingDamage === "" ? F.RULES_DAMAGE : 0)
        | (p.isDancing ? F.DANCING : 0) | (p.canUseGlideNow ? F.CAN_GLIDE : 0) | (Number(p.weapons?.[523]?.clip) > 0 ? F.HAS_FLAG : 0) | (Number(p.weapons?.[635]?.clip) > 0 ? F.HAS_BOMB : 0) | (p.zooming ? F.ZOOMING : 0);
      roster.push({ slot, id, name: String(p.displayName ?? p.name ?? id), team: Number(p.team ?? 0), isBot: !!p.isBot, renamed: p.name !== p.displayName });
    }
    roster.sort((a, b) => a.slot - b.slot);
    const key = JSON.stringify(roster);
    const changed = key !== this.rosterKey;
    this.rosterKey = key;
    return { buffer: b, roster: changed ? roster : null };
  }
}

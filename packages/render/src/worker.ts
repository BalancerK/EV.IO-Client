// The render worker: owns the canvas (OffscreenCanvas), draws the map and players from the snapshots
// the net worker sends through a MessagePort. Main thread only forwards input and size.
import * as THREE from "three/webgpu";
import { readAnimationFile, readMapFile, readObjectModel, readSkinnedModel, type MapFile } from "../../assets/src/evformat.ts";
import { F, HEADER, P, PLAYER_STRIDE, RF, type LookMessage, type PoseMessage, type RosterEntry, type WorldMessage } from "../../world/src/snapshot.ts";
import { BAR_MIN_DISTANCE, tagHeight, tagLook, tagScale, wantsTag, type TagRoom } from "../../world/src/name-tags.ts";
import { NameTags } from "./name-tags.ts";
import { RawCache } from "../../assets/src/raw-cache.ts";
import { Billboards } from "./billboards.ts";
import { parseColorShaders, shaderName, type ColorShader } from "../../world/src/color-shaders.ts";
import { MuzzleFlashes } from "./muzzle-flash.ts";
import { IMPULSE, Ragdoll, type RagdollImpulse } from "./ragdoll.ts";
import { CollisionWorld, collisionTriangles } from "../../world/src/collision.ts";
import { buildCharacterTemplate, CharacterInstance, type CharacterTemplate, type PlayerFrame } from "./character.ts";
import { applyLegacyColour, GAME, LAYER, setLayer } from "./look.ts";
import { buildMapScene, decodeMapImages, type MapImages } from "./map-scene.ts";
import type { Shading } from "./materials.ts";
import { attachWeapon, buildWeaponTemplate, type WeaponTemplate } from "./held-weapon.ts";
import { heldWeaponModel, type WeaponTable } from "../../world/src/weapons.ts";
import { ViewClock } from "../../world/src/view-clock.ts";
import { PlayerEffects, loadPublicTexture, type EffectPlayer } from "./player-effects.ts";
import { Pickups } from "./pickups.ts";
import { Bullets } from "./bullets.ts";
import { Projectiles } from "./projectiles.ts";
import type { ProjectileState } from "../../world/src/projectiles.ts";
import type { NewBullet, ServerNumber } from "../../world/src/snapshot.ts";
import { fieldOfView, placeEye, ViewModel, zoomLevel, type FovSettings, type FpFrame } from "./first-person.ts";
import { WEAPON_SKIN_FIELDS } from "../../world/src/weapons.ts";
import { crosshairState, sameCrosshair, type CrosshairMessage } from "../../client/src/crosshair.ts";
import { placeNumber, type DamageNumber, type ScreenNumber } from "../../world/src/damage-numbers.ts";

export interface InitMessage {
  type: "init"; canvas: OffscreenCanvas; width: number; height: number; dpr: number;
  assetBase: string; world: MessagePort; forceWebGL: boolean; shadows: boolean;
  /** Measure GPU time per frame (WebGPU timestamp queries; perf runs). */
  gpuTiming?: boolean;
  /** Draw this map instead of the one the world names (look checks). */
  mapOverride?: string;
  /** Use the raw asset cache (default true; the UI Enhancer's "evioAssetCache" setting). */
  rawCache?: boolean;
  /** to the HUD worker: the damage numbers' places each frame while any shows (step 3.5b) */
  hud?: MessagePort;
}
/** To the HUD worker: the damage numbers on the screen this frame (an empty list: none left). */
export interface NumbersMessage { type: "numbers"; list: ScreenNumber[] }
/** ev.io's spectator caption (step 3.7b): null when not spectating; name "" on the free camera; freeKey: whether P offers the free camera;
 * health: the followed player's (0-1; null on the free camera), the only bar ev.io's HUD shows while spectating. */
export interface SpectatingMessage { type: "spectating"; caption: { name: string; freeKey: boolean; health: number | null } | null }
export interface ResizeMessage { type: "resize"; width: number; height: number; dpr: number }
export interface CameraPose { position: [number, number, number]; quaternion: [number, number, number, number]; fov: number }
export interface CameraMessage { type: "camera"; mode?: "follow" | "first" | "free"; next?: number; dx?: number; dy?: number; zoom?: number; move?: [number, number, number]; pose?: CameraPose | null; players?: boolean; weapons?: boolean; tags?: boolean }
/** Harness only: what is drawn right now (model positions per player id, and the view clock). */
export interface ProbeMessage { type: "probe" }
/** Perf runs: switch parts of the drawing off to see what each costs. */
/** colorShaders (checks): an "allColorShaders" value for every player; null: back to their own. */
export interface PerfMessage { type: "perf"; shadows?: boolean; pickups?: boolean; effects?: boolean; map?: boolean; tags?: boolean; ragdolls?: boolean; colorShaders?: string | null; gun?: boolean }
/** The player's ev.io view settings (first person): field of view, zoomed fields of view, gun options. */
export interface ViewMessage { type: "view"; settings: FovSettings & { lowDetailWeapons: boolean; disableGunVisibilityADS: boolean; disableMuzzleFlash: boolean; disableBulletShells: boolean; disableGunSmoke: boolean; disableBulletTracers: boolean; disableBulletImpactSmoke: boolean; disableBulletSparks: boolean } }
/** Drawing on or off: off while our canvas is hidden (mode "off"), so a hidden client costs no frames. */
export interface DrawMessage { type: "draw"; on: boolean }
/** Smoothness check (harness): per drawn frame for n frames, the time, our camera's position and the
 * drawn position of the first other visible player; answered with a "trace" message. */
export interface TraceMessage { type: "trace"; frames: number }
export type RenderIn = InitMessage | ResizeMessage | CameraMessage | ProbeMessage | PerfMessage | ViewMessage | DrawMessage | TraceMessage;
/** frameMs: worker CPU per frame, all of it; renderMs: the render call alone; gpuMs: GPU time per frame (gpuTiming). */
export interface RenderStats { type: "stats"; backend: string; fps: number; frameMs: number; gapMax?: number; workMax?: number; slowFrames?: number; fetchedFiles?: number; renderMs?: number; updateMs?: number; mixerMs?: number; gpuMs?: number; drawCalls: number; triangles: number; players: number; map: string; status: string; mapStats?: unknown; following?: string; mode: string; pickups?: { shown: number; draws: number }; tags?: { shown: number; draws: number }; flashes?: { shown: number; draws: number; fired: number }; ragdolls?: number; dead?: number; collisionTris?: number; timeline?: Record<string, unknown>; rawCache?: unknown; gpuTimer?: string; billboards?: { slots: number; shown: number }; projectiles?: number; projectilesMax?: number }

const DEFAULT_SKIN = "/sites/default/files/skins/default_2.evskin";
const ZOMBIE_SKIN = "/sites/default/files/skins/zombiebot_0.evskin";
const DEFAULT_ANIM = "/sites/default/files/animations/male_2.evanim";

let renderer: THREE.WebGPURenderer;
let backend = "starting";
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(GAME.DEFAULT_FOV, 1, 0.1, GAME.DEFAULT_CAMERA_FAR);
camera.layers.enable(LAYER.PLAYERS);
camera.rotation.order = "YXZ";
let sky: THREE.Mesh | null = null;
let assetBase = "";
let status = "waiting for the world";
let mapName = "";
let mapStats: unknown;
let shading: Shading | undefined;
let shadows = true;
let mapOverride = "";

// world
// the two states drawn and the time between them, on ev.io's own clock (view-clock.ts)
const clock = new ViewClock<Float32Array>();
let prev: Float32Array | null = null, cur: Float32Array | null = null;
let effects: PlayerEffects | null = null, effectsTick = 0;
let pickups: Pickups | null = null;
let effectsOn = true;
// name tags (ev.io's player info): ids that have a tag, kept until the player leaves, as in ev.io
let tags: NameTags | null = null, tagsOn = true;
let flashes: MuzzleFlashes | null = null;
// deaths (ev.io's PlayerAnimationController while dead): a ragdoll, or the body hidden until respawn
let collision: CollisionWorld | null = null;
const deaths = new Map<CharacterInstance, { ragdoll: Ragdoll | null; hidden: boolean; shock: boolean }>();
let ragdollsOn = true;
const GAME_GRAVITY = 0.07; // ev.io's GameConstants.GRAVITY
function dropDeath(c: CharacterInstance) {
  const d = deaths.get(c);
  if (!d) return;
  d.ragdoll?.dispose();
  deaths.delete(c);
}
/** ev.io's _getRagdollImpulseFor*: the kick at death, from how the player died. E: the drawn position. */
function ragdollImpulse(o: number, E: { x: number; y: number; z: number }): { impulse: RagdollImpulse; shock: boolean } {
  const c = cur!, V = (i: number) => new THREE.Vector3(c[i], c[i + 1], c[i + 2]);
  const w = weapons[c[o + P.HIT_WEAPON]];
  let k: RagdollImpulse;
  if (w?.aoe) {
    const origin = V(o + P.HIT_ORIGIN_X);
    k = { origin, direction: new THREE.Vector3(E.x, E.y + 2, E.z).sub(origin).normalize(), power: IMPULSE.EXPLOSION_POWER, falloff: IMPULSE.EXPLOSION_FALLOFF, focus: IMPULSE.EXPLOSION_FOCUS, randomize: 0 };
  } else if (c[o + P.FLAGS] & F.RULES_DAMAGE) {
    k = { origin: V(o + P.X), direction: new THREE.Vector3(0, 1, 0), power: 0, falloff: 0, focus: 0.1, randomize: 1 };
  } else {
    const n = new THREE.Vector3(E.x, E.y, E.z).sub(V(o + P.HIT_MY_X)); n.y += 1;
    let dir = V(o + P.HIT_VEC_X), dmg = c[o + P.HIT_DAMAGE];
    if (dir.x === 0 && dir.y === 0 && dir.z === 0) { dir = new THREE.Vector3(3.7, -3, -1); dmg = 0.05; }
    k = { origin: V(o + P.HIT_ORIGIN_X).add(n), direction: dir, power: IMPULSE.BULLET_BASE_POWER + IMPULSE.BULLET_DAMAGE_POWER * (dmg > 1 ? 1 : 3 * dmg), falloff: IMPULSE.BULLET_FALLOFF, focus: IMPULSE.BULLET_FOCUS, randomize: 0 };
  }
  // a shock death (trip mine): barely pushed, and held still for 22 ticks
  const shock = !!w?.shockDeath;
  if (shock) k = { falloff: 0.5, power: 0.01, direction: k.direction, focus: 0.01, origin: k.origin, randomize: 0 };
  return { impulse: k, shock };
}
const eyePos = new THREE.Vector3();
// ev.io's death and victory cameras (PlayerModelRenderer.setDeathCamPosition, setVictoryCamPosition;
// step 3.7b). ev.io keeps one target between uses, first at the world's origin: ours starts on the body.
const deathTarget = new THREE.Vector3(), camV = new THREE.Vector3(), camW = new THREE.Vector3();
let deathCamOn = false, gameOverTicks = 0, camBranch = "";
/** A player's drawn position (its model, else the state's), into out. */
function bodyAt(slot: number, out: THREE.Vector3): THREE.Vector3 {
  const c = characters.get(slot), o = HEADER + slot * PLAYER_STRIDE;
  if (c?.object.visible) return c.object.getWorldPosition(out);
  return out.set(cur![o + P.X], cur![o + P.Y], cur![o + P.Z]);
}
/** ev.io's getPlayerModelCenter: the ragdoll's root, else the model's middle. */
function bodyCenter(slot: number, out: THREE.Vector3): THREE.Vector3 {
  const c = characters.get(slot), d = c ? deaths.get(c) : undefined;
  if (d?.ragdoll) return d.ragdoll.center(out);
  const o = HEADER + slot * PLAYER_STRIDE;
  out.set(cur![o + P.X], cur![o + P.Y], cur![o + P.Z]);
  if (c) c.object.getWorldPosition(out);
  out.y += GAME.PLAYER_HEIGHT / 2;
  return out;
}
// ev.io moves these once per drawn frame; here per 60 fps frame, so they look the same at any frame rate
let frames60 = 1;
const ease = (a: number) => 1 - Math.pow(1 - a, frames60);
const nudge = (d: number) => { if (d <= 20) { camera.position.x += 0.01 * frames60; camera.position.y += 0.002 * frames60; camera.position.z += 0.001 * frames60; } };
/** The camera stays where we died and looks at the body; killed by a player (not a mine), it turns to them and, after 80 ticks, glides toward them. */
function deathCamera(local: RosterEntry, dt: number) {
  frames60 = Math.min(dt * 60, 10);
  const o = HEADER + local.slot * PLAYER_STRIDE, center = bodyCenter(local.slot, camV);
  if (!deathCamOn) { deathCamOn = true; deathTarget.copy(center); }
  const killer = cur![o + P.DAMAGER_SLOT], weapon = cur![o + P.KILL_WEAPON], r = cur![o + P.DEAD_COUNTER];
  if (killer < 0 || killer === local.slot || weapon === 173 || weapon === 176 || !(HEADER + killer * PLAYER_STRIDE < cur!.length)) {
    nudge(camera.position.distanceTo(center));
    camera.lookAt(center);
  } else {
    const k = bodyAt(killer, camW);
    if (r > 80) camera.position.lerp(camV.set(k.x + 4 + 0.04 * r, k.y + 4 + 0.01 * r, k.z), ease(0.02));
    deathTarget.lerp(k, ease(0.045));
    camera.lookAt(deathTarget);
    nudge(camera.position.distanceTo(deathTarget));
  }
}
// ev.io's SpectatorController (step 3.7b): dead in survival, or out of the match (joinState 2, 3).
// It follows a living player (a human in survival; a team mate with onlyTeamSpec) from behind, 8 m
// back (ev.io's leash after a frame not spectating; 2 m once the match is over) and 1.7 m up, the
// camera moved as a 0.5 m sphere and eased in by 0.1 a frame; the mouse turns it. Left and right
// click: the next and previous player; P: free camera (where allowed), flown with the movement keys
// (20 m/s, up and down 16 m/s, sprint × 1.5). Not here: the mouse wheel's leash (ev.io's 2..8 m) and
// spectating in first person at leash 0.
// the follow distance: 4 m at first, 8 m after each spectating ends (ev.io's module variable, kept across)
let specOn = false, specYaw = 0, specPitch = 0, specFollow: string | null = null, specFree = false, specLeash = 4;
let specHeld = new Set<number>();
const specPressed = new Set<number>(), specPos = new THREE.Vector3(), specQ = new THREE.Quaternion();
const specE = new THREE.Euler(0, 0, 0, "YXZ");
/** A look message: the mouse and the actions held while we are not playing. */
let specLooks = 0;
function onLook(m: LookMessage) {
  specLooks++;
  specYaw += m.look[0];
  specPitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, specPitch + m.look[1]));
  for (const a of m.held) if (!specHeld.has(a)) specPressed.add(a);
  specHeld = new Set(m.held);
}
function specValid(r: RosterEntry, local: RosterEntry, rf: number): boolean {
  const o = HEADER + r.slot * PLAYER_STRIDE;
  if (o + PLAYER_STRIDE > cur!.length) return false;
  if ((rf & RF.SURVIVAL) && r.isBot) return false;
  if ((rf & RF.ONLY_TEAM_SPEC) && local.team !== 0 && r.team !== local.team) return false;
  const js = cur![o + P.JOIN_STATE];
  return (js === 1 || js === 4) && cur![o + P.HEALTH] > 0;
}
/** ev.io's _getNextFollowPlayerId: the next valid player after the followed one (back: the one before), wrapping. */
function nextFollow(local: RosterEntry, rf: number, back: boolean): string | null {
  let pass = false, prev: string | null = null, first: string | null = null;
  for (const r of roster) {
    const ok = specValid(r, local, rf);
    if (first === null && ok) first = r.id;
    if (pass && ok) return r.id;
    if (r.id === specFollow) { if (back && prev !== null) return prev; if (!back) pass = true; }
    if (ok) prev = r.id;
  }
  return back ? prev : first;
}
function spectatorCamera(local: RosterEntry, dt: number) {
  const rf = cur![3];
  if (!specOn) {
    specOn = true; specFollow = null; specFree = false;
    specYaw = camera.rotation.y; specPitch = camera.rotation.x; specPos.copy(camera.position);
  }
  frames60 = Math.min(dt * 60, 10);
  if (specFollow === null || !roster.some((r) => r.id === specFollow)) specFollow = nextFollow(local, rf, false);
  if (specPressed.has(5)) { specFollow = nextFollow(local, rf, false); specFree = false; }
  if (specPressed.has(6)) { specFollow = nextFollow(local, rf, true); specFree = false; }
  if (specPressed.has(39)) { specFree = !specFree; specPos.copy(camera.position); }
  specPressed.clear();
  camera.rotation.set(specPitch, specYaw, 0);
  const id = specFree && (rf & RF.FREE_SPEC_CAM) ? null : specFollow;
  spectating = id === null ? "" : roster.find((r) => r.id === id)?.name ?? "";
  spectatingFree = id === null;
  if (id === null) {
    specQ.setFromEuler(specE.set(specPitch, specYaw, 0));
    const fwd = camV.set(0, 0, -1).applyQuaternion(specQ), right = camW.set(1, 0, 0).applyQuaternion(specQ);
    const h = specHeld, fast = h.has(7) ? 1.5 : 1;
    const move = new THREE.Vector3();
    if (h.has(0)) move.add(fwd); if (h.has(1)) move.sub(fwd); if (h.has(2)) move.sub(right); if (h.has(3)) move.add(right);
    if (move.lengthSq() > 0) move.setLength(20 * dt * fast);
    if (h.has(4)) move.y += 16 * dt * fast;
    if (h.has(8)) move.y -= 16 * dt * fast;
    if (collision) collision.moveSphere(specPos, move, 0.5); else specPos.add(move);
    camera.position.lerp(specPos, ease(0.1));
    return;
  }
  const r = roster.find((x) => x.id === id)!;
  if (cur![8] === 1 && specLeash < 2) specLeash = 2;
  const p = bodyAt(r.slot, camV).add(camW.set(0, 1.7, 0));
  const back = camera.getWorldDirection(camW).multiplyScalar(-1).setLength(specLeash);
  if (collision) collision.moveSphere(p, back, 0.5); else p.add(back);
  camera.position.lerp(p, ease(0.1));
  specPos.copy(camera.position);
}
/** What the HUD says while spectating: the followed player's name; "" with spectatingFree: the free camera. */
let spectating: string | null = null, spectatingFree = false, sentCaption = "null";
/** The match is over: the camera rises toward the best-scoring living player and watches them. */
function victoryCamera(local: RosterEntry, dt: number) {
  frames60 = Math.min(dt * 60, 10);
  let best = -1, score = -999;
  for (const r of roster) {
    const o = HEADER + r.slot * PLAYER_STRIDE;
    if (o + PLAYER_STRIDE > cur!.length) continue;
    if (cur![o + P.SCORE] > score && cur![o + P.JOIN_STATE] === 1 && cur![o + P.HEALTH] > 0 && cur![o + P.DEAD_COUNTER] <= 0) { best = r.slot; score = cur![o + P.SCORE]; }
  }
  if (best < 0) return;
  if (gameOverTicks === 0) deathTarget.copy(camera.position);
  const i = gameOverTicks / 3, p = bodyAt(best, camW);
  camera.position.lerp(camV.set(p.x + 4 + 0.04 * i, p.y + 4 + 0.01 * i, p.z), ease(0.02));
  deathTarget.lerp(p, ease(0.045));
  camera.lookAt(deathTarget);
  gameOverTicks += frames60;
}
/** A dead player's body this frame. Returns whether it is drawn. */
function deadBody(r: RosterEntry, c: CharacterInstance, p: PlayerFrame, o: number, dt: number, timeScale: number, followed: RosterEntry | undefined, local: RosterEntry | undefined): boolean {
  let d = deaths.get(c);
  if (!d) {
    const { impulse, shock } = ragdollImpulse(o, p);
    d = { ragdoll: null, hidden: true, shock };
    deaths.set(c, d);
    const cc = cur!;
    // ev.io: a ragdoll only for a body drawn when it dies, and only if the camera sees it (or it is the
    // spectated first-person player, or the local player killed it); otherwise it is hidden
    camera.getWorldPosition(eyePos);
    const seen = !collision || collision.visible(eyePos, { x: cc[o + P.X], y: cc[o + P.Y] + 1, z: cc[o + P.Z] })
      || (mode === "first" && r === followed) || (local !== undefined && cc[o + P.DAMAGER_SLOT] === local.slot);
    // our own body too: hidden in first person, but ev.io ragdolls it and the death camera looks at it
    if ((c.object.visible || (mode === "first" && r === followed)) && seen && ragdollsOn && c.ragdollSpec && !(cc[o + P.FLAGS] & F.BOSS)) {
      try {
        c.object.updateMatrixWorld(true);
        d.ragdoll = new Ragdoll((cc[7] || GAME_GRAVITY) / GAME_GRAVITY, scene, c.ragdollSpec, c.object, collision, impulse, timeScale);
        d.hidden = false;
      } catch { d.ragdoll = null; }
    }
  }
  c.object.visible = !d.hidden;
  if (d.ragdoll && !(d.shock && cur![o + P.TICKS_SINCE_DEATH] < 22)) d.ragdoll.frame(timeScale, dt);
  return !d.hidden;
}
const tagged = new Set<string>();
const tagRoom: TagRoom = { teams: false, hideHealthBars: false, hideEnemyNonBossHealthBars: false, showEnemyBarsAfter: -1, ticksLeftInRound: 0, ticksPerSec: 20, localTeam: 0, localJoinState: -1 };
/** this frame's tags: name, model position, player scale, look; placed once the camera is */
const tagQueue: { name: string; x: number; y: number; z: number; scale: number; health: number; armor: number; friend: boolean; throughWalls: boolean }[] = [];
function updateTagRoom(local: RosterEntry | undefined) {
  const c = cur!, flags = c[3];
  tagRoom.teams = !!(flags & RF.TEAMS); tagRoom.hideHealthBars = !!(flags & RF.HIDE_HEALTH_BARS);
  tagRoom.hideEnemyNonBossHealthBars = !!(flags & RF.HIDE_ENEMY_NON_BOSS_BARS);
  tagRoom.ticksLeftInRound = c[4]; tagRoom.ticksPerSec = c[5] || 20; tagRoom.showEnemyBarsAfter = c[6];
  const o = local ? HEADER + local.slot * PLAYER_STRIDE : -1;
  tagRoom.localTeam = local ? local.team : 0;
  tagRoom.localJoinState = o >= 0 && o + PLAYER_STRIDE <= c.length ? c[o + P.JOIN_STATE] : -1;
}
function queueTag(r: RosterEntry, x: number, y: number, z: number, t: number) {
  const o = HEADER + r.slot * PLAYER_STRIDE, c = cur!;
  const q = prev && o + PLAYER_STRIDE <= prev.length && (prev[o + P.FLAGS] & F.PRESENT) ? prev : c;
  if (!tagged.has(r.id)) {
    if (!wantsTag({ team: r.team, boss: !!(c[o + P.FLAGS] & F.BOSS), joinState: c[o + P.JOIN_STATE] }, tagRoom, r.id === localId)) return;
    tagged.add(r.id);
  }
  const look = tagLook({ health0: q[o + P.HEALTH], health1: c[o + P.HEALTH], armor0: q[o + P.ARMOR], armor1: c[o + P.ARMOR], maxHealth: c[o + P.MAX_HEALTH], team: r.team, boss: !!(c[o + P.FLAGS] & F.BOSS) }, tagRoom, t);
  if (look) tagQueue.push({ name: r.name, x, y, z, scale: c[o + P.SCALE] || 1, ...look });
}
function drawTags() {
  if (!tags) return;
  tags.begin();
  if (tagsOn) for (const q of tagQueue) {
    const d = camera.position.distanceTo(tmpTag.set(q.x, q.y, q.z));
    tags.add(q.name, q.x, q.y + tagHeight(q.scale, GAME.PLAYER_HEIGHT), q.z, tagScale(camera.fov, d), q.health, q.armor, d >= BAR_MIN_DISTANCE, q.friend, q.throughWalls);
  }
  tags.end();
  tagQueue.length = 0;
}
const tmpTag = new THREE.Vector3();
const effectPlayer: EffectPlayer = { x: 0, y: 0, z: 0, scale: 1, health: 0, ticksSinceLastJump: 99999, airJumps: 0, wall: new THREE.Vector3() };
let roster: RosterEntry[] = [];
const characters = new Map<number, CharacterInstance>();
const templates = new Map<string, Promise<CharacterTemplate | null>>();
let loadedMap = "";
let mapObjects: THREE.Object3D[] = [];
let localId: string | null = null;
let followLocal = true;

// camera
let mode: "follow" | "first" | "free" = "follow";
let fixedPose: CameraPose | null = null;
// takeover (M3): the predicted local player, from the net worker; used while it keeps coming
let livePose: PoseMessage | null = null, livePoseAt = 0;
// first person (M3 step 3.3): the gun in hand, the eye's crouch easing, the player's view settings
const viewModel = new ViewModel();
let viewSettings: ViewMessage["settings"] = { fov: GAME.DEFAULT_FOV, horizontalFOV: false, zooms: {}, lowDetailWeapons: false, disableGunVisibilityADS: false, disableMuzzleFlash: false, disableBulletShells: false, disableGunSmoke: false, disableBulletTracers: false, disableBulletImpactSmoke: false, disableBulletSparks: false };
// bullets: the server's, queued until the view reaches their state; ours (the takeover) this frame
let bullets: Bullets | null = null;
// projectiles (step 3.7a): each tick's list, kept until the view has drawn past it
let projectiles: Projectiles | null = null, projectileTick = -1, projectilesMax = 0;
const projectilesByTick = new Map<number, ProjectileState[]>();
const NO_PROJECTILES: ProjectileState[] = [];
const pendingBullets: { tick: number; list: NewBullet[] }[] = [];
const ownShots: number[] = [];
// damage numbers (step 3.5b): the server's queued until the view reaches their state; ours at once
let hudPort: MessagePort | null = null, numbersShown = false, cssW = 1, cssH = 1;
const pendingNumbers: { tick: number; list: ServerNumber[] }[] = [];
const liveNumbers: { n: DamageNumber; at: number; angle: number }[] = [];
const numberFrustum = new THREE.Frustum(), numberMatrix = new THREE.Matrix4(), numberPos = new THREE.Vector3();
const bulletFrom = new THREE.Vector3();
let lastShots = -1;
let crouchTick = -1e9, poseTick = -1;
let armsAsked = false;
function loadArms() {
  if (armsAsked) return;
  armsAsked = true;
  const arm = (f: string) => fetchBytes(GAME.PUBLIC_DIR + "data/" + f).then((b) => buildWeaponTemplate(readObjectModel(b)));
  Promise.all([arm("leftarm.evobj"), arm("rightarm.evobj")]).then(([l, r]) => viewModel.setArms(l.object, r.object)).catch(() => { /* no arms: the gun alone */ });
}
/** The gun the local player holds in first person: ev.io's full model (LOD on low detail), or their weapon skin. */
function updateViewWeapon(weaponId: number) {
  const w = weapons[weaponId];
  if (!w || w.invisible || !localId) { viewWeaponPath = ""; viewModel.setWeapon("", new THREE.Group(), undefined, undefined); return; }
  const skinField = WEAPON_SKIN_FIELDS[weaponId], skin = skinField ? profiles[localId]?.[skinField] : undefined;
  const url = skin || (viewSettings.lowDetailWeapons ? w.lod : w.model);
  const path = withShader(pathOf(url), shaderOf(localId, weaponId === SWORD_ID ? "sword" : "gun"));
  if (viewWeaponPath === path) return;
  viewWeaponPath = path;
  loadArms();
  weaponTemplate(path).then((t) => { if (t && viewWeaponPath === path) viewModel.setWeapon(path, t.object, t.file.firstPersonOffset, w.fp); });
}
let viewWeaponPath = "";
let gunShown = false, fpFov = false, gunOn = true;
let trace: { frames: number; rows: number[][] } | null = null;
let crosshair: CrosshairMessage | null = null, nextCrosshair: CrosshairMessage | null = null;
let drawPlayers = true;
let drawWeapons = true;
let followIndex = 0;
let orbitYaw = 0, orbitPitch = -0.3, zoom = 1;
const freePos = new THREE.Vector3(0, 30, 0);

const post = (m: unknown) => (self as unknown as Worker).postMessage(m);

// ev.io's files: through the raw cache (assets/raw-cache.ts). Files asked for while the renderer
// starts are fetched at once (prefetch) and handed over on first use.
let raw: RawCache | null = null;
const prefetched = new Map<string, Promise<Uint8Array>>();
function prefetch(path: string) {
  if (!raw || prefetched.has(path)) return;
  const p = raw.bytes(path);
  p.catch(() => {}); // the user of the file sees the error
  prefetched.set(path, p);
}
function fetchBytes(path: string): Promise<Uint8Array> {
  fetchedFiles++;
  const p = prefetched.get(path);
  if (p) { prefetched.delete(path); return p; }
  return raw ? raw.bytes(path) : Promise.reject(new Error("not started"));
}
const billboards = new Billboards(fetchBytes);
const pathOf = (url: string) => { try { return new URL(url, "https://ev.io").pathname; } catch { return url; } };

// A map's file read, parsed, its collision grid built and its images decoded: none of it needs the
// renderer, so a map named while the renderer starts is prepared meanwhile.
interface PreparedMap { bytes: Uint8Array; map: MapFile; collision: CollisionWorld; images: Promise<MapImages>; fetchMs: number; parseMs: number }
const preparedMaps = new Map<string, Promise<PreparedMap>>();
function prepareMap(path: string): Promise<PreparedMap> {
  let p = preparedMaps.get(path);
  if (!p) {
    const t0 = performance.now();
    p = fetchBytes(path).then((bytes) => {
      const t1 = performance.now();
      const map = readMapFile(bytes);
      const collision = new CollisionWorld(collisionTriangles(map.rootObject, map.meshes));
      const images = decodeMapImages(map);
      images.catch(() => {});
      return { bytes, map, collision, images, fetchMs: Math.round(t1 - t0), parseMs: Math.round(performance.now() - t1) };
    });
    p.catch(() => {});
    preparedMaps.set(path, p);
  }
  return p;
}

async function loadMap(url: string, name: string) {
  if (loadedMap === url) return;
  loadedMap = url; mapName = name;
  mark("mapAsked");
  status = "loading map " + name;
  const asked = performance.now();
  const prep = prepareMap(pathOf(url));
  preparedMaps.delete(pathOf(url)); // used once (a later visit reads the raw cache again)
  const { bytes, map, collision: grid, images, fetchMs, parseMs } = await prep;
  for (const c of characters.values()) dropDeath(c);
  collision = grid;
  const t2 = performance.now();
  const maxTex = (renderer.backend as any).device?.limits?.maxTextureDimension2D ?? 4096;
  const built = await buildMapScene(map, { shadows, maxShadowMapSize: maxTex }, await images);
  shading = built.shading;
  billboards.fill(built.model).catch(() => {});
  const t3 = performance.now();
  // the previous map, if any (map change in a running game)
  for (const o of mapObjects) o.removeFromParent();
  mapObjects = [built.model, ...built.lights];
  sky = null;
  scene.add(built.model);
  viewModel.setLights(built.lights, built.shading.inverseStrength);
  for (const l of built.lights) { scene.add(l); const t = (l as THREE.DirectionalLight).target; if (t) { scene.add(t); mapObjects.push(t); } }
  scene.fogNode = built.fogNode;
  scene.background = built.background;
  if (built.sky) { sky = built.sky; scene.add(sky); mapObjects.push(sky); }
  camera.far = built.far; camera.near = built.near; camera.updateProjectionMatrix();
  const s = map.playerSpawns[0]?.position;
  if (s) freePos.set(-s.x, s.y + 10, s.z);
  mapStats = { ...built.stats, mb: +(bytes.length / 1048576).toFixed(1), fetchMs, parseMs, waitMs: Math.round(t2 - asked), buildMs: Math.round(t3 - t2) };
  pickups?.setMap((map.weaponSpawnsEx?.map((w) => w.position) ?? map.weaponSpawns ?? []).map((p) => new THREE.Vector3(-p.x, p.y, p.z)));
  await warmCharacters();
  status = "map ready";
  mark("mapReady");
}

// Shader warm-up. A frame that first draws a kind of object stops to build its pipelines (map,
// characters, effects: two frames of 60-90 ms right after the map showed). three's compileAsync
// was tried: in a worker it waits for frames between steps (no scheduler.yield there), several
// seconds per object, so a joining player would stay hidden that long. Instead the stall is moved
// into loading: before the map is called ready, the characters the game needs (the roster's skins
// and the default) are drawn with it for a few frames, behind the camera, where they are clipped
// away, and so are the empty effect batches. Later clones reuse those pipelines.
const warmed = new WeakSet<CharacterTemplate>();
let warmGroup: THREE.Group | null = null, warmDrawn: (() => void) | null = null, warmFrames = 0;
// frames the warm-up is drawn for: the map's first frame draws its shadow map, and the frame after
// it rebuilds the shadow receivers' pipelines once more
const WARM_FRAMES = 3;
// During the warm frames, batches with nothing to draw yet (muzzle flashes, smoke, pickups, glows)
// draw one instance at zero size, so their pipelines are built too. Returns them, to empty again.
const zero = new THREE.Matrix4().makeScale(0, 0, 0);
function forceBatches(): [THREE.InstancedMesh | THREE.Sprite, boolean][] {
  camera.updateMatrixWorld();
  warmGroup!.position.copy(camera.localToWorld(new THREE.Vector3(0, 0, 50))); // behind the camera
  const out: [THREE.InstancedMesh | THREE.Sprite, boolean][] = [];
  scene.traverse((o) => {
    const b = o as THREE.InstancedMesh | THREE.Sprite;
    if (b.count !== 0 || !((b as THREE.InstancedMesh).isInstancedMesh || (b as THREE.Sprite).isSprite)) return;
    if ((b as THREE.InstancedMesh).isInstancedMesh) { (b as THREE.InstancedMesh).setMatrixAt(0, zero); (b as THREE.InstancedMesh).instanceMatrix.needsUpdate = true; }
    // a sprite batch's first slot: zero size, or a sprite left over from an earlier frame (loading only)
    out.push([b, b.visible]); b.count = 1; b.visible = true;
  });
  return out;
}

async function warmCharacters() {
  const keys = new Set<string>([DEFAULT_SKIN]);
  for (const r of roster) keys.add(withShader(skinOf(r.id, false), shaderOf(r.id, "skin")));
  // the skins, and the pickup models the spawns asked for; never holding a map up long
  const all = Promise.all([Promise.all([...keys].map((k) => template(k))), pickups?.loaded()]).then(([ts]) => ts);
  const ts = await Promise.race([all, new Promise<null[]>((r) => setTimeout(() => r([]), 3000))]);
  const group = new THREE.Group(), made: CharacterInstance[] = [];
  for (const t of ts) {
    if (!t || warmed.has(t)) continue;
    warmed.add(t);
    const c = new CharacterInstance(t, false);
    setLayer(c.object, LAYER.PLAYERS);
    c.object.traverse((o) => { o.frustumCulled = false; });
    group.add(c.object);
    made.push(c);
  }
  if (!made.length) return;
  const t0 = performance.now();
  warmDrawn?.(); warmGroup?.removeFromParent(); // a warm-up for an earlier map, still waiting
  warmGroup = group; warmFrames = 0;
  scene.add(group);
  await new Promise<void>((r) => { warmDrawn = r; loop(); });
  loop();
  group.removeFromParent();
  for (const c of made) c.dispose();
  timeline.warm = [made.length, Math.round(performance.now() - t0)];
}

// ev.io's colour shaders (world/color-shaders.ts), from ev.io's skin list; loaded when first needed.
// Models are keyed by path and shader name ("path#name").
let shaderTable: Promise<Map<string, ColorShader>> | null = null;
const colorShaders = () => (shaderTable ??= fetchBytes("/all-skins").then((b) => parseColorShaders(JSON.parse(new TextDecoder().decode(b)))).catch(() => new Map()));
const withShader = (path: string, name: string | undefined) => (name ? path + "#" + name : path);
async function splitKey(key: string): Promise<[string, ColorShader | undefined]> {
  const i = key.indexOf("#");
  return i < 0 ? [key, undefined] : [key.slice(0, i), (await colorShaders()).get(key.slice(i + 1))];
}
const rosterById = new Map<string, RosterEntry>();
let pendingLooks: Record<number, import("../../world/src/projectiles.ts").ProjectileLook> | null = null;
/** A player's drawn model position (projectiles stuck on them), or the state's without a model. */
function drawnPlayerAt(id: string): THREE.Vector3 | null {
  const r = rosterById.get(id);
  if (!r) return null;
  const c = characters.get(r.slot);
  if (c?.object.visible) return c.object.position.clone();
  if (!cur) return null;
  const o = HEADER + r.slot * PLAYER_STRIDE;
  return o + PLAYER_STRIDE <= cur.length ? new THREE.Vector3(cur[o + P.X], cur[o + P.Y], cur[o + P.Z]) : null;
}
// ev.io: no shaders on a renamed player (name ≠ displayName); bots have their own user info
let forcedShaders: string | null = null;
const shaderOf = (id: string, part: "skin" | "gun" | "sword") =>
  forcedShaders !== null ? shaderName(forcedShaders, part) : rosterById.get(id)?.renamed ? undefined : shaderName(profiles[id]?.allColorShaders, part);

function template(skinKey: string): Promise<CharacterTemplate | null> {
  let t = templates.get(skinKey);
  if (!t) {
    const t0 = performance.now();
    t = splitKey(skinKey).then(([skinPath, shader]) => Promise.all([fetchBytes(skinPath), fetchBytes(DEFAULT_ANIM)])
      .then(async ([s, a]) => {
        const t1 = performance.now();
        const skin = readSkinnedModel(s), anim = readAnimationFile(a);
        const t2 = performance.now();
        const built = await buildCharacterTemplate(skin, anim, shading, shader);
        (timeline.templates as unknown as number[][] ?? ((timeline as any).templates = [])).push([Math.round(t1 - t0), Math.round(t2 - t1), Math.round(performance.now() - t2)]);
        return built;
      }))
      .catch((e) => { status = "character failed: " + e; return null; });
    templates.set(skinKey, t);
  }
  return t;
}
// ev.io: zombies wear the zombie skin; everyone else the skin from their user info, default_2 if none.
let profiles: Record<string, Record<string, string>> = {};
const skinOf = (id: string, zombie: boolean) => { const s = profiles[id]?.skinUrl; return zombie ? ZOMBIE_SKIN : s ? pathOf(s) : DEFAULT_SKIN; };

// Weapons in hand (ev.io's GameRenderer + setWeaponModel). A player whose weapon has no model keeps
// the previous one, as in ev.io (setWeaponModel(null) changes nothing).
let weapons: WeaponTable = {};
const weaponTemplates = new Map<string, Promise<WeaponTemplate | null>>();
const held = new Map<CharacterInstance, { path: string; object: THREE.Object3D | null; loading: string | null }>();
function weaponTemplate(key: string): Promise<WeaponTemplate | null> {
  let t = weaponTemplates.get(key);
  if (!t) {
    t = splitKey(key).then(([path, shader]) => fetchBytes(path).then((b) => buildWeaponTemplate(readObjectModel(b), shading, shader))).catch(() => null);
    weaponTemplates.set(key, t);
  }
  return t;
}
function updateHeldWeapon(c: CharacterInstance, id: string, weaponId: number) {
  const url = heldWeaponModel(weaponId, weapons, profiles[id]);
  if (!url) return;
  const path = withShader(pathOf(url), shaderOf(id, weaponId === SWORD_ID ? "sword" : "gun"));
  let h = held.get(c);
  if (!h) held.set(c, (h = { path: "", object: null, loading: null }));
  if (h.path === path || h.loading === path) return;
  h.loading = path;
  const defaultSword = weaponId === SWORD_ID && !profiles[id]?.swordSkinUrl;
  weaponTemplate(path).then((t) => {
    if (h!.loading !== path) return; // another weapon since
    h!.loading = null;
    if (!t || !characters.has(slotOf.get(c) ?? -1)) return;
    const w = attachWeapon(c.object, t, defaultSword);
    if (!w) return; // ev.io: a model without its bind bone is not shown, and the current one stays
    setLayer(w, LAYER.PLAYERS);
    h!.object?.removeFromParent();
    h!.object = w; h!.path = path;
  });
}
const SWORD_ID = 262;
const slotOf = new Map<CharacterInstance, number>();
const characterSkin = new Map<number, string>();
const pending = new Map<number, string>();
function ensureCharacter(slot: number, id: string, zombie: boolean) {
  const skin = withShader(skinOf(id, zombie), shaderOf(id, "skin"));
  if (characterSkin.get(slot) === skin || pending.get(slot) === skin) return;
  pending.set(slot, skin);
  template(skin).then((t) => t ?? template(DEFAULT_SKIN)).then((t) => {
    if (pending.get(slot) !== skin) return; // asked for another skin meanwhile
    pending.delete(slot);
    if (!t) return;
    const old = characters.get(slot);
    if (old) { dropDeath(old); old.dispose(); held.delete(old); slotOf.delete(old); effects?.dropFeet(old); }
    const c = new CharacterInstance(t, zombie);
    setLayer(c.object, LAYER.PLAYERS);
    characters.set(slot, c);
    mark("firstCharacter");
    slotOf.set(c, slot);
    characterSkin.set(slot, skin);
    scene.add(c.object);
  });
}

function onWorld(m: WorldMessage) {
  if (m.type === "local") localId = m.id;
  if (m.type === "look") { onLook(m); return; }
  if (m.type === "pose") { livePose = m; livePoseAt = performance.timeOrigin + performance.now(); return; }
  if (m.type === "shots") { ownShots.push(...m.rays); if (m.numbers && hudPort) for (const n of m.numbers) addNumber(n); return; }
  else if (m.type === "profiles") profiles = m.profiles;
  else if (m.type === "weapons") { weapons = m.weapons; pickups?.refresh(weapons); if (projectiles && m.projectiles) projectiles.looks = m.projectiles; else if (m.projectiles) pendingLooks = m.projectiles; }
  else if (m.type === "spawns") pickups?.setSpawns(m.spawns, m.gameModeId, weapons);
  else if (m.type === "map") loadMap(mapOverride || m.url, mapOverride ? pathOf(mapOverride) : m.name).catch((e) => { status = "map failed: " + e; });
  else if (m.type === "roster") {
    roster = m.roster;
    rosterById.clear();
    for (const r of roster) rosterById.set(r.id, r);
    for (const id of tagged) if (!roster.some((r) => r.id === id)) tagged.delete(id);
    const slots = new Set(roster.map((r) => r.slot));
    for (const [slot, c] of characters) if (!slots.has(slot)) { c.dispose(); held.delete(c); slotOf.delete(c); effects?.dropFeet(c); flashes?.drop(c); dropDeath(c); characters.delete(slot); characterSkin.delete(slot); }
  } else if (m.type === "tick") { if (m.projectiles) projectilesByTick.set(m.tick, m.projectiles); if (projectilesByTick.size > 60) for (const k of projectilesByTick.keys()) { if (k < m.tick - 50) projectilesByTick.delete(k); else break; }
    clock.push(m.buffer, m.sync); if (m.bullets) { pendingBullets.push({ tick: m.tick, list: m.bullets }); if (pendingBullets.length > 40) pendingBullets.shift(); }
    if (m.numbers && hudPort) { pendingNumbers.push({ tick: m.tick, list: m.numbers }); if (pendingNumbers.length > 40) pendingNumbers.shift(); } }
}

const frame: PlayerFrame = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, vx: 0, vz: 0, scale: 1, crouching: false, grounded: true, sprinting: false, ticksSinceLastShot: 99, bounceStrength: 0, zombie: false };
const lerpAngle = (a: number, b: number, t: number) => a + (b - a) * t; // ev.io lerps yaw linearly too

function playerAt(slot: number, t: number): PlayerFrame | null {
  if (!cur) return null;
  const o = HEADER + slot * PLAYER_STRIDE;
  if (o + PLAYER_STRIDE > cur.length) return null;
  const flags = cur[o + P.FLAGS];
  if (!(flags & F.PRESENT) || !(flags & F.IN_GAME)) return null;
  const hasPrev = !!prev && o + PLAYER_STRIDE <= prev.length && (prev[o + P.FLAGS] & F.PRESENT) !== 0;
  const a = hasPrev ? prev! : cur;
  const snap = !hasPrev || flags & F.JUST_TELEPORTED || cur[o + P.TICKS_SINCE_RESPAWN] < 2 || a[o + P.HEALTH] <= 0;
  const k = snap ? 1 : t;
  frame.x = a[o + P.X] + (cur[o + P.X] - a[o + P.X]) * k;
  frame.y = a[o + P.Y] + (cur[o + P.Y] - a[o + P.Y]) * k;
  frame.z = a[o + P.Z] + (cur[o + P.Z] - a[o + P.Z]) * k;
  frame.yaw = lerpAngle(a[o + P.YAW], cur[o + P.YAW], hasPrev ? t : 1);
  frame.pitch = lerpAngle(a[o + P.PITCH], cur[o + P.PITCH], hasPrev ? t : 1);
  frame.vx = cur[o + P.VX]; frame.vz = cur[o + P.VZ];
  frame.scale = cur[o + P.SCALE] || 1;
  frame.crouching = (flags & F.CROUCHING) !== 0; frame.grounded = (flags & F.GROUNDED) !== 0;
  frame.sprinting = (flags & F.SPRINTING) !== 0; frame.zombie = (flags & F.ZOMBIE) !== 0;
  frame.ticksSinceLastShot = cur[o + P.TICKS_SINCE_LAST_SHOT]; frame.bounceStrength = cur[o + P.BOUNCE_STRENGTH];
  return frame;
}

let last = performance.now(), frames = 0, frameMsSum = 0, renderMsSum = 0, gpuFrames = 0, statsAt = performance.now();
// stutter (M4 4.4): per second, the longest time between two frames' starts, the longest frame's own
// work, frames whose work took over 25 ms, and files fetched (new skins, weapons: their first draw compiles)
let gapMax = 0, workMax = 0, slowFrames = 0, fetchedFiles = 0, frameStartAt = 0;
let updateMsSum = 0;
// perf: how often each character is posed. Players are not in the shadow map, so one off screen (or
// hidden) needs no pose until it is seen again; on screen, far ones are posed less often.
const viewFrustum = new THREE.Frustum(), viewMatrix = new THREE.Matrix4(), bodySphere = new THREE.Sphere();
const POSE_NEAR = 20, POSE_MID = 50; // metres: every frame / at most 60 Hz / at most 30 Hz beyond
function poseInterval(c: CharacterInstance, scale: number): number {
  if (!c.object.visible) return Infinity;
  bodySphere.center.copy(c.object.position); bodySphere.center.y += 1.4 * scale;
  bodySphere.radius = 2.5 * scale;
  if (!viewFrustum.intersectsSphere(bodySphere)) return Infinity;
  const d = bodySphere.center.distanceTo(camera.position);
  return d < POSE_NEAR ? 0 : d < POSE_MID ? 1 / 60 : 1 / 30;
}
/**
 * ev.io's BulletRenderer.renderFrame: the server's new bullets once the view has their state (not our
 * own while we play: ours come from our shots, as ev.io's own come from its predicted ones), drawn
 * from the shooter's gun; then our shots this frame from the first-person gun; then every bullet moves.
 */
/** A damage number starts if its point is in view (ev.io's playerIsInView), drifting a random way. */
function addNumber(n: DamageNumber) {
  camera.updateMatrixWorld();
  numberFrustum.setFromProjectionMatrix(numberMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  if (!numberFrustum.containsPoint(numberPos.set(n.x, n.y, n.z))) return;
  liveNumbers.push({ n, at: performance.now(), angle: Math.random() * 2 * Math.PI });
  if (liveNumbers.length > 32) liveNumbers.shift();
}
/**
 * The damage numbers: the server's whose state the view reached (if the camera sees the target's
 * middle), then every live one placed on the screen and sent to the HUD worker, which draws them;
 * an empty list once the last is gone.
 */
function drawNumbers() {
  const shown = cur ? cur[0] : -Infinity;
  while (pendingNumbers.length && pendingNumbers[0].tick <= shown) {
    for (const s of pendingNumbers.shift()!.list) {
      const o = camera.position, d = numberPos.set(s.eye[0] - o.x, s.eye[1] - o.y, s.eye[2] - o.z), len = d.length();
      if (collision && len > 0.01 && collision.raycast({ x: o.x, y: o.y, z: o.z }, { x: d.x / len, y: d.y / len, z: d.z / len }, len - 0.05)) continue;
      addNumber(s.n);
    }
  }
  if (!liveNumbers.length && !numbersShown) return;
  camera.updateMatrixWorld();
  const now = performance.now(), list: ScreenNumber[] = [];
  for (let i = liveNumbers.length - 1; i >= 0; i--) {
    const { n, at, angle } = liveNumbers[i];
    const dist = numberPos.set(n.x, n.y, n.z).distanceTo(camera.position);
    numberPos.project(camera);
    const placed = numberPos.z < 1 ? placeNumber(n, numberPos.x, numberPos.y, Math.max(dist, 0.1), camera.fov, cssW, cssH, now - at, angle) : null;
    if (placed) list.push(placed); else if (now - at > 600) liveNumbers.splice(i, 1);
  }
  hudPort!.postMessage({ type: "numbers", list } satisfies NumbersMessage);
  numbersShown = list.length > 0;
}

function drawBullets(b: Bullets, now: number, timeScale: number, takingOver: boolean, followedId: string | undefined) {
  b.raycast = collision ? (o, d, max) => collision!.raycast(o, d, max) : null;
  b.settings = { tracers: !viewSettings.disableBulletTracers, smoke: !viewSettings.disableBulletImpactSmoke, sparks: !viewSettings.disableBulletSparks };
  const shown = cur ? cur[0] : -Infinity;
  while (pendingBullets.length && pendingBullets[0].tick <= shown) {
    for (const nb of pendingBullets.shift()!.list) {
      if (takingOver && nb.owner === localId) continue;
      const r = rosterById.get(nb.owner);
      if (!r || !cur) continue;
      const o = HEADER + r.slot * PLAYER_STRIDE;
      const look = weapons[cur[o + P.EQUIPPED_WEAPON]]?.bullet;
      if (!look) continue;
      const c = characters.get(r.slot);
      const gun = c?.object.visible ? held.get(c)?.object?.getObjectByName("BIND_BULLET") : undefined;
      const eye = { x: nb.origin[0], y: nb.origin[1], z: nb.origin[2] }, dir = { x: nb.direction[0], y: nb.direction[1], z: nb.direction[2] };
      const from = gun ? gun.getWorldPosition(bulletFrom) : mode === "first" && nb.owner === followedId && gunShown ? viewModel.muzzle(bulletFrom) : null;
      b.fire(look, eye, dir, from, now, timeScale);
    }
  }
  if (ownShots.length) {
    const look = livePose ? weapons[livePose.cur.equippedWeaponId]?.bullet : undefined;
    const from = takingOver && gunShown ? viewModel.muzzle(bulletFrom) : null;
    if (look) for (let i = 0; i + 5 < ownShots.length; i += 6)
      b.fire(look, { x: ownShots[i], y: ownShots[i + 1], z: ownShots[i + 2] }, { x: ownShots[i + 3], y: ownShots[i + 4], z: ownShots[i + 5] }, from, now, timeScale);
    ownShots.length = 0;
  }
  b.group.visible = effectsOn; // world effects: not hidden with the players
  b.render(now, camera.position, timeScale);
}

let gpuTiming = false, gpuMs: number | undefined, gpuSum = 0, gpuN = 0, resolving = false;
// the draw loop: started by init, paused by a draw message
let drawOn = true, looping = false, loopOn = false;
// drawn while shown, and while a map's warm-up waits for its frames (hidden or not)
function loop() {
  const on = looping && (drawOn || !!warmDrawn);
  if (on !== loopOn) { loopOn = on; renderer.setAnimationLoop(on ? render : null); }
}
function render() {
  renderer.info.reset(); // counts the frame's passes together (world, then the gun)
  const now = performance.now(), dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  clock.frame(now);
  prev = clock.view0; cur = clock.view1;
  const t = clock.subtick; // not clamped, as ev.io's subtickTime
  const localNow = clock.ticks + t;
  const newTick = clock.ticks !== effectsTick;
  effectsTick = clock.ticks;
  const timeScale = cur ? cur[1] || 1 : 1;
  let takingOver = false;
  const f = localNow; // ev.io's localTickExact: keeps counting when no packet comes (ViewClock)
  const local = followLocal && localId !== null ? roster.find((r) => r.id === localId) : undefined;
  const followed = local ?? (roster.length ? roster[((followIndex % roster.length) + roster.length) % roster.length] : undefined);
  let eye: PlayerFrame | null = null;
  if (cur) updateTagRoom(localId !== null ? roster.find((r) => r.id === localId) : undefined);
  flashes?.begin();

  for (const r of roster) {
    const p = playerAt(r.slot, t);
    const alive = p && (cur![HEADER + r.slot * PLAYER_STRIDE + P.HEALTH] > 0);
    const c = characters.get(r.slot);
    if (newTick && effects && p && prev && alive) {
      // ev.io: once per new tick, players in both states, from the newer one
      const o = HEADER + r.slot * PLAYER_STRIDE;
      if (o + PLAYER_STRIDE <= prev.length && (prev[o + P.FLAGS] & F.PRESENT)) {
        const e = effectPlayer;
        e.x = cur![o + P.X]; e.y = cur![o + P.Y]; e.z = cur![o + P.Z]; e.scale = cur![o + P.SCALE] || 1; e.health = cur![o + P.HEALTH];
        e.ticksSinceLastJump = cur![o + P.TICKS_SINCE_LAST_JUMP]; e.airJumps = cur![o + P.AIR_JUMPS];
        e.wall.set(cur![o + P.WALL_X], cur![o + P.WALL_Y], cur![o + P.WALL_Z]);
        effects.onTick(e, clock.ticks, timeScale);
      }
    }
    // tags stand on the drawn model (after it moves this frame), or on the player's position without one
    if (p && !alive && c && drawPlayers) {
      const o = HEADER + r.slot * PLAYER_STRIDE;
      deadBody(r, c, p, o, dt, timeScale, followed, local);
      effects?.feet(c, c.feet, 0, 0, 1, timeScale, false);
      flashes?.frame(c, cur![o + P.TICKS_SINCE_LAST_SHOT], true, null, p.scale, f, false);
      continue;
    }
    if (c && alive) dropDeath(c);
    if (!p || !alive || !drawPlayers) {
      if (p) queueTag(r, p.x, p.y, p.z, t); if (c) { if (!alive) dropDeath(c); c.object.visible = false; effects?.feet(c, c.feet, 0, 0, 1, timeScale, false); } continue; }
    if (r === followed) eye = { ...p };
    ensureCharacter(r.slot, r.id, p.zombie);
    if (!c) { queueTag(r, p.x, p.y, p.z, t); continue; }
    // first person, or ev.io's own camera (a fixed pose): the eye's own body is not drawn
    c.object.visible = !((mode === "first" || (fixedPose && r === local)) && r === followed);
    const o = HEADER + r.slot * PLAYER_STRIDE;
    effects?.feet(c, c.feet, cur![o + P.TICKS_SINCE_LAST_JUMP], t % 1, p.scale, timeScale, c.object.visible);
    const u0 = performance.now();
    c.update(p, f, dt, timeScale, poseInterval(c, p.scale));
    updateMsSum += performance.now() - u0;
    if (c.object.visible) queueTag(r, c.object.position.x, c.object.position.y, c.object.position.z, t);
    else if (!(mode === "first" && r === followed)) queueTag(r, p.x, p.y, p.z, t);
    if (c.landed) effects?.onLand(cur![o + P.X], cur![o + P.Y], cur![o + P.Z], p.scale, clock.ticks, timeScale);
    if (drawWeapons) updateHeldWeapon(c, r.id, cur![HEADER + r.slot * PLAYER_STRIDE + P.EQUIPPED_WEAPON]);
    if (flashes) {
      const wid = cur![o + P.EQUIPPED_WEAPON];
      flashes.frame(c, cur![o + P.TICKS_SINCE_LAST_SHOT], !weapons[wid] || weapons[wid].melee, drawWeapons ? held.get(c)?.object ?? null : null, p.scale, f, c.object.visible);
    }
  }

  flashes?.end();
  if (effects) { effects.group.visible = drawPlayers && effectsOn; effects.render(localNow); }
  if (pickups && cur) pickups.frame(cur[0] + t, timeScale); // ev.io: serverTick + lerpTime

  camBranch = "other";
  // the death and victory cameras start over each time
  if (!(mode === "first" && local && cur && cur[8] === 1)) gameOverTicks = 0;
  const localJoin = mode === "first" && local && cur ? cur[HEADER + local.slot * PLAYER_STRIDE + P.JOIN_STATE] : -1;
  const spectate = localJoin === 2 || localJoin === 3 || (localJoin === 4 && !!(cur![3] & RF.SURVIVAL));
  if (localJoin !== 4 || spectate) deathCamOn = false;
  if (!spectate) { if (specOn) specLeash = 8; specOn = false; spectating = null; }
  if (fixedPose) {
    camera.position.set(...fixedPose.position);
    camera.quaternion.set(...fixedPose.quaternion);
    if (camera.fov !== fixedPose.fov) { camera.fov = fixedPose.fov; camera.updateProjectionMatrix(); }
  } else if (mode === "first" && local && cur && cur[8] === 1) {
    // the match is over: ev.io's victory camera on the best living player
    victoryCamera(local, dt); camBranch = "victory";
  } else if (spectate) {
    // dead in survival, or out of the match: ev.io's spectator camera
    spectatorCamera(local!, dt); camBranch = "spectate";
  } else if (localJoin === 4) {
    // we are dead and wait to respawn: ev.io's death camera
    deathCamera(local!, dt); camBranch = "death";
  } else if (mode === "first" && livePose && followed === local && performance.timeOrigin + performance.now() - livePoseAt < 250) {
    takingOver = true;
    // our own prediction, drawn one tick behind as ev.io draws it: lerp(previous tick, last tick)
    // past 1 (up to half a tick) the motion goes on at the tick's velocity: the next tick is computed on
    // the page's frame and handed over between threads, so it comes a few ms after a frame of ours wanted
    // it; capped at 1 the camera stood still for that frame and jumped the next (M4 4.4 stutter)
    const lp = livePose, lerp = Math.min(1.5, Math.max(0, (performance.timeOrigin + performance.now() - lp.at) / lp.period));
    const newTick = lp.tick !== poseTick;
    poseTick = lp.tick;
    if (newTick && lp.cur.crouching !== lp.prev.crouching) crouchTick = lp.tick;
    const f: FpFrame = { cur: lp.cur, prev: lp.prev, tick: lp.tick, lerp, newTick, timeScale, yaw: lp.yaw, pitch: lp.pitch, held: new Set(lp.held) };
    placeEye(camera, f, crouchTick);
    const zoom = zoomLevel(lp.cur, lerp, timeScale), weapon = weapons[lp.cur.equippedWeaponId]?.fp;
    const fov = fieldOfView(viewSettings, weapon, zoom, camera.aspect);
    if (fov !== camera.fov) { camera.fov = fov; camera.updateProjectionMatrix(); }
    // a switch shows the old weapon until half way (ev.io's FirstPersonRenderer)
    const c0 = lp.cur, shown = c0.switchCountdown > 0.5 * c0.switchDuration ? c0.oldEquippedWeaponId : c0.equippedWeaponId;
    updateViewWeapon(shown);
    camera.updateMatrixWorld();
    const shot = lastShots >= 0 && lp.shots > lastShots;
    lastShots = lp.shots;
    gunShown = gunOn && viewModel.frame(f, camera, zoom, {
      hideWhenAiming: viewSettings.disableGunVisibilityADS, sees: collision ? (a, b) => collision!.visible(a, b) : null,
      shot, melee: !!weapons[shown]?.melee, muzzleFlash: !viewSettings.disableMuzzleFlash, shells: !viewSettings.disableBulletShells,
    }, dt * 1000);
    if (viewModel.smoke.pending) {
      viewModel.smoke.pending = false;
      if (!viewSettings.disableGunSmoke) effects?.gunSmoke(viewModel.smoke.at, viewModel.smoke.forward, localNow, timeScale);
    }
    fpFov = true;
    const c = lp.cur;
    nextCrosshair = crosshairState({ health: c.health, examining: c.examining, spread: c.spread, zoomImg: !!weapon?.zoomImg, zooming: c.zooming, scopeLerp: Math.max(0, Math.min(0.3 * (lerp + c.ticksSinceSwitchedZoom), 1)), noDefault: !!weapon?.noDefaultCrosshair, fov: camera.fov });
  } else if (mode === "free" || !eye) {
    camera.position.copy(freePos);
    camera.rotation.set(orbitPitch, orbitYaw, 0);
  } else if (mode === "first") {
    camera.position.set(eye.x, eye.y + (eye.crouching ? GAME.PLAYER_HEIGHT_DUCKED_CAMERA : GAME.PLAYER_HEIGHT_CAMERA), eye.z);
    camera.rotation.set(eye.pitch, eye.yaw, 0);
  } else {
    // third person behind the player, ev.io's offsets; drag turns around the player
    const yaw = eye.yaw + orbitYaw, pitch = Math.max(-1.4, Math.min(1.4, eye.pitch * 0.5 + orbitPitch + 0.3));
    camera.rotation.set(pitch, yaw, 0);
    const back = new THREE.Vector3(GAME.THIRD_PERSON_CAM_OFFSET_X, 0, GAME.THIRD_PERSON_CAM_DIST * zoom).applyEuler(camera.rotation);
    camera.position.set(eye.x, eye.y + GAME.PLAYER_HEIGHT_CAMERA + GAME.THIRD_PERSON_CAM_OFFSET_Y, eye.z).add(back);
  }
  if (sky) sky.position.copy(camera.position);
  if (bullets) drawBullets(bullets, localNow, timeScale, takingOver, followed?.id);
  if (projectiles && cur) {
    const serverTick = cur[0], newProjectileTick = serverTick !== projectileTick;
    projectileTick = serverTick;
    projectiles.group.visible = effectsOn;
    projectiles.frame({ prev: (prev && projectilesByTick.get(prev[0])) || NO_PROJECTILES, cur: projectilesByTick.get(serverTick) ?? NO_PROJECTILES, serverTick, newTick: newProjectileTick,
      lerp: Math.max(0, Math.min(1, t)), now: localNow, dt, timeScale, camera, localId, playerAt: drawnPlayerAt });
    projectilesMax = Math.max(projectilesMax, projectiles.count);
  }
  drawTags();
  if (hudPort) drawNumbers();
  // the spectator caption, when it changes
  const followedSlot = spectating && !spectatingFree ? roster.find((r) => r.id === specFollow)?.slot : undefined;
  const caption = spectating === null ? null : { name: spectatingFree ? "" : spectating, freeKey: !spectatingFree && !!cur && !!(cur[3] & RF.FREE_SPEC_CAM), health: followedSlot === undefined || !cur ? null : +Math.max(0, Math.min(1, cur[HEADER + followedSlot * PLAYER_STRIDE + P.HEALTH])).toFixed(2) };
  const captionKey = JSON.stringify(caption);
  if (hudPort && captionKey !== sentCaption) { sentCaption = captionKey; hudPort.postMessage({ type: "spectating", caption } satisfies SpectatingMessage); }

  const forced = warmGroup ? forceBatches() : null;
  // (forced: the batches drawn at zero size for the warm-up, and whether each was visible)
  const r0 = performance.now();
  if (!sameCrosshair(crosshair, nextCrosshair)) { crosshair = nextCrosshair; post(crosshair ?? { type: "crosshair", hide: true }); }
  nextCrosshair = null;
  if (!fpFov && !fixedPose && camera.fov !== GAME.DEFAULT_FOV) { camera.fov = GAME.DEFAULT_FOV; camera.updateProjectionMatrix(); }
  fpFov = false;
  if (trace) {
    let other: number[] | null = null;
    for (const r of roster) { const c = characters.get(r.slot); if (c && c.object.visible && r.id !== localId) { other = [r.id as unknown as number, c.object.position.x, c.object.position.y, c.object.position.z]; break; } }
    // [time since the epoch (ms), camera x, y, z, yaw, then the other player: id, x, y, z]
    trace.rows.push([performance.timeOrigin + now, camera.position.x, camera.position.y, camera.position.z, camera.rotation.y, ...(other ?? [])]);
    if (trace.rows.length >= trace.frames) { post({ type: "trace", rows: trace.rows } as any); trace = null; }
  }
  renderer.render(scene, camera);
  if (gunShown) viewModel.render(renderer, camera); else viewModel.hide();
  gunShown = false;
  if (forced) for (const [o, visible] of forced) { o.count = 0; o.visible = visible; }
  if (warmGroup && ++warmFrames >= WARM_FRAMES) { warmGroup = null; warmDrawn?.(); warmDrawn = null; }
  const r1 = performance.now();
  if (r1 - now > 50 && r1 < 20000) (timeline.long ??= []).push([Math.round(now), Math.round(r1 - now)]);
  if (status === "map ready") mark("firstMapFrame");
  if (characters.size) mark("firstPlayerFrame");
  viewMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  viewFrustum.setFromProjectionMatrix(viewMatrix, renderer.coordinateSystem);
  renderMsSum += r1 - r0; frameMsSum += r1 - now;
  if (frameStartAt) gapMax = Math.max(gapMax, now - frameStartAt);
  frameStartAt = now; workMax = Math.max(workMax, r1 - now); if (r1 - now > 25) slowFrames++;
  frames++; gpuFrames++;
  if (gpuTiming && !resolving && gpuFrames >= 10) {
    // r184 gives the GPU time of the last frame resolved (all its passes); sampled every 10 frames
    gpuFrames = 0; resolving = true;
    renderer.resolveTimestampsAsync(THREE.TimestampQuery.RENDER).then((ms) => { if (typeof ms === "number" && ms > 0) { gpuSum += ms; gpuN++; } }).finally(() => { resolving = false; });
  }
  if (now - statsAt >= 1000) {
    const info = renderer.info.render;
    const s: RenderStats = {
      type: "stats", backend, fps: Math.round((frames * 1000) / (now - statsAt)), frameMs: +(frameMsSum / frames).toFixed(2),
      gapMax: Math.round(gapMax), workMax: Math.round(workMax), slowFrames, fetchedFiles,
      renderMs: +(renderMsSum / frames).toFixed(2), updateMs: +(updateMsSum / frames).toFixed(2), mixerMs: +(CharacterInstance.mixerMs / frames).toFixed(2), gpuMs: gpuMs === undefined ? undefined : +gpuMs.toFixed(2),
      gpuTimer: gpuTiming ? ((renderer.backend as any).device?.features?.has("timestamp-query") ? "timestamp-query" : "unavailable") : undefined,
      drawCalls: info.drawCalls, triangles: info.triangles, players: characters.size, map: mapName, status, mapStats,
      following: followed?.name, mode, pickups: pickups ? { shown: pickups.shown.length, draws: pickups.draws } : undefined,
      tags: tags ? { shown: tags.shown, draws: tags.draws } : undefined,
      flashes: flashes ? { shown: flashes.shown, draws: flashes.draws, fired: flashes.fired } : undefined,
      ragdolls: [...deaths.values()].filter((d) => d.ragdoll).length, dead: deaths.size, collisionTris: collision?.triangleCount, billboards: { slots: billboards.slots, shown: billboards.shown }, projectiles: projectiles?.count, projectilesMax, timeline, rawCache: raw?.stats,
    };
    post(s);
    frames = 0; frameMsSum = 0; renderMsSum = 0; updateMsSum = 0; CharacterInstance.mixerMs = 0; statsAt = now;
    gapMax = 0; workMax = 0; slowFrames = 0; fetchedFiles = 0;
    if (gpuN) { gpuMs = gpuSum / gpuN; gpuSum = 0; gpuN = 0; }
  }
}

// Load timeline (ms since the worker started): where the time to the first drawn game goes.
// long: frames over 50 ms in the first 20 s (pipeline compiles, uploads), as [at, ms].
const timeline: Record<string, number> & { long?: number[][]; warm?: number[] } = {};
const mark = (name: string) => { timeline[name] ??= Math.round(performance.now()); };

async function init(m: InitMessage) {
  mark("init");
  assetBase = m.assetBase;
  hudPort = m.hud ?? null; cssW = m.width; cssH = m.height;
  raw = new RawCache((p) => assetBase + p, m.rawCache !== false);
  mapOverride = m.mapOverride ?? "";
  // while the renderer starts (up to seconds): keep the world's messages, and fetch what they name
  const early: WorldMessage[] = [];
  m.world.onmessage = (e) => {
    const w = e.data as WorldMessage;
    early.push(w);
    if (w.type === "map") prepareMap(pathOf(mapOverride || w.url));
    else if (w.type === "profiles") for (const p of Object.values(w.profiles)) if (p.skinUrl) prefetch(pathOf(p.skinUrl));
  };
  prefetch(DEFAULT_SKIN); prefetch(DEFAULT_ANIM);
  renderer = new THREE.WebGPURenderer({ canvas: m.canvas as unknown as HTMLCanvasElement, antialias: true, forceWebGL: m.forceWebGL, trackTimestamp: !!m.gpuTiming });
  gpuTiming = !!m.gpuTiming;
  await renderer.init();
  mark("renderer");
  backend = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? "WebGPU" : "WebGL 2";
  shadows = m.shadows;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.VSMShadowMap;
  applyLegacyColour(renderer);
  renderer.info.autoReset = false;
  resize(m.width, m.height, m.dpr);
  effects = new PlayerEffects(scene, fetchBytes);
  bullets = new Bullets(scene, fetchBytes);
  projectiles = new Projectiles(scene, fetchBytes, weaponTemplate);
  if (pendingLooks) { projectiles.looks = pendingLooks; pendingLooks = null; }
  loadPublicTexture(fetchBytes, "muzzleflash.png").then((t) => viewModel.setFlashTexture(t)).catch(() => { /* no flash */ });
  tags = new NameTags(scene);
  flashes = new MuzzleFlashes(scene, Promise.all([loadPublicTexture(fetchBytes, "enemy_muzzle_flash.png"), loadPublicTexture(fetchBytes, "enemy_muzzle_flash_side.png")]).catch(() => null));
  pickups = new Pickups(scene, weaponTemplate, GAME.PUBLIC_DIR, pathOf, loadPublicTexture(fetchBytes, "white_light.png").catch(() => null));
  m.world.onmessage = (e) => onWorld(e.data as WorldMessage);
  for (const w of early.splice(0)) onWorld(w);
  looping = true;
  loop();
  mark("loop");
}

function resize(w: number, h: number, dpr: number) {
  cssW = w; cssH = h;
  renderer.setPixelRatio(dpr);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}

self.onmessage = (e: MessageEvent<RenderIn>) => {
  const m = e.data;
  if (m.type === "init") init(m).catch((err) => post({ type: "error", message: String(err?.stack ?? err) }));
  else if (m.type === "resize") resize(m.width, m.height, m.dpr);
  else if (m.type === "draw") { drawOn = m.on; loop(); }
  else if (m.type === "perf") {
    if (m.shadows !== undefined) for (const o of mapObjects) if ((o as THREE.DirectionalLight).isDirectionalLight && (o as any).userData.castsShadow !== false) {
      const l = o as THREE.DirectionalLight;
      l.userData.castsShadow ??= l.castShadow;
      if (l.userData.castsShadow) { l.castShadow = m.shadows; l.shadow.needsUpdate = true; }
    }
    if (m.pickups !== undefined && pickups) pickups.group.visible = m.pickups;
    if (m.gun !== undefined) gunOn = m.gun;
    if (m.effects !== undefined) effectsOn = m.effects;
    if (m.colorShaders !== undefined) forcedShaders = m.colorShaders;
    if (m.tags !== undefined) tagsOn = m.tags;
    if (m.ragdolls !== undefined) ragdollsOn = m.ragdolls;
    if (m.map !== undefined) for (const o of mapObjects) if (!(o as THREE.Light).isLight) o.visible = m.map;
  }
  else if (m.type === "trace") trace = { frames: m.frames, rows: [] };
  else if (m.type === "probe") {
    const players: Record<string, { pos: number[]; visible: boolean }> = {};
    for (const r of roster) {
      const c = characters.get(r.slot);
      if (c) players[r.id] = { pos: c.object.position.toArray().map((v) => +v.toFixed(3)), visible: c.object.visible };
    }
    post({ type: "probe", players, billboards: billboards.spots(), ragdolls: [...deaths.values()].filter((d) => d.ragdoll).map((d) => d.ragdoll!.position(new THREE.Vector3()).toArray()), camBranch, spec: { on: specOn, follow: specFollow, free: specFree, looks: specLooks, yaw: +specYaw.toFixed(2), pitch: +specPitch.toFixed(2), held: [...specHeld] }, victors: cur ? roster.map((r) => { const o = HEADER + r.slot * PLAYER_STRIDE; return [r.slot, cur![o + P.SCORE], cur![o + P.JOIN_STATE], cur![o + P.HEALTH], cur![o + P.DEAD_COUNTER]]; }) : null, gameOverTicks, deathTarget: deathTarget.toArray(), glow: pickups?.debug(), pickups: pickups?.shown.map((p) => [p.x, p.y, p.z]) ?? [], clock: { ticks: clock.ticks, skipped: clock.skipped, starved: clock.starved, subtick: +clock.subtick.toFixed(3), view0: clock.view0?.[0], view1: clock.view1?.[0] }, camera: { position: camera.position.toArray().map((v) => +v.toFixed(3)), rotation: [+camera.rotation.x.toFixed(3), +camera.rotation.y.toFixed(3)], fov: +camera.fov.toFixed(2), mode, live: !!livePose, zooming: livePose?.cur.zooming, weapon: livePose?.cur.equippedWeaponId, fp: livePose ? weapons[livePose.cur.equippedWeaponId]?.fp : undefined, zooms: viewSettings.zooms } } as any);
  }
  else if (m.type === "view") { viewSettings = m.settings; viewWeaponPath = ""; }
  else if (m.type === "camera") {
    if (m.mode) { mode = m.mode; orbitYaw = 0; orbitPitch = mode === "free" ? -0.3 : 0; zoom = 1; }
    if (m.next) { followIndex += m.next; followLocal = false; }
    if (m.pose !== undefined) { fixedPose = m.pose; if (!m.pose) { camera.fov = GAME.DEFAULT_FOV; camera.updateProjectionMatrix(); } }
    if (m.players !== undefined) drawPlayers = m.players;
    if (m.tags !== undefined) tagsOn = m.tags;
    if (m.weapons !== undefined) { drawWeapons = m.weapons; for (const h of held.values()) if (h.object) h.object.visible = drawWeapons; }
    if (m.dx || m.dy) { orbitYaw -= (m.dx ?? 0) * 0.004; orbitPitch = Math.max(-1.5, Math.min(1.5, orbitPitch - (m.dy ?? 0) * 0.004)); }
    if (m.zoom) zoom = Math.max(0.3, Math.min(4, zoom * (m.zoom > 0 ? 1.1 : 1 / 1.1)));
    if (m.move) {
      const v = new THREE.Vector3(...m.move).applyEuler(new THREE.Euler(orbitPitch, orbitYaw, 0, "YXZ"));
      freePos.add(v);
    }
  }
};

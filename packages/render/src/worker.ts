// The render worker: owns the canvas (OffscreenCanvas), draws the map and players from the snapshots
// the net worker sends through a MessagePort. Main thread only forwards input and size.
import * as THREE from "three/webgpu";
import { readAnimationFile, readMapFile, readObjectModel, readSkinnedModel, type MapFile } from "../../assets/src/evformat.ts";
import { F, HEADER, P, PLAYER_STRIDE, RF, type LookMessage, type PoseMessage, type RosterEntry, type WorldMessage } from "../../world/src/snapshot.ts";
import { barHeight, tagHeight, tagLook, tagScale, wantsTag, type TagRoom } from "../../world/src/name-tags.ts";
import { NameTags } from "./name-tags.ts";
import { RawCache } from "../../assets/src/raw-cache.ts";
import { Billboards } from "./billboards.ts";
import { parseColorShaders, shaderName, type ColorShader } from "../../world/src/color-shaders.ts";
import { MuzzleFlashes } from "./muzzle-flash.ts";
import { IMPULSE, Ragdoll, type RagdollImpulse } from "./ragdoll.ts";
import { CollisionWorld, collisionTriangles } from "../../world/src/collision.ts";
import { buildCharacterTemplate, CharacterInstance, SLIDE_SPEED_THRESHOLD, type CharacterTemplate, type PlayerFrame, updatesUnless } from "./character.ts";
import { drawPieces, restPieces } from "./static-model.ts";
import { applyLegacyColour, GAME, LAYER, setLayer } from "./look.ts";
import { Flyover } from "./flyover.ts";
import { spectatorView, victoryView } from "./camera-choice.ts";
import { buildMapScene, decodeMapImages, type MapImages, type MapScene } from "./map-scene.ts";
import type { Shading } from "./materials.ts";
import { attachWeapon, buildWeaponTemplate, type WeaponTemplate } from "./held-weapon.ts";
import { heldWeaponModel, type WeaponTable } from "../../world/src/weapons.ts";
import { ViewClock } from "../../world/src/view-clock.ts";
import { PlayerEffects, loadPublicTexture, type EffectPlayer } from "./player-effects.ts";
import { Pickups } from "./pickups.ts";
import { Bullets } from "./bullets.ts";
import { Projectiles } from "./projectiles.ts";
import { nextFollowId } from "../../world/src/follow.ts";
import { PlayerMarks } from "./player-marks.ts";
import { BossMarks } from "./boss-marks.ts";
import { ZoneWall } from "./zone-wall.ts";
import { uniform } from "three/tsl";
import { AutoResolution, fixedResolution, GpuTimer, FramePace, FramesInFlight } from "./resolution.ts";
import { StallLog, type Stall } from "./stall-log.ts";
import { Minimap, type MapMark } from "./minimap.ts";
import { DustWind, Fairies } from "./fairies.ts";
import { Flags } from "./flags.ts";
import { Bomb } from "./bomb.ts";
import { isLightningStrikeTick } from "../../world/src/sounds.ts";
import { zoneAt, type FlagState, type FpPlayer, type ZoneInfo } from "../../world/src/snapshot.ts";
import { flashAlpha } from "../../world/src/projectiles.ts";
import type { ProjectileState } from "../../world/src/projectiles.ts";
import type { NewBullet, ServerNumber } from "../../world/src/snapshot.ts";
import { fieldOfView, placeEye, ViewModel, zoomLevel, type FovSettings, type FpFrame } from "./first-person.ts";
import { poseLerp } from "./eye.ts";
import { MeleeEffects, type MeleeFrame } from "./melee-effects.ts";
import { AbilityPreviews } from "./ability-previews.ts";
import { poseKey, WEAPON_SKIN_FIELDS, type SkinPose } from "../../world/src/weapons.ts";
import { weaponSpread } from "../../client/src/spread.ts";
import { crosshairState, sameCrosshair, type CrosshairMessage } from "../../client/src/crosshair.ts";
import { placeNumber, type DamageNumber, type ScreenNumber } from "../../world/src/damage-numbers.ts";
import { ScreenMarks, type ReloadMessage } from "./screen-marks.ts";

export interface InitMessage {
  type: "init"; /** ev.io's "Enable Anti-aliasing" (on if not given) */ antialias?: boolean; /** keep a log of late frames and their causes (stall-log.ts) */ diagnose?: boolean; canvas: OffscreenCanvas; width: number; height: number; dpr: number;
  assetBase: string; world: MessagePort; forceWebGL: boolean; shadows: boolean;
  /** Measure GPU time per frame (WebGPU timestamp queries; perf runs). */
  gpuTiming?: boolean;
  /** Draw this map instead of the one the world names (look checks). */
  mapOverride?: string;
  /** Use the raw asset cache (default true; the UI Enhancer's "evioAssetCache" setting). */
  rawCache?: boolean;
  /** to the HUD worker: the spectator caption */
  hud?: MessagePort;
}
/** ev.io's spectator caption (step 3.7b): null when not spectating; name "" on the free camera; freeKey: whether P offers the free camera;
 * health: the followed player's (0-1; null on the free camera), the only bar ev.io's HUD shows while spectating. */
export interface SpectatingMessage { type: "spectating"; caption: { name: string; freeKey: boolean; health: number | null } | null }
/** We were hit: the angles from our yaw to whoever did it (the red arcs, screen-marks.ts). */
export interface HitFromMessage { type: "hitFrom"; angles: number[] }
export interface ResizeMessage { type: "resize"; width: number; height: number; dpr: number }
export interface CameraPose { position: [number, number, number]; quaternion: [number, number, number, number]; fov: number }
export interface CameraMessage { type: "camera"; mode?: "follow" | "first" | "free"; next?: number; dx?: number; dy?: number; zoom?: number; move?: [number, number, number]; pose?: CameraPose | null; players?: boolean; weapons?: boolean; tags?: boolean }
/** Harness only: what is drawn right now (model positions per player id, and the view clock). */
export interface ProbeMessage { type: "probe" }
/** Perf runs: switch parts of the drawing off to see what each costs. */
/** colorShaders (checks): an "allColorShaders" value for every player; null: back to their own. */
export interface PerfMessage { type: "perf"; antialias?: boolean; shadows?: boolean; pickups?: boolean; effects?: boolean; map?: boolean; tags?: boolean; ragdolls?: boolean; colorShaders?: string | null; gun?: boolean;
  /** look checks (refused online): every player holds this weapon id; null: their own */
  heldWeapon?: number | null }
/** The player's ev.io view settings (first person): field of view, zoomed fields of view, gun options. */
export interface ViewMessage { type: "view"; settings: FovSettings & { disableFairy?: boolean; lowDetailWeapons: boolean; disableGunVisibilityADS: boolean; disableMuzzleFlash: boolean; disableBulletShells: boolean; disableGunSmoke: boolean; disableBulletTracers: boolean; disableBulletImpactSmoke: boolean; disableBulletSparks: boolean; resolution?: number; autoResolution?: boolean; disableShadows?: boolean; frameCap?: number; noBigAnimatedSprites?: boolean } }
/** Drawing on or off: off while our canvas is hidden (mode "off"), so a hidden client costs no frames. */
export interface DrawMessage { type: "draw"; on: boolean }
/** ev.io's full map key (X) held or let go */
export interface FullMapMessage { type: "fullMap"; down: boolean }
/** Smoothness check (harness): per drawn frame for n frames, the time, our camera's position and the
 * drawn position of the first other visible player; answered with a "trace" message. */
export interface TraceMessage { type: "trace"; frames: number }
/** The team's avatars on ev.io's page (search and destroy's minimap): who has one now, and the new ones. */
export interface AvatarsMessage { type: "avatars"; present: string[]; added: { id: string; picture: ImageBitmap }[] }
/** Whether to ask the page for new input after every drawn frame (it draws fewer than we do: see input-feed.ts) */
export interface FeedMessage { type: "feed"; on: boolean }
export type RenderIn = FeedMessage | AvatarsMessage | InitMessage | ResizeMessage | CameraMessage | ProbeMessage | PerfMessage | ViewMessage | DrawMessage | TraceMessage | FullMapMessage | HitFromMessage;
/** frameMs: worker CPU per frame, all of it; renderMs: the render call alone; gpuMs: GPU time per frame (gpuTiming). */
export interface RenderStats {
  /** anti-aliasing now */ antialias?: boolean; type: "stats"; /** pixel ratio, width, height drawn */ resolution?: number[]; gpuFrameMs?: number; stalls?: Stall[]; mapSteps?: [string, number][]; built?: [number, string][];
  /** what three holds on the graphics card (diagnose) */ memory?: { textures: number; geometries: number; targets: number; mb: number; skins: number; weapons: number }; backend: string; fps: number; frameMs: number; gapMax?: number; workMax?: number; slowFrames?: number; fetchedFiles?: number; /** server states waiting to be drawn */ behind?: number; renderMs?: number; updateMs?: number; mixerMs?: number; gpuMs?: number; drawCalls: number; triangles: number; players: number; map: string; status: string; mapStats?: unknown; following?: string; mode: string; pickups?: { shown: number; draws: number }; tags?: { shown: number; draws: number }; flashes?: { shown: number; draws: number; fired: number }; ragdolls?: number; dead?: number; collisionTris?: number; timeline?: Record<string, unknown>; rawCache?: unknown; gpuTimer?: string; billboards?: { slots: number; shown: number }; projectiles?: number; projectilesMax?: number;
  /** the weapon models players hold now ("path#colour shader": how many), and the one in first person (M4 4.4 look checks) */
  held?: Record<string, number>; gun?: string }

const DEFAULT_SKIN = "/sites/default/files/skins/default_2.evskin";
const ZOMBIE_SKIN = "/sites/default/files/skins/zombiebot_0.evskin";
const DEFAULT_ANIM = "/sites/default/files/animations/male_2.evanim";

let renderer: THREE.WebGPURenderer;
let backend = "starting";
const scene = new THREE.Scene();
// It never moves: worked out again every frame (three's default) it makes three do the same for everything in it, the
// whole map and every bone (0.1 ms of 2.4 a frame on a Radeon 780M). What moves is still seen by itself
scene.matrixAutoUpdate = false;
const camera = new THREE.PerspectiveCamera(GAME.DEFAULT_FOV, 1, 0.1, GAME.DEFAULT_CAMERA_FAR);
camera.layers.enable(LAYER.PLAYERS);
camera.rotation.order = "YXZ";
let sky: THREE.Mesh | null = null;
let assetBase = "";
let status = "waiting for the world";
let mapName = "";
let mapStats: unknown;
/** characters' shadow strength: the current map's (their models are kept from map to map) */
const characterShadow = uniform(0);
const characterShading: Shading = { main: null, inverseStrength: 0, facingCut: false, live: characterShadow };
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
const eyePos = new THREE.Vector3(), markEye = new THREE.Vector3(), markV = new THREE.Vector3();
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
  // ev.io's wheel while spectating: closer (from 2 m: first person, 0) or further (2-8 m)
  if (specOn) for (const d of m.leash ?? []) specLeash = d < 0 ? (specLeash <= 2 ? 0 : Math.max(specLeash - 1.2, 2)) : Math.max(Math.min(specLeash + 1.2, 8), 2);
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
  return nextFollowId(roster, (r) => specValid(r, local, rf), specFollow, back);
}
/** first-person spectating (ev.io's leash at 0): the followed player's slot, else −1 */
let specFirst = -1, specFpTick = -1, specCrouchTick = -1e9, specFpSlot = -1;
/** The followed player's state as the first-person view reads it (fields ev.io's state lacks: idle). */
function fpPlayerAt(b: Float32Array, o: number): FpPlayer {
  const fl = b[o + P.FLAGS], w = b[o + P.EQUIPPED_WEAPON];
  return {
    position: [b[o + P.X], b[o + P.Y], b[o + P.Z]], yaw: b[o + P.YAW], pitch: b[o + P.PITCH],
    crouching: !!(fl & F.CROUCHING), sprinting: !!(fl & F.SPRINTING), grounded: !!(fl & F.GROUNDED), zooming: !!(fl & F.ZOOMING), justTeleported: !!(fl & F.JUST_TELEPORTED),
    ticksSinceSwitchedZoom: b[o + P.TICKS_SINCE_ZOOM], ticksSinceBounceGround: b[o + P.TICKS_SINCE_BOUNCE], lastBounceGroundStrength: b[o + P.BOUNCE_STRENGTH], ticksSinceLastShot: b[o + P.TICKS_SINCE_LAST_SHOT],
    health: b[o + P.HEALTH], equippedWeaponId: w, spread: 0, examining: false, dancing: false, thirdPerson: false, gliding: false, velocity: [0, 0, 0], scale: 1, maxMoveSpeed: 0,
    switchCountdown: b[o + P.SWITCH], switchDuration: Math.floor(b[o + P.SWITCH_LENGTH] / (b[1] || 1)) || 1, oldEquippedWeaponId: b[o + P.OLD_WEAPON], reloadCountdown: b[o + P.RELOAD], lastReloadDuration: b[o + P.RELOAD_LENGTH], clip: 1,
  };
}
/** ev.io's setFPCam for a spectated player: their eye, their view, their gun. */
function spectateFirstPerson(r: RosterEntry, dt: number, t: number, timeScale: number) {
  const o = HEADER + r.slot * PLAYER_STRIDE, c = cur!;
  if (r.slot !== specFpSlot) { specFpSlot = r.slot; specFpTick = -1; specCrouchTick = -1e9; viewModel.restart(); }
  const curP = fpPlayerAt(c, o), prevP = prev && o + PLAYER_STRIDE <= prev.length && (prev[o + P.FLAGS] & F.PRESENT) ? fpPlayerAt(prev, o) : curP;
  const newTick = c[0] !== specFpTick;
  specFpTick = c[0];
  if (newTick && curP.crouching !== prevP.crouching) specCrouchTick = c[0];
  const lerp = Math.max(0, Math.min(1, t));
  const f: FpFrame = { cur: curP, prev: prevP, tick: c[0], lerp, newTick, timeScale, yaw: lerpAngle(prevP.yaw, curP.yaw, lerp), pitch: lerpAngle(prevP.pitch, curP.pitch, lerp), held: new Set(curP.sprinting ? [7] : []) };
  placeEye(camera, f, specCrouchTick);
  const weapon = weapons[curP.equippedWeaponId]?.fp, zoom = zoomLevel(curP, lerp, timeScale);
  const fov = fieldOfView(viewSettings, weapon, zoom, camera.aspect);
  if (fov !== camera.fov) { camera.fov = fov; camera.updateProjectionMatrix(); }
  fpFov = true;
  const shown = curP.switchCountdown > 0.5 * curP.switchDuration && curP.oldEquippedWeaponId >= 0 ? curP.oldEquippedWeaponId : curP.equippedWeaponId;
  updateViewWeapon(shown, r.id);
  camera.updateMatrixWorld();
  gunShown = gunOn && cur![8] !== 1 && !(cur![3] & RF.HIDE_FP_GUN) && viewModel.frame(f, camera, zoom, {
    hideWhenAiming: viewSettings.disableGunVisibilityADS, sees: collision ? (a, b) => collision!.visible(a, b) : null,
    shot: newTick && curP.ticksSinceLastShot === 0, melee: !!weapons[shown]?.melee, muzzleFlash: !viewSettings.disableMuzzleFlash, shells: !viewSettings.disableBulletShells,
  }, dt * 1000);
  // (their crosshair and scope too)
  const spread = weaponSpread(timeScale, weapon?.spread ?? {}, { zooming: curP.zooming, grounded: curP.grounded, ticksSinceLastMove: c[o + P.TICKS_SINCE_MOVE], ticksSinceLastShot: curP.ticksSinceLastShot });
  nextCrosshair = crosshairState({ health: curP.health, examining: false, spread, zoomImg: !!weapon?.zoomImg, zooming: curP.zooming, scopeLerp: Math.max(0, Math.min(0.3 * (lerp + curP.ticksSinceSwitchedZoom), 1)), noDefault: !!weapon?.noDefaultCrosshair, fov: camera.fov, off: curP.reloadCountdown > 0 || fullMapDown || !!(c[3] & RF.NO_SHOOTING) });
}
function spectatorCamera(local: RosterEntry, dt: number, t: number, timeScale: number) {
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
  specFirst = -1;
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
  if (specLeash === 0) {
    // ev.io: first person, or the followed player's death camera once they die
    if (cur![HEADER + r.slot * PLAYER_STRIDE + P.DEAD_COUNTER] > 0) { deathCamera(r, dt); return; }
    specFirst = r.slot; spectateFirstPerson(r, dt, t, timeScale); return;
  }
  const p = bodyAt(r.slot, camV).add(camW.set(0, 1.7, 0));
  const back = camera.getWorldDirection(camW).multiplyScalar(-1).setLength(specLeash);
  if (collision) collision.moveSphere(p, back, 0.5); else p.add(back);
  camera.position.lerp(p, ease(0.1));
  specPos.copy(camera.position);
}
/** behind ev.io's menu (not in the match yet) */
let flyover = new Flyover();
/** What the HUD says while spectating: the followed player's name; "" with spectatingFree: the free camera. */
let spectating: string | null = null, spectatingFree = false, sentCaption = "null";
/** The match is over: the camera rises toward the best-scoring living player and watches them. */
function victoryCamera(local: RosterEntry, dt: number) {
  frames60 = Math.min(dt * 60, 10);
  let best = -1, score = -999;
  // (ourselves by our own state, as ev.io does: a server that freezes everyone by deadCounter does not count there)
  for (const r of roster) {
    const o = HEADER + r.slot * PLAYER_STRIDE;
    if (o + PLAYER_STRIDE > cur!.length) continue;
    if (cur![o + P.SCORE] > score && cur![o + P.JOIN_STATE] === 1 && cur![o + P.HEALTH] > 0 && (r === local || cur![o + P.DEAD_COUNTER] <= 0)) { best = r.slot; score = cur![o + P.SCORE]; }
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
    if (shock && c.object.visible) marks?.shockDeath(c.object.position, markEye, clock.ticks + clock.subtick);
    const cc = cur!;
    // ev.io: a ragdoll only for a body drawn when it dies, and only if the camera sees it (or it is the
    // spectated first-person player, or the local player killed it); otherwise it is hidden
    camera.getWorldPosition(eyePos);
    const seen = !collision || collision.visible(eyePos, { x: cc[o + P.X], y: cc[o + P.Y] + 1, z: cc[o + P.Z] })
      || (mode === "first" && r === followed) || (local !== undefined && cc[o + P.DAMAGER_SLOT] === local.slot);
    // a boss explodes instead (ev.io: no body left)
    if (cc[o + P.FLAGS] & F.BOSS && c.object.visible && seen) bossMarks?.death(c.object.position, cc[o + P.SCALE] || 1, clock.ticks + clock.subtick);
    // our own body too: hidden in first person, but ev.io ragdolls it and the death camera looks at it
    if ((c.object.visible || (mode === "first" && r === followed)) && seen && ragdollsOn && c.ragdollSpec && !(cc[o + P.FLAGS] & F.BOSS)) {
      try {
        c.object.updateMatrixWorld(true);
        d.ragdoll = new Ragdoll((cc[7] || GAME_GRAVITY) / GAME_GRAVITY, scene, c.ragdollSpec, c.object, collision, impulse, timeScale);
        d.hidden = false;
      } catch { d.ragdoll = null; }
    }
  }
  c.object.visible = !d.hidden; c.resting = d.hidden;
  if (d.ragdoll && !(d.shock && cur![o + P.TICKS_SINCE_DEATH] < 22)) d.ragdoll.frame(timeScale, dt);
  return !d.hidden;
}
const tagged = new Set<string>();
const tagRoom: TagRoom = { teams: false, hideHealthBars: false, hideEnemyNonBossHealthBars: false, showEnemyBarsAfter: -1, ticksLeftInRound: 0, ticksPerSec: 20, localTeam: 0, localJoinState: -1 };
/** this frame's tags: name, model position, player scale, look; placed once the camera is */
const tagQueue: { boss: string | null; name: string; x: number; y: number; z: number; scale: number; health: number; armor: number; friend: boolean; throughWalls: boolean }[] = [];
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
  if (look) tagQueue.push({ boss: c[o + P.FLAGS] & F.BOSS ? r.id : null, name: r.name, x, y, z, scale: c[o + P.SCALE] || 1, ...look });
}
/** Is the place in view but behind something (ev.io's test for a boss's skull and the flags' icons)? */
function occludedInView(at: THREE.Vector3): boolean {
  if (!collision) return false;
  camera.getWorldPosition(eyePos);
  bossFrustum.setFromProjectionMatrix(bossView.multiplyMatrices(camera.projectionMatrix, bossView.copy(camera.matrixWorld).invert()), camera.coordinateSystem);
  return bossFrustum.containsPoint(at) && !collision.visible(eyePos, at);
}
const bossHead = new THREE.Vector3(), bossView = new THREE.Matrix4(), bossFrustum = new THREE.Frustum();
let bossTick = -1;
function drawTags() {
  if (!tags) return;
  tags.begin(); bossMarks?.begin();
  // (a trace: every tag as it is drawn: name, height and place, size, bar)
  if (trace) { camera.updateMatrixWorld(); trace.tags.push(tagQueue.map((q) => { const d = camera.position.distanceTo(tmpTag.set(q.x, q.y, q.z)), v = tmpTag.setY(q.y + tagHeight(q.scale, GAME.PLAYER_HEIGHT)).project(camera); return [q.name, v.x, v.y, tagScale(camera.fov, d), +barHeight(d).toFixed(3), d, q.health, clock.ticks, clock.subtick, livePose ? livePose.tick : -1, livePose ? poseLerp(livePose, performance.timeOrigin + performance.now()) : -1]; })); }
  const bossNew = bossTick !== clock.ticks; bossTick = clock.ticks;
  if (tagsOn) for (const q of tagQueue) {
    const d = camera.position.distanceTo(tmpTag.set(q.x, q.y, q.z));
    if (q.boss !== null) bossMarks?.boss(q.boss, q.x, q.y + tagHeight(q.scale, GAME.PLAYER_HEIGHT), q.z, tagScale(camera.fov, d), bossNew, () => occludedInView(bossHead.set(q.x, q.y + GAME.PLAYER_HEIGHT * q.scale, q.z)));
    tags.add(q.name, q.x, q.y + tagHeight(q.scale, GAME.PLAYER_HEIGHT), q.z, tagScale(camera.fov, d), q.health, q.armor, barHeight(d), q.friend, q.throughWalls);
  }
  tags.end();
  if (bossMarks) {
    bossMarks.noBigSprites = !!viewSettings.noBigAnimatedSprites;
    bossMarks.group.visible = drawPlayers && effectsOn;
    bossMarks.end(clock.ticks + clock.subtick, Number(cur?.[1]) || 1);
  }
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
// our melee swing and hit (melee-effects.ts); hits: the states with a damage event of ours, until drawn
let melee: MeleeEffects | null = null;
let previews: AbilityPreviews | null = null;
const pendingMyHits: number[] = [];
const meleeFrame: MeleeFrame = { alive: false, melee: false, singleHand: false, ticksSinceLastShot: 99, tickExact: 0 };
const ownShots: number[] = [];
// damage numbers (step 3.5b): the server's queued until the view reaches their state; ours at once
let hudPort: MessagePort | null = null, cssW = 1, cssH = 1;
let screenMarks: ScreenMarks | null = null, reloadRing: ReloadMessage["ring"] = null;
const shownNumbers: ScreenNumber[] = [];
const pendingNumbers: { tick: number; list: ServerNumber[] }[] = [];
const liveNumbers: { n: DamageNumber; at: number; angle: number }[] = [];
const numberFrustum = new THREE.Frustum(), numberMatrix = new THREE.Matrix4(), numberPos = new THREE.Vector3();
const bulletFrom = new THREE.Vector3();
let lastShots = -1;
let crouchTick = -1e9, poseTick = -1, poseRun = -1;
let armsAsked = false;
function loadArms() {
  if (armsAsked) return;
  armsAsked = true;
  const arm = (f: string) => fetchBytes(GAME.PUBLIC_DIR + "data/" + f).then((b) => buildWeaponTemplate(readObjectModel(b)));
  Promise.all([arm("leftarm.evobj"), arm("rightarm.evobj")]).then(([l, r]) => viewModel.setArms(l.object, r.object)).catch(() => { armsAsked = false; /* no arms: the gun alone, until the next weapon */ });
}
/** The gun in first person, held by us or by the player we follow (id): ev.io's full model (LOD on low detail), or their weapon skin, held where the skin says. */
let skinPoses: Record<string, SkinPose> = {};
function updateViewWeapon(weaponId: number, id: string | null) {
  const w = weapons[weaponId];
  if (!w || w.invisible || !id) { viewWeaponPath = ""; viewModel.setWeapon("", new THREE.Group(), undefined, undefined); return; }
  const skinField = WEAPON_SKIN_FIELDS[weaponId], skin = skinField ? profiles[id]?.[skinField] : undefined;
  const url = skin || (viewSettings.lowDetailWeapons ? w.lod : w.model);
  const path = withShader(pathOf(url), shaderOf(id, weaponId === SWORD_ID ? "sword" : "gun"));
  if (viewWeaponPath === path) return;
  viewWeaponPath = path;
  loadArms();
  weaponTemplate(path).then((t) => { if (!t) setTimeout(() => { if (viewWeaponPath === path) viewWeaponPath = ""; }, SKIN_RETRY_MS + 100); if (t && viewWeaponPath === path) {
    const pose = skinPoses[skin || poseKey(pathOf(url))];
    viewModel.setWeapon(pose ? path + " " + JSON.stringify(pose) : path, t.object, t.file.firstPersonOffset, pose && w.fp ? { ...w.fp, ...pose } : w.fp);
  } });
}
let viewWeaponPath = "";
let gunShown = false, fpFov = false, gunOn = true;
function setFov(fov: number) { if (fov !== camera.fov) { camera.fov = fov; camera.updateProjectionMatrix(); } fpFov = true; }
let trace: { frames: number; rows: number[][]; tags: unknown[] } | null = null;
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
const paths = new Map<string, string>(); // (asked for every weapon and skin in every frame)
const pathOf = (url: string) => {
  let p = paths.get(url);
  if (p === undefined) { try { p = new URL(url, "https://ev.io").pathname; } catch { p = url; } paths.set(url, p); }
  return p;
};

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

// three's background compile gives way between steps by scheduler.yield; workers have none, and its
// stand-in there waits a whole frame each time (seconds for a map). This one lets waiting messages and
// frames in, and only after 4 ms of work.
{
  const g = self as unknown as { scheduler?: { yield?: () => Promise<void> } }, port = new MessageChannel(), waiting: (() => void)[] = [];
  let since = 0;
  port.port1.onmessage = () => { since = performance.now(); waiting.shift()?.(); };
  g.scheduler ??= {};
  g.scheduler.yield ??= () => (performance.now() - since < 4 ? Promise.resolve() : new Promise<void>((r) => { waiting.push(r); port.port2.postMessage(0); }));
}
/**
 * A new map's shaders, built while the last picture stays up: the map, its lights and the characters at
 * hand in a scene of their own (shaders depend on a scene's lights and fog, and are shared by their text).
 * Without it the graphics card builds them within the first two frames (up to 0.8 s standing still).
 */
async function compileAhead(built: MapScene) {
  const next = new THREE.Scene(), made: CharacterInstance[] = [], culled: THREE.Object3D[] = [];
  next.add(built.model, ...built.lights);
  for (const l of built.lights) { const t = (l as THREE.DirectionalLight).target; if (t) next.add(t); }
  if (built.sky) next.add(built.sky);
  if (built.depth) next.add(built.depth);
  next.fogNode = built.fogNode; next.background = built.background;
  const ready = await Promise.all([...templates.values()].map((t) => Promise.race([t, new Promise<null>((r) => setTimeout(() => r(null), 100))])));
  for (const t of ready) if (t) { const c = new CharacterInstance(t, false); setLayer(c.object, LAYER.PLAYERS); next.add(c.object); made.push(c); }
  next.traverse((o) => { if (o.frustumCulled) { o.frustumCulled = false; culled.push(o); } });
  next.updateMatrixWorld(true);
  try { await Promise.race([renderer.compileAsync(next, camera), new Promise((r) => setTimeout(r, 4000))]); }
  catch (e) { console.warn("shaders not built ahead: " + e); } // (then the first frames build them, as before)
  for (const o of culled) o.frustumCulled = true;
  for (const c of made) c.dispose();
}

/** the last maps' loading, step by step (epoch ms), to set beside the late frames (diagnose) */
const mapSteps: [string, number][] = [];
const mapStep = (what: string) => { if (stalls) { mapSteps.push([what, Math.round(performance.timeOrigin + performance.now())]); if (mapSteps.length > 60) mapSteps.shift(); } };
/** A map that did not load: tried again (its file may have failed once), then ev.io's client plays. */
let mapTries = 0;
function mapFailed(m: { url: string; name: string }, e: unknown) {
  const url = mapOverride || m.url;
  if (loadedMap !== url) return; // another map since
  status = "map failed: " + e; holding = false;
  if (++mapTries > 5) { post({ type: "error", message: "the map could not be loaded: " + e }); return; }
  setTimeout(() => { if (loadedMap !== url) return; loadedMap = ""; loadMap(url, mapOverride ? pathOf(mapOverride) : m.name).catch((x) => mapFailed(m, x)); }, 500 * 2 ** mapTries);
}
/** the next map is loading: the last picture stays (the players are gone or already in the next map, and the camera with them) */
let holding = false;
async function loadMap(url: string, name: string) {
  if (loadedMap === url) return;
  loadedMap = url; mapName = name; holding = !!mapScene;
  mark("mapAsked");
  status = "loading map " + name;
  mapStep("asked " + name);
  const asked = performance.now();
  const prep = prepareMap(pathOf(url));
  preparedMaps.delete(pathOf(url)); // used once (a later visit reads the raw cache again)
  const { bytes, map, collision: grid, images, fetchMs, parseMs } = await prep;
  const t2 = performance.now();
  mapStep("parsed");
  const maxTex = (renderer.backend as any).device?.limits?.maxTextureDimension2D ?? 4096;
  const paths = new Flyover(map.cameraPaths);
  const built = await buildMapScene(map, { shadows, maxShadowMapSize: maxTex }, await images);
  await compileAhead(built);
  if (loadedMap !== url) { built.dispose(); return; } // another map since
  mapStep("compiled");
  for (const c of characters.values()) dropDeath(c);
  collision = grid;
  characterShadow.value = built.shading.inverseStrength;
  billboards.fill(built.model).catch(() => {});
  const t3 = performance.now();
  mapStep("built");
  // the previous map, if any (map change in a running game)
  holding = false;
  for (const o of mapObjects) o.removeFromParent();
  const last = mapScene;
  mapObjects = [built.model, ...built.lights];
  flyover = paths; drawnOnMap = false;
  mapLights = built.lights.map((l) => ({ light: l, base: l.intensity, directional: (l as THREE.DirectionalLight).isDirectionalLight === true })); lightning = 0;
  sky = null;
  scene.add(built.model);
  built.model.updateMatrixWorld(true); updatesUnless(built.model, () => true); // (nothing in a map moves: battle royale's ship is only taken out)
  viewModel.setLights(built.lights, built.shading.inverseStrength);
  for (const l of built.lights) { scene.add(l); const t = (l as THREE.DirectionalLight).target; if (t) { scene.add(t); mapObjects.push(t); } }
  scene.fogNode = built.fogNode; mapScene = built; brView = null; ship = null; shipDoors = []; shipTaken = [];
  built.model.traverse((o) => { if (o.name === "BIND_HexCarrier") ship = o; if (o.name.startsWith("BIND_HexCarLasers")) shipDoors.push(o); });
  scene.background = built.background;
  if (built.sky) { sky = built.sky; scene.add(sky); mapObjects.push(sky); }
  if (built.depth) { scene.add(built.depth); mapObjects.push(built.depth); }
  camera.far = built.far; camera.near = built.near; camera.updateProjectionMatrix();
  const s = map.playerSpawns[0]?.position;
  if (s) freePos.set(-s.x, s.y + 10, s.z);
  mapStats = { ...built.stats, mb: +(bytes.length / 1048576).toFixed(1), fetchMs, parseMs, waitMs: Math.round(t2 - asked), buildMs: Math.round(t3 - t2) };
  zoneWall?.setFog(new THREE.Color(map.fogColor.r, map.fogColor.g, map.fogColor.b));
  // (a map without the circle: ev.io takes the middle of its spawns and the furthest of them + 5 m)
  mapCircle = map.battleRoyaleCircle ? { x: map.battleRoyaleCircle.x, z: map.battleRoyaleCircle.z, w: map.battleRoyaleCircle.w } : spawnCircle(map.playerSpawns);
  mapBackground = scene.background instanceof THREE.Color ? scene.background.clone() : new THREE.Color(1, 1, 1);
  minimap.builtFor = "";
  padPlaces = (map.teleporters ?? []).map((t) => new THREE.Vector3(-t.position.x, t.position.y, t.position.z));
  pickups?.setMap((map.weaponSpawnsEx?.map((w) => w.position) ?? map.weaponSpawns ?? []).map((p) => new THREE.Vector3(-p.x, p.y, p.z)));
  last?.dispose(); // (after the new one is in the scene, with no frame between)
  dropUnusedSkins();
  warmed = new WeakSet();
  await warmCharacters();
  status = "map ready"; mapTries = 0; post({ type: "mapReady", url });
  mapStep("ready");
  mark("mapReady");
}

// Shader warm-up. A frame that first draws a kind of object stops to build its pipelines (map,
// characters, effects: two frames of 60-90 ms right after the map showed). three's compileAsync
// was tried: in a worker it waits for frames between steps (no scheduler.yield there), several
// seconds per object, so a joining player would stay hidden that long. Instead the stall is moved
// into loading: before the map is called ready, the characters the game needs (the roster's skins
// and the default) are drawn with it for a few frames, behind the camera, where they are clipped
// away, and so are the empty effect batches. Later clones reuse those pipelines.
let warmed = new WeakSet<CharacterTemplate>(); // for this map: another map's lights need new pipelines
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
  mapStep("warm");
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
let forcedShaders: string | null = null, forcedWeapon: number | null = null;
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
        const built = await buildCharacterTemplate(skin, anim, characterShading, shader);
        (timeline.templates as unknown as number[][] ?? ((timeline as any).templates = [])).push([Math.round(t1 - t0), Math.round(t2 - t1), Math.round(performance.now() - t2)]);
        return built;
      }))
      .catch((e) => {
        status = "character failed: " + e;
        // a failed download is tried again later (M4 4.4: a joining player's skin sometimes never showed)
        setTimeout(() => { if (templates.get(skinKey) === t) templates.delete(skinKey); }, SKIN_RETRY_MS);
        return null;
      });
    templates.set(skinKey, t);
  }
  return t;
}
/** At a map change: skins nobody in the match wears any more are freed (a public server sees many). */
function dropUnusedSkins() {
  const used = new Set<string>([DEFAULT_SKIN, ZOMBIE_SKIN, ...characterSkin.values(), ...pending.values()]);
  for (const r of roster) for (const z of [false, true]) used.add(withShader(skinOf(r.id, z), shaderOf(r.id, "skin")));
  for (const [key, t] of templates) if (!used.has(key)) {
    templates.delete(key);
    void t.then((c) => {
      if (!c || [...characters.values()].some((x) => templateOf.get(x) === c)) return;
      const mats = new Set<THREE.Material>();
      c.object.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) { m.geometry.dispose(); for (const x of [m.material].flat()) mats.add(x); } });
      for (const m of mats) { for (const v of Object.values(m)) if ((v as THREE.Texture | null)?.isTexture) (v as THREE.Texture).dispose(); m.dispose(); }
    });
  }
}
// ev.io: infection's zombies wear the zombie skin (survival's do not); everyone else the skin from their user info, default_2 if none.
let profiles: Record<string, Record<string, string>> = {};
const skinOf = (id: string, zombie: boolean) => { const s = profiles[id]?.skinUrl; return zombie ? ZOMBIE_SKIN : s ? pathOf(s) : DEFAULT_SKIN; };

// Weapons in hand (ev.io's GameRenderer + setWeaponModel). A player whose weapon has no model keeps
// the previous one, as in ev.io (setWeaponModel(null) changes nothing).
let weapons: WeaponTable = {};
let marks: PlayerMarks | null = null;
let bossMarks: BossMarks | null = null;
let dust: Fairies | null = null, dustWind: DustWind | null = null;
let fairies: Fairies | null = null, fairyTick = -1;
let flags: Flags | null = null, bomb: Bomb | null = null;
const bombByTick = new Map<number, [number, number, number]>(), bombFxByTick = new Map<number, "blink" | "explode">();
let bombFxTick = -1;
const BOMB_WEAPON = 635;
const flagsByTick = new Map<number, [FlagState, FlagState]>();
/** the map's lights at their own brightness, and ev.io's lightning (0: off, 1: dimmed, 2: a strike) */
let mapLights: { light: THREE.Light; base: number; directional: boolean }[] = [], lightning = 0;
let zoneWall: ZoneWall | null = null, zoneInfo: ZoneInfo | null = null;
let mapScene: MapScene | null = null, brView: boolean | null = null;
let ship: THREE.Object3D | null = null, shipDoors: THREE.Object3D[] = [], shipTaken: [THREE.Object3D, THREE.Object3D][] = [];
/**
 * ev.io's battle royale scene: its fog and far plane, the ship's doors gone once the match runs, and
 * the ship itself once nobody is up there (more than one player, all 100 m below its middle).
 */
function battleRoyaleScene() {
  if (!mapScene || !cur) return;
  if (brView !== !!zoneInfo) {
    brView = !!zoneInfo;
    const v = mapScene.setBattleRoyale(brView); resting?.wake();
    camera.far = v.far; camera.near = v.near; camera.updateProjectionMatrix();
  }
  // the next game's countdown on the same map (ours is not loaded again): the ship is back
  if (zoneInfo && cur[8] === 4 && shipTaken.length) { for (const [o, parent] of shipTaken) parent.add(o); shipTaken = []; }
  if (!zoneInfo || cur[8] !== 0) return;
  for (const d of shipDoors) takeAway(d);
  if (!ship?.parent) return;
  let players = 0;
  for (const r of roster) {
    const o = HEADER + r.slot * PLAYER_STRIDE;
    if (!(cur[o + P.FLAGS] & F.PRESENT)) continue;
    players++;
    if (cur[o + P.Y] > zoneInfo.ship[1] - 100) return;
  }
  if (players > 1) takeAway(ship);
}
function takeAway(o: THREE.Object3D) { if (o.parent) { shipTaken.unshift([o, o.parent]); o.removeFromParent(); } }
const minimap = new Minimap();
function spawnCircle(spawns: { position: { x: number; y: number; z: number } }[]): { x: number; z: number; w: number } {
  if (!spawns.length) return { x: 0, z: 0, w: 300 };
  const mid = [0, 0, 0];
  for (const { position: p } of spawns) { mid[0] += p.x / spawns.length; mid[1] += p.y / spawns.length; mid[2] += p.z / spawns.length; }
  return { x: -mid[0], z: mid[2], w: Math.max(...spawns.map(({ position: p }) => Math.hypot(p.x - mid[0], p.y - mid[1], p.z - mid[2]))) + 5 };
}
let minimapSent = 0, fullMapDown = false, mapCircle: { x: number; z: number; w: number } | null = null, mapBackground = new THREE.Color(1, 1, 1);
/** the map's teleporters (mirrored like ev.io's), and the pads used in the newest state */
let padPlaces: THREE.Vector3[] = [], padsUsed: number[] = [];
const weaponTemplates = new Map<string, Promise<WeaponTemplate | null>>();
const held = new Map<CharacterInstance, { path: string; object: THREE.Object3D | null; loading: string | null }>();
// Weapon models (in hand, on pickups, the first-person gun) are built without the map's shadow: in the
// map's scene the shadow-receiving version of a model with an emission-masked material (ev.io's LOD
// weapons other than the auto rifle) lost its masks and glowed green all over (M4 4.4; seen in the
// dev viewer, held-shot.ts; the model bench draws them right, the cause inside three is not found). ev.io
// darkens a gun in a player's hand in shade; ours do not: a small object, and cheaper to draw.
function weaponTemplate(key: string): Promise<WeaponTemplate | null> {
  let t = weaponTemplates.get(key);
  if (!t) {
    t = splitKey(key).then(([path, shader]) => fetchBytes(path).then((b) => buildWeaponTemplate(readObjectModel(b), undefined, shader)))
      // (a failed download is tried again later, as a skin's: the gun stayed invisible for good)
      .catch(() => { setTimeout(() => { if (weaponTemplates.get(key) === t) weaponTemplates.delete(key); }, SKIN_RETRY_MS); return null; });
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
// a slot drawn with the default skin because its own failed: when to try the player's skin again
const SKIN_RETRY_MS = 10_000;
const skinRetryAt = new Map<number, number>();
const templateOf = new WeakMap<CharacterInstance, CharacterTemplate>();
function ensureCharacter(slot: number, id: string, zombie: boolean) {
  const skin = withShader(skinOf(id, zombie && !!(cur && cur[3] & RF.INFECTION)), shaderOf(id, "skin"));
  if (pending.get(slot) === skin) return;
  if (characterSkin.get(slot) === skin) {
    const retry = skinRetryAt.get(slot);
    if (retry === undefined || performance.now() < retry) return;
  }
  skinRetryAt.delete(slot);
  pending.set(slot, skin);
  template(skin).then((own) => (own ? own : template(DEFAULT_SKIN).then((d) => { if (d && skin !== DEFAULT_SKIN) skinRetryAt.set(slot, performance.now() + SKIN_RETRY_MS + 500); return d; }))).then((t) => {
    if (pending.get(slot) !== skin) return; // asked for another skin meanwhile
    pending.delete(slot);
    if (!t) return;
    // the default again after a failed retry: the character drawn is already that
    if (characterSkin.get(slot) === skin && skinRetryAt.has(slot) && templateOf.get(characters.get(slot)!) === t) return;
    const old = characters.get(slot);
    if (old) { dropDeath(old); old.dispose(); held.delete(old); slotOf.delete(old); effects?.dropFeet(old); }
    const c = new CharacterInstance(t, zombie);
    templateOf.set(c, t);
    setLayer(c.object, LAYER.PLAYERS);
    c.object.visible = false; // (at the map's origin until its first frame)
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
  if (m.type === "shots") {
    ownShots.push(...m.rays);
    if (m.numbers && hudPort) for (const n of m.numbers) addNumber(n);
    const h: number[] | undefined = m.hits;
    if (h && effects) for (let i = 0; i + 2 < h.length; i += 3) effects.hitSparks(new THREE.Vector3(h[i], h[i + 1], h[i + 2]), camera.position, clock.ticks + clock.subtick, (cur ? cur[1] : 0) || 1);
    return;
  }
  else if (m.type === "profiles") profiles = m.profiles;
  else if (m.type === "skinPoses") { skinPoses = m.poses; viewWeaponPath = ""; } // (the gun in hand takes its place)
  else if (m.type === "weapons") { weapons = m.weapons; pickups?.refresh(weapons); if (projectiles && m.projectiles) projectiles.looks = m.projectiles; else if (m.projectiles) pendingLooks = m.projectiles; }
  else if (m.type === "zone") zoneInfo = m.zone;
  else if (m.type === "spawns") pickups?.setSpawns(m.spawns, m.noGun, weapons);
  else if (m.type === "map") loadMap(mapOverride || m.url, mapOverride ? pathOf(mapOverride) : m.name).catch((e) => mapFailed(m, e));
  else if (m.type === "roster") {
    roster = m.roster;
    rosterById.clear();
    for (const r of roster) rosterById.set(r.id, r);
    for (const id of tagged) if (!roster.some((r) => r.id === id)) tagged.delete(id);
    const slots = new Set(roster.map((r) => r.slot));
    for (const slot of pending.keys()) if (!slots.has(slot)) pending.delete(slot); // left while the skin loaded: not added any more
    for (const [slot, c] of characters) if (!slots.has(slot)) { c.dispose(); held.delete(c); slotOf.delete(c); effects?.dropFeet(c); flashes?.drop(c); dropDeath(c); characters.delete(slot); characterSkin.delete(slot); skinRetryAt.delete(slot); }
  } else if (m.type === "tick") { if (m.projectiles) projectilesByTick.set(m.tick, m.projectiles); if (projectilesByTick.size > 60) for (const k of projectilesByTick.keys()) { if (k < m.tick - 50) projectilesByTick.delete(k); else break; }
    clock.tickMs = m.buffer[9] || 50;
    clock.push(m.buffer, m.sync); if (m.bullets) { pendingBullets.push({ tick: m.tick, list: m.bullets }); if (pendingBullets.length > 40) pendingBullets.shift(); }
    if (m.pads) { padsUsed.push(...m.pads); if (padsUsed.length > 40) padsUsed.splice(0, padsUsed.length - 40); }
    if (m.bombFx) { bombFxByTick.set(m.tick, m.bombFx); if (bombFxByTick.size > 30) bombFxByTick.delete(bombFxByTick.keys().next().value!); }
    if (m.bomb) { bombByTick.set(m.tick, m.bomb); if (bombByTick.size > 30) bombByTick.delete(bombByTick.keys().next().value!); }
    if (m.flags) { flagsByTick.set(m.tick, m.flags); if (flagsByTick.size > 30) flagsByTick.delete(flagsByTick.keys().next().value!); }
    if (m.myHit) { pendingMyHits.push(m.tick); if (pendingMyHits.length > 20) pendingMyHits.shift(); }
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
  // ev.io's isSliding, isGliding (joinState 1), isDancing, and a melee weapon (the sword poses)
  frame.vy = cur[o + P.VY];
  frame.sliding = frame.crouching && cur[o + P.MAX_MOVE_SPEED] > 0 && Math.hypot(frame.vx, frame.vz) >= cur[o + P.MAX_MOVE_SPEED] * SLIDE_SPEED_THRESHOLD;
  frame.gliding = frame.vy < -1.4 && cur[o + P.JOIN_STATE] === 1 && (flags & F.CAN_GLIDE) !== 0;
  frame.dancing = (flags & F.DANCING) !== 0;
  frame.melee = !!weapons[cur[o + P.EQUIPPED_WEAPON]]?.melee;
  frame.unarmed = (cur[3] & RF.UNARMED_POSES) !== 0; frame.tickMs = cur[9] || 50;
  return frame;
}

/**
 * Our own body between the last two predicted ticks, for the third-person view (ev.io draws its
 * predicted player there, not the server's): the server state's frame `p` with our prediction over it.
 */
function ownFrame(p: PlayerFrame, lp: PoseMessage, k: number): PlayerFrame {
  const a = lp.prev, b = lp.cur, s = b.justTeleported ? 1 : k;
  p.x = a.position[0] + (b.position[0] - a.position[0]) * s; p.y = a.position[1] + (b.position[1] - a.position[1]) * s; p.z = a.position[2] + (b.position[2] - a.position[2]) * s;
  p.yaw = lp.yaw; p.pitch = lp.pitch;
  p.vx = b.velocity[0]; p.vy = b.velocity[1]; p.vz = b.velocity[2]; p.scale = b.scale;
  p.crouching = b.crouching; p.grounded = b.grounded; p.sprinting = b.sprinting; p.ticksSinceLastShot = b.ticksSinceLastShot; p.bounceStrength = b.lastBounceGroundStrength;
  p.sliding = b.crouching && b.maxMoveSpeed > 0 && Math.hypot(p.vx, p.vz) >= b.maxMoveSpeed * SLIDE_SPEED_THRESHOLD;
  p.gliding = b.gliding; p.dancing = b.dancing; p.melee = !!weapons[b.equippedWeaponId]?.melee;
  return p;
}
// ev.io's own third-person camera (SpectatorController for the player itself): GameConstants
const OWN_CAM = { dist: 6.4, offsetX: 0.7, offsetY: 1, pivotY: 1.7, glideDist: 5, far: 8, near: 2 };
let ownLeash = OWN_CAM.far, ownThirdOn = false;
/**
 * Dancing (or the third-person setting): over the right shoulder, 6.4 m back, turning with us.
 * Gliding: straight behind, further the faster we fall. Examining: the camera turns alone around us at
 * the wheel's distance (2 to 8 m). The walls stop it (a 0.5 m ball). Aiming a scoped weapon while
 * gliding moves it to our head (1 m ahead).
 */
function ownCamera(lp: PoseMessage, k: number, dt: number, social: boolean, timeScale: number) {
  const a = lp.prev, b = lp.cur, exam = b.examining, shoulder = (b.thirdPerson || social) && !exam;
  if (!ownThirdOn) { ownThirdOn = true; ownLeash = OWN_CAM.far; }
  if (exam) {
    for (const d of lp.leash ?? []) ownLeash = d < 0 ? Math.max(ownLeash - 1.2, OWN_CAM.near) : Math.min(ownLeash + 1.2, OWN_CAM.far);
    lp.leash = undefined; // once
    ownLeash = Math.max(ownLeash, OWN_CAM.near);
  } else if (!social) {
    const fall = -(a.velocity[1] + (b.velocity[1] - a.velocity[1]) * k + 1.4) / (1.6 - 1.4);
    ownLeash = shoulder ? OWN_CAM.dist : OWN_CAM.glideDist * Math.min(Math.max(fall, 0), 1);
  }
  camera.rotation.set(exam && lp.view ? lp.view[1] : lp.pitch, exam && lp.view ? lp.view[0] : lp.yaw, 0);
  const s = b.justTeleported ? 1 : k, p = camV.set(a.position[0] + (b.position[0] - a.position[0]) * s, a.position[1] + (b.position[1] - a.position[1]) * s + OWN_CAM.pivotY, a.position[2] + (b.position[2] - a.position[2]) * s);
  const headX = p.x, headY = p.y, headZ = p.z;
  const back = camera.getWorldDirection(camW).multiplyScalar(-1), bx = back.x, bz = back.z;
  const lookY = back.y;
  back.multiplyScalar(ownLeash);
  if (shoulder && !social) { back.x += bz * OWN_CAM.offsetX; back.y += OWN_CAM.offsetY; back.z -= bx * OWN_CAM.offsetX; }
  const ax = -bx, ay = -lookY, az = -bz;
  if (collision) collision.moveSphere(p, back, 0.5); else p.add(back);
  if (!exam && !shoulder && weapons[b.equippedWeaponId]?.fp?.noDefaultCrosshair) {
    const z = zoomLevel(b, k, timeScale);
    p.set(p.x + (headX + ax - p.x) * z, p.y + (headY + ay - p.y) * z, p.z + (headZ + az - p.z) * z);
  }
  if (exam) { frames60 = Math.min(dt * 60, 10); camera.position.lerp(p, ease(0.3)); } else camera.position.copy(p);
}

let last = performance.now(), frames = 0, frameMsSum = 0, renderMsSum = 0, gpuFrames = 0, statsAt = performance.now();
// stutter (M4 4.4): per second, the longest time between two frames' starts, the longest frame's own
// work, frames whose work took over 25 ms, and files fetched (new skins, weapons: their first draw compiles)
let feed = false;
let gapMax = 0, workMax = 0, slowFrames = 0, fetchedFiles = 0, frameStartAt = 0;
let updateMsSum = 0;
// perf: how often each character is posed. Players are not in the shadow map, so one off screen (or
// hidden) needs no pose until it is seen again; on screen, far ones are posed less often.
const viewFrustum = new THREE.Frustum(), viewMatrix = new THREE.Matrix4(), bodySphere = new THREE.Sphere();
const POSE_NEAR = 20, POSE_MID = 50; // metres: at most 170 Hz / 60 Hz / 30 Hz beyond (the body itself moves in every frame)
function inView(c: CharacterInstance, scale: number): boolean {
  if (!c.object.visible) return false;
  bodySphere.center.copy(c.object.position); bodySphere.center.y += 1.4 * scale;
  bodySphere.radius = 2.5 * scale;
  return viewFrustum.intersectsSphere(bodySphere);
}
function poseInterval(c: CharacterInstance, scale: number): number {
  if (!inView(c, scale)) return Infinity;
  const d = bodySphere.center.distanceTo(camera.position);
  return d < POSE_NEAR ? 1 / 170 : d < POSE_MID ? 1 / 60 : 1 / 30;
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
 * middle), then every live one placed on the screen, for screen-marks.ts to draw.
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
  shownNumbers.length = 0;
  if (!liveNumbers.length) return;
  camera.updateMatrixWorld();
  const now = performance.now();
  for (let i = liveNumbers.length - 1; i >= 0; i--) {
    const { n, at, angle } = liveNumbers[i];
    const dist = numberPos.set(n.x, n.y, n.z).distanceTo(camera.position);
    numberPos.project(camera);
    const placed = numberPos.z < 1 ? placeNumber(n, numberPos.x, numberPos.y, Math.max(dist, 0.1), camera.fov, cssW, cssH, now - at, angle) : null;
    if (placed) shownNumbers.push(placed); else if (now - at > 600) liveNumbers.splice(i, 1);
  }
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
    const mine = ownThirdOn ? characters.get(rosterById.get(localId ?? "")?.slot ?? -1) : undefined, gun = mine ? held.get(mine)?.object?.getObjectByName("BIND_BULLET") : undefined;
    const from = gun ? gun.getWorldPosition(bulletFrom) : takingOver && gunShown ? viewModel.muzzle(bulletFrom) : null;
    if (look) for (let i = 0; i + 5 < ownShots.length; i += 6)
      b.fire(look, { x: ownShots[i], y: ownShots[i + 1], z: ownShots[i + 2] }, { x: ownShots[i + 3], y: ownShots[i + 4], z: ownShots[i + 5] }, from, now, timeScale);
    ownShots.length = 0;
  }
  b.group.visible = effectsOn; // world effects: not hidden with the players
  b.render(now, camera.position, timeScale);
}

let gpuTiming = false, gpuMs: number | undefined, gpuSum = 0, gpuN = 0, resolving = false;
// the draw loop: started by init, paused by a draw message
const memoryNow = () => { const m = renderer.info.memory as any; return { textures: m.textures, geometries: m.geometries, targets: m.renderTargets, mb: Math.round(m.total / 1048576), skins: templates.size, weapons: weaponTemplates.size }; };
let stalls: StallLog | null = null, lastWork = 0;
const autoResolution = new AutoResolution(), pace = new FramePace();
let inFlight: FramesInFlight | null = null;
let gpuTimer: GpuTimer | null = null, gpuFrameMs: number | null = null;
/** pixels per CSS pixel, by ev.io's settings (not told yet, as in the viewer: the display's own) */
const pixelRatio = () => (viewSettings.resolution === undefined ? displayRatio : viewSettings.autoResolution ? autoResolution.ratio : fixedResolution(viewSettings.resolution));
let resting: { wake(): void } | null = null;
let drawOn = true, looping = false, loopOn = false;
// Between two rounds (matchState 2) ev.io's SceneRenderer.renderFrame does nothing: the picture stands still. Ours too,
// once this map was drawn; a resized canvas is empty, so then the same scene is drawn once more.
let drawnOnMap = false, still = false, redraw = false, gunWasShown = false, stillSince = false;
// The match over (matchState 1): players' animations, sprites and projectiles stop; the clock they stopped at
let overAt: { f: number; seconds: number } | null = null;
/**
 * Draws the world. A resting player (off the screen) is left out: its parts keep the places they had when it was
 * last seen, so with the camera back there the body or its gun stood there again, or, as a jump or a shot moves only
 * a leg or the gun arm on, stretched from there to where the player is.
 */
const leftOut: CharacterInstance[] = [];
function drawWorld() {
  for (const c of characters.values()) if (c.resting && c.object.visible) { c.object.visible = false; leftOut.push(c); }
  renderer.render(scene, camera);
  for (const c of leftOut) c.object.visible = true;
  leftOut.length = 0;
}
/** True: nothing changes in this frame. */
function standStill(): boolean {
  if (!(cur && cur[8] === 2 && drawnOnMap && status === "map ready" && !warmGroup && !fixedPose && mode === "first")) {
    // what the rounds' pause left behind is not shown late
    if (still) { still = false; pendingBullets.length = 0; pendingNumbers.length = 0; pendingMyHits.length = 0; ownShots.length = 0; padsUsed = []; }
    return false;
  }
  still = stillSince = true;
  if (redraw) { redraw = false; drawWorld(); if (gunWasShown) viewModel.render(renderer, camera); minimap.render(renderer, cssW, cssH); }
  return true;
}
// drawn while shown, and while a map's warm-up waits for its frames (hidden or not)
function loop() {
  const on = looping && (drawOn || !!warmDrawn);
  if (on !== loopOn) { loopOn = on; frameStartAt = 0; renderer.setAnimationLoop(on ? render : null); }
}
function render() {
  if (viewSettings.frameCap && frameStartAt && pace.tooSoon(performance.now() - frameStartAt, viewSettings.frameCap)) return;
  if (!viewSettings.frameCap && inFlight?.full()) return;
  renderer.info.reset(); // counts the frame's passes together (world, then the gun)
  const now = performance.now(), dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  clock.frame(now);
  prev = clock.view0; cur = clock.view1;
  if (holding || standStill()) { frameStartAt = now; frames++; everySecond(now); return; }
  redraw = false;
  const t = clock.subtick; // not clamped, as ev.io's subtickTime
  const localNow = clock.ticks + t;
  const newTick = clock.ticks !== effectsTick;
  effectsTick = clock.ticks;
  const timeScale = cur ? cur[1] || 1 : 1;
  let takingOver = false;
  const over = !!cur && cur[8] === 1;
  if (!over) overAt = null; else overAt ??= { f: localNow, seconds: (now / 1000) * timeScale };
  const f = localNow; // ev.io's localTickExact: keeps counting when no packet comes (ViewClock)
  const local = followLocal && localId !== null ? roster.find((r) => r.id === localId) : undefined;
  const followed = local ?? (roster.length ? roster[((followIndex % roster.length) + roster.length) % roster.length] : undefined);
  let eye: PlayerFrame | null = null;
  if (cur) updateTagRoom(localId !== null ? roster.find((r) => r.id === localId) : undefined);
  flashes?.begin();
  marks?.begin();
  camera.getWorldPosition(markEye); // last frame's eye (the camera is placed after the players)
  const revives = !!cur && !!(cur[3] & RF.RESURRECTION) && !!local;
  if (marks && cur && newTick) {
    const reviving: THREE.Vector3[] = [];
    for (const r of roster) {
      const o = HEADER + r.slot * PLAYER_STRIDE, s = cur[o + P.RESURRECTING_SLOT];
      if (cur[o + P.RESURRECTING] > 0 && cur[o + P.HEALTH] > 0 && s >= 0) { const q = HEADER + s * PLAYER_STRIDE; reviving.push(new THREE.Vector3(cur[q + P.X], cur[q + P.Y], cur[q + P.Z])); }
    }
    marks.padsTick(padPlaces, padsUsed, reviving, markEye, cur[0], f, cur[7] || GAME_GRAVITY);
    padsUsed = [];
  }

  // our own body in view: ev.io's third person while we play
  const ownNow = performance.timeOrigin + performance.now();
  const ownPose = mode === "first" && !fixedPose && cur && local && followed === local && livePose && ownNow - livePoseAt < 250 && livePose.cur.health > 0 && cur[HEADER + local.slot * PLAYER_STRIDE + P.JOIN_STATE] === 1 ? livePose : null;
  const ownThird = !!ownPose && (ownPose.cur.thirdPerson || ownPose.cur.gliding || !!(cur![3] & RF.SOCIAL_CAM));
  if (!ownThird) ownThirdOn = false;
  const victory = over && mode === "first" && !!local && !ownThird && victoryView(cur![HEADER + local.slot * PLAYER_STRIDE + P.JOIN_STATE], cur![3]);
  const showHeld = drawWeapons && !(cur && cur[3] & RF.HIDE_HELD);
  for (const r of roster) {
    const p = playerAt(r.slot, t);
    if (p && ownThird && r === local) ownFrame(p, ownPose!, poseLerp(ownPose!, ownNow));
    const alive = p && (cur![HEADER + r.slot * PLAYER_STRIDE + P.HEALTH] > 0);
    const c = characters.get(r.slot);
    if (newTick && effects && p && prev && alive && !over) {
      // ev.io: once per new tick, players in both states, from the newer one
      const o = HEADER + r.slot * PLAYER_STRIDE;
      if (o + PLAYER_STRIDE <= prev.length && (prev[o + P.FLAGS] & F.PRESENT)) {
        const e = effectPlayer;
        e.x = cur![o + P.X]; e.y = cur![o + P.Y]; e.z = cur![o + P.Z]; e.scale = cur![o + P.SCALE] || 1; e.health = cur![o + P.HEALTH];
        e.ticksSinceLastJump = cur![o + P.TICKS_SINCE_LAST_JUMP]; e.airJumps = cur![o + P.AIR_JUMPS];
        e.wall.set(cur![o + P.WALL_X], cur![o + P.WALL_Y], cur![o + P.WALL_Z]);
        effects.onTick(e, clock.ticks, timeScale);
        if (cur![o + P.FLAGS] & F.JUST_TELEPORTED)
          effects.teleport(new THREE.Vector3(prev[o + P.X], prev[o + P.Y], prev[o + P.Z]), new THREE.Vector3(e.x, e.y, e.z), e.scale, clock.ticks, timeScale);
      }
    }
    // tags stand on the drawn model (after it moves this frame), or on the player's position without one
    if (p && !alive && c && drawPlayers) {
      const o = HEADER + r.slot * PLAYER_STRIDE;
      deadBody(r, c, p, o, dt, timeScale, followed, local);
      if (revives && r.team === local!.team) marks?.deadTeammate(r.id, markV.set(p.x, p.y, p.z), f);
      effects?.feet(c, c.feet, 0, 0, 1, timeScale, false);
      flashes?.frame(c, cur![o + P.TICKS_SINCE_LAST_SHOT], true, null, p.scale, f, false);
      continue;
    }
    if (c && alive) dropDeath(c);
    if (!p || !alive || !drawPlayers) {
      if (p && !alive && revives && r.team === local!.team) marks?.deadTeammate(r.id, markV.set(p.x, p.y, p.z), f);
      if (p) queueTag(r, p.x, p.y, p.z, t); if (c) { if (!alive) dropDeath(c); c.object.visible = false; c.resting = true; effects?.feet(c, c.feet, 0, 0, 1, timeScale, false); } continue; }
    if (r === followed) eye = { ...p };
    ensureCharacter(r.slot, r.id, p.zombie);
    if (!c) { queueTag(r, p.x, p.y, p.z, t); continue; }
    // first person, or ev.io's own camera (a fixed pose): the eye's own body is not drawn
    c.object.visible = (victory || !((mode === "first" || (fixedPose && r === local)) && r === followed) || (ownThird && r === local && !(weapons[ownPose!.cur.equippedWeaponId]?.fp?.noDefaultCrosshair && zoomLevel(ownPose!.cur, poseLerp(ownPose!, ownNow), timeScale) >= 1))) && r.slot !== specFirst;
    const o = HEADER + r.slot * PLAYER_STRIDE;
    effects?.feet(c, c.feet, cur![o + P.TICKS_SINCE_LAST_JUMP], t % 1, p.scale, timeScale, c.object.visible);
    const u0 = performance.now();
    const every = poseInterval(c, p.scale);
    c.update(p, f, over ? 0 : dt, timeScale, every); c.resting = every === Infinity;
    updateMsSum += performance.now() - u0;
    if (marks) {
      const seen = c.object.visible, ownEye = mode === "first" && r === followed && !ownThird && !victory;
      const blind = ownEye ? 0 : flashAlpha(timeScale, cur![o + P.FLASH_STRENGTH], cur![o + P.TICKS_SINCE_FLASH], t % 1);
      marks.player(seen ? c.object.position : markV.set(p.x, p.y, p.z), p.scale, cur![o + P.INVINCIBLE], seen && !(ownThird && r === local && !ownPose!.cur.thirdPerson), seen ? blind : 0, markEye, f);
    }
    if (c.object.visible) queueTag(r, c.object.position.x, c.object.position.y, c.object.position.z, t);
    else if (!(mode === "first" && r === followed)) queueTag(r, p.x, p.y, p.z, t);
    if (c.landed && !over) effects?.onLand(cur![o + P.X], cur![o + P.Y], cur![o + P.Z], p.scale, clock.ticks, timeScale);
    if (showHeld) updateHeldWeapon(c, r.id, forcedWeapon ?? (ownThird && r === local ? ownPose!.cur.equippedWeaponId : cur![HEADER + r.slot * PLAYER_STRIDE + P.EQUIPPED_WEAPON]));
    { const h = held.get(c)?.object; if (h) h.visible = showHeld; }
    if (flashes) {
      const wid = cur![o + P.EQUIPPED_WEAPON];
      flashes.frame(c, cur![o + P.TICKS_SINCE_LAST_SHOT], !weapons[wid] || weapons[wid].melee, showHeld ? held.get(c)?.object ?? null : null, p.scale, f, c.object.visible);
    }
  }

  flashes?.end();
  if (marks) {
    // our homing lock (ev.io's _refreshLockOn), between the two states
    const ls = local && cur ? cur[HEADER + local.slot * PLAYER_STRIDE + P.LOCKED_SLOT] : -1;
    const lp = ls >= 0 ? playerAt(ls, t) : undefined;
    marks.locked(lp ? ls : -1, lp ? markV.set(lp.x, lp.y, lp.z) : null, lp?.scale ?? 1, f);
    marks.group.visible = drawPlayers && effectsOn;
    marks.end(f, timeScale);
  }
  battleRoyaleScene();
  const zoneNow = zoneInfo && cur ? zoneAt(zoneInfo, cur[0] + t) : null;
  zoneWall?.frame(zoneNow, zoneInfo?.color ?? 0, f, camera.far);
  // ev.io's minimap: built once the map is in, shown while we play (joinState 1-3)
  const minimapMode = !!cur && (!!(cur[3] & RF.MINIMAP) || !!zoneInfo);
  if (minimapMode && mapCircle && status === "map ready" && minimap.builtFor !== (zoneInfo ? "zone " : "") + loadedMap) {
    const hide = ([sky, mapScene?.depth, effects?.group, marks?.group, zoneWall?.mesh] as (THREE.Object3D | null | undefined)[]).filter((o): o is THREE.Object3D => !!o);
    mapScene?.cull(viewFrustum.planes, camera.position, true); // all of the map, not only what we look at (the frame's own cull comes later)
    minimap.build(renderer, scene, (zoneInfo ? "zone " : "") + loadedMap, mapCircle, cur![10] || 3, !!zoneInfo, mapBackground, hide);
  }
  {
    const lj = local && cur ? cur[HEADER + local.slot * PLAYER_STRIDE + P.JOIN_STATE] : -1;
    const show = minimapMode && !!eye && (local ? lj >= 1 && lj <= 3 : true);
    // (search and destroy: the one mode with a minimap and no zone)
    const allies: [number, number, number][] = [], marks: MapMark[] = [], bombMode = show && !zoneInfo;
    if (show && !zoneInfo && local && (cur![3] & RF.TEAMS)) for (const r of roster) {
      if (r.team !== local.team) continue;
      const me = r === local, o = HEADER + r.slot * PLAYER_STRIDE, q = me && eye ? eye : playerAt(r.slot, t);
      if (!q) continue;
      if (bombMode && cur![o + P.JOIN_STATE] !== 1 && cur![o + P.JOIN_STATE] !== 4) continue; // (ev.io's)
      const kind = !(cur![o + P.HEALTH] > 0) ? "skull" : cur![o + P.FLAGS] & F.HAS_BOMB ? "bomb" : "avatar";
      if (bombMode && (kind !== "avatar" || minimap.hasAvatar(r.id))) marks.push({ x: q.x, z: q.z, kind, id: r.id, me });
      else if (!me && cur![o + P.HEALTH] > 0) allies.push([q.x, q.z, q.yaw]);
    }
    if (bombMode && local && cur) {
      const lying = local.team === 2 ? bombByTick.get(cur[0]) : undefined;
      if (lying) marks.push({ x: lying[0], z: lying[2], kind: "bomb" });
    }
    const yaw = mode === "first" && eye ? camera.rotation.y : eye?.yaw ?? 0;
    const shownNow = show && minimap.builtFor !== "" ? (fullMapDown ? 2 : 1) : 0;
    if (shownNow !== minimapSent) { minimapSent = shownNow; post({ type: "minimap", shown: shownNow > 0, full: shownNow === 2 }); }
    minimap.frame(show, [eye?.x ?? 0, eye?.z ?? 0, yaw], zoneNow, zoneInfo ? [zoneInfo.end[0], zoneInfo.end[1], zoneInfo.end[2]] : null, allies, fullMapDown, marks, f);
  }
  if (effects) { effects.group.visible = drawPlayers && effectsOn; effects.render(overAt?.f ?? localNow); }
  if (pickups && cur) pickups.frame(cur[0] + t, timeScale); // ev.io: serverTick + lerpTime

  camBranch = "other";
  // the death and victory cameras start over each time
  if (!victory) gameOverTicks = 0;
  const localJoin = mode === "first" && local && cur ? cur[HEADER + local.slot * PLAYER_STRIDE + P.JOIN_STATE] : -1;
  const spectate = localJoin >= 0 && spectatorView(localJoin, cur![8], cur![3]);
  if (localJoin !== 4 || spectate) deathCamOn = false;
  if (!spectate) { if (specOn) specLeash = 8; specOn = false; spectating = null; specFirst = -1; specFpSlot = -1; }
  if (fixedPose) {
    camera.position.set(...fixedPose.position);
    camera.quaternion.set(...fixedPose.quaternion);
    if (camera.fov !== fixedPose.fov) { camera.fov = fixedPose.fov; camera.updateProjectionMatrix(); }
  } else if (victory) {
    // the match is over: ev.io's victory camera on the best living player
    victoryCamera(local!, dt); camBranch = "victory"; fpFov = true; // (the field of view stays what it was)
  } else if (spectate) {
    // dead in survival, or out of the match: ev.io's spectator camera
    setFov(fieldOfView(viewSettings, undefined, 0, camera.aspect));
    spectatorCamera(local!, dt, t, timeScale); camBranch = specFirst >= 0 ? "spectate first" : "spectate";
  } else if (localJoin === 4) {
    // we are dead and wait to respawn: ev.io's death camera
    deathCamera(local!, dt); camBranch = "death"; fpFov = true; // (ev.io's stays what it was)
  } else if (mode === "first" && livePose && followed === local && performance.timeOrigin + performance.now() - livePoseAt < 250) {
    takingOver = true;
    // our own prediction, drawn one tick behind as ev.io draws it: lerp(previous tick, last tick) (eye.ts)
    const lp = livePose, lerp = poseLerp(lp, performance.timeOrigin + performance.now());
    if (lp.run !== poseRun) {
      // a new takeover: its ticks are not the last one's (eye.ts, first-person.ts restart)
      poseRun = lp.run; poseTick = -1; crouchTick = -1e9; lastShots = lp.shots;
      viewModel.restart(); melee?.restart();
    }
    const newTick = lp.tick !== poseTick;
    poseTick = lp.tick;
    if (newTick && lp.cur.crouching !== lp.prev.crouching) crouchTick = lp.tick;
    const f: FpFrame = { cur: lp.cur, prev: lp.prev, tick: lp.tick, lerp, newTick, timeScale, yaw: lp.yaw, pitch: lp.pitch, held: new Set(lp.held), hurtTick: lp.hurtTick, flinch: lp.flinch };
    if (ownThird) ownCamera(lp, lerp, dt, !!(cur![3] & RF.SOCIAL_CAM), timeScale); else placeEye(camera, f, crouchTick);
    if (ownThird) camBranch = "own third";
    const zoom = zoomLevel(lp.cur, lerp, timeScale), weapon = weapons[lp.cur.equippedWeaponId]?.fp;
    // ev.io: aiming never narrows the view while gliding (a scoped weapon moves the camera, ownCamera)
    const asZombie = !!local && !!(cur![HEADER + local.slot * PLAYER_STRIDE + P.FLAGS] & F.ZOMBIE);
    const fov = fieldOfView(viewSettings, weapon, lp.cur.gliding && !lp.cur.thirdPerson ? 0 : zoom, camera.aspect, asZombie && !ownThird);
    if (fov !== camera.fov) { camera.fov = fov; camera.updateProjectionMatrix(); }
    // a switch shows the old weapon until half way (ev.io's FirstPersonRenderer)
    const c0 = lp.cur, shown = c0.switchCountdown > 0.5 * c0.switchDuration ? c0.oldEquippedWeaponId : c0.equippedWeaponId;
    updateViewWeapon(shown, localId);
    camera.updateMatrixWorld();
    const shot = lastShots >= 0 && lp.shots > lastShots;
    lastShots = lp.shots;
    gunShown = gunOn && !ownThird && !(cur![3] & RF.HIDE_FP_GUN) && viewModel.frame(f, camera, zoom, {
      hideWhenAiming: viewSettings.disableGunVisibilityADS, sees: collision ? (a, b) => collision!.visible(a, b) : null,
      shot, melee: !!weapons[shown]?.melee, muzzleFlash: !viewSettings.disableMuzzleFlash, shells: !viewSettings.disableBulletShells,
    }, dt * 1000);
    // (the slash and the sparks sit on the camera: ev.io shows them in the third person too)
    if (melee) {
      const w = weapons[lp.cur.equippedWeaponId], mf = meleeFrame;
      mf.alive = lp.cur.health > 0; mf.melee = !!w?.melee; mf.singleHand = !!w?.fp?.singleHand;
      mf.ticksSinceLastShot = lp.cur.ticksSinceLastShot; mf.tickExact = lp.tick + lerp;
      while (pendingMyHits.length && cur && pendingMyHits[0] <= cur[0]) { pendingMyHits.shift(); melee.hit(mf); }
      melee.frame(mf);
    }
    previews?.frame(lp.tp, lp.arc, lp.tick + lerp);
    if (viewModel.smoke.pending) {
      viewModel.smoke.pending = false;
      if (!viewSettings.disableGunSmoke) effects?.gunSmoke(viewModel.smoke.at, viewModel.smoke.forward, localNow, timeScale);
    }
    fpFov = true;
    const c = lp.cur;
    nextCrosshair = crosshairState({ health: c.health, examining: c.examining, spread: c.spread, zoomImg: !!weapon?.zoomImg, zooming: c.zooming, scopeLerp: Math.max(0, Math.min(0.3 * (lerp + c.ticksSinceSwitchedZoom), 1)), noDefault: !!weapon?.noDefaultCrosshair, fov: camera.fov, off: c.reloadCountdown > 0 || fullMapDown || !!(cur![3] & RF.NO_SHOOTING) });
  } else if (localJoin === 0 || localJoin === 2 || localJoin === 3 || (mode === "first" && !eye)) {
    // not in the match, or waiting for its players (matchState 3): along the map's camera paths
    flyover.frame(camera, dt); camBranch = "flyover";
    setFov(fieldOfView(viewSettings, undefined, 0, camera.aspect));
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
  if (!takingOver) { melee?.off(); previews?.frame(undefined, undefined, 0); pendingMyHits.length = 0; }
  if (sky) sky.position.copy(camera.position);
  if (bullets) drawBullets(bullets, localNow, timeScale, takingOver, followed?.id);
  if (cur) {
    // ev.io's lightning maps: every light at 0.7, the sun at twice its own on a strike tick
    const lj = local ? cur[HEADER + local.slot * PLAYER_STRIDE + P.JOIN_STATE] : 1;
    const want = cur[3] & RF.LIGHTNING ? (isLightningStrikeTick(clock.ticks, lj) ? 2 : 1) : 0;
    if (want !== lightning) {
      lightning = want;
      for (const m of mapLights) m.light.intensity = m.base * (want === 0 ? 1 : want === 2 && m.directional ? 2 : 0.7);
    }
  }
  if (flags) {
    const fc = cur ? flagsByTick.get(cur[0]) ?? null : null, fp = prev ? flagsByTick.get(prev[0]) ?? null : null;
    flags.frame(fc, fp, Math.max(0, Math.min(1, t)), f, local?.team ?? 0, local?.slot ?? -1, (slot) => {
      const q = playerAt(slot, t);
      return q ? { x: q.x, y: q.y, z: q.z, crouching: q.crouching } : null;
    }, occludedInView);
  }
  if (bomb && cur) {
    const now = overAt?.seconds ?? (performance.now() / 1000) * timeScale, fx = cur[0] !== bombFxTick ? bombFxByTick.get(cur[0]) : undefined;
    bombFxTick = cur[0];
    if (fx) bomb.event(fx, bombByTick.get(cur[0]) ?? null, camera.position, now);
    bomb.effects.visible = effectsOn;
    bomb.noBigSprites = !!viewSettings.noBigAnimatedSprites;
    bomb.drawEffects(now);
  }
  if (bomb) bomb.frame(cur ? bombByTick.get(cur[0]) ?? null : null, prev ? bombByTick.get(prev[0]) ?? null : null, Math.max(0, Math.min(1, t)), f, !!cur && (cur[3] & RF.BOMB_PLANTED) !== 0);
  if (fairies && cur) {
    // ev.io's FairyRenderer: drifts once a new state is in; explosions are the projectiles gone from it
    if (cur[0] !== fairyTick) {
      fairyTick = cur[0];
      const dusty = (cur[3] & RF.DUST) !== 0, wind = dusty ? (dustWind ??= new DustWind()).v : undefined;
      if (dusty && !dust) { dust = new Fairies(fetchBytes); scene.add(dust.group); }
      const now = projectilesByTick.get(cur[0]) ?? NO_PROJECTILES, before = (prev && projectilesByTick.get(prev[0])) || NO_PROJECTILES;
      const gone = before.filter((p) => p.aoe !== null && !now.some((q) => q.id === p.id)).map((p) => ({ x: p.x, y: p.y, z: p.z, aoe: p.aoe! }));
      fairies.tick(cur[3] & RF.SNOW ? "snow" : cur[3] & RF.RAIN ? "rain" : "fairy", !!viewSettings?.disableFairy, camera.position, clock.ticks, gone, wind ? { x: 0.35 * wind.x, y: 0.35 * wind.y, z: 0.35 * wind.z } : undefined);
      dust?.tick("dust", !dusty, camera.position, clock.ticks, [], wind);
      if (dusty) dustWind!.step();
    }
    fairies.group.visible = effectsOn;
    fairies.frame(Math.max(0, Math.min(1, t)));
    if (dust) { dust.group.visible = effectsOn; dust.frame(Math.max(0, Math.min(1, t))); }
  }
  if (projectiles && cur && !over) {
    const serverTick = cur[0], newProjectileTick = serverTick !== projectileTick;
    projectileTick = serverTick;
    projectiles.group.visible = effectsOn;
    projectiles.frame({ prev: (prev && projectilesByTick.get(prev[0])) || NO_PROJECTILES, cur: projectilesByTick.get(serverTick) ?? NO_PROJECTILES, serverTick, newTick: newProjectileTick,
      lerp: Math.max(0, Math.min(1, t)), now: localNow, dt, timeScale, camera, localId, playerAt: drawnPlayerAt });
    projectilesMax = Math.max(projectilesMax, projectiles.count);
  }
  if (localJoin === 0) tagQueue.length = 0; // ev.io: names and bars only once in the match (joinState 1-4)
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
    if (trace.rows.length >= trace.frames) { post({ type: "trace", rows: trace.rows, tags: trace.tags } as any); trace = null; }
  }
  // a body the turned camera has just reached: it rested by last frame's view, and would be drawn a frame late
  viewMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  viewFrustum.setFromProjectionMatrix(viewMatrix, renderer.coordinateSystem);
  for (const c of characters.values()) if (c.resting && inView(c, c.object.scale.y)) c.resting = false;
  mapScene?.cull(viewFrustum.planes, camera.position);
  screenMarks?.frame(shownNumbers, reloadRing, performance.now(), cssW, cssH, gunShown);
  drawWorld();
  if (gunShown) viewModel.render(renderer, camera); else viewModel.hide();
  minimap.render(renderer, cssW, cssH);
  mapScene?.trimShadow();
  gunWasShown = gunShown; gunShown = false;
  if (status === "map ready" && !warmGroup) drawnOnMap = true;
  if (forced) for (const [o, visible] of forced) { o.count = 0; o.visible = visible; }
  if (warmGroup && ++warmFrames >= WARM_FRAMES) { warmGroup = null; warmDrawn?.(); warmDrawn = null; }
  const r1 = performance.now();
  if (r1 - now > 50 && r1 < 20000) (timeline.long ??= []).push([Math.round(now), Math.round(r1 - now)]);
  if (status === "map ready") mark("firstMapFrame");
  if (characters.size) mark("firstPlayerFrame");
  renderMsSum += r1 - r0; frameMsSum += r1 - now;
  if (frameStartAt) gapMax = Math.max(gapMax, now - frameStartAt);
  stalls?.frame(now, frameStartAt ? now - frameStartAt : 0, lastWork); lastWork = r1 - now; stalls?.submitted(); gpuTimer?.submitted(); if (!viewSettings.frameCap) inFlight?.submitted();
  frameStartAt = now; workMax = Math.max(workMax, r1 - now); if (r1 - now > 25) slowFrames++;
  frames++; gpuFrames++;
  if (feed) post({ type: "want" } as any);
  if (gpuTiming && !resolving && gpuFrames >= 10) {
    // r184 gives the GPU time of the last frame resolved (all its passes); sampled every 10 frames
    gpuFrames = 0; resolving = true;
    renderer.resolveTimestampsAsync(THREE.TimestampQuery.RENDER).then((ms) => { if (typeof ms === "number" && ms > 0) { gpuSum += ms; gpuN++; } }).finally(() => { resolving = false; });
  }
  everySecond(now, followed);
}
let lastFollowed: RosterEntry | undefined;
function everySecond(now: number, followed = lastFollowed) {
  lastFollowed = followed;
  if (now - statsAt >= 1000) {
    gpuFrameMs = gpuTimer?.take() ?? null;
    const stood = stillSince; stillSince = false; // (a second with frames not drawn says nothing about the graphics card)
    if (!stood && viewSettings.autoResolution && drawOn && status === "map ready" && autoResolution.second((frames * 1000) / (now - statsAt), gpuFrameMs)) { setAntialias(autoResolution.antialias); if (renderer.getPixelRatio() !== pixelRatio()) resize(cssW, cssH, displayRatio); }
    const info = renderer.info.render;
    const s: RenderStats = {
      type: "stats", backend, fps: Math.round((frames * 1000) / (now - statsAt)), frameMs: +(frameMsSum / frames).toFixed(2),
      antialias: ((renderer as unknown as { _samples: number })._samples > 0), gapMax: Math.round(gapMax), workMax: Math.round(workMax), slowFrames, fetchedFiles, behind: clock.backlog,
      renderMs: +(renderMsSum / frames).toFixed(2), updateMs: +(updateMsSum / frames).toFixed(2), mixerMs: +(CharacterInstance.mixerMs / frames).toFixed(2), gpuMs: gpuMs === undefined ? undefined : +gpuMs.toFixed(2),
      gpuTimer: gpuTiming ? ((renderer.backend as any).device?.features?.has("timestamp-query") ? "timestamp-query" : "unavailable") : undefined,
      drawCalls: info.drawCalls, triangles: info.triangles, players: characters.size, map: mapName, status, mapStats,
      following: followed?.name, mode, pickups: pickups ? { shown: pickups.shown.length, draws: pickups.draws } : undefined,
      tags: tags ? { shown: tags.shown, draws: tags.draws } : undefined,
      flashes: flashes ? { shown: flashes.shown, draws: flashes.draws, fired: flashes.fired } : undefined,
      ragdolls: [...deaths.values()].filter((d) => d.ragdoll).length, dead: deaths.size, collisionTris: collision?.triangleCount, billboards: { slots: billboards.slots, shown: billboards.shown }, projectiles: projectiles?.count, projectilesMax, timeline, rawCache: raw?.stats,
      held: heldSummary(), gun: viewWeaponPath || undefined, stalls: stalls?.list, mapSteps: stalls ? mapSteps : undefined, built: stalls?.built, memory: stalls ? memoryNow() : undefined, resolution: [pixelRatio(), renderer.domElement.width, renderer.domElement.height], gpuFrameMs: gpuFrameMs === null ? undefined : +gpuFrameMs.toFixed(1),
    };
    post(s);
    frames = 0; frameMsSum = 0; renderMsSum = 0; updateMsSum = 0; CharacterInstance.mixerMs = 0; statsAt = now;
    gapMax = 0; workMax = 0; slowFrames = 0; fetchedFiles = 0;
    if (gpuN) { gpuMs = gpuSum / gpuN; gpuSum = 0; gpuN = 0; }
  }
}

function heldSummary(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const h of held.values()) if (h.path) out[h.path] = (out[h.path] ?? 0) + 1;
  return out;
}

// Load timeline (ms since the worker started): where the time to the first drawn game goes.
// long: frames over 50 ms in the first 20 s (pipeline compiles, uploads), as [at, ms].
const timeline: Record<string, number> & { long?: number[][]; warm?: number[] } = {};
const mark = (name: string) => { timeline[name] ??= Math.round(performance.now()); };

async function init(m: InitMessage) {
  mark("init");
  assetBase = m.assetBase;
  hudPort = m.hud ?? null; if (hudPort) hudPort.onmessage = (e: MessageEvent<ReloadMessage>) => { if (e.data?.type === "reload") reloadRing = e.data.ring; }; cssW = m.width; cssH = m.height;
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
  renderer = new THREE.WebGPURenderer({ canvas: m.canvas as unknown as HTMLCanvasElement, antialias: m.antialias !== false, forceWebGL: m.forceWebGL, trackTimestamp: !!m.gpuTiming });
  autoResolution.wanted = autoResolution.antialias = m.antialias !== false;
  gpuTiming = !!m.gpuTiming;
  await renderer.init();
  // the graphics card or its driver was reset: three draws nothing more, and the picture stays black
  const known = renderer.onDeviceLost;
  renderer.onDeviceLost = (info) => { known.call(renderer, info); post({ type: "cardLost" }); };
  mark("renderer");
  gpuTimer = new GpuTimer((renderer.backend as any).device); inFlight = new FramesInFlight((renderer.backend as any).device);
  if (m.diagnose) stalls = new StallLog((renderer.backend as any).device);
  backend = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? "WebGPU" : "WebGL 2";
  if (backend === "WebGPU") {
    drawPieces(renderer.backend as never);
    resting = restPieces(renderer);
    // (three asks the browser for this at every pass and every draw, 25 us a frame; it never changes)
    const utils = (renderer.backend as any).utils, format = utils.getPreferredCanvasFormat();
    utils.getPreferredCanvasFormat = () => format;
  }
  shadows = m.shadows;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.VSMShadowMap;
  applyLegacyColour(renderer);
  renderer.info.autoReset = false;
  resize(m.width, m.height, m.dpr);
  effects = new PlayerEffects(scene, fetchBytes);
  marks = new PlayerMarks(fetchBytes); scene.add(marks.group);
  bossMarks = new BossMarks(fetchBytes); scene.add(bossMarks.group);
  zoneWall = new ZoneWall(); scene.add(zoneWall.mesh);
  fairies = new Fairies(fetchBytes); scene.add(fairies.group);
  bullets = new Bullets(scene, fetchBytes);
  projectiles = new Projectiles(scene, fetchBytes, weaponTemplate);
  if (pendingLooks) { projectiles.looks = pendingLooks; pendingLooks = null; }
  loadPublicTexture(fetchBytes, "muzzleflash.png").then((t) => viewModel.setFlashTexture(t)).catch(() => { /* no flash */ });
  tags = new NameTags(scene); screenMarks = new ScreenMarks(scene, viewModel.scene);
  scene.add(camera); // its children (melee sprites) are drawn with the world
  melee = new MeleeEffects(camera, fetchBytes);
  previews = new AbilityPreviews(scene);
  flashes = new MuzzleFlashes(scene, Promise.all([loadPublicTexture(fetchBytes, "enemy_muzzle_flash.png"), loadPublicTexture(fetchBytes, "enemy_muzzle_flash_side.png")]).catch(() => null));
  pickups = new Pickups(scene, weaponTemplate, GAME.PUBLIC_DIR, pathOf, loadPublicTexture(fetchBytes, "white_light.png").catch(() => null));
  flags = new Flags(() => weaponTemplate(GAME.PUBLIC_DIR + "data/flag.evobj"), loadPublicTexture(fetchBytes, "white_light.png").catch(() => null), ["flag_green.png", "flag_red.png"].map((n) => loadPublicTexture(fetchBytes, n).catch(() => null))); scene.add(flags.group);
  loadPublicTexture(fetchBytes, "bomb.png").then((t) => minimap.setMark("bomb", t)).catch(() => {});
  loadPublicTexture(fetchBytes, "skull_small.png").then((t) => minimap.setMark("skull", t)).catch(() => {});
  bomb = new Bomb(() => { const w = weapons[BOMB_WEAPON]; return w?.model ? weaponTemplate(pathOf(w.model)) : null; }, loadPublicTexture(fetchBytes, "white_light.png").catch(() => null),
    loadPublicTexture(fetchBytes, "circle.png").catch(() => null), loadPublicTexture(fetchBytes, "explosion_radial2.png").catch(() => null), loadPublicTexture(fetchBytes, "fairy.png").catch(() => null)); scene.add(bomb.group, bomb.effects);
  m.world.onmessage = (e) => onWorld(e.data as WorldMessage);
  for (const w of early.splice(0)) onWorld(w);
  looping = true;
  loop();
  mark("loop");
  post({ type: "ready" });
}

let displayRatio = 1;
function resize(w: number, h: number, dpr: number) {
  cssW = w; cssH = h; displayRatio = dpr;
  renderer.setPixelRatio(pixelRatio());
  renderer.setSize(w, h, false); redraw = true;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}

/**
 * Anti-aliasing on or off on the running renderer. three has no call for it: it reads _samples at every frame
 * and makes its buffers and pipelines again when it changed (no gap over 14 ms on a Radeon 780M: tools/aa-check.ts).
 */
function setAntialias(on: boolean) {
  if (backend === "WebGPU") (renderer as unknown as { _samples: number })._samples = on ? 4 : 0;
  screenMarks?.again();
}

/** The map's shadows on or off (a map built with them off gets them with the next map, as in ev.io). */
function setShadows(on: boolean) {
  resting?.wake();
  viewModel.shadows = on;
  let switched = false;
  for (const o of mapObjects) if ((o as THREE.DirectionalLight).isDirectionalLight && o.userData.castsShadow !== false) {
    const l = o as THREE.DirectionalLight;
    l.userData.castsShadow ??= l.castShadow;
    if (l.userData.castsShadow) { if (on && !l.castShadow) mapScene?.redrawShadow(); switched ||= l.castShadow !== on; l.castShadow = on; }
  }
  // three ends the shadow's images when it goes off, but keeps the shaders made for them with whatever was out of
  // view meanwhile, and takes them again when it comes back: all shaders are made anew instead
  if (switched) (renderer as unknown as { contextNode: { needsUpdate: boolean } }).contextNode.needsUpdate = true;
  if (switched) screenMarks?.again();
}

self.onmessage = (e: MessageEvent<RenderIn>) => {
  const m = e.data;
  if (m.type === "init") init(m).catch((err) => post({ type: "error", message: String(err?.stack ?? err) }));
  else if (m.type === "resize") resize(m.width, m.height, m.dpr);
  else if (m.type === "hitFrom") { for (const a of m.angles) screenMarks?.shotFrom(a, performance.now()); }
  else if (m.type === "fullMap") fullMapDown = m.down;
  else if (m.type === "draw") { drawOn = m.on; redraw = true; loop(); }
  else if (m.type === "perf") {
    if (m.shadows !== undefined) setShadows(m.shadows);
    if (m.antialias !== undefined) setAntialias(m.antialias);
    if (m.pickups !== undefined && pickups) pickups.group.visible = m.pickups;
    if (m.gun !== undefined) gunOn = m.gun;
    if (m.effects !== undefined) effectsOn = m.effects;
    if (m.colorShaders !== undefined) forcedShaders = m.colorShaders;
    if (m.heldWeapon !== undefined) forcedWeapon = m.heldWeapon;
    if (m.tags !== undefined) tagsOn = m.tags;
    if (m.ragdolls !== undefined) ragdollsOn = m.ragdolls;
    if (m.map !== undefined) for (const o of mapObjects) if (!(o as THREE.Light).isLight) o.visible = m.map;
  }
  else if (m.type === "feed") feed = m.on;
  else if (m.type === "trace") trace = { frames: m.frames, rows: [], tags: [] };
  else if (m.type === "probe") {
    const players: Record<string, { pos: number[]; visible: boolean; skin?: string }> = {};
    for (const r of roster) {
      const c = characters.get(r.slot);
      if (c) players[r.id] = { pos: c.object.position.toArray().map((v) => +v.toFixed(3)), visible: c.object.visible, skin: characterSkin.get(r.slot) };
    }
    post({ type: "probe", minimap: minimap.debug(), brScene: { ship: !!ship?.parent, doors: shipDoors.filter((d) => d.parent).length, far: camera.far }, flags: cur ? flagsByTick.get(cur[0]) ?? null : null, players, billboards: billboards.spots(), ragdolls: [...deaths.values()].filter((d) => d.ragdoll).map((d) => d.ragdoll!.position(new THREE.Vector3()).toArray()), camBranch, still, gunShown: gunWasShown, over: !!overAt, fov: +camera.fov.toFixed(2), spec: { on: specOn, follow: specFollow, free: specFree, looks: specLooks, yaw: +specYaw.toFixed(2), pitch: +specPitch.toFixed(2), held: [...specHeld] }, victors: cur ? roster.map((r) => { const o = HEADER + r.slot * PLAYER_STRIDE; return [r.slot, cur![o + P.SCORE], cur![o + P.JOIN_STATE], cur![o + P.HEALTH], cur![o + P.DEAD_COUNTER]]; }) : null, gameOverTicks, deathTarget: deathTarget.toArray(), glow: pickups?.debug(), pickups: pickups?.shown.map((p) => [p.x, p.y, p.z]) ?? [], clock: { ticks: clock.ticks, skipped: clock.skipped, starved: clock.starved, subtick: +clock.subtick.toFixed(3), view0: clock.view0?.[0], view1: clock.view1?.[0] }, camera: { position: camera.position.toArray().map((v) => +v.toFixed(3)), rotation: [+camera.rotation.x.toFixed(3), +camera.rotation.y.toFixed(3)], fov: +camera.fov.toFixed(2), mode, live: !!livePose, zooming: livePose?.cur.zooming, weapon: livePose?.cur.equippedWeaponId, fp: livePose ? weapons[livePose.cur.equippedWeaponId]?.fp : undefined, zooms: viewSettings.zooms } } as any);
  }
  else if (m.type === "avatars") {
    minimap.setAvatars(m.present, m.added.map(({ id, picture }) => {
      const map = new THREE.Texture(picture);
      map.flipY = false; map.colorSpace = THREE.NoColorSpace; map.needsUpdate = true;
      return { id, map };
    }));
  }
  else if (m.type === "view") {
    const ratio = pixelRatio(), off = !!viewSettings.disableShadows;
    viewSettings = m.settings; viewWeaponPath = "";
    if (!renderer) return;
    if (pixelRatio() !== ratio) resize(cssW, cssH, displayRatio);
    setAntialias(viewSettings.autoResolution ? autoResolution.antialias : autoResolution.wanted);
    if (!!viewSettings.disableShadows !== off) { shadows = !viewSettings.disableShadows; setShadows(shadows); }
  }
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

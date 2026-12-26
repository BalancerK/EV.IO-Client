// First person (M3 step 3.3): the camera and the gun in hand, as ev.io 1-7-1 draws them.
//
// Camera (ev.io's setFPCam): the eye lerps between the last two predicted ticks; a crouch change
// eases the eye height over 10 ticks; a hard landing dips it (ticksSinceBounceGround,
// lastBounceGroundStrength). Field of view: the player's setting, moved towards the weapon's zoomed
// field of view by the zoom level (ZOOM_DURATION .35 per tick), optionally horizontal.
//
// Gun (ev.io's FirstPersonRenderer): the weapon model with the arm models on its BIND_LEFTHAND /
// BIND_RIGHTHAND nodes, in a scene of its own drawn after the world with the depth cleared and a 70°
// camera at the eye (GUN_FOV), so it never sinks into walls. It sways as ev.io's does: walk bob
// (stronger when sprinting, per-weapon multipliers), strafe and walk tilt from the held keys, a
// lag behind turning (17 weighted ticks), a lag behind vertical movement (12 frames), the aim shift
// that brings BIND_RETICLE to the eye, the sprint pose, and the scope hiding the gun (zoomImg).
// Lit by copies of the map's lights without shadow maps. ev.io's gun lights share the map's shadow,
// so its gun darkens in shade; ours casts one ray a tick from the eye towards the sun through the
// collision world and eases the sun down to the map's shade (1 - shadowStrength) when it is blocked.
// A gun with a see-through part takes no shadow in ev.io (Soul LR and other skins with a glow): it stays
// lit, and only the hands' colours darken.
// Firing (step 3.4, ev.io's _onFire, _setWeaponPos): on our shot the gun kicks back and up for 16
// ticks (the weapon's recoil; a melee weapon swings), a muzzle flash shows at BIND_BULLET for 0.7
// ticks, a shell flies out (spawnShells) and the caller puffs gun smoke. A switch dips the gun out
// and the new one in (the old weapon shows for the first half); a reload dips it; a pump weapon
// (playReloadAnimation) moves the left arm after each shot. ev.io's shells move by velocity × age
// every frame (so further at higher frame rates); ours take that step at 60 fps whatever the rate.
// ev.io's white light sprite is off (ENABLE_WHITE_LIGHT_SPRITE false). A single-handed weapon has
// a copy in the left hand (no arms), 0.4 left and 0.1 lower, bobbing half a cycle apart from the right.
import * as THREE from "three/webgpu";
import type { FpPlayer } from "../../world/src/snapshot.ts";
import type { FirstPersonData } from "../../world/src/weapons.ts";
import { GAME } from "./look.ts";
import type { FpFrame } from "./eye.ts";
export { placeEye, type FpFrame } from "./eye.ts";

const GUN_FOV = 70, ZOOM_DURATION = 0.35;
const WEAPON_POV_BASE = [0.22, -0.3, -0.57] as const;
/** the look lag's weights, oldest first (ev.io's s) */
const LOOK_WEIGHTS = [0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.4, 0.6, 1, 1, 1, 0.6, 0.3];
/** ev.io's sprint pose when the weapon names none */
const SPRINT_ROT = [0.2, 1.1, 0] as const, SPRINT_POS = [-0.4, 0, 0] as const;

/** ev.io's Fd.pushDirection: towards `to` by at most `step`. */
export const push = (from: number, to: number, step: number) => (to > from ? from + Math.min(to - from, step) : from - Math.min(from - to, step));

/** ev.io's getCurrentZoomLvl: 0 unzoomed .. 1 zoomed, moving over 1/.35 ticks after a switch. */
export function zoomLevel(p: FpPlayer, lerp: number, timeScale: number): number {
  const from = p.zooming ? 0 : 1, to = p.zooming ? 1 : 0;
  return from + (to - from) * Math.min((lerp + p.ticksSinceSwitchedZoom) * ZOOM_DURATION * timeScale, 1);
}

export interface FovSettings { fov: number; horizontalFOV: boolean; zooms: Record<string, number> }
/** ev.io's camera field of view (vertical, as three wants it). */
export function fieldOfView(s: FovSettings, weapon: FirstPersonData | undefined, zoom: number, aspect: number, zombie = false): number {
  const key = weapon?.customZoomSetting;
  const zoomed = key && typeof s.zooms[key] === "number" ? Math.min(s.zooms[key], s.fov) : s.fov;
  const fov = zombie ? 120 : s.fov + (zoomed - s.fov) * zoom; // (a zombie sees 120 degrees)
  return s.horizontalFOV ? (2 * Math.atan(Math.tan((0.5 * fov * Math.PI) / 180) / aspect) * 180) / Math.PI : fov;
}

export interface GunOptions {
  hideWhenAiming: boolean;
  /** whether a segment is clear (the sun ray), or null before the map */
  sees: ((a: THREE.Vector3, b: THREE.Vector3) => boolean) | null;
  /** our shot fired this frame */
  shot: boolean;
  melee: boolean;
  muzzleFlash: boolean; shells: boolean;
}
const SHELL_GEOMETRY = new THREE.CylinderGeometry(0.012, 0.012, 0.052, 10);
const SHELL_MATERIAL = new THREE.MeshToonMaterial({ color: 0x664a00 });
interface Shell { mesh: THREE.Mesh; until: number; born: number; vec: THREE.Vector3; spin: THREE.Vector3 }
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

export class ViewModel {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(GUN_FOV, 1, 0.1, GAME.DEFAULT_CAMERA_FAR);
  private readonly group = new THREE.Group();
  private readonly group2 = new THREE.Group();
  private model: THREE.Object3D | null = null;
  private modelKey = "";
  private leftArm: THREE.Object3D | null = null;
  private rightArm: THREE.Object3D | null = null;
  private lights: THREE.Object3D[] = [];
  private sun: THREE.DirectionalLight | null = null;
  private sunIntensity = 0;
  private shade = 1;
  private readonly sunDir = new THREE.Vector3();
  private sunLit = 1;
  /** the gun in hand darkens in shade (ev.io's receiveShadow) */
  private receives = true;
  /** the arms' materials and their own colours */
  private armColors: { m: { color: THREE.Color }; own: THREE.Color }[] = [];
  private armShade = 1;
  private sunTick = -1;
  private data: FirstPersonData | undefined;
  private readonly base = new THREE.Vector3(...WEAPON_POV_BASE);
  private readonly reticle = new THREE.Vector3();
  // ev.io's motion state
  private lastFrameTick = 0;
  private strafeRotation = 0; private walkRotation = 0;
  private posX = 0; private posZ = 0; private rotX = 0; private rotY = 0; private rotZ = 0;
  private posXLeft = 0; private posZLeft = 0; private rotXLeft = 0; private rotYLeft = 0; private rotZLeft = 0;
  /** the single-handed weapon's left copy (ev.io's _groupLeft, _group2Left) */
  private readonly groupLeft = new THREE.Group();
  private readonly group2Left = new THREE.Group();
  private modelLeft: THREE.Object3D | null = null;
  private zoomShiftX = 0; private zoomShiftY = 0; private zoomShiftZ = 0;
  private lookX = 0; private lookY = 0;
  private lastTickStartedMoving = -1;
  private readonly yHistory: number[] = [];
  private readonly lookXHistory: number[] = [];
  private readonly lookYHistory: number[] = [];
  private lastSprintState = false;
  private lastTickSprintSwitch = -9999;
  // firing
  private bullet: THREE.Object3D | null = null;
  private lastShootingTick = -9999;
  private flashUntil = -9999;
  private rndX = 0; private rndY = 0;
  private readonly flash: THREE.Sprite;
  private readonly shells: Shell[] = [];
  /** set by frame() on a shot: where to puff gun smoke (world), and the gun's forward */
  readonly smoke = { pending: false, at: new THREE.Vector3(), forward: new THREE.Vector3() };

  constructor() {
    this.scene.add(this.group);
    this.group.add(this.group2);
    this.group.visible = false;
    this.groupLeft.add(this.group2Left);
    this.groupLeft.visible = false;
    this.scene.add(this.groupLeft);
    this.flash = new THREE.Sprite(new THREE.SpriteMaterial({ depthWrite: false, transparent: true, color: 0xffffff }));
    this.flash.visible = false;
    this.flash.renderOrder = 1000;
    this.scene.add(this.flash);
  }

  /** Where our bullets start: the gun's BIND_BULLET in the world (ev.io's getWeaponWorldPos), after frame(). */
  muzzle(out: THREE.Vector3): THREE.Vector3 | null {
    if (!this.group.visible || !this.bullet) return null;
    this.group.updateMatrixWorld(true);
    return this.bullet.getWorldPosition(out);
  }

  /** ev.io's muzzleflash.png (loaded from ev.io at runtime). */
  setFlashTexture(t: THREE.Texture) { (this.flash.material as THREE.SpriteMaterial).map = t; this.flash.material.needsUpdate = true; }

  /** The map's lights, copied without shadows (ev.io's gun lights); inShade: the sun's share in shade. */
  setLights(lights: THREE.Light[], inShade: number) {
    for (const l of this.lights) this.scene.remove(l);
    this.lights = [];
    this.sun = null;
    this.shade = inShade;
    this.sunLit = 1;
    for (const l of lights) {
      let c: THREE.Light;
      if (l instanceof THREE.DirectionalLight) {
        // only the direction matters at the eye
        const d = new THREE.DirectionalLight(l.color, l.intensity);
        d.position.copy(l.position).sub(l.target.position);
        if (l.castShadow && !this.sun) { this.sun = d; this.sunIntensity = l.intensity; this.sunDir.copy(d.position).normalize(); }
        c = d;
      } else c = l.clone();
      c.castShadow = false;
      this.scene.add(c);
      this.lights.push(c);
    }
  }

  setArms(left: THREE.Object3D, right: THREE.Object3D) {
    this.leftArm = left; this.rightArm = right;
    const seen = new Set<unknown>();
    this.armColors = []; this.armShade = 1;
    for (const arm of [left, right]) arm.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      for (const m of (Array.isArray(o.material) ? o.material : [o.material]) as any[]) if (m.color && !seen.has(m)) { seen.add(m); this.armColors.push({ m, own: m.color.clone() }); }
    });
    if (this.model) this.attachArms();
  }

  /** The weapon to hold (a copy of its model); key: the model with its colour shader. */
  setWeapon(key: string, template: THREE.Object3D, firstPersonOffset: { x: number; y: number; z: number } | undefined, data: FirstPersonData | undefined) {
    if (key === this.modelKey) return;
    this.modelKey = key;
    if (this.model) this.group2.remove(this.model);
    const m = template.clone();
    const s = data?.fpModelScale ?? 1;
    m.scale.set(-s, s, s);
    // ev.io's _refreshLeftHand: a single-handed weapon's copy, unmirrored, before the arms go on
    if (this.modelLeft) { this.group2Left.remove(this.modelLeft); this.modelLeft = null; }
    if (data?.singleHand) { this.modelLeft = template.clone(); this.modelLeft.scale.set(s, s, s); this.group2Left.add(this.modelLeft); }
    this.model = m;
    this.data = data;
    this.receives = true;
    template.traverse((o) => { if (o.userData.receives === false) this.receives = false; });
    this.group2.add(m);
    this.base.set(...WEAPON_POV_BASE);
    if (firstPersonOffset) this.base.add(firstPersonOffset as THREE.Vector3);
    this.bullet = m.getObjectByName("BIND_BULLET") ?? null;
    for (const s of this.shells) s.mesh.visible = false;
    const r = m.getObjectByName("BIND_RETICLE");
    if (r) { this.reticle.copy(r.position).negate(); this.reticle.x *= -1; } else this.reticle.set(0, 0, 0);
    this.attachArms();
  }

  private attachArms() {
    for (const [arm, bind] of [[this.leftArm, "BIND_LEFTHAND"], [this.rightArm, "BIND_RIGHTHAND"]] as const) {
      if (!arm || !this.model) continue;
      const node = this.model.getObjectByName(bind);
      if (!node) { arm.removeFromParent(); continue; }
      node.add(arm);
      arm.position.set(0, 0, 0); arm.quaternion.set(0, 0, 0, 1); arm.scale.set(1, 1, 1);
    }
  }

  hide() { this.group.visible = false; this.groupLeft.visible = false; }

  /**
   * A new takeover: its ticks restart from ev.io's count, often lower than the last takeover's (after
   * ev.io's menu: a death, a new map). The motion state kept in ticks starts over, as in a new game;
   * with the old ticks the shot's kick (and a melee swing) computed from a "shot" far in the future
   * threw the gun off screen (M4 4.4: gun and hands gone after a respawn or F8 off and on).
   */
  restart() {
    this.lastFrameTick = NaN;
    this.strafeRotation = this.walkRotation = 0;
    this.posX = this.posZ = this.rotX = this.rotY = this.rotZ = 0;
    this.posXLeft = this.posZLeft = this.rotXLeft = this.rotYLeft = this.rotZLeft = 0;
    this.zoomShiftX = this.zoomShiftY = this.zoomShiftZ = 0;
    this.lookX = this.lookY = 0;
    this.lastTickStartedMoving = -1;
    this.yHistory.length = this.lookXHistory.length = this.lookYHistory.length = 0;
    this.lastSprintState = false; this.lastTickSprintSwitch = -9999;
    this.lastShootingTick = -9999; this.flashUntil = -9999;
    this.flash.visible = false;
    for (const s of this.shells) s.mesh.visible = false;
    this.sunTick = -1;
  }

  /**
   * Shade at the eye: once a tick, whether the sun is hidden within 60 m (the gun's lights then dim
   * as the world does in shadow), eased over about 4 ticks.
   */
  private shadeAt(f: FpFrame, eye: THREE.Vector3, v: number, sees: ((a: THREE.Vector3, b: THREE.Vector3) => boolean) | null) {
    if (!this.sun) return;
    if (sees && f.tick !== this.sunTick) {
      this.sunTick = f.tick;
      this.sunTarget = !this.shadows || sees(eye, this.sunEnd.copy(this.sunDir).multiplyScalar(60).add(eye)) ? 1 : 0;
    }
    this.sunLit = push(this.sunLit, this.sunTarget, 0.25 * Math.max(v, 0));
    const lit = this.shade + (1 - this.shade) * this.sunLit, arms = this.receives ? 1 : lit;
    this.sun.intensity = this.sunIntensity * (this.receives ? lit : 1);
    if (arms !== this.armShade) { this.armShade = arms; for (const a of this.armColors) a.m.color.copy(a.own).multiplyScalar(arms); }
  }
  private sunTarget = 1;
  /** The map's shadows are drawn; off, nothing shades the gun either (ev.io: a map that casts none). */
  shadows = true;
  private readonly sunEnd = new THREE.Vector3();

  /** Places the gun for this frame (after the eye); false when there is none to draw. */
  frame(f: FpFrame, eye: THREE.Camera, zoom: number, o: GunOptions, frameMs: number): boolean {
    const { hideWhenAiming, sees } = o;
    const { cur, prev, timeScale: ts } = f;
    const d = this.data;
    if (!this.model || cur.health <= 0) { this.group.visible = false; this.groupLeft.visible = false; return false; }
    this.group.visible = true;
    this.groupLeft.visible = !!this.modelLeft;
    const tickExact = f.tick + f.lerp;
    if (Number.isNaN(this.lastFrameTick)) this.lastFrameTick = tickExact; // the first frame after restart()
    const v = tickExact - this.lastFrameTick;
    this.lastFrameTick = tickExact;
    this.group.position.copy(eye.position);
    this.group.quaternion.copy(eye.quaternion);
    this.groupLeft.position.copy(eye.position);
    this.groupLeft.quaternion.copy(eye.quaternion);
    this.shadeAt(f, eye.position, v, sees);

    // tilt from the held keys (0 forward, 1 back, 2 left, 3 right)
    const h = f.held, fwdBack = h.has(1) || h.has(0), sideways = h.has(2) || h.has(3);
    let strafe = 0, strafeStep = 0.0336;
    if (h.has(2) && cur.grounded) strafe += fwdBack ? 0.08 : 0.16;
    if (h.has(3) && cur.grounded) strafe += fwdBack ? -0.08 : -0.16;
    if (cur.zooming) { strafe *= 0.08; strafeStep *= 0.13; }
    this.strafeRotation = push(this.strafeRotation, strafe, strafeStep * ts * v);
    let walk = 0;
    if (h.has(0) && cur.grounded) walk += sideways ? -0.03 : -0.06;
    if (h.has(1) && cur.grounded) walk += sideways ? 0.03 : 0.06;
    this.walkRotation = push(this.walkRotation, walk, 0.0096 * ts * v);

    // bob
    const dx = cur.position[0] - prev.position[0], dy = cur.position[1] - prev.position[1], dz = cur.position[2] - prev.position[2];
    const moving = Math.hypot(dx, dy, dz) > 1e-5;
    if (moving) {
      if (this.lastTickStartedMoving < 0) this.lastTickStartedMoving = f.tick;
      if (cur.grounded && cur.sprinting) this.lastTickStartedMoving -= 0.4 * v;
    } else this.lastTickStartedMoving = -1;
    let step = 0.0048 * ts * v;
    let A = tickExact - this.lastTickStartedMoving, k = A - 4;
    if (cur.zooming || cur.crouching) { A = 0.6 * tickExact - this.lastTickStartedMoving; k = A - 4; }
    A *= ts; k *= ts;
    let px = 0, pz = 0, rx = 0, ry = 0, lpx = 0, lpz = 0, lrx = 0, lry = 0;
    const P = Math.PI;
    if (cur.grounded && moving) {
      px = 0.02 * Math.sin(0.5 * A); pz = 0.01 * Math.cos(0.5 * A); rx = 0.03 * Math.cos(k); ry = 0.011 * Math.cos(0.5 * k);
      lpx = 0.02 * Math.sin(0.5 * A + P); lpz = 0.01 * Math.cos(0.5 * A + P); lrx = 0.03 * Math.cos(k + P); lry = 0.011 * Math.cos(0.5 * k + P);
      if (cur.sprinting && cur.ticksSinceLastShot > 2) {
        const mx = d?.sprintMoveModPosX ?? 4, mz = d?.sprintMoveModPosZ ?? 1, rX = d?.sprintMoveModRotX ?? 3, rY = d?.sprintMoveModRotY ?? 3;
        px *= mx; pz *= mz; rx *= rX; ry *= rY; lpx *= mx; lpz *= mz; lrx *= rX; lry *= rY;
      }
      step = 0.144 * ts * v;
    } else {
      px = 0.01 * Math.sin(0.076 * A); rx = 0.02 * Math.cos(0.145 * k);
      lpx = 0.01 * Math.sin(0.076 * A + P); lrx = 0.02 * Math.cos(0.145 * k + P);
    }
    this.posX = push(this.posX, px, step); this.posZ = push(this.posZ, pz, step);
    this.rotX = push(this.rotX, rx, step); this.rotY = push(this.rotY, ry, step); this.rotZ = push(this.rotZ, 0, step);
    this.posXLeft = push(this.posXLeft, lpx, step); this.posZLeft = push(this.posZLeft, lpz, step);
    this.rotXLeft = push(this.rotXLeft, lrx, step); this.rotYLeft = push(this.rotYLeft, lry, step); this.rotZLeft = push(this.rotZLeft, 0, step);

    // lag behind turning: the last 17 ticks' turn, weighted
    const clamp = (x: number) => Math.max(Math.min(x, 0.15), -0.15);
    this.lookXHistory.push(clamp(0.5 * (cur.pitch - prev.pitch)));
    this.lookYHistory.push(clamp(0.5 * (cur.yaw - prev.yaw)));
    if (this.lookXHistory.length > LOOK_WEIGHTS.length) this.lookXHistory.splice(0, this.lookXHistory.length - LOOK_WEIGHTS.length);
    if (this.lookYHistory.length > LOOK_WEIGHTS.length) this.lookYHistory.splice(0, this.lookYHistory.length - LOOK_WEIGHTS.length);
    let lx = 0, ly = 0;
    for (let i = 0; i < this.lookXHistory.length; i++) { lx += this.lookXHistory[i] * LOOK_WEIGHTS[i]; ly += this.lookYHistory[i] * LOOK_WEIGHTS[i]; }
    lx /= 0.4 * LOOK_WEIGHTS.length; ly /= 0.4 * LOOK_WEIGHTS.length;
    this.lookX = push(this.lookX, lx, 0.0384 * v * ts);
    this.lookY = push(this.lookY, ly, 0.0384 * v * ts);

    // aiming brings the reticle to the eye
    const zs = ts * ZOOM_DURATION * v, b = this.base;
    if (cur.zooming) {
      this.zoomShiftX = push(this.zoomShiftX, -b.x + this.reticle.x, zs * Math.abs(b.x));
      this.zoomShiftY = push(this.zoomShiftY, -b.y + this.reticle.y, zs * Math.abs(b.y));
      this.zoomShiftZ = push(this.zoomShiftZ, -b.z + this.reticle.z, zs * Math.abs(b.z));
      this.posX *= 0.04; this.posZ *= 0.08; this.rotX *= 0.05; this.rotY *= 0.1; this.rotZ *= 0.04;
      this.lookX *= 0.6; this.lookY *= 0.6; this.strafeRotation *= 0.8; this.walkRotation *= 0.4;
    } else {
      this.zoomShiftX = push(this.zoomShiftX, 0, zs * Math.abs(b.x));
      this.zoomShiftY = push(this.zoomShiftY, 0, zs * Math.abs(b.y));
      this.zoomShiftZ = push(this.zoomShiftZ, 0, zs * Math.abs(b.z));
    }

    // lag behind vertical movement: the eye's height over the last 12 frames
    this.yHistory.push(eye.position.y);
    while (this.yHistory.length > 12) this.yHistory.shift();
    const meanY = this.yHistory.reduce((a, y) => a + y, 0) / this.yHistory.length;
    let lagY = 0.1 * Math.min(meanY - eye.position.y, 1);
    if (cur.zooming) lagY = Math.max(-0.01, Math.min(0.01, lagY));

    const g = this.group2;
    g.position.set(b.x + this.zoomShiftX + this.posX - 0.3 * this.lookY, b.y + this.zoomShiftY, b.z + this.zoomShiftZ + this.posZ - 0.3 * this.lookX);
    g.rotation.set(this.rotX + this.lookX + this.walkRotation, this.rotY + this.lookY, this.rotZ + this.strafeRotation);
    const gl = this.group2Left;
    gl.position.set(b.x + this.zoomShiftX + this.posXLeft - 0.3 * this.lookY - 0.4, b.y + this.zoomShiftY - 0.1, b.z + this.zoomShiftZ + this.posZLeft - 0.3 * this.lookX);
    gl.rotation.set(this.rotXLeft + this.lookX + this.walkRotation, this.rotYLeft + this.lookY, this.rotZLeft + this.strafeRotation);
    if (o.shot) this.onFire(tickExact, ts, cur.zooming, o);
    this.kick(tickExact, ts, cur.zooming, o.melee);
    // the weapon's own offsets, from hip to aimed
    const hip = 1 - zoom;
    g.position.x += (d?.positionX ?? 0) * hip + (d?.zoomPositionX ?? 0) * zoom;
    g.position.y += (d?.positionY ?? 0) * hip + (d?.zoomPositionY ?? 0) * zoom;
    g.position.z += (d?.positionZ ?? 0) * hip + (d?.zoomPositionZ ?? 0) * zoom;
    g.position.y += lagY; gl.position.y += lagY;
    // switching: the gun drops out, then the new one comes up (ev.io's _applyWeaponSwitchOffset)
    if (cur.switchCountdown > 0) {
      const end = f.tick + cur.switchCountdown, dur = cur.switchDuration;
      const i = cur.switchCountdown > 0.5 * dur ? 0.2 * (tickExact - (end - dur)) * ts : 0.2 * (end - tickExact) * ts, i4 = i ** 4;
      g.position.y -= i4; g.rotation.x += 0.5 * i4; g.rotation.y += 1.3 * i4;
      gl.position.y -= i4; gl.rotation.x += 0.5 * i4; gl.rotation.y += 1.3 * i4;
    }
    // reloading: down and back up (ev.io's _applyReloadOffset)
    if (cur.reloadCountdown > 0) {
      const end = f.tick + cur.reloadCountdown;
      g.position.y += Math.max(end - cur.lastReloadDuration - tickExact, tickExact - end) * ts * 0.16;
    }

    // a scope hides the gun once half aimed
    let scoped = 0;
    if (d?.zoomImg) {
      const t = Math.max(Math.min(0.3 * (f.lerp + cur.ticksSinceSwitchedZoom) * ts, 1), 0);
      scoped = cur.zooming ? t : 1 - t;
    }
    this.model.visible = scoped < 0.5 && !(cur.zooming && hideWhenAiming);

    // sprint pose
    const sprint = cur.sprinting && cur.ticksSinceLastShot > 7 / ts && cur.grounded && !d?.singleHand;
    if (sprint !== this.lastSprintState) { this.lastSprintState = sprint; this.lastTickSprintSwitch = tickExact; }
    const l = Math.min((tickExact - this.lastTickSprintSwitch) * (cur.ticksSinceLastShot < 3 ? 2 : 0.33) * ts, 1);
    let u = 0.5 * Math.sin(l * Math.PI - 0.5 * Math.PI) + 0.5;
    if (!sprint) u = 1 - u;
    if (cur.ticksSinceLastShot < 3) u = 0;
    g.rotation.x += (d?.sprintRotX ?? SPRINT_ROT[0]) * u;
    g.rotation.y += (d?.sprintRotY ?? SPRINT_ROT[1]) * u;
    g.rotation.z += (d?.sprintRotZ ?? SPRINT_ROT[2]) * u;
    g.position.x += (d?.sprintPosX ?? SPRINT_POS[0]) * u;
    g.position.y += (d?.sprintPosY ?? SPRINT_POS[1]) * u;
    g.position.z += (d?.sprintPosZ ?? SPRINT_POS[2]) * u;
    // a pump weapon's left arm after a shot (ev.io's _updateReloadAnimation)
    if (this.leftArm?.parent) {
      const n = Math.max(Math.min(0.27 * (ts * (tickExact - this.lastShootingTick) - 12), 1), -1);
      this.leftArm.position.z = d?.playReloadAnimation && cur.clip > 0 ? 0.24 * Math.cos((Math.PI * n) / 2) ** 2.5 : 0;
    }
    this.moveShells(tickExact, ts, frameMs, o.shells);
    // the flash follows the muzzle while it shows (ev.io: 0.3 m in front of BIND_BULLET)
    this.flash.visible = this.flash.visible && this.flashUntil >= tickExact;
    if (this.flash.visible || this.smoke.pending) {
      this.group.updateMatrixWorld(true);
      const fwd = this.group.getWorldDirection(this.smoke.forward).multiplyScalar(-1);
      const at = (this.bullet ?? this.group2).getWorldPosition(this.smoke.at).add(fwd.clone().setLength(0.3));
      this.flash.position.copy(at);
    }
    return true;
  }

  /** ev.io's _onFire: recoil starts, the flash and a shell; smoke for the caller. */
  private onFire(tickExact: number, ts: number, zooming: boolean, o: GunOptions) {
    const d = this.data;
    if (d?.spawnShells && o.shells) this.spawnShell(tickExact);
    this.lastShootingTick = tickExact;
    this.rndX = rnd(-0.1, 0.1); this.rndY = rnd(-0.1, 0.1);
    this.flashUntil = tickExact + 0.7 / ts;
    if (o.melee) return;
    if (o.muzzleFlash && !d?.disableMuzzleFlash) {
      const m = this.flash.material as THREE.SpriteMaterial;
      m.rotation = rnd(0, 2 * Math.PI);
      m.opacity = rnd(0.8, 1);
      const r = zooming ? 0.5 : 0.7;
      this.flash.scale.setScalar(rnd(0.7 * r, 0.9 * r) * (d?.muzzleFlashScale ?? 1));
      this.flash.visible = true;
    }
    this.smoke.pending = true;
  }

  /** ev.io's _setWeaponPos: the kick after a shot (16 ticks; a melee weapon's swing), or a small bounce. */
  private kick(tickExact: number, ts: number, zooming: boolean, melee: boolean) {
    const d = this.data, g = this.group2, b = this.base;
    const since = tickExact - this.lastShootingTick;
    if (this.flashUntil + 16 / ts > tickExact && typeof d?.recoil === "number") {
      const r = (ts * since) / 7;
      const o = 0.5 * Math.cos(-(Math.max(Math.min((ts * since) / 16, 1), 0.6) + 0.5) * Math.PI * 2) + 0.5;
      const i = r < 0.3 ? 1 - (r / 0.3 - 1) ** 4 : 0.5 * Math.cos(Math.min(0.7 * (r - 0.3) * Math.PI, Math.PI)) + 0.5;
      const s = i * d.recoil;
      let l = 0.2, u = 0.2, c = 0.5, dz = 0.5, h = 0;
      if (melee) {
        if (d.singleHand) {
          const p = Math.min(Math.max(0.5 * r, 0), 1);
          h = -(8 - (1.8 * p - 1.28) ** 9) / ((1.8 * p - 1.88) ** 2 + 3) + 2.65;
          // the left copy swings too (ev.io: before u and c take the right hand's values)
          const gl = this.group2Left, ul = 0.4 * (1 - p) - 0.5 * h;
          gl.position.z += 0.3 * Math.max(h, 0);
          gl.position.y += ul * s * o + this.zoomShiftY * (1 - o);
          gl.rotation.x += (0.12 * this.rndX + s * h) * o * (1 - p);
          u = ul + (1.5 * (1 - p) - 1.15 * h);
          c = -h;
        } else { l = 0.3; u = -2.5; c = -2.2; dz = -0.5; }
      }
      g.position.x = b.x + this.posX + this.zoomShiftX - 0.3 * this.lookY + (zooming ? s * l : 0) * o;
      g.position.y = b.y + u * s * o + this.zoomShiftY * (1 - o);
      g.position.z = b.z + (this.posZ + dz * i) * o + (this.zoomShiftZ + this.posZ - 0.3 * this.lookX) * (1 - o);
      g.rotation.x = this.rotX + this.lookX + this.walkRotation + (0.12 * this.rndX + s * c) * o;
      g.rotation.y = this.rotY + this.lookY + 0.12 * this.rndY * o;
      if (melee && d.singleHand) { g.position.z -= 0.5 * h; g.position.x += 0.3 * h; }
    } else if (this.flashUntil + 10 / ts > tickExact) {
      const t = since * ts;
      const m = t < 1.3 ? 1.1 * (-1 / (Math.min(1.2 * t, 6) + 0.7) + 1.4) : 0.5 * Math.sin(0.7 * Math.min(1.2 * t, 6) + 0.4) + 0.5;
      g.position.y += 0.02 * m;
    }
  }

  private spawnShell(tickExact: number) {
    let s = this.shells.find((x) => !x.mesh.visible);
    if (!s) {
      s = { mesh: new THREE.Mesh(SHELL_GEOMETRY, SHELL_MATERIAL), until: 0, born: 0, vec: new THREE.Vector3(), spin: new THREE.Vector3() };
      this.group2.add(s.mesh);
      this.shells.push(s);
    }
    s.mesh.visible = true;
    s.mesh.position.set(0, 0, -0.25);
    s.until = tickExact + 10;
    s.born = tickExact;
    s.vec.set(1 + rnd(-0.1, 0.1), 0.55 + rnd(-0.1, 0.1), rnd(-0.1, 0.1)).setLength(0.03);
    s.spin.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).setLength(0.1);
  }

  /** ev.io's _updateShells, its per-frame step taken at 60 fps. */
  private moveShells(tickExact: number, ts: number, frameMs: number, on: boolean) {
    const frames = Math.min(frameMs, 100) / (1000 / 60);
    for (const s of this.shells) {
      if (!s.mesh.visible) continue;
      if (!on || s.until < tickExact) { s.mesh.visible = false; continue; }
      const n = (tickExact - s.born) * ts * frames;
      s.mesh.position.addScaledVector(s.vec, n);
      s.vec.y -= 35e-5 * n;
      s.mesh.rotation.x += s.spin.x * n; s.mesh.rotation.y += s.spin.y * n; s.mesh.rotation.z += s.spin.z * n;
    }
  }

  /** Draws the gun over the world (depth cleared), with the eye's pose. */
  render(renderer: THREE.WebGPURenderer, eye: THREE.PerspectiveCamera) {
    if (!this.group.visible) return;
    const c = this.camera;
    c.position.copy(eye.position);
    c.quaternion.copy(eye.quaternion);
    if (c.aspect !== eye.aspect || c.far !== eye.far) { c.aspect = eye.aspect; c.far = eye.far; c.updateProjectionMatrix(); }
    // (cleared by the gun's own pass: renderer.clearDepth() is a pass of its own)
    const auto = renderer.autoClear, color = renderer.autoClearColor;
    renderer.autoClear = true; renderer.autoClearColor = false;
    renderer.render(this.scene, c);
    renderer.autoClear = auto; renderer.autoClearColor = color;
  }
}

// Characters: .evskin + .evanim -> a skinned model and its animation clips (ev.io: SkinnedModel,
// SkinnedModelAnimation.buildAnimationClips), and the per-frame animation weights of ev.io's
// PlayerAnimationController for walking, looking, crouching and jumping.
// Weapons in hand: held-weapon.ts. Jump smoke and jets: player-effects.ts. Not yet: ragdolls (dead players are hidden), sword, slide, dance and glide poses,
// foot trails, shields and muzzle flashes.
import * as THREE from "three/webgpu";
import { clone as cloneSkinned } from "three/addons/utils/SkeletonUtils.js";
import { attribute } from "three/tsl";
import type { AnimationFile, Material, SkinnedModel } from "../../assets/src/evformat.ts";
import { buildMaterial, buildMaterialEx, type Shading } from "./materials.ts";
import { applyColorShader, skinMeshOrder, type ColorShader } from "../../world/src/color-shaders.ts";
import { decodeTextures } from "./textures.ts";
import { flatten, PoseMixer, type FlatClips } from "./poses.ts";

/** feet: the bone names of the two feet (ev.io: the last bone of each ragdoll limb named "foot"). */
/** ragdoll: the animation file's ragdoll root bone and limbs (bone names, shoulder or hip first). */
export interface CharacterTemplate { object: THREE.Object3D; clips: FlatClips; feet: [string, string] | null; ragdoll: { root: string; limbs: string[][] } | null }

const PROPS = ["position[x]", "position[y]", "position[z]", "quaternion[x]", "quaternion[y]", "quaternion[z]", "quaternion[w]", "scale[x]", "scale[y]", "scale[z]"];

/**
 * The animation clips. ev.io's tracks each move one number (a quaternion component, ...). Repeated keys
 * are removed (optimize(): only keys equal to both neighbours go, exact for linear interpolation; 7 %
 * fewer keys, 20 % less mixer time). Dropping the tracks that only hold the rest pose would halve the
 * mixer time, but it is not exact: when the blend weights add up past 1 three averages the tracks, and
 * the rest pose is part of that average (work/bench-clips.ts: pose error up to 0.37).
 */
export function buildClips(anim: AnimationFile): THREE.AnimationClip[] {
  return anim.animations.map((a) => {
    let duration = -Infinity;
    const tracks = a.tracks.map((t) => {
      const path = anim.targetTransformPaths[t.targetTransformIndex];
      const times = t.keys.map((k) => k.time);
      duration = Math.max(duration, times[times.length - 1]);
      return new THREE.NumberKeyframeTrack(path.slice(path.lastIndexOf("/") + 1) + "." + PROPS[t.kind], times, t.keys.map((k) => k.value));
    });
    return new THREE.AnimationClip(a.name, duration, tracks).optimize();
  });
}

/** One skinned mesh, one material: colour and emission per vertex (see buildCharacterTemplate). */
function vertexColouredMesh(mesh: SkinnedModel["meshes"][number], plain: (i: number) => Material | null, groups: THREE.Object3D[], shading?: Shading): THREE.SkinnedMesh {
  const n = mesh.vertexBuffer.length / 3;
  const pos: number[] = Array.from(mesh.vertexBuffer), nor: number[] = Array.from(mesh.normalBuffer);
  const si: number[] = [], sw: number[] = [];
  mesh.boneWeights.forEach((w) => { si.push(w.boneIndex0, w.boneIndex1, w.boneIndex2, w.boneIndex3); sw.push(w.weight0, w.weight1, w.weight2, w.weight3); });
  const owner = new Int32Array(n).fill(-1), col = new Array(n * 3).fill(0), emi = new Array(n * 3).fill(0);
  const index: number[] = [];
  const copies = new Map<string, number>();
  const paint = (v: number, m: Material) => {
    const c = m.color ?? { r: 1, g: 1, b: 1 }, e = m.features & 4 ? m.emissionColor! : { r: 0, g: 0, b: 0 }, k = m.features & 16 ? m.emissionIntensity! : 1;
    col[3 * v] = c.r; col[3 * v + 1] = c.g; col[3 * v + 2] = c.b;
    emi[3 * v] = e.r * k; emi[3 * v + 1] = e.g * k; emi[3 * v + 2] = e.b * k;
  };
  for (const sub of mesh.submeshes) {
    const m = plain(sub.materialIndex)!;
    for (const v of sub.indexBuffer) {
      if (owner[v] === -1 || owner[v] === sub.materialIndex) {
        if (owner[v] === -1) { owner[v] = sub.materialIndex; paint(v, m); }
        index.push(v);
        continue;
      }
      // a vertex two materials share: a copy for this one
      const key = v + ":" + sub.materialIndex;
      let c = copies.get(key);
      if (c === undefined) {
        c = pos.length / 3;
        pos.push(pos[3 * v], pos[3 * v + 1], pos[3 * v + 2]); nor.push(nor[3 * v], nor[3 * v + 1], nor[3 * v + 2]);
        si.push(si[4 * v], si[4 * v + 1], si[4 * v + 2], si[4 * v + 3]); sw.push(sw[4 * v], sw[4 * v + 1], sw[4 * v + 2], sw[4 * v + 3]);
        col.push(0, 0, 0); emi.push(0, 0, 0);
        paint(c, m);
        copies.set(key, c);
      }
      index.push(c);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(si, 4));
  g.setAttribute("skinWeight", new THREE.Float32BufferAttribute(sw, 4));
  g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute("evEmissive", new THREE.Float32BufferAttribute(emi, 3));
  g.setIndex(index);
  const mat = buildMaterial({ features: 1, color: { r: 1, g: 1, b: 1 }, colorAlpha: 1 }, [], null, shading, true) as THREE.MeshToonNodeMaterial;
  mat.vertexColors = true;
  // NodeMaterial reads emissiveNode on any node material; three's types declare it on the standard one only
  (mat as THREE.MeshToonNodeMaterial & { emissiveNode: unknown }).emissiveNode = attribute("evEmissive", "vec3");
  const sm = new THREE.SkinnedMesh(g, mat);
  sm.castShadow = false;
  sm.receiveShadow = true;
  const bones = Array.from(mesh.bones, (b) => groups[b] as THREE.Bone);
  sm.bind(new THREE.Skeleton(bones, mesh.bindposes.map((e) => new THREE.Matrix4().fromArray(e))), new THREE.Matrix4());
  return sm;
}

/** shading: the map's shadow context (characters get the shadow strength, not the facing cut). */
export async function buildCharacterTemplate(skin: SkinnedModel, anim: AnimationFile, shading?: Shading, shader?: ColorShader): Promise<CharacterTemplate> {
  if (shader) {
    // ev.io's colour shader, applied to the material data (see world/color-shaders.ts)
    const order = skinMeshOrder((skin.materialsEx ?? skin.materials!).length, skin.meshes.length);
    skin = skin.materialsEx ? { ...skin, materialsEx: applyColorShader(skin.materialsEx, order, shader) } : { ...skin, materials: applyColorShader(skin.materials!, order, shader) };
  }
  const textures = await decodeTextures(skin.textures);
  const groups = skin.transforms.map((t) => { const g = new THREE.Bone(); g.name = t.name; return g; });
  const roots: THREE.Object3D[] = [];
  skin.transforms.forEach((t, i) => (t.parentIndex >= 0 ? groups[t.parentIndex].add(groups[i]) : roots.push(groups[i])));
  let root: THREE.Object3D;
  if (roots.length === 1) root = roots[0];
  else { root = new THREE.Group(); root.name = "SkinnedModel"; for (const r of roots) root.add(r); }
  skin.transforms.forEach((t, i) => {
    groups[i].position.set(t.position.x, t.position.y, t.position.z);
    groups[i].quaternion.set(t.rotation.x, t.rotation.y, t.rotation.z, t.rotation.w);
    groups[i].scale.set(t.scale.x, t.scale.y, t.scale.z);
  });
  const charShading = shading ? { ...shading, facingCut: false, roughness: false } : undefined;
  const opaque = (i: number) => {
    const m = skin.materialsEx ? (skin.materialsEx[i]?.shader === 0 ? skin.materialsEx[i].material as any : null) : skin.materials![i];
    return !m || (m.colorAlpha ?? 1) >= 0.99;
  };
  const cache = new Map<string, THREE.Material>();
  const material = (i: number, receive: boolean) => {
    const key = i + ":" + receive;
    let m = cache.get(key);
    if (!m) {
      m = skin.materialsEx ? buildMaterialEx(skin.materialsEx[i], textures, null, charShading, receive) : buildMaterial(skin.materials![i], textures, null, charShading, receive);
      cache.set(key, m);
    }
    return m;
  };
  // perf: a mesh whose materials are plain colours (no textures, opaque) is drawn with one material, the
  // colours and emission per vertex (one draw instead of one per material). The toon shading uses only
  // colour and emission, and a triangle's corners all come from one submesh, so the result is the same.
  const plain = (i: number): Material | null => {
    const m = skin.materialsEx ? (skin.materialsEx[i]?.shader === 0 ? skin.materialsEx[i].material as Material : null) : skin.materials![i];
    if (!m || (m.colorAlpha ?? 1) < 0.99 || m.features & (2 | 8)) return null;
    if (m.features & 128 && (m.features2 ?? 0) & (4 | 16)) return null;
    return m;
  };
  const meshes = skin.meshes.map((mesh) => {
    if (mesh.submeshes.every((sub) => plain(sub.materialIndex))) return vertexColouredMesh(mesh, plain, groups, charShading);
    const g = new THREE.BufferGeometry();
    g.setAttribute("normal", new THREE.BufferAttribute(mesh.normalBuffer, 3));
    g.setAttribute("position", new THREE.BufferAttribute(mesh.vertexBuffer, 3));
    const n = mesh.boneWeights.length, si = new Uint16Array(4 * n), sw = new Float32Array(4 * n);
    mesh.boneWeights.forEach((w, i) => {
      si.set([w.boneIndex0, w.boneIndex1, w.boneIndex2, w.boneIndex3], 4 * i);
      sw.set([w.weight0, w.weight1, w.weight2, w.weight3], 4 * i);
    });
    g.setAttribute("skinIndex", new THREE.BufferAttribute(si, 4));
    g.setAttribute("skinWeight", new THREE.BufferAttribute(sw, 4));
    // submeshes grouped by material, in first-seen order (as ev.io)
    const byMat = new Map<number, number[]>();
    for (const s of mesh.submeshes) { let l = byMat.get(s.materialIndex); if (!l) byMat.set(s.materialIndex, (l = [])); for (const x of s.indexBuffer) l.push(x); }
    const index: number[] = [];
    for (const [mi, l] of byMat) { g.addGroup(index.length, l.length, mi); for (const x of l) index.push(x); }
    g.setIndex(index);
    // groups use the material index directly, so the array is indexed by material index
    const receive = [...byMat.keys()].every(opaque);
    const mats = (skin.materialsEx ?? skin.materials!).map((_, i) => material(i, receive));
    const sm = new THREE.SkinnedMesh(g, mats);
    sm.castShadow = false;
    sm.receiveShadow = receive;
    const bones = Array.from(mesh.bones, (b) => groups[b] as THREE.Bone);
    const inverses = mesh.bindposes.map((e) => new THREE.Matrix4().fromArray(e));
    sm.bind(new THREE.Skeleton(bones, inverses), new THREE.Matrix4()); // ev.io assigns the skeleton: bind matrix = identity
    return sm;
  });
  skin.transforms.forEach((t, i) => { if (t.meshIndex >= 0) groups[i].add(meshes[t.meshIndex]); });
  root.scale.x = -1;

  const clips = flatten(buildClips(anim));
  const feet = (anim.ragdollLimbs ?? []).map((l) => l[l.length - 1]).filter((n) => n?.toLowerCase().includes("foot"));
  const ragdoll = anim.ragdollRootName && anim.ragdollLimbs?.length === 4 ? { root: anim.ragdollRootName, limbs: anim.ragdollLimbs } : null;
  return { object: root, clips, feet: feet.length >= 2 ? [feet[0], feet[1]] : null, ragdoll };
}

const STAND = {
  LOOK_UP: "LookUp", LOOK_DOWN: "LookDown", RUN_FORWARD: "Legs running forward", RUN_FORWARD_NO_WEAPON: "running forward no weapon",
  RUN_BACKWARD: "Legs running backwards", RUN_BACKWARD_NO_WEAPON: "running backwards no weapon", STRAFE_LEFT: "Legs strafing 90 degrees left",
  STRAFE_LEFT_NO_WEAPON: "strafing left no weapon", STRAFE_RIGHT: "Legs strafing 90 degrees right", STRAFE_RIGHT_NO_WEAPON: "strafing right no weapon",
  IDLE: "still", SWORD_SLASH: "sword slash", GLIDE: "Fly", JUMP_START: "start jump with weapon", JUMP: "jump mid air with weapon",
  JUMP_LAND: "Jump landing with weapon", JUMP_START_NO_WEAPON: "start jump no weapon", JUMP_NO_WEAPON: "Jump mid air no weapon",
  JUMP_LAND_NO_WEAPON: "jump landing no weapon", JUMP_LOOK_UP: "jump lookup", JUMP_LOOK_DOWN: "jump lookdown",
  JUMP_START_LOOK_UP: "start jump with weapon lookup", JUMP_START_LOOK_DOWN: "start jump with weapon lookdown",
  JUMP_LAND_LOOK_UP: "jump landing with weapon lookup", JUMP_LAND_LOOK_DOWN: "jump landing with weapon lookdown", ZOMBIE_RUN: "zombie run",
  DANCE: "dance", SWORD_LOOK_UP: "sword lookup", SWORD_LOOK_DOWN: "sword lookdown", SWORD_MOVE_FORWARD: "sword moveforward",
  SWORD_MOVE_BACKWARD: "sword movebackward", SWORD_MOVE_LEFT: "sword moveleft", SWORD_MOVE_RIGHT: "sword moveright", SWORD_IDLE: "sword idle",
} as const;
const CROUCH = {
  LOOK_UP: "crouch LookUp", LOOK_DOWN: "crouch LookDown", RUN_FORWARD: "crouch running forward", RUN_BACKWARD: "crouch running backwards",
  STRAFE_LEFT: "crouch strafing 90 degrees left", STRAFE_RIGHT: "crouch strafing 90 degrees right", IDLE: "still_crouch", SWORD_SLASH: "sword slash",
  SLIDE_START: "start slide aim forward", SLIDE_START_UP: "start slide lookup", SLIDE_START_DOWN: "start slide lookdown", SLIDE_END: "end slide aim forward",
  SLIDE_END_UP: "end slide lookup", SLIDE_END_DOWN: "end slide lookdown", SLIDE: "idle slide aim forward", SLIDE_UP: "idle slide lookup",
  SLIDE_DOWN: "idle slide lookdown", SWORD_LOOK_UP: "sword crouchlookup", SWORD_LOOK_DOWN: "sword crouchlookdown",
  SWORD_MOVE_FORWARD: "sword crouchmoveforward", SWORD_MOVE_BACKWARD: "sword crouchmovebackward", SWORD_MOVE_LEFT: "sword crouchmoveleft",
  SWORD_MOVE_RIGHT: "sword crouchmoveright", SWORD_IDLE: "sword crouchidle",
} as const;
type Names = Record<string, string>;
const WALK_TIME_SCALE = 0.8;
const HALF_PI = Math.PI / 2;
/** ev.io's GameConstants: GLIDING_THRESHOLD, MAX_FALL_SPEED, SLIDE_SPEED_THRESHOLD */
const GLIDING_THRESHOLD = 1.4, MAX_FALL_SPEED = 1.6;
export const SLIDE_SPEED_THRESHOLD = 1.1;

class LowPassFilter {
  private readonly buf: Float64Array; private i = 0;
  constructor(n: number) { this.buf = new Float64Array(n); }
  push(v: number) { this.buf[this.i] = v; this.i = (this.i + 1) % this.buf.length; }
  sample() { let s = 0; for (let k = 0; k < this.buf.length; k++) s += this.buf[k]; return s / this.buf.length; }
}

/** What the controller needs from one interpolated player. */
export interface PlayerFrame {
  x: number; y: number; z: number; yaw: number; pitch: number; vx: number; vz: number; scale: number;
  crouching: boolean; grounded: boolean; sprinting: boolean; ticksSinceLastShot: number; bounceStrength: number; zombie: boolean;
  /** ev.io's poses: velocity.y; isSliding (crouched, faster than 1.1 × maxMoveSpeed); isGliding; isDancing;
   * holding a melee weapon (the sword poses) */
  vy?: number; sliding?: boolean; gliding?: boolean; dancing?: boolean; melee?: boolean;
  /** the mode's unarmed poses (ev.io's alwaysUseSprintAnim: social) */
  unarmed?: boolean; /** the room's tick length (ms) */ tickMs?: number;
}

/** An object whose world matrices (and its children's) three leaves alone while `still` says so, unless it is forced to. */
export function updatesUnless(o: THREE.Object3D, still: () => boolean): void {
  o.updateMatrixWorld = (force) => { if (force || !still()) THREE.Object3D.prototype.updateMatrixWorld.call(o, force); };
}

export class CharacterInstance {
  readonly object: THREE.Object3D;
  private readonly mixer: PoseMixer;
  private readonly actions: Record<string, THREE.AnimationAction>;
  private readonly lpfX = new LowPassFilter(30);
  private readonly lpfZ = new LowPassFilter(30);
  private lastCrouchState = false;
  private lastCrouchStateChange = -99999;
  private lastGrounded = false;
  private lastTickLanded = -99999;
  private lastTickJumped = -99999;
  /** The feet bones (jump jets), or null. */
  readonly feet: [THREE.Object3D, THREE.Object3D] | null = null;
  readonly ragdollSpec: CharacterTemplate["ragdoll"];
  /** Set by update() on the frame the player touches the ground (landing smoke). */
  landed = false;

  constructor(template: CharacterTemplate, zombie: boolean) {
    this.object = cloneSkinned(template.object);
    this.ragdollSpec = template.ragdoll;
    updatesUnless(this.object, () => this.resting);
    if (template.feet) {
      const a = this.object.getObjectByName(template.feet[0]), b = this.object.getObjectByName(template.feet[1]);
      if (a && b) this.feet = [a, b];
    }
    this.mixer = new PoseMixer(this.object, template.clips);
    this.actions = this.mixer.actions;
    this.posed = [...new Set([STAND, CROUCH].flatMap((s) => Object.values(s)))].map((n) => this.actions[n]).filter((a) => !!a);
    for (const set of [STAND, CROUCH] as Names[]) {
      for (const [k, name] of Object.entries(set)) {
        const a = this.actions[name];
        if (!a) continue;
        if (k === "IDLE" || k === "SWORD_IDLE") { if (!zombie) { a.loop = THREE.LoopPingPong; a.play(); a.setEffectiveWeight(0); } }
        else if (k === "SWORD_SLASH") { a.loop = THREE.LoopOnce; a.setEffectiveWeight(0); }
        else if (k === "ZOMBIE_RUN") { if (zombie) { a.play(); a.setEffectiveWeight(1); } else a.setEffectiveWeight(0); }
        else { a.play(); a.setEffectiveWeight(0); }
      }
    }
    for (const k of ["JUMP", "JUMP_LOOK_UP", "JUMP_LOOK_DOWN", "JUMP_NO_WEAPON"] as const) this.actions[STAND[k]]?.setEffectiveTimeScale(0.001);
  }

  private w(name: string, v: number) { this.actions[name]?.setEffectiveWeight(v); }
  private gw(name: string) { return this.actions[name]?.getEffectiveWeight() ?? 0; }
  private ts(name: string, v: number) { this.actions[name]?.setEffectiveTimeScale(v); }
  /** the actions of STAND and CROUCH (up to three times a frame for each player: a plain list, once) */
  private readonly posed: THREE.AnimationAction[];
  private nullWeights() { for (let i = 0; i < this.posed.length; i++) this.posed[i].setEffectiveWeight(0); }

  /** Not on the screen: its bones' world matrices are left as they are (getWorldPosition works them out itself). */
  resting = false;
  private pendingDt = 0;
  /**
   * f: local tick + lerp (ticks); dt: seconds since the last frame; timeScale: room time scale.
   * pose: seconds between poses (perf): 0 = every frame; Infinity = no pose (unseen). The state
   * (landing, jump, low-pass filter) is kept every frame; skipped time is caught up at the next pose.
   */
  update(p: PlayerFrame, f: number, dt: number, timeScale: number, pose = 0): void {
    const o = this.object, s = p.yaw, l = p.pitch;
    o.position.set(p.x, p.y, p.z);
    o.scale.set(-p.scale, p.scale, p.scale);
    if (this.lastCrouchState !== p.crouching) this.lastCrouchStateChange = f;
    this.lastCrouchState = p.crouching;

    this.landed = !this.lastGrounded && p.grounded;
    if (this.landed) this.lastTickLanded = f;
    if (this.lastGrounded && !p.grounded) this.lastTickJumped = f;
    this.lastGrounded = p.grounded;
    let bounce = 0;
    const z = 0.05 * (f - this.lastTickLanded) * 1.9 * timeScale;
    if (z < 0.6) bounce = z < 0.25 ? -Math.sin(2 * Math.PI * z) * p.bounceStrength * 1.33 : (0.5 * -Math.sin(3 * Math.PI * (z - 0.1)) - 0.5) * p.bounceStrength * 1.33;

    const a = Math.sin(Math.min(((f - this.lastCrouchStateChange) * timeScale) / Math.PI, HALF_PI));
    const W = Math.min((p.crouching ? a : 1 - a) + bounce, 1), H = 1 - W;
    if (W > 0) { o.position.x += Math.sin(s) * W * 0.22; o.position.z += Math.cos(s) * W * 0.22; }

    this.lpfX.push(p.vx); this.lpfZ.push(p.vz);
    const V = this.lpfX.sample(), q = this.lpfZ.sample();
    const Y = Math.atan2(p.vx, p.vz) - HALF_PI;
    let X = Math.sqrt(V * V + q * q);
    if (!p.grounded) X *= 1e-4;
    this.nullWeights();
    const sprintAnim = p.unarmed || p.sprinting && p.ticksSinceLastShot > 10;
    // ev.io: the sword poses with a melee weapon, unless running
    const sword = !sprintAnim && !!p.melee;
    if (this.lastSliding !== !!p.sliding) this.lastTickSwitchSliding = f;
    this.lastSliding = !!p.sliding;
    if (!p.zombie) {
      const up = l > 0 ? l / HALF_PI : 0, down = l < 0 ? -l / HALF_PI : 0;
      this.w(sword ? STAND.SWORD_LOOK_UP : STAND.LOOK_UP, up * H); this.w(sword ? STAND.SWORD_LOOK_DOWN : STAND.LOOK_DOWN, down * H);
      this.w(sword ? CROUCH.SWORD_LOOK_UP : CROUCH.LOOK_UP, up * W); this.w(sword ? CROUCH.SWORD_LOOK_DOWN : CROUCH.LOOK_DOWN, down * W);
      this.walk((3.5 * X * timeScale * 50) / (p.tickMs ?? 50), Y - s, l, W, H, sword, sprintAnim, p.scale);
    } else this.w(STAND.ZOMBIE_RUN, 1);

    o.rotation.y = Math.PI + s;
    const fwd = STAND.RUN_FORWARD_NO_WEAPON in this.actions ? STAND.RUN_FORWARD_NO_WEAPON : STAND.RUN_FORWARD;
    const back = STAND.RUN_BACKWARD_NO_WEAPON in this.actions ? STAND.RUN_BACKWARD_NO_WEAPON : STAND.RUN_BACKWARD;
    const Q = Math.max(0, this.gw(STAND.STRAFE_LEFT) * this.gw(fwd)) * HALF_PI;
    const ee = Math.max(0, this.gw(STAND.STRAFE_RIGHT) * this.gw(back)) * HALF_PI;
    o.rotation.y += Math.max(Q, ee);
    if (this.gw(STAND.STRAFE_LEFT) + this.gw(STAND.RUN_FORWARD) > 1) this.w(STAND.STRAFE_LEFT, 1 - this.gw(STAND.RUN_FORWARD));
    if (this.gw(STAND.STRAFE_RIGHT) + this.gw(STAND.RUN_BACKWARD) > 1) this.w(STAND.STRAFE_RIGHT, 1 - this.gw(STAND.RUN_BACKWARD));

    this.glide(p, f, timeScale);
    if (p.dancing) { this.nullWeights(); this.w(STAND.DANCE, 1); }
    this.jump(p, l, f, timeScale);
    this.slide(p, l, f, timeScale);
    this.swordSlash(p, sword, timeScale);
    this.pendingDt += dt;
    if (this.pendingDt < pose) return;
    const m0 = performance.now();
    this.mixer.update(this.pendingDt);
    this.pendingDt = 0;
    CharacterInstance.mixerMs += performance.now() - m0;
  }
  private lastSliding = false;
  private lastTickSwitchSliding = -99999;
  /** ev.io's _animateGlide: the Fly pose by how fast we fall, and a slow sway */
  private glide(p: PlayerFrame, f: number, timeScale: number) {
    const o = this.object;
    o.rotation.z = 0;
    if (!p.gliding) return;
    this.nullWeights();
    this.w(STAND.GLIDE, -((p.vy ?? 0) + GLIDING_THRESHOLD) / (MAX_FALL_SPEED - GLIDING_THRESHOLD));
    const t = f * timeScale;
    o.position.x += 0.09 * Math.sin(0.23 * t); o.position.y += 0.15 * Math.sin(0.1 * t); o.position.z += 0.12 * Math.sin(0.16 * t);
    o.rotation.y += 0.15 * Math.sin(0.19 * t); o.rotation.z += 0.12 * Math.sin(0.12 * t);
  }
  /** ev.io's _animateSlide: start (6 ticks), slide, and the end (7 ticks standing up, 3 crouched) */
  private slide(p: PlayerFrame, pitch: number, f: number, timeScale: number) {
    const n = (f - this.lastTickSwitchSliding) * timeScale, A = this.actions;
    const up = pitch > 0 ? pitch / HALF_PI : 0, down = pitch < 0 ? -pitch / HALF_PI : 0;
    const set = (a: string, b: string, c: string, time: number | null) => {
      if (time !== null) for (const k of [a, b, c]) if (A[k]) A[k].time = time;
      this.w(b, up); this.w(c, down); this.w(a, 1 - Math.max(up, down));
    };
    if (p.sliding) {
      this.w(STAND.IDLE, 0); this.w(STAND.SWORD_IDLE, 0); this.nullWeights(); this.w(STAND.RUN_FORWARD, 0);
      if (n < 6) set(CROUCH.SLIDE_START, CROUCH.SLIDE_START_UP, CROUCH.SLIDE_START_DOWN, 0.06 * n);
      else set(CROUCH.SLIDE, CROUCH.SLIDE_UP, CROUCH.SLIDE_DOWN, null);
    } else if ((n < 7 && !p.crouching || n < 3) && p.grounded) {
      this.nullWeights();
      set(CROUCH.SLIDE_END, CROUCH.SLIDE_END_UP, CROUCH.SLIDE_END_DOWN, 0.12 * n);
    }
  }
  /** ev.io's _animateSword: the slash for 10 ticks after a melee shot, restarted on the shot's tick */
  private swordSlash(p: PlayerFrame, sword: boolean, timeScale: number) {
    const a = this.actions[STAND.SWORD_SLASH];
    if (!a) return;
    if (sword && p.ticksSinceLastShot < 10 / timeScale) {
      if (!p.zombie) this.nullWeights();
      this.w(STAND.IDLE, 0); this.w(STAND.SWORD_IDLE, 0);
      if (p.ticksSinceLastShot === 0) { a.time = 0; a.play(); }
      a.setEffectiveWeight(1); a.setEffectiveTimeScale(2);
    } else { a.setEffectiveWeight(0); a.stop(); }
  }
  /** perf: time spent in the poses (poses.ts), all characters (reset by the reader) */
  static mixerMs = 0;

  private walk(speed: number, angle: number, pitch: number, W: number, H: number, sword: boolean, sprint: boolean, scale: number) {
    const c = Math.cos(angle), d = Math.sin(angle);
    if (speed > 3) speed = 3;
    if (speed < 0.01 && this.gw(STAND.JUMP_LAND) === 0 && this.gw(STAND.JUMP_LAND_NO_WEAPON) === 0) {
      if (sword) { this.w(STAND.SWORD_IDLE, H); this.w(CROUCH.SWORD_IDLE, W); }
      else { const p = Math.abs(pitch) / HALF_PI; this.w(STAND.IDLE, H * (1 - p)); this.w(CROUCH.IDLE, W * (1 - p)); }
      speed = 0;
    }
    this.params(STAND, H, speed, d, c, sword, sprint, scale);
    this.params(CROUCH, W, speed, d, c, sword, false, scale);
  }

  private params(e: Names, t: number, a: number, n: number, i: number, sword: boolean, sprint: boolean, scale: number) {
    const l = a / (scale || 1);
    const on = (v: number) => (a === 0 ? 0 : v);
    if (sprint) {
      this.w(e.RUN_FORWARD, 0); this.w(e.RUN_FORWARD_NO_WEAPON, t * Math.max(0, n)); this.ts(e.RUN_FORWARD_NO_WEAPON, l * WALK_TIME_SCALE);
      this.w(e.RUN_BACKWARD, 0); this.w(e.RUN_BACKWARD_NO_WEAPON, t * Math.max(0, -n)); this.ts(e.RUN_BACKWARD_NO_WEAPON, l * WALK_TIME_SCALE);
    } else {
      this.w(e.RUN_FORWARD_NO_WEAPON, 0); this.w(e.RUN_BACKWARD_NO_WEAPON, 0);
      const fwd = sword ? e.SWORD_MOVE_FORWARD : e.RUN_FORWARD, back = sword ? e.SWORD_MOVE_BACKWARD : e.RUN_BACKWARD;
      this.w(fwd, on(t * Math.max(0, n))); this.ts(fwd, l * WALK_TIME_SCALE);
      this.w(back, on(t * Math.max(0, -n))); this.ts(back, l * WALK_TIME_SCALE);
    }
    const right = sword && !sprint ? e.SWORD_MOVE_RIGHT : e.STRAFE_RIGHT, left = sword && !sprint ? e.SWORD_MOVE_LEFT : e.STRAFE_LEFT;
    this.w(right, on(t * Math.max(0, i))); this.ts(right, l);
    this.w(left, on(t * Math.max(0, -i))); this.ts(left, l);
  }

  private jump(p: PlayerFrame, pitch: number, f: number, timeScale: number) {
    const o = (f - this.lastTickJumped) * timeScale;
    const s = pitch > 0 ? pitch / HALF_PI : 0, l = pitch < 0 ? -pitch / HALF_PI : 0;
    const A = this.actions;
    if (p.gliding) return; // the Fly pose stays
    if (!p.grounded) {
      this.w(STAND.IDLE, 0); this.w(STAND.SWORD_IDLE, 0);
      if (!p.zombie) this.nullWeights();
      this.w(STAND.RUN_FORWARD, 0);
      if (p.unarmed) {
        const n = o < 3.5 ? STAND.JUMP_START_NO_WEAPON : STAND.JUMP_NO_WEAPON;
        if (o < 3.5 && A[n]) A[n].time = 0.1 * o;
        this.w(n, 1);
      } else if (o < 3.5) {
        for (const n of [STAND.JUMP_START, STAND.JUMP_START_LOOK_UP, STAND.JUMP_START_LOOK_DOWN]) if (A[n]) A[n].time = 0.1 * o;
        this.w(STAND.JUMP_START_LOOK_UP, s); this.w(STAND.JUMP_START_LOOK_DOWN, l); this.w(STAND.JUMP_START, 1 - Math.max(s, l));
      } else {
        this.w(STAND.JUMP_LOOK_UP, s); this.w(STAND.JUMP_LOOK_DOWN, l); this.w(STAND.JUMP, 1 - Math.max(s, l));
      }
    }
    const u = (f - this.lastTickLanded) * timeScale;
    if (p.grounded && u < 2.5) {
      if (!p.zombie) this.nullWeights();
      if (p.unarmed) { this.w(STAND.JUMP_LAND_NO_WEAPON, 1); if (A[STAND.JUMP_LAND_NO_WEAPON]) A[STAND.JUMP_LAND_NO_WEAPON].time = 0.1 * u; return; }
      for (const n of [STAND.JUMP_LAND, STAND.JUMP_LAND_LOOK_UP, STAND.JUMP_LAND_LOOK_DOWN]) if (A[n]) A[n].time = 0.1 * u;
      this.w(STAND.JUMP_LAND_LOOK_UP, s); this.w(STAND.JUMP_LAND_LOOK_DOWN, l); this.w(STAND.JUMP_LAND, 1 - Math.max(s, l));
    }
  }

  dispose(): void { this.mixer.dispose(); this.object.removeFromParent(); }
}

// Ragdolls, ported from ev.io 1-7-1's RagdollController (Verlet points on the limb bones):
// - one point per ragdoll limb bone (12: two legs and two arms, three bones each), each a 0.1 m
//   sphere colliding with the map;
// - distance constraints along each limb and between the four limb roots (hips and shoulders), solved
//   10 times a frame; ev.io also sets up angle limits but never applies them;
// - one step per drawn frame, as in ev.io: the death kick is a distance per frame, so bodies fly
//   further on faster screens (at 144 fps about 2.4× as far as at 60), and players know ev.io's look
//   at their own frame rate. (A fixed 60 Hz step was tried: bodies at 144 fps fell 1-2 m from where
//   they died, ev.io's 6-8 m.) Gravity 15·dt² a frame, times the room's gravity ratio and time
//   scale; a point that touched the map keeps 90 % of its velocity a frame;
// - the root bone (Bip001) leaves the model for the scene and follows the four roots; each limb bone
//   turns toward the next point. ev.io turns it with setFromUnitVectors on vectors that are not unit
//   length and reads last frame's bone matrices; both kept, so limbs bend as in ev.io;
// - the kick at death: bullet, area weapon or rule death (see ragdollImpulse in the worker).
// - ours only: a limb caught behind a wall comes free after 0.15 s (free()).
// Collision is our CollisionWorld (packages/world/src/collision.ts), not ev.io's sweep.
import * as THREE from "three/webgpu";
import type { CollisionWorld } from "../../world/src/collision.ts";

export interface RagdollImpulse { origin: THREE.Vector3; direction: THREE.Vector3; power: number; falloff: number; focus: number; randomize: number }

/** ev.io's RAGDOLL_IMPULSE_* constants */
export const IMPULSE = {
  BULLET_DAMAGE_POWER: 2 * (1.6 - 0.7), BULLET_BASE_POWER: 1.6 - 2 * (1.6 - 0.7), BULLET_FALLOFF: 0, BULLET_FOCUS: 10,
  EXPLOSION_POWER: 2, EXPLOSION_FALLOFF: 50, EXPLOSION_FOCUS: 0.1,
} as const;

interface Point { bone: THREE.Object3D; world: THREE.Vector3; last: THREE.Vector3; next: THREE.Vector3; /** seconds left without collision (free()) */ free: number }
/** limb: a is the nearer to the body; else two of the four roots */
interface Constraint { a: Point; b: Point; distance: number; limb: boolean; /** seconds pulled too long */ long: number }

const RADIUS = 0.1;
/** a limb pulled this much too long (m) for this long (s) is caught, and gets this time (s) to come free */
const CAUGHT = 0.3, CAUGHT_FOR = 0.15, FREE_FOR = 0.3;
const v0 = new THREE.Vector3(), v1 = new THREE.Vector3(), v2 = new THREE.Vector3(), q0 = new THREE.Quaternion(), q1 = new THREE.Quaternion();
const m0 = new THREE.Matrix4(), ZERO = new THREE.Vector3(), ray = new THREE.Ray();

/** The four limb roots (hips, shoulders): the body's frame (ev.io's ragdoll roots class). */
class Roots {
  readonly topRight: Point; readonly topLeft: Point; readonly bottomRight: Point; readonly bottomLeft: Point;
  constructor(topRight: Point, topLeft: Point, bottomRight: Point, bottomLeft: Point) {
    this.topRight = topRight; this.topLeft = topLeft; this.bottomRight = bottomRight; this.bottomLeft = bottomLeft;
  }
  up(out: THREE.Vector3) {
    v0.subVectors(this.topRight.world, this.topLeft.world);
    v1.subVectors(this.bottomRight.world, this.bottomLeft.world);
    return out.addVectors(v0, v1).normalize();
  }
  /** ev.io computes both terms into one temporary, so only the left side counts; kept. */
  right(out: THREE.Vector3) {
    v0.subVectors(this.topLeft.world, this.bottomLeft.world);
    return out.addVectors(v0, v0).normalize();
  }
  forward(out: THREE.Vector3) { return out.crossVectors(this.right(v2), this.up(new THREE.Vector3())); }
  /** ev.io's quaternionLookRotation: Matrix4.lookAt(0, forward, up). */
  quat(out: THREE.Quaternion) {
    const f = this.forward(new THREE.Vector3()), u = this.up(new THREE.Vector3());
    return out.setFromRotationMatrix(m0.lookAt(ZERO, f, u));
  }
  center(out: THREE.Vector3) {
    return out.set(0, 0, 0).add(this.topRight.world).add(this.topLeft.world).add(this.bottomRight.world).add(this.bottomLeft.world).multiplyScalar(0.25);
  }
}

/** ev.io's findChildByName: the last match in traversal order. */
function findChildByName(o: THREE.Object3D, name: string): THREE.Object3D | null {
  let found: THREE.Object3D | null = null;
  o.traverse((c) => { if (c.name === name) found = c; });
  return found;
}

export class Ragdoll {
  private readonly points: Point[] = [];
  private readonly constraints: Constraint[] = [];
  private readonly limbs: Point[][] = [];
  private readonly roots: Roots;
  private readonly rootBone: THREE.Object3D;
  private readonly rootParent: THREE.Object3D;
  private readonly rootPosition: THREE.Vector3;
  private readonly rootQuaternion: THREE.Quaternion;
  private readonly rootScale: THREE.Vector3;
  private readonly offsetFromRoots: THREE.Vector3;
  private readonly rootRotation: THREE.Quaternion;
  private readonly rootsRotationInverse: THREE.Quaternion;
  private readonly culling: [THREE.Object3D, boolean][] = [];

  /**
   * gravity: the room's gravity over ev.io's default (roomParams.gravity / 0.07). The model must be in
   * its last drawn pose (world matrices current).
   */
  private readonly gravity: number;
  private readonly world: CollisionWorld | null;
  constructor(gravity: number, scene: THREE.Scene, spec: { root: string; limbs: string[][] }, model: THREE.Object3D,
    world: CollisionWorld | null, impulse: RagdollImpulse | null, timeScale: number) {
    this.gravity = gravity; this.world = world;
    model.traverse((o) => { if ((o as THREE.Mesh).isMesh) { this.culling.push([o, o.frustumCulled]); o.frustumCulled = false; } });
    const byName = new Map<string, Point>();
    for (const limb of spec.limbs) for (const name of limb) {
      const bone = findChildByName(model, name);
      if (!bone) throw new Error("ragdoll bone missing: " + name);
      const world = bone.getWorldPosition(new THREE.Vector3());
      const p: Point = { bone, world, last: world.clone(), next: new THREE.Vector3(), free: 0 };
      byName.set(name, p);
      this.points.push(p);
    }
    const tops = spec.limbs.map((l) => byName.get(l[0])!);
    tops.sort((a, b) => b.world.y - a.world.y);
    const [t, a, n, r] = tops;
    this.roots = new Roots(t.world.x > a.world.x ? t : a, t.world.x > a.world.x ? a : t, n.world.x > r.world.x ? n : r, n.world.x > r.world.x ? r : n);
    for (const limb of spec.limbs) {
      const pts = limb.map((name) => byName.get(name)!);
      for (let i = 0; i < pts.length - 1; i++) this.constraints.push({ a: pts[i], b: pts[i + 1], distance: pts[i].world.distanceTo(pts[i + 1].world), limb: true, long: 0 });
      this.limbs.push(pts);
    }
    const bone = findChildByName(model, spec.root);
    if (!bone || !bone.parent) throw new Error("ragdoll root missing: " + spec.root);
    this.rootBone = bone; this.rootParent = bone.parent;
    this.rootPosition = bone.position.clone(); this.rootQuaternion = bone.quaternion.clone(); this.rootScale = bone.scale.clone();
    this.offsetFromRoots = bone.getWorldPosition(new THREE.Vector3()).sub(this.roots.center(new THREE.Vector3()));
    this.rootRotation = bone.getWorldQuaternion(new THREE.Quaternion());
    this.rootsRotationInverse = this.roots.quat(new THREE.Quaternion()).invert();
    bone.removeFromParent();
    bone.scale.x = -1; // as ev.io (the model's mirror; its other scales are dropped, as in ev.io)
    scene.add(bone);
    for (let i = 1; i < tops.length; i++) for (let k = 0; k < i; k++) this.constraints.push({ a: tops[i], b: tops[k], distance: tops[i].world.distanceTo(tops[k].world), limb: false, long: 0 });
    this.step(timeScale, 0, false);
    if (impulse) this.kick(timeScale, impulse);
  }

  private kick(timeScale: number, k: RagdollImpulse) {
    ray.origin.copy(k.origin); ray.direction.copy(k.direction).normalize();
    for (const p of this.points) {
      const d2 = ray.distanceSqToPoint(p.world);
      const s = Math.max(1, k.focus * d2), l = Math.max(1, k.falloff * d2);
      v0.copy(ray.direction).multiplyScalar((timeScale * k.power) / s / l);
      p.last.copy(p.world).sub(v0);
      if (k.randomize > 0) {
        const lon = 2 * Math.random() * Math.PI - Math.PI, z = 2 * Math.random() - 1, lat = Math.acos(z);
        p.last.x += Math.sin(lat) * Math.cos(lon) * k.randomize; p.last.y += Math.sin(lat) * Math.sin(lon) * k.randomize; p.last.z += z * k.randomize;
      }
    }
  }

  /** Every frame while the player is dead. dt: seconds since the last frame. */
  frame(timeScale: number, dt: number) { this.step(timeScale, Math.min(dt, 0.1), true); }

  private step(timeScale: number, dt: number, integrate: boolean) {
    for (const p of this.points) p.next.copy(p.world);
    if (integrate) for (const p of this.points) {
      v0.subVectors(p.next, p.last);
      p.last.copy(p.next);
      v0.y -= 15 * dt * dt * this.gravity * timeScale;
      p.next.add(v0);
    }
    for (let it = 0; it < 10; it++) for (const c of this.constraints) {
      v0.subVectors(c.b.next, c.a.next);
      const len = v0.length();
      v0.normalize().multiplyScalar(0.5 * (len - c.distance));
      c.a.next.add(v0); c.b.next.sub(v0);
    }
    for (const p of this.points) {
      v0.subVectors(p.next, p.world);
      const hit = this.world && p.free <= 0 ? this.world.moveSphere(p.world, v0, RADIUS) : (p.world.add(v0), false);
      p.next.copy(p.world);
      if (hit) p.last.sub(p.world).multiplyScalar(0.9).add(p.world);
    }
    if (integrate) this.free(dt);
    if (!integrate) for (const p of this.points) p.last.copy(p.world);
    // the root bone follows the four roots
    const turn = q0.multiplyQuaternions(this.roots.quat(q1), this.rootsRotationInverse);
    this.rootBone.quaternion.multiplyQuaternions(turn, this.rootRotation);
    this.rootBone.position.copy(this.offsetFromRoots).applyQuaternion(turn).add(this.roots.center(v1));
    // each limb bone turns toward the next point (last frame's matrices, as in ev.io)
    for (const limb of this.limbs) for (let i = 1; i < limb.length; i++) {
      const b = limb[i - 1], w = limb[i];
      const local = b.bone.worldToLocal(v2.copy(w.world));
      b.bone.quaternion.multiply(q1.setFromUnitVectors(w.bone.position, local));
    }
  }

  /**
   * Ours only: a point caught behind a wall or an edge while the body flies on stretched the model by up to 2 m until
   * the player came back. It now passes through what holds it. (Every kick stretches a body for a few hundredths of a
   * second: that stays.)
   */
  private free(dt: number) {
    for (const p of this.points) p.free = Math.max(0, p.free - dt);
    for (const c of this.constraints) {
      if (c.a.world.distanceTo(c.b.world) - c.distance < CAUGHT) { c.long = 0; continue; }
      c.long += dt;
      if (c.long < CAUGHT_FOR) continue;
      c.long = 0;
      const mid = this.roots.center(v1);
      (c.limb || c.b.world.distanceTo(mid) > c.a.world.distanceTo(mid) ? c.b : c.a).free = FREE_FOR;
    }
  }

  /** Where the body is (ev.io: getModelPosition). */
  position(out: THREE.Vector3) { return out.copy(this.rootBone.position); }

  /** ev.io's getModelPosition: where the body is (its root bone), for the death camera. */
  center(out: THREE.Vector3): THREE.Vector3 { return this.rootBone.getWorldPosition(out); }

  dispose() {
    for (const [o, c] of this.culling) o.frustumCulled = c;
    this.rootBone.removeFromParent();
    this.rootBone.scale.copy(this.rootScale);
    this.rootParent.add(this.rootBone);
    this.rootBone.position.copy(this.rootPosition);
    this.rootBone.quaternion.copy(this.rootQuaternion);
  }
}

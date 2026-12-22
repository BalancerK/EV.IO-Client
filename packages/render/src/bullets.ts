// Bullets of hitscan weapons, as ev.io 1-7-1 draws them (BulletRenderer):
// - where a bullet stops: its ray (from the shooter's eye) against the map, or 200 m on;
// - drawn from the gun (the first-person gun's BIND_BULLET for our own shots, the held weapon's
//   for others), starting 0.7 m out, travelling the weapon's pseudoProjectileSpeed per tick;
// - a tracer: a thin cylinder from the start to the bullet, fading by 0.15 a tick (a laser 0.03);
// - on arrival: a bullet hole (the last 50 kept), two puffs of smoke and sparks thrown off the wall.
// Drawing (perf): ev.io makes a mesh or sprite (and a material) per tracer, hole, puff and spark; here
// all tracers are one instanced draw, all holes another, the puffs and sparks a sprite batch each.
// Times are local ticks (ViewClock.ticks + subtick); an effect's age in seconds is timeScale * ticks / 20.
import * as THREE from "three/webgpu";
import { instancedDynamicBufferAttribute, varying, vec4 } from "three/tsl";
import { LAYER } from "./look.ts";
import { loadPublicTexture } from "./player-effects.ts";
import { SpriteBatch } from "./sprite-batch.ts";
import type { BulletLook } from "../../world/src/weapons.ts";

type TslAny = any;
interface V3 { x: number; y: number; z: number }
interface Bullet {
  from: THREE.Vector3; to: THREE.Vector3; vec: THREE.Vector3; normal: THREE.Vector3 | null;
  start: number; death: number; speed: number; look: BulletLook; tracer: boolean; impact: boolean;
}
interface Puff { origin: THREE.Vector3; velocity: THREE.Vector3; born: number; timeScale: number; size: number; rotation: number }
interface Spark { pos: THREE.Vector3; pos0: THREE.Vector3; velocity: THREE.Vector3; born: number; tick: number; timeScale: number; gravity: number; size: number }

/** ev.io's GameConstants */
const TRACERS_LAST = 15, TRACER_FADE = 0.15, LASER_FADE = 0.03, HOLES = 50, MISS_DISTANCE = 200;
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const Z = new THREE.Vector3(0, 0, 1);

export interface BulletSettings { tracers: boolean; smoke: boolean; sparks: boolean }

export class Bullets {
  readonly group = new THREE.Group();
  private readonly bullets: Bullet[] = [];
  private readonly tracers: THREE.InstancedMesh;
  private readonly tracerLook: THREE.InstancedBufferAttribute;
  private holes: THREE.InstancedMesh | null = null;
  private holeNext = 0;
  private holeCount = 0;
  private smoke: SpriteBatch | null = null;
  private sparkBatch: SpriteBatch | null = null;
  private readonly puffs: Puff[] = [];
  private readonly sparks: Spark[] = [];
  /** the map's collision, for where bullets stop (none before the map: bullets fly 200 m) */
  raycast: ((o: V3, dir: V3, max: number) => { x: number; y: number; z: number; nx: number; ny: number; nz: number } | null) | null = null;
  settings: BulletSettings = { tracers: true, smoke: true, sparks: true };
  /** room gravity over ev.io's GRAVITY (sparks fall by it) */
  gravityRatio = 1;
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly s = new THREE.Vector3();
  private readonly p = new THREE.Vector3();

  constructor(scene: THREE.Scene, fetchBytes: (path: string) => Promise<Uint8Array>) {
    this.group.name = "bullets";
    scene.add(this.group);
    const geometry = new THREE.CylinderGeometry(0.01, 0.01, 1, 8).rotateX(Math.PI / 2); // along z, length 1
    this.tracerLook = new THREE.InstancedBufferAttribute(new Float32Array(64 * 4), 4);
    const look = instancedDynamicBufferAttribute(this.tracerLook, "vec4" as const) as TslAny;
    const material = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
    material.colorNode = vec4(varying(look.xyz) as TslAny, varying(look.w) as TslAny);
    this.tracers = new THREE.InstancedMesh(geometry, material, 64);
    this.tracers.name = "tracers";
    this.tracers.frustumCulled = false;
    this.tracers.count = 0;
    this.tracers.layers.set(LAYER.PLAYERS);
    this.group.add(this.tracers);
    loadPublicTexture(fetchBytes, "bullethole.png").then((map) => {
      const m = new THREE.MeshStandardNodeMaterial({ map, transparent: true, opacity: 0.3, metalness: 0, roughness: 1, depthWrite: false });
      this.holes = new THREE.InstancedMesh(new THREE.BoxGeometry(0.085, 0.085, 2e-4), m, HOLES);
      this.holes.name = "bullet holes";
      this.holes.frustumCulled = false;
      this.holes.count = 0;
      this.holes.layers.set(LAYER.PLAYERS);
      this.group.add(this.holes);
    }).catch(() => { /* no holes */ });
    loadPublicTexture(fetchBytes, "smoke.png").then((t) => { this.smoke = new SpriteBatch(t, 32, "impact smoke"); this.group.add(this.smoke.sprite); }).catch(() => {});
    loadPublicTexture(fetchBytes, "circle.png").then((t) => { this.sparkBatch = new SpriteBatch(t, 128, "impact sparks"); this.group.add(this.sparkBatch.sprite); }).catch(() => {});
  }

  get count(): number { return this.bullets.length; }

  /**
   * A bullet (ev.io's _createBullet). eye, dir: its ray; from: where it is drawn from (the gun), or
   * null (ev.io: 1.3 m along the ray, 0.4 m down). now: the local tick.
   */
  fire(look: BulletLook, eye: V3, dir: V3, from: V3 | null, now: number, timeScale: number): void {
    const o = from ? new THREE.Vector3(from.x, from.y, from.z) : new THREE.Vector3(eye.x + dir.x * 1.3, eye.y + dir.y * 1.3 - 0.4, eye.z + dir.z * 1.3);
    const hit = this.raycast?.(eye, dir, MISS_DISTANCE * 2) ?? null;
    const d = new THREE.Vector3(dir.x, dir.y, dir.z).normalize();
    const to = hit ? new THREE.Vector3(hit.x, hit.y, hit.z) : o.clone().addScaledVector(d, MISS_DISTANCE);
    const vec = to.clone().sub(o).normalize();
    o.addScaledVector(vec, 0.7);
    const speed = look.speed * timeScale;
    this.bullets.push({ from: o, to, vec, normal: hit ? new THREE.Vector3(hit.nx, hit.ny, hit.nz) : null, start: now, death: now + o.distanceTo(to) / speed, speed, look, tracer: this.settings.tracers, impact: false });
  }

  /** Every frame (ev.io's _updateBullets). camera: for where the impact smoke shows. */
  render(now: number, camera: V3, timeScale: number): void {
    let n = 0;
    for (let i = 0; i < this.bullets.length; i++) {
      const b = this.bullets[i];
      if (now >= b.death && !b.impact) { b.impact = true; if (b.normal) this.onImpact(b, camera, now, timeScale); }
      if (now >= b.death + TRACERS_LAST) { this.bullets.splice(i--, 1); continue; }
      if (!b.tracer) continue;
      const age = now - b.start, opacity = Math.max(b.look.alpha - age * (b.look.laser ? LASER_FADE : TRACER_FADE), 0);
      if (opacity <= 0) { b.tracer = false; continue; }
      const length = Math.min(age, b.death - b.start) * b.speed;
      if (length <= 0) continue;
      if (n === this.tracers.instanceMatrix.count) break;
      this.p.copy(b.from).addScaledVector(b.vec, length / 2);
      this.q.setFromUnitVectors(Z, b.vec);
      this.tracers.setMatrixAt(n, this.m.compose(this.p, this.q, this.s.set(1, 1, length)));
      const c = b.look.color;
      this.tracerLook.setXYZW(n, ((c >> 16) & 255) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255, opacity);
      n++;
    }
    this.tracers.count = n;
    this.tracers.visible = n > 0;
    if (n) { this.tracers.instanceMatrix.needsUpdate = true; this.tracerLook.needsUpdate = true; }
    this.renderSmoke(now);
    this.renderSparks(now);
  }

  /** ev.io: the hole, then two puffs 0.2 m towards the camera, then sparks off the wall. */
  private onImpact(b: Bullet, camera: V3, now: number, timeScale: number) {
    const normal = b.normal!;
    this.addHole(b.to, normal);
    const at = b.to.clone().add(new THREE.Vector3(camera.x - b.to.x, camera.y - b.to.y, camera.z - b.to.z).setLength(0.2));
    if (this.settings.smoke) for (let u = 0; u < 2; u++)
      this.puffs.push({ origin: at.clone(), velocity: normal.clone().setLength(rand(0.2, 0.25) * (u + 1)), born: now, timeScale, size: 0.65 * rand(0.9, 1.1) - 0.1 * u, rotation: rand(0, 2 * Math.PI) });
    if (this.settings.sparks) for (let d = 1; d < 25; d++) {
      const v = new THREE.Vector3(rand(-1, 1), rand(-1, 1), rand(-1, 1)).setLength(rand(0.08, 0.2));
      if (v.angleTo(normal) >= 0.5 * Math.PI) continue;
      this.sparks.push({ pos: b.to.clone(), pos0: b.to.clone(), velocity: v, born: now, tick: now, timeScale, gravity: 0.02 * this.gravityRatio, size: 1.5 * rand(0.04, 0.06) });
    }
  }

  private addHole(at: THREE.Vector3, normal: THREE.Vector3) {
    const h = this.holes;
    if (!h) return;
    this.q.setFromUnitVectors(Z, normal);
    h.setMatrixAt(this.holeNext, this.m.compose(at, this.q, this.s.setScalar(rand(0.9, 1.1))));
    this.holeNext = (this.holeNext + 1) % HOLES;
    this.holeCount = Math.min(this.holeCount + 1, HOLES);
    h.count = this.holeCount;
    h.instanceMatrix.needsUpdate = true;
  }

  /** ev.io's impact smoke: ttl 2.5 s, move -1/(50n+1)+1, alpha 0.07 min(max(1-0.6n,0), 3.8n). */
  private renderSmoke(now: number) {
    const b = this.smoke;
    if (!b) return;
    b.begin();
    for (let i = 0; i < this.puffs.length; i++) {
      const p = this.puffs[i], n = (p.timeScale * (now - p.born)) / 20;
      if (n >= 2.5) { this.puffs.splice(i--, 1); continue; }
      const k = -1 / (50 * Math.max(n, 0) + 1) + 1;
      b.add(p.origin.x + k * p.velocity.x, p.origin.y + k * p.velocity.y, p.origin.z + k * p.velocity.z, p.size, p.rotation, 0.07 * Math.min(Math.max(1 - 0.6 * n, 0), 3.8 * n));
    }
    b.end();
  }

  /** ev.io's SpriteEffect with gravity: stepped once a tick, drawn between the last two steps; ttl 1 s. */
  private renderSparks(now: number) {
    const b = this.sparkBatch;
    if (!b) return;
    b.begin();
    const whole = Math.floor(now), f = now - whole;
    for (let i = 0; i < this.sparks.length; i++) {
      const s = this.sparks[i], n = (s.timeScale * (now - s.born)) / 20;
      if (n >= 1) { this.sparks.splice(i--, 1); continue; }
      while (s.tick < whole) { s.pos0.copy(s.pos); s.pos.addScaledVector(s.velocity, s.timeScale); s.velocity.y -= s.gravity * s.timeScale; s.tick++; }
      b.add(s.pos0.x + f * (s.pos.x - s.pos0.x), s.pos0.y + f * (s.pos.y - s.pos0.y), s.pos0.z + f * (s.pos.z - s.pos0.z), s.size, 0, Math.min(Math.max(2 - 6 * n, 0), 1), 1, 0.9, 0.8);
    }
    b.end();
  }
}

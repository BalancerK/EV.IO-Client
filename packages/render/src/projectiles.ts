// Projectiles, as ev.io 1-7-1 draws them (ProjectileRenderer; it sets
// USE_PARTICLE_EFFECTS_INSTEAD_OF_BIG_SPRITES, so explosions are particles, not animated sheets):
// - the model (the weapon's projectileModel, rpg.evobj without one), between the last two ticks;
//   rockets wobble and face their way, thrown ones tumble; stuck ones stay where they stuck, on a
//   player they move with the player (ev.io hangs them on its model); one stuck on us is not drawn;
// - a rocket's fire (ev.io's code meant two flames and adds one), a puff of trail smoke each tick
//   (thick for rockets, faint for thrown), white smoke on a hard bounce;
// - the smoke grenade's cloud: a core and three shells of big puffs a tick apart, 15 s; it hides
//   what is behind as ev.io's does (drawn over the players, not a cheaper look: no advantage);
// - the trip mine's wire: planes of an animated electric line, re-cut each tick;
// - a red blink with the beeps (world/projectiles.ts's timer);
// - on removal, the explosion: two big flashes and thirty sparks thrown out (the impulse grenade's
//   own textures), then a shell of black smoke; a dud (noDmgOnDeath) only puffs black smoke.
// Not drawn: the smoke grenade's sparks (a 3x3 sheet for 0.36 s).
// Drawing (perf): every particle of one texture is an instance of one batch (one draw call each).
import * as THREE from "three/webgpu";
import { GAME, LAYER } from "./look.ts";
import { SpriteBatch } from "./sprite-batch.ts";
import { loadPublicTexture } from "./player-effects.ts";
import type { WeaponTemplate } from "./held-weapon.ts";
import { hashString as hash } from "../../physics/src/shots.ts";
import { beepsAndBlinks, newBeepMemo, type BeepMemo, type ProjectileLook, type ProjectileState } from "../../world/src/projectiles.ts";

type Img = "black" | "smoke" | "fire" | "explo" | "explo2" | "imp" | "imp2" | "circle" | "wire";
const FILES: Record<Img, string> = {
  black: "black_smoke.png", smoke: "smoke.png", fire: "muzzleflash.png", explo: "explo_single.png", explo2: "explo_single_2.png",
  imp: "impulse_single.png", imp2: "impulse_single_2.png", circle: "circle.png", wire: "electric_line.png",
};
const BATCHED: Img[] = ["black", "smoke", "fire", "explo", "explo2", "imp", "imp2", "circle"];
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const UP = new THREE.Vector3(0, 1, 0);
const v1 = new THREE.Vector3(), v2 = new THREE.Vector3(), q = new THREE.Quaternion();

/** One effect particle (ev.io's SpriteEffect): at origin + velocity × move(n), size × grow(n); n in seconds. */
interface Particle {
  img: Img; ox: number; oy: number; oz: number; vx: number; vy: number; vz: number; born: number; timeScale: number; ttl: number; size: number; rotation: number;
  move: (n: number) => number; alpha: (n: number) => number; grow: (n: number) => number; r: number; g: number; b: number;
}
interface Plane { mesh: THREE.Mesh; map: THREE.Texture; speed: number }
interface Live {
  id: string; look: ProjectileLook; model: THREE.Object3D | null; scale: number; rotates: boolean;
  vec1: THREE.Vector3 | null; vec2: THREE.Vector3 | null; sticked: boolean; bounces: number; smoke: boolean; smokeLevel: number;
  memo: BeepMemo; stickTo: string | null; stickOffset: THREE.Vector3 | null; aoe: number | null; noDmg: boolean;
  wire: THREE.Group | null; planes: Plane[]; pos: THREE.Vector3; gone: boolean;
}

export interface ProjectileFrame {
  prev: ProjectileState[]; cur: ProjectileState[]; serverTick: number; newTick: boolean;
  /** the subtick (0 … 1) between the two ticks; now: local tick + subtick (particles' clock) */
  lerp: number; now: number; dt: number; timeScale: number; camera: THREE.Camera; localId: string | null;
  /** a player's drawn position, for projectiles stuck on them */
  playerAt: (id: string) => THREE.Vector3 | null;
}

export class Projectiles {
  readonly group = new THREE.Group();
  private readonly batches = new Map<Img, SpriteBatch>();
  private readonly tex = new Map<Img, THREE.Texture>();
  private readonly live = new Map<string, Live>();
  private readonly particles: Particle[] = [];
  private readonly loadModel: (path: string) => Promise<WeaponTemplate | null>;
  private readonly geometry = new THREE.PlaneGeometry();
  looks: Record<number, ProjectileLook> = {};

  constructor(scene: THREE.Scene, fetchBytes: (path: string) => Promise<Uint8Array>, loadModel: (path: string) => Promise<WeaponTemplate | null>) {
    this.loadModel = loadModel;
    this.group.name = "projectiles";
    scene.add(this.group);
    for (const k of Object.keys(FILES) as Img[]) {
      loadPublicTexture(fetchBytes, FILES[k], k === "wire").then((t) => {
        this.tex.set(k, t);
        if (BATCHED.includes(k)) { const b = new SpriteBatch(t, k === "smoke" || k === "black" ? 128 : 64, "projectile " + k); this.batches.set(k, b); this.group.add(b.sprite); }
      }).catch(() => { /* no texture, no effect */ });
    }
  }

  get count(): number { return this.live.size + this.particles.length; }

  frame(f: ProjectileFrame): void {
    const prevById = new Map(f.prev.map((p) => [p.id, p]));
    const curIds = new Set<string>();
    for (const p of f.cur) {
      curIds.add(p.id);
      const look = this.looks[p.weaponId];
      if (!look) continue;
      let e = this.live.get(p.id);
      if (!e) e = this.create(p, look);
      this.update(e, prevById.get(p.id), p, f);
    }
    for (const [id, e] of this.live) if (!curIds.has(id)) { this.die(e, f); this.live.delete(id); }
    this.drawParticles(f.now);
  }

  private create(p: ProjectileState, look: ProjectileLook): Live {
    const rotates = (look.gravity ?? 0) > 0, flying = look.gravity === undefined;
    const e: Live = {
      id: p.id, look, model: null, scale: look.scale, rotates, sticked: false, bounces: p.bounces, smoke: false, smokeLevel: 0,
      vec1: flying ? new THREE.Vector3(rand(-1, 1), rand(-1, 1), rand(-1, 1)) : null, vec2: flying ? new THREE.Vector3(rand(-1, 1), rand(-1, 1), rand(-1, 1)) : null,
      memo: newBeepMemo(p), stickTo: null, stickOffset: null, aoe: p.aoe, noDmg: p.noDmg, wire: null, planes: [], pos: new THREE.Vector3(p.x, p.y, p.z), gone: false,
    };
    this.live.set(p.id, e);
    this.loadModel(GAME.PUBLIC_DIR + "data/" + look.model).then((t) => {
      if (!t || e.gone) return;
      const m = t.object.clone(true);
      m.scale.setScalar(look.scale);
      m.position.copy(e.pos);
      m.lookAt(v1.set(p.x + p.vx, p.y + p.vy, p.z + p.vz));
      if (rotates) m.rotation.set(rand(-Math.PI, Math.PI), rand(-Math.PI, Math.PI), rand(-Math.PI, Math.PI));
      m.traverse((o) => o.layers.set(LAYER.PLAYERS));
      if (e.smoke) m.visible = false;
      e.model = m;
      this.group.add(m);
    });
    return e;
  }

  /** ev.io's _renderProjectileFrame and _updateProjectilePosition. */
  private update(e: Live, prev: ProjectileState | undefined, p: ProjectileState, f: ProjectileFrame) {
    if (p.noDmg) e.noDmg = true;
    const m = e.model;
    if (p.stickTo && !e.stickTo) {
      e.stickTo = p.stickTo;
      const at = f.playerAt(p.stickTo);
      e.stickOffset = at ? new THREE.Vector3(p.x, p.y, p.z).sub(at) : new THREE.Vector3();
    }
    if (e.stickTo) {
      const at = f.playerAt(e.stickTo);
      if (at) e.pos.copy(at).add(e.stickOffset!);
      if (m) { m.position.copy(e.pos); m.visible = e.stickTo !== f.localId && !e.smoke; }
    } else {
      if (!e.sticked) {
        if (!prev || p.teleported) e.pos.set(p.x, p.y, p.z);
        else e.pos.set(prev.x + (p.x - prev.x) * f.lerp, prev.y + (p.y - prev.y) * f.lerp, prev.z + (p.z - prev.z) * f.lerp);
        if (m) {
          m.position.copy(e.pos);
          if (e.vec1 && e.vec2) {
            const vec = v2.set(p.vx, p.vy, p.vz);
            m.position.add(v1.crossVectors(vec, e.vec1).setLength(0.059 * Math.sin(0.5 * f.now))).add(v1.crossVectors(vec, e.vec2).setLength(0.048 * Math.cos(0.35 * f.now)));
            m.lookAt(v1.copy(m.position).add(vec));
          }
        }
      }
      if (p.sticked && p.normal && !e.sticked) {
        e.sticked = true;
        e.pos.set(p.x, p.y, p.z).addScaledVector(v1.set(...p.normal).setLength(1), -0.2);
        if (m) { m.position.copy(e.pos); m.lookAt(v2.copy(e.pos).add(v1)); }
      } else if (e.rotates && !e.sticked && m) {
        const axis = v1.crossVectors(v2.set(p.vx, p.vy, p.vz), UP);
        if (axis.lengthSq() >= 1e-6) {
          axis.normalize();
          const h = v2.multiplyScalar(f.dt / 0.2).length() / e.look.radius;
          m.applyQuaternion(q.setFromAxisAngle(axis, h * (e.look.isTripMine ? 0.1 : 1)));
        }
      }
    }
    const at = m ? m.getWorldPosition(new THREE.Vector3()) : e.pos.clone();
    if (f.newTick) {
      if (p.smokeSince !== null) this.smokeCloud(e, at, f.serverTick - p.smokeSince, f);
      if (!p.sticked) {
        const thrown = e.look.gravity !== undefined;
        this.add("black", at.x - 0.25 * p.vx, at.y - 0.25 * p.vy, at.z - 0.25 * p.vz, rand(-1, 1), rand(-1, 1), rand(-1, 1), f, 3, thrown ? rand(0.6, 0.8) : rand(1.2, 1.5),
          (n) => 0.4 * Math.pow(n, 0.6), thrown && (e.look.gravity ?? 0) > 0 ? (n) => 0.2 * Math.max(1 - 0.4 * n, 0) : (n) => 0.7 * Math.max(1 - 0.4 * n, 0), (n) => 1.5 * (1 - 1 / (4 * n + 1)));
      }
      const b = beepsAndBlinks(p, e.look, e.memo, f.serverTick, f.timeScale);
      if (b.blink && e.stickTo !== f.localId) {
        const cam = f.camera.position;
        this.add("circle", at.x + 0.3 * (cam.x - at.x), at.y + 0.3 * (cam.y - at.y), at.z + 0.3 * (cam.z - at.z), 0, 0, 0, f, 1, rand(1.4, 1.65), () => 0, (n) => 0.25 * Math.max(1 - 3 * n, 0), (n) => 1 + 6 * n, 1, 0, 0);
      }
      if (p.rayEnd && !e.wire) this.makeWire(e, p);
      if (e.wire) this.cutWire(e, p);
    }
    if (e.wire) for (const pl of e.planes) {
      const l = Math.floor(f.now * f.timeScale * pl.speed) % 16;
      pl.map.offset.set((l % 4) / 4, (-1 - Math.floor(l / 4)) / 4);
    }
    // the rocket's flame, in the model's space (it is the model's child in ev.io: scaled with it)
    if (e.vec1 && m && m.visible && !e.sticked) {
      const t = Math.floor(f.now);
      const w = m.localToWorld(v1.set(0, 0, -0.5));
      this.flames.push(w.x, w.y, w.z, (0.3 * hash(t + "b5s") + 0.4) * e.scale, hash(t + "fkdslf") * Math.PI * 2);
    }
    if (p.bounces !== e.bounces) {
      e.bounces = p.bounces;
      if (p.bounceLen > 0.5) this.add("smoke", at.x - 0.25 * p.vx, at.y - 0.25 * p.vy, at.z - 0.25 * p.vz, rand(-1, 1), rand(-1, 1), rand(-1, 1), f, 3, rand(1.2, 1.5),
        (n) => 0.4 * Math.pow(n, 0.6), (n) => Math.max(1 - 0.4 * n, 0), (n) => 1.5 * (1 - 1 / (4 * n + 1)));
    }
  }

  private flames: number[] = [];

  /** ev.io's _smokeUpdate: on its first tick the model hides and the core puff shows; a shell every 6 ticks. */
  private smokeCloud(e: Live, at: THREE.Vector3, age: number, f: ProjectileFrame) {
    if (!e.smoke) {
      e.smoke = true;
      if (e.model) e.model.visible = false;
      this.add("smoke", at.x, at.y, at.z, 0, 0, 0, f, 15, 2 * rand(1.8, 2), () => 0, (n) => Math.min(0.8, n, Math.max(0.4 * (15 - n), 0)), (n) => -1 / (20 * n + 1) + 1);
    }
    if (age % 6 !== 1) return;
    const speed = [2, 6, 10][e.smokeLevel++];
    if (speed === undefined) return;
    for (let c = 0; c < Math.PI; c += rand(0.15, 0.2) * Math.PI)
      for (let d = 0; d < 2 * Math.PI * Math.sin(c); d += rand(0.2, 0.3) * Math.PI) {
        v1.set(Math.sin(c) * Math.cos(d), Math.cos(c), Math.sin(c) * Math.sin(d)).setLength(speed);
        this.add("smoke", at.x, at.y, at.z, v1.x, v1.y, v1.z, f, 15, 5.5 * rand(1.8, 2) * 0.75, (n) => -1 / (30 * n + 1) + 1, (n) => Math.min(1, 0.5 * n, Math.max(0.4 * (15 - n), 0)), (n) => -1 / (20 * n + 1) + 1);
      }
  }

  /** ev.io's _createTripMineElectrics: planes along the wire, a 4x4 sheet each. */
  private makeWire(e: Live, p: ProjectileState) {
    const map0 = this.tex.get("wire");
    if (!map0 || !p.rayEnd) return;
    const g = new THREE.Group(), end = v2.set(...p.rayEnd), start = v1.set(p.x, p.y, p.z);
    g.position.copy(start).add(end).multiplyScalar(0.5);
    g.lookAt(end);
    const dist = start.distanceTo(end), n = Math.ceil(dist / 6);
    for (let i = 0; i < n; i++) {
      const map = map0.clone();
      map.wrapS = map.wrapT = THREE.RepeatWrapping; map.repeat.set(1 / 4, 1 / 4); map.needsUpdate = true;
      const mesh = new THREE.Mesh(this.geometry, new THREE.MeshBasicMaterial({ map, side: THREE.DoubleSide, transparent: true }));
      mesh.rotation.set(0.5 * Math.PI, rand(0, 2 * Math.PI), 0);
      mesh.scale.set(4, dist, 4);
      mesh.layers.set(LAYER.PLAYERS);
      g.add(mesh);
      e.planes.push({ mesh, map, speed: rand(0.3, 0.6) });
    }
    g.traverse((o) => o.layers.set(LAYER.PLAYERS));
    e.wire = g;
    this.group.add(g);
  }

  private cutWire(e: Live, p: ProjectileState) {
    if (!p.rayEnd || !e.planes.length) return;
    const d = v1.set(p.x, p.y, p.z).distanceTo(v2.set(...p.rayEnd)), step = d / e.planes.length;
    let g = 0;
    e.planes.forEach((pl, v) => {
      const y = step * (v + 1) - g + (v === e.planes.length - 1 ? 0 : rand(-1.5, 1.5));
      pl.mesh.scale.y = 1.3 * y;
      pl.mesh.position.z = 0.5 * -d + g + 0.5 * y;
      pl.mesh.rotation.y = rand(0, 5000);
      g += y;
    });
  }

  /** ev.io's _die: the explosion, then the model goes. */
  private die(e: Live, f: ProjectileFrame) {
    e.gone = true;
    const at = e.model ? e.model.getWorldPosition(new THREE.Vector3()) : e.pos.clone();
    const aoe = e.aoe;
    if (e.noDmg) {
      this.add("black", at.x, at.y, at.z, 0, 0, 0, f, 2, 1, () => 0, (n) => 0.65 * Math.max(1 - 0.5 * n, 0), (n) => 5.5 * (-1 / (20 * n + 1) + 1));
    } else if (aoe !== null) {
      const impulse = e.look.bounceStrength !== undefined;
      const big: Img = impulse ? "imp" : "explo", small: Img = impulse ? "imp2" : "explo2", y = at.y + 0.5;
      for (let d = 0; d <= 1; d++) {
        const ttl = rand(0.6, 0.8), r1 = rand(12, 18);
        this.add(big, at.x, y, at.z, 0, 0, 0, f, ttl, rand(2.2, 3) * aoe * (d + 1) * 0.5, (n) => n, (n) => Math.min(3 * (1 - n / ttl), 1), (n) => 1 / -(n * r1 + 1) + 1);
      }
      for (let d = 0; d < 30; d++) {
        const ttl = rand(0.4, 0.7), r1 = rand(5, 20);
        randomOnSphere(v1).multiplyScalar(rand(0.6, 0.8) * aoe);
        this.add(small, at.x, y, at.z, v1.x, v1.y, v1.z, f, ttl, impulse ? rand(0.4, 0.9) * aoe : rand(1, 5) * aoe, (n) => 1 / -(n * r1 + 1) + 1, (n) => Math.min(2 * (1 - n / ttl), 1),
          impulse ? (n) => 1 / -(8 * n + 1) + 1 : (n) => 1 / -(n + 1) + 1);
      }
      if (!impulse)
        for (let p = 0; p < Math.PI; p += rand(0.3, 0.35) * Math.PI)
          for (let d = 0; d < 2 * Math.PI * Math.sin(p); d += rand(0.55, 0.65) * Math.PI) {
            v1.set(Math.sin(p) * Math.cos(d), Math.cos(p), Math.sin(p) * Math.sin(d)).setLength(0.4 * aoe);
            this.add("black", at.x, at.y, at.z, v1.x, v1.y, v1.z, f, 3, rand(1, 1.5) * aoe, (n) => 0.75 * (-1 / (100 * n + 1) + 1) * 3, (n) => 0.4 * Math.max(1 - 0.35 * n, 0), (n) => -1 / (100 * n + 1) + 1);
          }
    }
    if (e.model) e.model.removeFromParent();
    if (e.wire) { for (const pl of e.planes) { (pl.mesh.material as THREE.Material).dispose(); pl.map.dispose(); } e.wire.removeFromParent(); }
  }

  private add(img: Img, ox: number, oy: number, oz: number, vx: number, vy: number, vz: number, f: ProjectileFrame, ttl: number, size: number,
    move: Particle["move"], alpha: Particle["alpha"], grow: Particle["grow"], r = 1, g = 1, b = 1) {
    if (!this.batches.has(img)) return;
    this.particles.push({ img, ox, oy, oz, vx, vy, vz, born: f.now, timeScale: f.timeScale, ttl, size, rotation: rand(0, 2 * Math.PI), move, alpha, grow, r, g, b });
  }

  private drawParticles(now: number) {
    for (const b of this.batches.values()) b.begin();
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i], n = (p.timeScale * (now - p.born)) / 20;
      if (n >= p.ttl) { this.particles[i] = this.particles[this.particles.length - 1]; this.particles.pop(); i--; continue; }
      const k = p.move(n);
      this.batches.get(p.img)!.add(p.ox + k * p.vx, p.oy + k * p.vy, p.oz + k * p.vz, p.size * p.grow(n), p.rotation, p.alpha(n), p.r, p.g, p.b);
    }
    const fire = this.batches.get("fire");
    if (fire) for (let i = 0; i < this.flames.length; i += 5) fire.add(this.flames[i], this.flames[i + 1], this.flames[i + 2], this.flames[i + 3], this.flames[i + 4], 1);
    this.flames = [];
    for (const b of this.batches.values()) b.end();
  }

  clear(): void {
    for (const e of this.live.values()) { e.gone = true; e.model?.removeFromParent(); e.wire?.removeFromParent(); }
    this.live.clear();
    this.particles.length = 0;
  }
}

function randomOnSphere(out: THREE.Vector3): THREE.Vector3 {
  const u = rand(-1, 1), a = rand(0, 2 * Math.PI), s = Math.sqrt(1 - u * u);
  return out.set(s * Math.cos(a), u, s * Math.sin(a));
}

// Jump effects, as ev.io 1-7-1 draws them (SpriteEffectsRenderer, SpriteEffect, PlayerAnimationController):
// - jump: a ring of 13 smoke puffs on the tick the jump starts (ticksSinceLastJump 0, airJumps < 2), one
//   falling puff two ticks later; not for wall jumps.
// - landing: a ring of 9 puffs, 0.3 m up, on the frame a player touches the ground.
// - wall jump: a ring of puffs along the wall and an expanding circle on it.
// - jump jets: two sprites under the feet for 8 ticks after a jump, 7 frames of a 3x3 sheet.
// ev.io sets USE_PARTICLE_EFFECTS_INSTEAD_OF_BIG_SPRITES, so its animated smoke sheets are never used,
// and ENABLE_FOOT_TRAILS is off. Times: "local ticks" (ViewClock.ticks + subtick); an effect's age in
// seconds is timeScale * ticks / 20.
import * as THREE from "three/webgpu";
import { GAME, LAYER } from "./look.ts";
import { SpriteBatch } from "./sprite-batch.ts";
import { hashString } from "../../physics/src/shots.ts";

/** A texture from ev.io's public img folder, as its TextureLoader made it (flipped, clamped, mipmapped). */
export async function loadPublicTexture(fetchBytes: (path: string) => Promise<Uint8Array>, file: string, repeat = false): Promise<THREE.Texture> {
  const b = await fetchBytes(GAME.PUBLIC_DIR + "img/" + file);
  const bitmap = await createImageBitmap(new Blob([b as BlobPart], { type: "image/png" }), { imageOrientation: "flipY", premultiplyAlpha: "none", colorSpaceConversion: "none" });
  const t = new THREE.Texture(bitmap);
  t.flipY = false; t.colorSpace = THREE.NoColorSpace; t.needsUpdate = true;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

type Img = "smoke" | "feet" | "fullCircleThick" | "gunSmoke" | "tpSingle" | "tpSingle2" | "sparks";
const FILES: Record<Img, string> = { sparks: "shiny_sparks.png", smoke: "smoke.png", feet: "feet_propulsor.png", fullCircleThick: "fullCircleThick.png", gunSmoke: "gun_smoke.png", tpSingle: "tp_single.png", tpSingle2: "tp_single_2.png" };
/** a point on the unit sphere, at random */
const onSphere = () => { const z = rand(-1, 1), a = rand(0, 2 * Math.PI), r = Math.sqrt(1 - z * z); return new THREE.Vector3(r * Math.cos(a), r * Math.sin(a), z); };
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const ringMove = (n: number) => 1.5 * (-1 / (8 * n + 1) + 1);
const ringAlpha = (n: number) => Math.min(Math.max(0.3 - 0.6 * n, 0), 5 * n);

// Drawing (perf): every smoke puff is one instance of one batch, every jet one instance of another, so
// all puffs take one draw call and all jets another (ev.io: a sprite each). Wall-jump circles are rare
// and stay meshes.
interface Puff {
  origin: THREE.Vector3; velocity: THREE.Vector3; born: number; timeScale: number; ttl: number; size: number; rotation: number;
  move: (n: number) => number; alpha: (n: number) => number; grow?: (n: number) => number; spin?: (n: number) => number;
  /** the sheet frame at age n (an animated batch) */
  frame?: (n: number) => number;
}
interface Circle { mesh: THREE.Mesh; born: number }

/** One player's state for spawning effects, read from a snapshot. */
export interface EffectPlayer {
  x: number; y: number; z: number; scale: number; health: number;
  ticksSinceLastJump: number; airJumps: number; wall: THREE.Vector3;
}

const v3 = new THREE.Vector3();

export class PlayerEffects {
  readonly group = new THREE.Group();
  private readonly tex: Partial<Record<Img, THREE.Texture>> = {};
  private smoke: SpriteBatch | null = null;
  private jetBatch: SpriteBatch | null = null;
  private gunSmokeBatch: SpriteBatch | null = null;
  private readonly puffs: Puff[] = [];
  private readonly gunPuffs: Puff[] = [];
  // teleport sparkles (ev.io's _createTeleportParticleEffect): small ones, and the big glow
  private tpBatch: SpriteBatch | null = null;
  private tpBigBatch: SpriteBatch | null = null;
  private readonly tpPuffs: Puff[] = [];
  private readonly tpBigPuffs: Puff[] = [];
  // our hits' sparks (ev.io's SpriteEffectsRenderer._createHitSprites)
  private sparkBatch: SpriteBatch | null = null;
  private readonly sparks: Puff[] = [];
  private readonly circles: Circle[] = [];
  /** jets to draw this frame: x, y, z, size, opacity (filled by feet(), drawn by render()) */
  private jets: number[] = [];
  private readonly planeGeometry = new THREE.PlaneGeometry(1, 1);

  constructor(scene: THREE.Scene, fetchBytes: (path: string) => Promise<Uint8Array>) {
    this.group.name = "player effects";
    scene.add(this.group);
    for (const k of Object.keys(FILES) as Img[]) {
      loadPublicTexture(fetchBytes, FILES[k], k === "feet").then((t) => {
        if (k === "feet") { t.repeat.set(1 / 3, 1 / 3); this.jetBatch = new SpriteBatch(t, 32, "jump jets"); this.group.add(this.jetBatch.sprite); }
        if (k === "smoke") { this.smoke = new SpriteBatch(t, 128, "smoke"); this.group.add(this.smoke.sprite); }
        if (k === "sparks") { this.sparkBatch = new SpriteBatch(t, 32, "hit sparks", 3); this.group.add(this.sparkBatch.sprite); }
        if (k === "tpSingle") { this.tpBatch = new SpriteBatch(t, 64, "teleport sparkles"); this.group.add(this.tpBatch.sprite); }
        if (k === "tpSingle2") { this.tpBigBatch = new SpriteBatch(t, 8, "teleport glow"); this.group.add(this.tpBigBatch.sprite); }
        if (k === "gunSmoke") { this.gunSmokeBatch = new SpriteBatch(t, 32, "gun smoke"); this.group.add(this.gunSmokeBatch.sprite); }
        this.tex[k] = t;
      }).catch(() => { /* no texture, no effect (ev.io would show nothing either) */ });
    }
  }

  private puff(pos: THREE.Vector3, velocity: THREE.Vector3, size: number, rotation: number, now: number, timeScale: number, move: Puff["move"], alpha: Puff["alpha"]) {
    if (!this.smoke) return;
    this.puffs.push({ origin: pos.clone(), velocity, born: now, timeScale, ttl: 1.2, size, rotation, move, alpha });
  }

  /**
   * The local player's shot (ev.io's FirstPersonRenderer._onFire): a puff of gun smoke from the
   * muzzle, drifting forward and up, growing, gone in 2.5 s. now: local tick + subtick.
   */
  gunSmoke(pos: THREE.Vector3, forward: THREE.Vector3, now: number, timeScale: number): void {
    if (!this.gunSmokeBatch) return;
    const velocity = forward.clone().setLength(2.5);
    velocity.y += 2.6;
    this.gunPuffs.push({ origin: pos.clone(), velocity, born: now, timeScale, ttl: 2.5, size: rand(0.3, 0.38), rotation: rand(0, 2 * Math.PI),
      move: (n) => 0.02 * (-1 / (10 * n + 1) + 1), alpha: (n) => 0.45 * Math.max(1 - 2.65 * n, 0), grow: (n) => 1 + 0.2 * n });
  }

  /**
   * A teleport (ev.io, once per new tick for a player with justTeleported and health): sparkles where
   * the player was and where they are. ev.io sets USE_PARTICLE_EFFECTS_INSTEAD_OF_BIG_SPRITES, so this,
   * not its animated tp1 / tp2 sheets: per place one big glow (tp_single_2) spinning and fading, and 20
   * small sparkles (tp_single) that blink and shrink, drifting at random for 2 s.
   */
  teleport(from: THREE.Vector3, to: THREE.Vector3, scale: number, now: number, timeScale: number): void {
    for (const at of [from, to]) {
      if (this.tpBigBatch) {
        const a = rand(0, 2 * Math.PI), r = rand(0, 0.4) * scale, r1 = rand(6, 9), r2 = rand(1, 1.6), r3 = rand(0, 999), r4 = rand(-3, 3);
        this.tpBigPuffs.push({ origin: new THREE.Vector3(at.x + Math.sin(a) * r, at.y + rand(0, 2 * scale), at.z + Math.cos(a) * r), velocity: onSphere().setLength(rand(0, 1)),
          born: now, timeScale, ttl: 2, size: rand(1.5, 2.5) * scale, rotation: 0, move: (n) => n, alpha: (n) => Math.max(1 - (r1 * n - r2) ** 4, 0), spin: (n) => n * r3 + r4 });
      }
      if (this.tpBatch) for (let i = 0; i < 20; i++) {
        const a = rand(0, 2 * Math.PI), r = rand(0, 0.75) * scale, r1 = rand(3, 6), r2 = rand(1, 1.6), r3 = rand(0, 999);
        this.tpPuffs.push({ origin: new THREE.Vector3(at.x + Math.sin(a) * r, at.y + rand(0, 2.8 * scale), at.z + Math.cos(a) * r), velocity: onSphere().setLength(rand(0, 1)),
          born: now, timeScale, ttl: 2, size: rand(0.8, 1.5) * scale, rotation: Math.random() < 0.5 ? 0 : Math.PI, move: (n) => n,
          alpha: (n) => (hashString("x" + Math.floor(20 * n) + r3) < 0.33 ? 0 : 1), grow: (n) => Math.max(1 - (r1 * n - r2) ** 8, 0) });
      }
    }
  }

  /**
   * One of our predicted hits (ev.io: a local damage event): 5 sparks 0.5 m from the hit towards the
   * camera, shiny_sparks' 9 frames once (0.035-0.045 s each), 0.23-0.33 m.
   */
  hitSparks(at: THREE.Vector3, camera: THREE.Vector3, now: number, timeScale: number): void {
    if (!this.sparkBatch) return;
    const origin = at.clone().add(camera.clone().sub(at).setLength(0.5));
    for (let i = 0; i < 5; i++) {
      const d = rand(0.035, 0.045);
      this.sparks.push({ origin, velocity: new THREE.Vector3(), born: now, timeScale, ttl: 9 * d, size: 0.5 * rand(0.45, 0.65), rotation: rand(0, 2 * Math.PI),
        move: () => 0, alpha: () => 1, frame: (n) => Math.floor(n / d) % 9 });
    }
  }

  private drawPuffs(b: SpriteBatch | null, list: Puff[], now: number) {
    if (!b) return;
    b.begin();
    for (let i = 0; i < list.length; i++) {
      const p = list[i], n = (p.timeScale * (now - p.born)) / 20;
      if (n >= p.ttl) { list.splice(i--, 1); continue; }
      const k = p.move(n);
      b.add(p.origin.x + k * p.velocity.x, p.origin.y + k * p.velocity.y, p.origin.z + k * p.velocity.z, p.size * (p.grow ? p.grow(n) : 1), p.spin ? p.spin(n) : p.rotation, p.alpha(n), 1, 1, 1, p.frame ? p.frame(n) : 0);
    }
    b.end();
  }

  /** ev.io sets each puff's rotation on a material the ring shares, so the whole ring has the last one. */
  private ring(pos: THREE.Vector3, scale: number, step: number, now: number, timeScale: number) {
    let n = 0;
    for (let r = 0; r < 2 * Math.PI; r += step) n++;
    const rotation = rand(0, 2 * Math.PI);
    for (let k = 0, r = 0; k < n; k++, r += step)
      this.puff(pos, new THREE.Vector3(Math.cos(r) * scale, rand(-0.1, 0.1), Math.sin(r) * scale), rand(0.8, 1) * scale, rotation, now, timeScale, ringMove, ringAlpha);
  }

  /** Once per local tick (ev.io: isNewTick), for each player in both drawn states. now: the local tick. */
  onTick(p: EffectPlayer, now: number, timeScale: number): void {
    const pos = new THREE.Vector3(p.x, p.y, p.z);
    if (p.wall.lengthSq() > 0) this.wallJump(p, pos, now, timeScale);
    if (p.ticksSinceLastJump > 2 || p.health <= 0 || p.wall.lengthSq() !== 0) return;
    if (p.ticksSinceLastJump === 2)
      this.puff(pos.clone().setY(p.y - 0.3), new THREE.Vector3(rand(-0.2, 0.2), rand(-1.3, -1.6), rand(-0.2, 0.2)), rand(0.55, 0.65) * p.scale, rand(0, 2 * Math.PI), now, timeScale,
        (n) => 1.2 * n, (n) => Math.min(Math.max(0.4 - 0.9 * n, 0), 5 * n));
    if (p.ticksSinceLastJump === 0 && p.airJumps < 2) this.ring(pos, p.scale, 0.5, now, timeScale);
  }

  /** The frame a player lands (ev.io's model renderer, from the drawn state's position). */
  onLand(x: number, y: number, z: number, scale: number, now: number, timeScale: number): void {
    this.ring(new THREE.Vector3(x, y + 0.3, z), scale, 0.7, now, timeScale);
  }

  private wallJump(p: EffectPlayer, pos: THREE.Vector3, now: number, timeScale: number) {
    const normal = p.wall.clone();
    const u = normal.clone().setLength(-(p.scale * GAME.PLAYER_RADIUS - 0.2)).add(pos);
    u.y += GAME.PLAYER_HEIGHT * p.scale * 0.5;
    const axis = normal.clone().normalize();
    const side = new THREE.Vector3(1, 0, 0);
    if (normal.equals(side)) side.set(0, 1, 0);
    const rotation = rand(0, 2 * Math.PI);
    for (let d = 0; d < 2 * Math.PI; d += 0.5) {
      const v = new THREE.Vector3().crossVectors(normal, side).normalize().applyAxisAngle(axis, d).setLength(rand(0.9, 1.33));
      this.puff(u, v, rand(0.8, 1) * p.scale, rotation, now, timeScale, ringMove, ringAlpha);
    }
    const map = this.tex.fullCircleThick;
    if (!map) return;
    const mesh = new THREE.Mesh(this.planeGeometry, new THREE.MeshToonMaterial({ transparent: true, depthWrite: false, map }));
    mesh.layers.set(LAYER.PLAYERS);
    const z = new THREE.Vector3(0, 0, 1), h = p.wall.clone();
    if (!h.equals(z)) mesh.quaternion.setFromAxisAngle(new THREE.Vector3().crossVectors(z, h).normalize(), Math.acos(z.dot(h)));
    mesh.scale.setScalar(0.1);
    mesh.position.copy(u);
    this.group.add(mesh);
    this.circles.push({ mesh, born: now });
  }

  /**
   * The jump jets of one character, before it is animated this frame (ev.io reads the feet where the
   * last frame left them). k: the fraction of the tick (ev.io: localTickExact % 1).
   */
  feet(_owner: object, feet: [THREE.Object3D, THREE.Object3D] | null, ticksSinceLastJump: number, k: number, scale: number, timeScale: number, shown: boolean): void {
    if (!feet || !shown || !this.jetBatch || ticksSinceLastJump > 8 / timeScale) return;
    const i = ticksSinceLastJump + k, size = Math.min(1, 4 - 0.5 * i) * scale, alpha = Math.min(1, 4 - 0.5 * i);
    const frame = Math.floor(i / 0.1) % 7;
    this.tex.feet!.offset.set((frame % 3) / 3, (-1 - Math.floor(frame / 3)) / 3); // one texture for every jet, as in ev.io
    for (let s = 0; s < 2; s++) {
      feet[s].getWorldPosition(v3);
      this.jets.push(v3.x, v3.y - 0.5, v3.z, size, alpha);
    }
  }

  /** Kept for callers; jets hold nothing per character any more. */
  dropFeet(_owner: object): void {}

  /** Every frame, after feet(). now: local tick + subtick. */
  render(now: number): void {
    if (this.gunSmokeBatch) {
      const b = this.gunSmokeBatch;
      b.begin();
      for (let i = 0; i < this.gunPuffs.length; i++) {
        const p = this.gunPuffs[i], n = (p.timeScale * (now - p.born)) / 20;
        if (n >= p.ttl) { this.gunPuffs.splice(i--, 1); continue; }
        const k = p.move(n);
        b.add(p.origin.x + k * p.velocity.x, p.origin.y + k * p.velocity.y, p.origin.z + k * p.velocity.z, p.size * p.grow!(n), p.rotation, p.alpha(n));
      }
      b.end();
    }
    if (this.smoke) {
      this.smoke.begin();
      for (let i = 0; i < this.puffs.length; i++) {
        const p = this.puffs[i], n = (p.timeScale * (now - p.born)) / 20;
        if (n >= p.ttl) { this.puffs.splice(i--, 1); continue; }
        const k = p.move(n);
        this.smoke.add(p.origin.x + k * p.velocity.x, p.origin.y + k * p.velocity.y, p.origin.z + k * p.velocity.z, p.size, p.rotation, p.alpha(n));
      }
      this.smoke.end();
    }
    this.drawPuffs(this.tpBigBatch, this.tpBigPuffs, now);
    this.drawPuffs(this.sparkBatch, this.sparks, now);
    this.drawPuffs(this.tpBatch, this.tpPuffs, now);
    if (this.jetBatch) {
      this.jetBatch.begin();
      const j = this.jets;
      for (let i = 0; i < j.length; i += 5) this.jetBatch.add(j[i], j[i + 1], j[i + 2], j[i + 3], 0, j[i + 4]);
      this.jetBatch.end();
    }
    this.jets = [];
    for (let i = this.circles.length - 1; i >= 0; i--) {
      const c = this.circles[i], d = now - c.born;
      if (d > 9) { (c.mesh.material as THREE.Material).dispose(); c.mesh.removeFromParent(); this.circles.splice(i, 1); }
      else { c.mesh.scale.setScalar(0.85 * d); (c.mesh.material as THREE.Material).opacity = 0.4 * Math.max(1 - 0.15 * d, 0); }
    }
  }

  get count(): number { return this.puffs.length + this.circles.length + this.tpPuffs.length + this.tpBigPuffs.length; }
}

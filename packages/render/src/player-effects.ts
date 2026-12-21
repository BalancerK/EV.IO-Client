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

/** A texture from ev.io's public img folder, as its TextureLoader made it (flipped, clamped, mipmapped). */
export async function loadPublicTexture(fetchBytes: (path: string) => Promise<Uint8Array>, file: string, repeat = false): Promise<THREE.Texture> {
  const b = await fetchBytes(GAME.PUBLIC_DIR + "img/" + file);
  const bitmap = await createImageBitmap(new Blob([b as BlobPart], { type: "image/png" }), { imageOrientation: "flipY", premultiplyAlpha: "none", colorSpaceConversion: "none" });
  const t = new THREE.Texture(bitmap);
  t.flipY = false; t.colorSpace = THREE.NoColorSpace; t.needsUpdate = true;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

type Img = "smoke" | "feet" | "fullCircleThick";
const FILES: Record<Img, string> = { smoke: "smoke.png", feet: "feet_propulsor.png", fullCircleThick: "fullCircleThick.png" };
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const ringMove = (n: number) => 1.5 * (-1 / (8 * n + 1) + 1);
const ringAlpha = (n: number) => Math.min(Math.max(0.3 - 0.6 * n, 0), 5 * n);

interface Puff {
  sprite: THREE.Sprite; origin: THREE.Vector3; velocity: THREE.Vector3; born: number; timeScale: number; ttl: number;
  move: (n: number) => number; alpha: (n: number) => number; ownsMaterial: boolean;
}
interface Circle { mesh: THREE.Mesh; born: number }
interface Jets { sprites: [THREE.Sprite, THREE.Sprite] }

/** One player's state for spawning effects, read from a snapshot. */
export interface EffectPlayer {
  x: number; y: number; z: number; scale: number; health: number;
  ticksSinceLastJump: number; airJumps: number; wall: THREE.Vector3;
}

export class PlayerEffects {
  readonly group = new THREE.Group();
  private readonly tex: Partial<Record<Img, THREE.Texture>> = {};
  private readonly puffs: Puff[] = [];
  private readonly circles: Circle[] = [];
  private readonly jets = new Map<object, Jets>();
  private readonly planeGeometry = new THREE.PlaneGeometry(1, 1);

  constructor(scene: THREE.Scene, fetchBytes: (path: string) => Promise<Uint8Array>) {
    this.group.name = "player effects";
    scene.add(this.group);
    for (const k of Object.keys(FILES) as Img[]) {
      loadPublicTexture(fetchBytes, FILES[k], k === "feet").then((t) => {
        if (k === "feet") t.repeat.set(1 / 3, 1 / 3);
        this.tex[k] = t;
      }).catch(() => { /* no texture, no effect (ev.io would show nothing either) */ });
    }
  }

  private material(img: Img): THREE.SpriteMaterial | null {
    const map = this.tex[img];
    return map ? new THREE.SpriteMaterial({ map, transparent: true, depthWrite: false }) : null;
  }

  private puff(material: THREE.SpriteMaterial, ownsMaterial: boolean, pos: THREE.Vector3, velocity: THREE.Vector3, scale: number, now: number, timeScale: number, move: Puff["move"], alpha: Puff["alpha"]) {
    const sprite = new THREE.Sprite(material);
    sprite.layers.set(LAYER.PLAYERS);
    sprite.scale.setScalar(scale);
    material.rotation = rand(0, 2 * Math.PI); // ev.io sets it per sprite, on a material the ring shares: the last one wins
    this.group.add(sprite);
    const p: Puff = { sprite, origin: pos.clone(), velocity, born: now, timeScale, ttl: 1.2, move, alpha, ownsMaterial };
    this.puffs.push(p);
    this.renderPuff(p, now);
  }

  private ring(pos: THREE.Vector3, scale: number, step: number, now: number, timeScale: number) {
    const m = this.material("smoke");
    if (!m) return;
    for (let r = 0; r < 2 * Math.PI; r += step)
      this.puff(m, r === 0, pos, new THREE.Vector3(Math.cos(r) * scale, rand(-0.1, 0.1), Math.sin(r) * scale), rand(0.8, 1) * scale, now, timeScale, ringMove, ringAlpha);
  }

  /** Once per local tick (ev.io: isNewTick), for each player in both drawn states. now: the local tick. */
  onTick(p: EffectPlayer, now: number, timeScale: number): void {
    const pos = new THREE.Vector3(p.x, p.y, p.z);
    if (p.wall.lengthSq() > 0) this.wallJump(p, pos, now, timeScale);
    if (p.ticksSinceLastJump > 2 || p.health <= 0 || p.wall.lengthSq() !== 0) return;
    if (p.ticksSinceLastJump === 2) {
      const m = this.material("smoke");
      if (m) this.puff(m, true, pos.clone().setY(p.y - 0.3), new THREE.Vector3(rand(-0.2, 0.2), rand(-1.3, -1.6), rand(-0.2, 0.2)), rand(0.55, 0.65) * p.scale, now, timeScale,
        (n) => 1.2 * n, (n) => Math.min(Math.max(0.4 - 0.9 * n, 0), 5 * n));
    }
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
    const m = this.material("smoke");
    if (m) {
      const axis = normal.clone().normalize();
      const side = new THREE.Vector3(1, 0, 0);
      if (normal.equals(side)) side.set(0, 1, 0);
      for (let d = 0; d < 2 * Math.PI; d += 0.5) {
        const v = new THREE.Vector3().crossVectors(normal, side).normalize().applyAxisAngle(axis, d).setLength(rand(0.9, 1.33));
        this.puff(m, d === 0, u, v, rand(0.8, 1) * p.scale, now, timeScale, ringMove, ringAlpha);
      }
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

  private renderPuff(p: Puff, now: number): boolean {
    const n = (p.timeScale * (now - p.born)) / 20;
    const k = p.move(n);
    p.sprite.position.set(p.origin.x + k * p.velocity.x, p.origin.y + k * p.velocity.y, p.origin.z + k * p.velocity.z);
    p.sprite.material.opacity = p.alpha(n);
    if (n < p.ttl) return true;
    if (p.ownsMaterial) p.sprite.material.dispose();
    p.sprite.removeFromParent();
    return false;
  }

  /**
   * The jump jets of one character, before it is animated this frame (ev.io reads the feet where the
   * last frame left them). k: the fraction of the tick (ev.io: localTickExact % 1).
   */
  feet(owner: object, feet: [THREE.Object3D, THREE.Object3D] | null, ticksSinceLastJump: number, k: number, scale: number, timeScale: number, shown: boolean): void {
    let j = this.jets.get(owner);
    if (!feet) return;
    if (!j) {
      const a = this.material("feet"), b = this.material("feet");
      if (!a || !b) return;
      const sprites = [new THREE.Sprite(a), new THREE.Sprite(b)] as [THREE.Sprite, THREE.Sprite];
      for (const s of sprites) { s.layers.set(LAYER.PLAYERS); s.visible = false; this.group.add(s); }
      this.jets.set(owner, (j = { sprites }));
    }
    if (!shown || ticksSinceLastJump > 8 / timeScale) { j.sprites[0].visible = j.sprites[1].visible = false; return; }
    const i = ticksSinceLastJump + k, size = Math.min(1, 4 - 0.5 * i) * scale, alpha = Math.min(1, 4 - 0.5 * i);
    const frame = Math.floor(i / 0.1) % 7;
    const map = this.tex.feet!;
    map.offset.set((frame % 3) / 3, (-1 - Math.floor(frame / 3)) / 3); // one texture for every jet, as in ev.io
    for (let s = 0; s < 2; s++) {
      const sp = j.sprites[s];
      feet[s].getWorldPosition(sp.position);
      sp.position.y -= 0.5;
      sp.scale.setScalar(size);
      sp.material.opacity = alpha;
      sp.visible = true;
    }
  }

  dropFeet(owner: object): void {
    const j = this.jets.get(owner);
    if (!j) return;
    for (const s of j.sprites) { s.material.dispose(); s.removeFromParent(); }
    this.jets.delete(owner);
  }

  /** Every frame. now: local tick + subtick. */
  render(now: number): void {
    for (let i = 0; i < this.puffs.length; i++) if (!this.renderPuff(this.puffs[i], now)) this.puffs.splice(i--, 1);
    for (let i = this.circles.length - 1; i >= 0; i--) {
      const c = this.circles[i], d = now - c.born;
      if (d > 9) { (c.mesh.material as THREE.Material).dispose(); c.mesh.removeFromParent(); this.circles.splice(i, 1); }
      else { c.mesh.scale.setScalar(0.85 * d); (c.mesh.material as THREE.Material).opacity = 0.4 * Math.max(1 - 0.15 * d, 0); }
    }
  }

  get count(): number { return this.puffs.length + this.circles.length; }
}

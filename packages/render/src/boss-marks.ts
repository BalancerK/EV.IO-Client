// What ev.io draws for a boss (survival) besides its model (1-7-1 BarsAndDamageRenderer and the model
// renderer's death), batched:
// - skull.png on its name tag while its head is in view but behind something: over walls, opacity 0.8,
//   max(12 × the tag's height, 4.5) m large; looked up once a tick;
// - its death instead of a ragdoll: the 5 × 5 explosion sheet, 11.8-12.7 m × scale, 0.055 s a picture
//   (with "disable big animated sprites" one white light fading in a second), and a sphere of smoke
//   puffs thrown out, 5.7-7 m × scale, gone in 3 s.
import * as THREE from "three/webgpu";
import { loadPublicTexture } from "./player-effects.ts";
import { SpriteBatch } from "./sprite-batch.ts";
import { LAYER } from "./look.ts";

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const FRAMES = 25, FRAME = 0.055, SMOKE_SECONDS = 3;
interface Blast { at: THREE.Vector3; born: number; size: number; rotation: number }
interface Puff { at: THREE.Vector3; dir: THREE.Vector3; born: number; size: number; rotation: number }

export class BossMarks {
  readonly group = new THREE.Group();
  /** ev.io's noBigAnimatedSprites */
  noBigSprites = false;
  private skullMap: THREE.Texture | null = null;
  private readonly skulls = new Map<string, { sprite: THREE.Sprite; used: boolean; hidden: boolean }>();
  private sheet: SpriteBatch | null = null;
  private plain: SpriteBatch | null = null;
  private smoke: SpriteBatch | null = null;
  private blasts: Blast[] = [];
  private puffs: Puff[] = [];

  constructor(fetchBytes: (path: string) => Promise<Uint8Array>) {
    this.group.name = "boss marks";
    const load = (file: string, use: (t: THREE.Texture) => void) => { loadPublicTexture(fetchBytes, file).then(use).catch(() => { /* not drawn */ }); };
    load("skull.png", (t) => { this.skullMap = t; });
    load("explosion_radial2.png", (t) => { this.group.add((this.sheet = new SpriteBatch(t, 2, "boss explosion", 5)).sprite); });
    load("fairy.png", (t) => { this.group.add((this.plain = new SpriteBatch(t, 2, "boss explosion, plain")).sprite); });
    load("smoke.png", (t) => { this.group.add((this.smoke = new SpriteBatch(t, 32, "boss smoke")).sprite); });
  }

  begin() { for (const s of this.skulls.values()) s.used = false; }

  /** A living boss with a tag. at: the tag's place; tagHeight: its size; occluded: asked once a tick. */
  boss(id: string, x: number, y: number, z: number, tagHeight: number, newTick: boolean, occluded: () => boolean) {
    if (!this.skullMap) return;
    let s = this.skulls.get(id);
    const fresh = !s;
    if (!s) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.skullMap, transparent: true, depthWrite: false, depthTest: false, opacity: 0.8, fog: false }));
      sprite.layers.set(LAYER.PLAYERS); sprite.renderOrder = 1;
      this.group.add(sprite);
      this.skulls.set(id, (s = { sprite, used: true, hidden: false }));
    }
    s.used = true;
    if (newTick || fresh) s.hidden = occluded();
    s.sprite.visible = s.hidden;
    s.sprite.position.set(x, y, z);
    s.sprite.scale.setScalar(Math.max(12 * tagHeight, 4.5));
  }

  /** A boss killed in view. feet: its model's place; now: the local tick. */
  death(feet: THREE.Vector3, scale: number, now: number) {
    const at = feet.clone(); at.y += 0.5 * scale;
    this.blasts.push({ at, born: now, size: rand(11.8, 12.7) * scale, rotation: rand(0, 2 * Math.PI) });
    for (let c = 0; c < Math.PI; c += rand(0.3, 0.35) * Math.PI)
      for (let r = 0; r < 2 * Math.PI * Math.sin(c); r += rand(0.55, 0.65) * Math.PI)
        this.puffs.push({ at, dir: new THREE.Vector3(Math.sin(c) * Math.cos(r), Math.cos(c), Math.sin(c) * Math.sin(r)).setLength(1.5 * scale), born: now, size: rand(5.7, 7) * scale, rotation: rand(0, 2 * Math.PI) });
  }

  /** Every frame, after the bosses. now: local tick + subtick; timeScale: the room's. */
  end(now: number, timeScale: number) {
    for (const [id, s] of this.skulls) if (!s.used) { s.sprite.removeFromParent(); s.sprite.material.dispose(); this.skulls.delete(id); }
    const age = (born: number) => Math.max(0, (timeScale * (now - born)) / 20);
    this.blasts = this.blasts.filter((b) => age(b.born) < FRAMES * FRAME);
    this.puffs = this.puffs.filter((p) => age(p.born) < SMOKE_SECONDS);
    if (this.smoke) {
      this.smoke.begin();
      for (const p of this.puffs) {
        const n = age(p.born), grow = 1 - 1 / (100 * n + 1), out = 2.25 * grow;
        this.smoke.add(p.at.x + p.dir.x * out, p.at.y + p.dir.y * out, p.at.z + p.dir.z * out, p.size * grow, p.rotation, 0.4 * Math.max(1 - 0.35 * n, 0));
      }
      this.smoke.end();
    }
    this.sheet?.begin(); this.plain?.begin();
    for (const b of this.blasts) {
      const n = age(b.born);
      if (!this.noBigSprites) this.sheet?.add(b.at.x, b.at.y, b.at.z, b.size, b.rotation, 1, 1, 1, 1, Math.floor(n / FRAME));
      else if (n < 1) this.plain?.add(b.at.x, b.at.y, b.at.z, b.size, b.rotation, 1 - n);
    }
    this.sheet?.end(); this.plain?.end();
  }
}

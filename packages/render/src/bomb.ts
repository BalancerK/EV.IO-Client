// ev.io's BombRenderer (search and destroy): the bomb lying on the map, dropped or planted, its weapon
// model under a white light sprite (7 large ± 0.5, turning, opacity 0.4 ± 0.03), between two states.
// Planted, it blinks at every beep: a red circle 0.3 of the way to the camera, 1.4 to 1.65 large and
// growing 6 a second, gone in a third of a second. When it goes off: the 5 × 5 explosion sheet, 95 m
// large, 0.065 s a picture, rising 1 m a second; with ev.io's "disable big animated sprites" (its
// noBigAnimatedSprites) one white light of that size instead, fading in a second.
import * as THREE from "three/webgpu";
import type { WeaponTemplate } from "./held-weapon.ts";
import { LAYER } from "./look.ts";
import { SpriteBatch } from "./sprite-batch.ts";

type At = [number, number, number];
const BLAST_FRAMES = 25, BLAST_FRAME = 0.065;
export class Bomb {
  readonly group = new THREE.Group();
  /** the blinks and the explosion: in the world, not on the bomb */
  readonly effects = new THREE.Group();
  private readonly blinks: { x: number; y: number; z: number; size: number; at: number }[] = [];
  private blast: { x: number; y: number; z: number; at: number } | null = null;
  private readonly last = new THREE.Vector3();
  private circle: SpriteBatch | null = null;
  private sheet: SpriteBatch | null = null;
  private plain: SpriteBatch | null = null;
  /** ev.io's noBigAnimatedSprites */
  noBigSprites = false;
  private asked = false;
  private readonly light: THREE.Sprite;
  /** ev.io's second light, on the planted bomb */
  private readonly light2: THREE.Sprite;
  private readonly loadModel: () => Promise<WeaponTemplate | null> | null;

  /** loadModel: null while the weapon list is not in yet (asked again) */
  constructor(loadModel: () => Promise<WeaponTemplate | null> | null, glow: Promise<THREE.Texture | null>, circle: Promise<THREE.Texture | null>, sheet: Promise<THREE.Texture | null>, fairy: Promise<THREE.Texture | null>) {
    this.loadModel = loadModel;
    this.effects.name = "bomb effects";
    circle.then((t) => { if (t) this.effects.add((this.circle = new SpriteBatch(t, 4, "bomb blink")).sprite); }).catch(() => {});
    sheet.then((t) => { if (t) this.effects.add((this.sheet = new SpriteBatch(t, 1, "bomb explosion", 5)).sprite); }).catch(() => {});
    fairy.then((t) => { if (t) this.effects.add((this.plain = new SpriteBatch(t, 1, "bomb explosion, plain")).sprite); }).catch(() => {});
    this.group.name = "bomb"; this.group.visible = false;
    const m = new THREE.SpriteMaterial({ depthWrite: false, transparent: true, opacity: 0.5 });
    glow.then((t) => { if (t) { m.map = t; m.needsUpdate = true; } }).catch(() => {});
    this.light = new THREE.Sprite(m); this.light.layers.set(LAYER.PLAYERS);
    this.light2 = new THREE.Sprite(m); this.light2.layers.set(LAYER.PLAYERS); this.light2.visible = false;
    this.group.add(this.light, this.light2);
  }

  /** A new state in which the bomb blinks or goes off; now: seconds of the room's time; at: where, if it still lies there. */
  event(kind: "blink" | "explode", at: At | null, eye: THREE.Vector3, now: number) {
    if (at) this.last.set(at[0], at[1], at[2]);
    const p = this.last;
    if (kind === "explode") this.blast = { x: p.x, y: p.y, z: p.z, at: now };
    else this.blinks.push({ x: p.x + (eye.x - p.x) * 0.3, y: p.y + (eye.y - p.y) * 0.3, z: p.z + (eye.z - p.z) * 0.3, size: 1.4 + Math.random() * 0.25, at: now });
  }

  /** The blinks and the explosion, every frame; now as in event(). */
  drawEffects(now: number) {
    while (this.blinks.length && now - this.blinks[0].at > 1 / 3) this.blinks.shift();
    if (this.circle) {
      this.circle.begin();
      for (const b of this.blinks) { const n = now - b.at; this.circle.add(b.x, b.y, b.z, b.size * (1 + 6 * n), 0, 0.25 * Math.max(1 - 3 * n, 0), 1, 0, 0); }
      this.circle.end();
    }
    if (this.blast && now - this.blast.at >= BLAST_FRAMES * BLAST_FRAME) this.blast = null;
    if (this.plain) {
      const b = this.noBigSprites ? this.blast : null, n = b ? now - b.at : 1;
      this.plain.begin();
      if (b && n < 1) this.plain.add(b.x, b.y + n, b.z, 95, 0, Math.min(1, 1 - n));
      this.plain.end();
    }
    if (this.sheet) {
      const b = this.noBigSprites ? null : this.blast;
      this.sheet.begin();
      if (b) this.sheet.add(b.x, b.y + (now - b.at), b.z, 95, 0, 1, 1, 1, 1, Math.floor(Math.max(0, now - b.at) / BLAST_FRAME));
      this.sheet.end();
    }
  }

  frame(cur: At | null, prev: At | null, lerp: number, tickExact: number, planted: boolean) {
    this.group.visible = !!cur;
    if (!cur) return;
    if (!this.asked) {
      const p = this.loadModel();
      if (p) { this.asked = true; p.then((t) => { if (t) this.group.add(t.object.clone()); }).catch(() => {}); }
    }
    const a = prev ?? cur;
    this.group.position.set(a[0] + (cur[0] - a[0]) * lerp, a[1] + (cur[1] - a[1]) * lerp, a[2] + (cur[2] - a[2]) * lerp);
    this.light2.visible = planted;
    this.light2.scale.setScalar(7 + 0.5 * Math.sin(0.1932744 * tickExact));
    this.light.scale.setScalar(7 + 0.5 * Math.sin(0.1932744 * tickExact));
    const m = this.light.material as THREE.SpriteMaterial;
    m.rotation = 0.131566 * tickExact; m.opacity = 0.4 + 0.03 * Math.sin(0.2452 * tickExact);
  }
}

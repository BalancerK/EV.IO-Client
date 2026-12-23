// ev.io's FairyRenderer: specks drifting around the camera, 30 m out at most (fading over the last
// quarter, and moved to the other side once past it). A map with roomParams.snow has 1000 snowflakes,
// with rain 1000 raindrops, else 50 fairies; none with the "disable fairy" setting. Each new tick they
// drift (a random walk, snow and rain with a shared wind), fairies flicker, new ones fade in over 35
// ticks, and an explosion (a projectile gone) pushes those within its area + 4 m away. Drawn between
// ticks. ev.io's raindrops are crossed planes; ours are sprites (one batch for all, cheaper). A room
// with roomParams.dust also has ev.io's WindRenderer: 65 large faint dust clouds (6 to 10 m) turning and
// blown by a wind (0.8 to 1.3 m a tick), which then blows the fairies too, at 0.35 of it.
import * as THREE from "three/webgpu";
import { SpriteBatch } from "./sprite-batch.ts";
import { loadPublicTexture } from "./player-effects.ts";

interface Config { minAlpha: number; maxAlpha: number; count: number; /** turns by up to this a tick */ spin?: number; maxSpeed: number; minSpeedY: number; maxSpeedY: number; scaleMin: number; scaleMax: number; file: string; globalSpeed: boolean; flicker: boolean; range: number }
const CONFIGS: Record<"fairy" | "snow" | "rain" | "dust", Config> = {
  fairy: { minAlpha: 0.14, maxAlpha: 0.35, count: 50, maxSpeed: 0.05, minSpeedY: -0.05, maxSpeedY: 0.05, scaleMin: 0.48, scaleMax: 0.96, file: "fairy.png", globalSpeed: false, flicker: true, range: 30 },
  snow: { minAlpha: 0.4, maxAlpha: 0.5, count: 1000, maxSpeed: 0.02, minSpeedY: -0.05, maxSpeedY: -0.03, scaleMin: 0.096, scaleMax: 0.192, file: "snowflake_small.png", globalSpeed: true, flicker: false, range: 30 },
  dust: { minAlpha: 0.02, maxAlpha: 0.035, count: 65, maxSpeed: 0.05, minSpeedY: -0.05, maxSpeedY: 0.05, scaleMin: 6, scaleMax: 10, file: "dust.png", globalSpeed: false, flicker: false, range: 30, spin: 0.1 },
  rain: { minAlpha: 0.25, maxAlpha: 0.3, count: 1000, maxSpeed: 0.01, minSpeedY: -0.4, maxSpeedY: -0.35, scaleMin: 0.025, scaleMax: 0.03, file: "raindrop.png", globalSpeed: true, flicker: false, range: 5 },
};
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const WIND_MAX = 0.04;

/** ev.io's wind in a dusty room: a random walk, 0.8 to 1.3 across and at most 0.3 up or down. */
export class DustWind {
  readonly v = new THREE.Vector3(rand(-1, 1), rand(-0.1, 0.1), rand(-1, 1));
  step() {
    const v = this.v;
    v.set(v.x + rand(-0.002, 0.002), Math.max(-0.3, Math.min(0.3, v.y + rand(-0.002, 0.002))), v.z + rand(-0.002, 0.002));
    const l = Math.hypot(v.x, v.z), k = l > 1.3 ? 1.3 / l : l < 0.8 && l > 0 ? 0.8 / l : 1;
    v.x *= k; v.z *= k;
  }
}

interface Fairy { pos: THREE.Vector3; pos0: THREE.Vector3; vel: THREE.Vector3; born: number; alpha: number; size: number; rotation: number; rotation0: number; spin: number; rel: THREE.Vector3; opacity: number }

export class Fairies {
  readonly group = new THREE.Group();
  private readonly batches = new Map<string, SpriteBatch | null>();
  private readonly list: Fairy[] = [];
  private readonly pushes: { f: Fairy; v: THREE.Vector3 }[] = [];
  private readonly wind = new THREE.Vector3();
  private config: Config = CONFIGS.fairy;

  private readonly fetchBytes: (path: string) => Promise<Uint8Array>;
  constructor(fetchBytes: (path: string) => Promise<Uint8Array>) {
    this.fetchBytes = fetchBytes;
    this.group.name = "fairies";
  }

  private batch(file: string): SpriteBatch | null {
    if (!this.batches.has(file)) {
      this.batches.set(file, null);
      loadPublicTexture(this.fetchBytes, file).then((t) => { const b = new SpriteBatch(t, 1000, "fairies " + file); this.batches.set(file, b); this.group.add(b.sprite); }).catch(() => {});
    }
    return this.batches.get(file) ?? null;
  }

  /**
   * Each new tick. kind: the room's (snow, rain, else fairies); off: the player's "disable fairy";
   * eye: the camera; gone: explosions this tick (where, and the weapon's area).
   */
  /** blow: a wind moving them by (x, y, z) this tick (instead of their own) */
  tick(kind: "fairy" | "snow" | "rain" | "dust", off: boolean, eye: THREE.Vector3, localTick: number, gone: { x: number; y: number; z: number; aoe: number }[], blow?: { x: number; y: number; z: number }) {
    const next = CONFIGS[kind];
    if (next !== this.config) { this.config = next; this.list.length = 0; this.pushes.length = 0; }
    const c = this.config, rangeSq = c.range * c.range, lossStart = (0.75 * c.range) ** 2, lossRange = rangeSq - lossStart;
    for (const e of gone) {
      const r2 = (e.aoe + 4) ** 2, at = new THREE.Vector3(e.x, e.y, e.z);
      for (const f of this.list) if (f.pos.distanceToSquared(at) < r2) {
        const d = f.pos.distanceTo(at);
        this.pushes.push({ f, v: f.pos.clone().sub(at).setLength(((e.aoe + 4 - d) / (e.aoe + 4)) * 4) });
      }
    }
    for (const f of this.list) {
      f.pos0.copy(f.pos); f.pos.add(f.vel);
      f.rotation0 = f.rotation; f.rotation += f.spin;
      if (blow) { f.pos.x += blow.x; f.pos.y += blow.y; f.pos.z += blow.z; }
      else if (c.globalSpeed) { f.pos.x += this.wind.x; f.pos.z += this.wind.z; }
      const d2 = f.pos.distanceToSquared(eye);
      f.vel.x = Math.max(-c.maxSpeed, Math.min(c.maxSpeed, f.vel.x + rand(-0.005, 0.005)));
      f.vel.y = Math.max(c.minSpeedY, Math.min(c.maxSpeedY, f.vel.y + rand(-0.005, 0.005)));
      f.vel.z = Math.max(-c.maxSpeed, Math.min(c.maxSpeed, f.vel.z + rand(-0.005, 0.005)));
      if (c.flicker) f.alpha = Math.max(c.minAlpha, Math.min(c.maxAlpha, f.alpha + rand(-0.05, 0.05)));
      f.opacity = f.born + 40 > localTick ? Math.max(f.alpha * Math.min((localTick - f.born) / 35, c.maxAlpha), 0) : f.alpha;
      if (d2 > lossStart) f.opacity *= Math.max((rangeSq - d2) / lossRange, 0);
      if (d2 > rangeSq) {
        if (f.rel.lengthSq() > rangeSq) f.rel.setLength(c.range - 0.5);
        f.pos.copy(eye).addScaledVector(f.rel, -1); f.pos0.copy(f.pos);
      }
      f.rel.copy(f.pos).sub(eye);
    }
    for (let i = 0; i < this.pushes.length; i++) {
      const p = this.pushes[i];
      p.f.pos.add(p.v);
      const l = p.v.length();
      if (l > 0.33) p.v.setLength(l - 0.33); else this.pushes.splice(i--, 1);
    }
    const want = off ? 0 : c.count;
    while (this.list.length < want) {
      const angle = c === CONFIGS.rain ? 0 : Math.random() * Math.PI * 2, pos = new THREE.Vector3().setFromSphericalCoords(Math.cbrt(Math.random()) * c.range, Math.acos(2 * Math.random() - 1), rand(0, 2 * Math.PI)).add(eye);
      this.list.push({ pos, pos0: pos.clone(), vel: new THREE.Vector3(rand(-c.maxSpeed, c.maxSpeed), rand(-c.maxSpeed, c.maxSpeed), rand(-c.maxSpeed, c.maxSpeed)), born: localTick, alpha: rand(c.minAlpha, c.maxAlpha), size: rand(c.scaleMin, c.scaleMax), rotation: angle, rotation0: angle, spin: c.spin ? rand(-c.spin, c.spin) : 0, rel: pos.clone().sub(eye), opacity: 0.001 });
    }
    if (this.list.length > want) this.list.length = want;
    if (c.globalSpeed) {
      const w = this.wind, k = (v: number) => Math.max(-WIND_MAX, Math.min(WIND_MAX, v + rand(-0.002, 0.002)));
      w.set(k(w.x), k(w.y), k(w.z));
    }
  }

  /** Every frame: placed between the last two ticks. */
  frame(lerp: number) {
    const b = this.batch(this.config.file);
    for (const [file, other] of this.batches) if (other && file !== this.config.file) { other.begin(); other.end(); }
    if (!b) return;
    b.begin();
    for (const f of this.list) {
      if (f.opacity <= 0) continue;
      b.add(f.pos0.x + (f.pos.x - f.pos0.x) * lerp, f.pos0.y + (f.pos.y - f.pos0.y) * lerp, f.pos0.z + (f.pos.z - f.pos0.z) * lerp, f.size, f.rotation0 + (f.rotation - f.rotation0) * lerp, f.opacity);
    }
    b.end();
  }
}

// What ev.io draws on and around players besides their models (1-7-1 PlayerAnimationController,
// PersonalEffectsRenderer, TeleporterRenderer, the model renderer's death), batched:
// - the spawn shield (invincibleCountdown > 0; not on our own body in first person): shield.png, a 5x5
//   sheet at 1.33 frames a tick, 2.4 × 4.7 (× scale), 1.2 m up and 1 m towards the camera, opacity
//   min(0.33 × (countdown − tick fraction), 1);
// - the blinded mark over a flashed player's head (not ours): blind.png 3.9 m up, the flash's alpha;
// - our homing lock on a player: aimlock.png at their crouched head height (2.86 × scale), shrinking
//   from 50 to 3.4 as the lock settles, turning 0.14 rad a tick, over walls;
// - a death by a shocking weapon: electric_explosion.png (4x4, a random frame and turn each frame),
//   2.8-3 large, 1.6 m up and a fifth of the way to the camera, 1.4 s;
// - the map's teleporters: rising fairy sparkles (more when near), a big one every 14 ticks, an
//   electric flicker every 60, and on a use an electric burst, 7 falling fairies, the sparkles thrown
//   out; green sparkles around a player being revived;
// - the resurrection mark over a dead teammate (modes that revive): resurrect.png turning and bobbing,
//   a green glow, a pulsing green ring on the ground.
// ev.io's armour bubble is off in its build (SHOW_ARMOR_BUBBLE).
import * as THREE from "three/webgpu";
import { SpriteBatch } from "./sprite-batch.ts";
import { loadPublicTexture } from "./player-effects.ts";
import { hashString } from "../../physics/src/shots.ts";
import { LAYER } from "./look.ts";

const rand = (a: number, b: number) => a + Math.random() * (b - a);
type Img = "shield" | "blind" | "lock" | "electric" | "fairy" | "resurrect" | "circle";
const FILES: Record<Img, string> = { shield: "shield.png", blind: "blind.png", lock: "aimlock.png", electric: "electric_explosion.png", fairy: "fairy.png", resurrect: "resurrect.png", circle: "fullCircleThick.png" };

interface Spark { origin: THREE.Vector3; born: number; angle: number; spin: number; rise: number; spread: number; alpha: number; size: number; pad: number; green: boolean; padUse: number }
interface Burst { at: THREE.Vector3; born: number; ttl: number; size: number; rotation: number; frameTime: number; alpha: (n: number) => number; random?: boolean }
interface Fall { pos: THREE.Vector3; prev: THREE.Vector3; v: THREE.Vector3; born: number; tick: number; gravity: number; size: number; rotation: number; r1: number }
interface Revive { icon: THREE.Mesh; glow: THREE.Sprite; ring: THREE.Mesh; used: boolean }

export class PlayerMarks {
  readonly group = new THREE.Group();
  private readonly tex: Partial<Record<Img, THREE.Texture>> = {};
  private shield: SpriteBatch | null = null;
  private blind: SpriteBatch | null = null;
  private electric: SpriteBatch | null = null;
  private fairies: SpriteBatch | null = null;
  private lock: THREE.Sprite | null = null;
  private lockSlot = -1;
  private lockSince = -99999;
  private readonly sparks: Spark[] = [];
  private readonly bursts: Burst[] = [];
  private readonly falls: Fall[] = [];
  private readonly revives = new Map<string, Revive>();
  private readonly plane = new THREE.PlaneGeometry(1, 1);

  constructor(fetchBytes: (path: string) => Promise<Uint8Array>) {
    this.group.name = "player marks";
    for (const k of Object.keys(FILES) as Img[]) {
      loadPublicTexture(fetchBytes, FILES[k], k === "shield" || k === "electric").then((t) => {
        this.tex[k] = t;
        if (k === "shield") { this.shield = new SpriteBatch(t, 16, "spawn shields", 5, 4.7 / 2.4); this.group.add(this.shield.sprite); }
        if (k === "blind") { this.blind = new SpriteBatch(t, 16, "blinded marks"); this.group.add(this.blind.sprite); }
        if (k === "electric") { this.electric = new SpriteBatch(t, 16, "electric", 4); this.group.add(this.electric.sprite); }
        if (k === "fairy") { this.fairies = new SpriteBatch(t, 128, "fairies"); this.group.add(this.fairies.sprite); }
        if (k === "lock") {
          const m = new THREE.SpriteMaterial({ map: t, depthWrite: false, depthTest: false, transparent: true });
          this.lock = new THREE.Sprite(m); this.lock.visible = false; this.lock.renderOrder = 1; this.lock.layers.set(LAYER.PLAYERS);
          this.group.add(this.lock);
        }
      }).catch(() => { /* not drawn */ });
    }
  }

  begin() { this.shield?.begin(); this.blind?.begin(); for (const r of this.revives.values()) r.used = false; }

  /** A drawn living player. at: the model's feet; shieldShown: not our own body seen from inside. */
  player(at: THREE.Vector3, scale: number, invincible: number, shieldShown: boolean, blindAlpha: number, camera: THREE.Vector3, tickExact: number) {
    if (this.shield && invincible > 0 && shieldShown) {
      const p = at.clone(); p.y += 1.2;
      p.add(camera.clone().sub(p).setLength(1));
      const frame = Math.floor(1.33 * tickExact) % 25;
      this.shield.add(p.x, p.y, p.z, 2.4 * scale, 0, Math.min(0.33 * (invincible - (tickExact % 1)), 1), 1, 1, 1, frame);
    }
    if (this.blind && blindAlpha > 0) this.blind.add(at.x, at.y + 3.9, at.z, 1, 0, blindAlpha);
  }

  /** A dead teammate in a mode that revives (ev.io's _renderResurrectionIcon), by player id. */
  deadTeammate(id: string, at: THREE.Vector3, tickExact: number) {
    if (!this.tex.resurrect || !this.tex.fairy || !this.tex.circle) return;
    let r = this.revives.get(id);
    if (!r) {
      const icon = new THREE.Mesh(this.plane, new THREE.MeshBasicMaterial({ map: this.tex.resurrect, transparent: true, depthWrite: false, side: THREE.DoubleSide }));
      icon.scale.setScalar(3);
      const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.tex.fairy, transparent: true, depthWrite: false, color: new THREE.Color(0, 1, 0) }));
      glow.scale.setScalar(5.5);
      const ring = new THREE.Mesh(this.plane, new THREE.MeshBasicMaterial({ map: this.tex.circle, color: new THREE.Color(0, 1, 0), transparent: true, depthWrite: false, side: THREE.DoubleSide }));
      ring.rotation.x = 0.5 * Math.PI;
      for (const o of [icon, glow, ring]) { o.layers.set(LAYER.PLAYERS); this.group.add(o); }
      r = { icon, glow, ring, used: true };
      this.revives.set(id, r);
    }
    r.used = true;
    const n = parseFloat(id) || 0;
    r.icon.position.set(at.x, at.y + 1.7 + 0.5 * Math.sin(0.22 * (tickExact + 712.17 * n)), at.z);
    r.icon.rotation.y = 0.1 * tickExact;
    r.glow.position.set(at.x, at.y + 1.8, at.z);
    r.ring.position.set(at.x, at.y + 0.1, at.z);
    r.ring.scale.setScalar(2 + 0.6 * Math.cos(0.34 * (tickExact + 432.17 * n)));
  }

  /** Our lock on a player (slot −1: none); at: their position between the two states. */
  locked(slot: number, at: THREE.Vector3 | null, scale: number, tickExact: number) {
    if (!this.lock) return;
    if (slot !== this.lockSlot) { this.lockSlot = slot; this.lockSince = tickExact; }
    this.lock.visible = slot >= 0 && !!at;
    if (!at || slot < 0) return;
    const s = Math.max(50 * (Math.min(0.32 * (tickExact - this.lockSince - 0.5), 1) - 1) ** 2, 3.4);
    this.lock.scale.setScalar(s);
    (this.lock.material as THREE.SpriteMaterial).rotation = 0.14 * tickExact;
    this.lock.position.set(at.x, at.y + 2.86 * scale, at.z);
  }

  /** A player killed by a shocking weapon (ev.io: in its model renderer, on the death). now: local tick. */
  shockDeath(at: THREE.Vector3, camera: THREE.Vector3, now: number) {
    const p = new THREE.Vector3(at.x, at.y + 1.6, at.z);
    p.addScaledVector(camera.clone().sub(p), 0.2);
    this.bursts.push({ at: p, born: now, ttl: 1.4, size: rand(2.8, 3), rotation: 0, frameTime: 1e-4, alpha: () => 1, random: true });
  }

  /**
   * The map's teleporters on a new tick (ev.io's TeleporterRenderer). pads: their places; used: the
   * pads used in this state; reviving: players being revived (their places). serverTick, now: ticks.
   */
  padsTick(pads: THREE.Vector3[], used: number[], reviving: THREE.Vector3[], camera: THREE.Vector3, serverTick: number, now: number, gravity: number) {
    pads.forEach((pad, i) => {
      const d = pad.distanceTo(camera);
      if (serverTick % 6 > Math.min(0.1 * d - 1, 4.5)) this.spark(i, pad, now, rand(1, 3), rand(0.8, 1.33), rand(0.1, 2.5), rand(0.75, 2), false);
      if (serverTick % 14 === 3) this.spark(i, pad, now, rand(8, 10), 0, rand(0.2, 1), 3, false);
      if (serverTick % 60 === 1) {
        const r1 = Math.random();
        this.bursts.push({ at: pad.clone(), born: now, ttl: 3, size: rand(4.8, 5.8), rotation: rand(0, 2 * Math.PI), frameTime: 0.1,
          alpha: (n) => { const t = Math.floor(10 * n).toString() + r1.toString(); return hashString(t) < 0.5 ? 0 : 0.5 * hashString(t + "ds"); } });
      }
      if (used.includes(i)) {
        for (const s of this.sparks) if (s.pad === i) s.padUse = now;
        const r1 = Math.random();
        this.bursts.push({ at: pad.clone(), born: now, ttl: 2, size: rand(6.8, 7.8), rotation: rand(0, 2 * Math.PI), frameTime: 0.05, alpha: (n) => 0.5 + 0.5 * hashString(r1 + "ds" + n) });
        for (let k = 0; k < 7; k++) {
          const v = new THREE.Vector3(rand(-1, 1), rand(-0.5, 1.5), rand(-1, 1)).setLength(0.33);
          this.falls.push({ pos: pad.clone(), prev: pad.clone(), v, born: now, tick: Math.floor(now), gravity: (0.02 * gravity) / 0.07, size: rand(1, 2), rotation: rand(0, 2 * Math.PI), r1: rand(0, 0.5) });
        }
      }
    });
    for (const at of reviving) this.spark(-1, at.clone().add(new THREE.Vector3(0, 0.66, 0)), now, rand(1, 3), rand(0.8, 1.33), rand(0.1, 2.5), rand(0.75, 2), true);
  }

  private spark(pad: number, at: THREE.Vector3, now: number, size: number, spread: number, rise: number, alpha: number, green: boolean) {
    const origin = at.clone(); origin.y -= 1.4;
    this.sparks.push({ origin, born: green ? now - 20 : now, angle: 2 * Math.random() * Math.PI, spin: rand(1, 8), rise, spread, alpha, size, pad, green, padUse: -Infinity });
  }

  /** Every frame. now: local tick + subtick; timeScale: the room's. */
  end(now: number, timeScale: number) {
    this.shield?.end(); this.blind?.end();
    for (const [id, r] of this.revives) if (!r.used) {
      for (const o of [r.icon, r.glow, r.ring]) { o.removeFromParent(); ((o as THREE.Mesh).material as THREE.Material).dispose(); }
      this.revives.delete(id);
    }
    if (this.electric) {
      const b = this.electric;
      b.begin();
      for (let i = 0; i < this.bursts.length; i++) {
        const e = this.bursts[i], n = (timeScale * (now - e.born)) / 20;
        if (n >= e.ttl) { this.bursts.splice(i--, 1); continue; }
        const frame = e.random ? Math.floor(Math.random() * 16) : Math.floor(n / e.frameTime) % 16;
        b.add(e.at.x, e.at.y, e.at.z, e.size, e.random ? rand(-Math.PI, Math.PI) : e.rotation, e.alpha(n), 1, 1, 1, frame);
      }
      b.end();
    }
    if (this.fairies) {
      const b = this.fairies;
      b.begin();
      for (let i = 0; i < this.sparks.length; i++) {
        const s = this.sparks[i], o = ((now - s.born) / 20) * timeScale;
        if (o > 3) { this.sparks.splice(i--, 1); continue; }
        const a = s.angle + o * s.spin;
        let l = (2 - 0.5 * o) * s.spread, extra = 0;
        if (s.padUse + 20 >= now) {
          const d = (now - s.padUse) / 10, c = d < 0.5 ? 1 - (2 * (d - 0.5)) ** 2 : 0.5 * Math.sin(2 * d + 0.6) + 0.5;
          l += 2 * c; extra += 1.5 * c;
        }
        const alpha = Math.max(Math.min(Math.min(o, 1 - 0.34 * o) * s.alpha, 1), 0) + extra;
        b.add(s.origin.x + Math.cos(a) * l, s.origin.y + o * s.rise, s.origin.z + Math.sin(a) * l, s.size, 0, Math.min(alpha, 1), s.green ? 0.33 : 1, 1, s.green ? 0.33 : 1);
      }
      for (let i = 0; i < this.falls.length; i++) {
        const f = this.falls[i], n = (timeScale * (now - f.born)) / 20;
        if (n >= 2) { this.falls.splice(i--, 1); continue; }
        // ev.io's SpriteEffect with gravity: a step a tick, drawn between the last two
        while (f.tick < Math.floor(now)) { f.prev.copy(f.pos); f.pos.addScaledVector(f.v, timeScale); f.v.y -= f.gravity * timeScale; f.tick++; }
        const k = now - Math.floor(now);
        b.add(f.prev.x + k * (f.pos.x - f.prev.x), f.prev.y + k * (f.pos.y - f.prev.y), f.prev.z + k * (f.pos.z - f.prev.z), f.size, f.rotation, Math.min(Math.max(Math.min(8 * n, 3 - 2 * n), 0) + f.r1, 1));
      }
      b.end();
    }
  }
}

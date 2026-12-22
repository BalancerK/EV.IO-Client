// The melee weapon's swing and hit on our own screen, as ev.io 1-7-1 draws them
// (PersonalEffectsRenderer._refreshSlashSprite, _renderMeleeHitResponse): two sprites on the camera,
// 1 m ahead, drawn with the world (the gun comes over them).
// - swing: slsh.png, a 4x4 sheet, frame floor(3.8 × ticksSinceLastShot) 0..15, falling from 0.15 m by
//   0.04 m a frame; on showing, turned -90° and up to 0.2 rad more, tinted red for a one-handed weapon;
// - hit: shiny_sparks.png, a 3x3 sheet, for floor(0.8 × ticks since our damage event) 0..8, at a random
//   place within 0.75 m of the middle, turned at random, tinted #ffcccc.
import * as THREE from "three/webgpu";
import { loadPublicTexture } from "./player-effects.ts";

const rand = (a: number, b: number) => a + Math.random() * (b - a);

export interface MeleeFrame {
  /** the predicted local player: alive, holding a melee weapon (one-handed?), its ticks since the last shot */
  alive: boolean; melee: boolean; singleHand: boolean; ticksSinceLastShot: number;
  /** local tick + subtick (ev.io's localTickExact) */
  tickExact: number;
}

export class MeleeEffects {
  private slash: THREE.Sprite | null = null;
  private sparks: THREE.Sprite | null = null;
  private impactTick = -99999;

  constructor(camera: THREE.Camera, fetchBytes: (path: string) => Promise<Uint8Array>) {
    const make = (file: string, cells: number) => loadPublicTexture(fetchBytes, file, true).then((t) => {
      t.repeat.set(1 / cells, 1 / cells);
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, depthWrite: false, transparent: true }));
      s.visible = false;
      s.scale.setScalar(0.9);
      s.layers.enableAll();
      camera.add(s);
      return s;
    });
    make("slsh.png", 4).then((s) => { this.slash = s; }).catch(() => { /* no swing */ });
    make("shiny_sparks.png", 3).then((s) => { this.sparks = s; }).catch(() => { /* no sparks */ });
  }

  /** A damage event of ours reached the view (ev.io: on the new tick, with a melee weapon in hand). */
  hit(f: MeleeFrame) { if (f.melee) this.impactTick = f.tickExact; }

  /** Every frame while we play; off() otherwise. */
  frame(f: MeleeFrame) {
    const a = Math.floor(3.8 * f.ticksSinceLastShot);
    const s = this.slash;
    if (s) {
      if (f.alive && f.melee && a >= 0 && a <= 15) {
        const m = s.material as THREE.SpriteMaterial;
        if (!s.visible) { s.visible = true; m.rotation = -0.5 * Math.PI + rand(-0.2, 0); m.color.set(f.singleHand ? 0xff0000 : 0xffffff); }
        s.position.set(0, 0.15 - 0.04 * a, -1);
        m.map!.offset.set((a % 4) / 4, (-1 - Math.floor(a / 4)) / 4);
      } else s.visible = false;
    }
    const k = this.sparks, n = Math.floor(0.8 * (f.tickExact - this.impactTick));
    if (k) {
      if (f.alive && f.melee && n >= 0 && n <= 8) {
        const m = k.material as THREE.SpriteMaterial;
        if (!k.visible) { k.visible = true; m.rotation = rand(0, 2 * Math.PI); m.color.set(0xffcccc); k.position.set(rand(-0.75, 0.75), rand(-0.75, 0.75), -1); }
        m.map!.offset.set((n % 3) / 3, (-1 - Math.floor(n / 3)) / 3);
      } else k.visible = false;
    }
  }

  off() { if (this.slash) this.slash.visible = false; if (this.sparks) this.sparks.visible = false; }

  /** A new takeover: its ticks are not the last one's. */
  restart() { this.impactTick = -99999; this.off(); }
}

// ev.io's FlagRenderer (capture the flag): each team's flag model (data/flag.evobj, scale 3) where it
// lies, under a white light sprite, green for our team's flag and red for theirs (7 large ± 0.5,
// turning, opacity 0.4 ± 0.03). A carried flag hides its model: the light goes over the carrier's
// middle (none over us), between the two states.
import * as THREE from "three/webgpu";
import type { WeaponTemplate } from "./held-weapon.ts";
import type { FlagState } from "../../world/src/snapshot.ts";
import { LAYER } from "./look.ts";

const GREEN = new THREE.Color("#00ff00"), RED = new THREE.Color("#ff0000");
/** ev.io's GameConstants (both 2.86 in its build) */
const PLAYER_HEIGHT = 2.86, PLAYER_HEIGHT_DUCKED = 2.86;

/** icon: ev.io's flag picture over walls while the flag is in view but behind something */
interface Flag { model: THREE.Object3D | null; light: THREE.Sprite; icon: THREE.Sprite | null; hidden: boolean }

export class Flags {
  readonly group = new THREE.Group();
  private readonly flags: Flag[] = [];
  private template: WeaponTemplate | null = null;
  private asked = false;
  private readonly loadModel: () => Promise<WeaponTemplate | null>;
  private readonly glow: Promise<THREE.Texture | null>;
  /** ev.io's flag_green.png (our flag) and flag_red.png */
  private readonly icons: [THREE.Texture | null, THREE.Texture | null] = [null, null];
  private tick = -1;

  constructor(loadModel: () => Promise<WeaponTemplate | null>, glow: Promise<THREE.Texture | null>, icons: Promise<THREE.Texture | null>[] = []) {
    this.loadModel = loadModel; this.glow = glow;
    icons.forEach((p, i) => p.then((t) => { this.icons[i] = t; }).catch(() => {}));
    this.group.name = "flags";
  }

  private flag(i: number): Flag | null {
    if (!this.asked) { this.asked = true; this.loadModel().then((t) => { this.template = t; }).catch(() => {}); }
    let f = this.flags[i];
    if (!f) {
      const m = new THREE.SpriteMaterial({ depthWrite: false, transparent: true, opacity: 0.5 });
      this.glow.then((t) => { if (t) { m.map = t; m.needsUpdate = true; } }).catch(() => {});
      const light = new THREE.Sprite(m); light.layers.set(LAYER.PLAYERS); light.scale.setScalar(7);
      this.group.add(light);
      f = this.flags[i] = { model: null, light, icon: null, hidden: false };
    }
    if (!f.model && this.template) {
      f.model = this.template.object.clone();
      f.model.scale.setScalar(3);
      this.group.add(f.model);
    }
    return f;
  }

  /**
   * Every frame. cur, prev: the flags in the last two states; lerp: between them; ourTeam: the local
   * player's (1, 2); localSlot: ours; carrierAt: a carrier's place between the states and crouching.
   */
  frame(cur: [FlagState, FlagState] | null, prev: [FlagState, FlagState] | null, lerp: number, tickExact: number, ourTeam: number, localSlot: number, carrierAt: (slot: number) => { x: number; y: number; z: number; crouching: boolean } | null, occluded: (p: THREE.Vector3) => boolean = () => false) {
    this.group.visible = !!cur;
    if (!cur) return;
    const newTick = this.tick !== Math.floor(tickExact); this.tick = Math.floor(tickExact);
    for (let i = 0; i < 2; i++) {
      const c = cur[i], p = prev?.[i], f = this.flag(i);
      if (!f) continue;
      const at = c.at && p?.at ? [0, 1, 2].map((k) => p.at![k] + (c.at![k] - p.at![k]) * lerp) : null;
      (f.light.material as THREE.SpriteMaterial).color = i + 1 === ourTeam ? GREEN : RED;
      let light = false;
      if (!at) { if (f.model) f.model.visible = false; }
      else if (c.carrier < 0) {
        if (f.model) { f.model.visible = true; f.model.position.set(at[0], at[1], at[2]); }
        f.light.position.set(at[0], at[1], at[2]); light = true;
      } else {
        if (f.model) f.model.visible = false;
        const q = c.carrier !== localSlot ? carrierAt(c.carrier) : null;
        if (q) { f.light.position.set(q.x, q.y + 0.5 * (q.crouching ? PLAYER_HEIGHT_DUCKED : PLAYER_HEIGHT), q.z); light = true; }
      }
      f.light.visible = light;
      // ev.io's _refreshFlagIcons: 1 m over a lying flag, at the carrier's middle; none while we carry it
      if (!f.icon && this.icons[0] && this.icons[1]) {
        f.icon = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthWrite: false, depthTest: false, opacity: 0.8, fog: false, map: this.icons[0] }));
        f.icon.scale.setScalar(4); f.icon.renderOrder = 1; f.icon.layers.set(LAYER.PLAYERS); this.group.add(f.icon);
      }
      if (f.icon) {
        f.icon.position.copy(f.light.position); if (c.carrier < 0) f.icon.position.y += 1;
        if (newTick) f.hidden = light && occluded(f.icon.position);
        f.icon.visible = light && f.hidden;
        (f.icon.material as THREE.SpriteMaterial).map = this.icons[i + 1 === ourTeam ? 0 : 1];
      }
      if (light) {
        f.light.scale.setScalar(7 + 0.5 * Math.sin(0.1932744 * tickExact));
        const m = f.light.material as THREE.SpriteMaterial;
        m.rotation = 0.131566 * tickExact; m.opacity = 0.4 + 0.03 * Math.sin(0.2452 * tickExact);
      }
    }
  }
}

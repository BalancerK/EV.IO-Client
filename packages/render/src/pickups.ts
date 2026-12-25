// Weapon and item pickups (ev.io: WeaponSpawnsRenderer), drawn for speed rather than copied draw for draw.
// ev.io keeps one model per spawn point and one glow sprite per spawn: dozens of draws. Here:
// - each pickup model is one InstancedMesh per part, shared by every spawn showing it: a model's
//   draws do not grow with the number of spawns;
// - every glow is one instanced sprite: one draw for all of them.
// The look follows ev.io: the weapon's LOD (or an ammo box, an item, an NFT model at half size) on the
// map's spawn spot, bobbing 0.1 m and turning with the server tick; a glow by tier, 4 m wide, where the
// pickup first appeared. Pickups are not in the shadow map (drawn once, before they exist, as in ev.io).
import * as THREE from "three/webgpu";
import { float, instancedDynamicBufferAttribute, texture, varying, vec4 } from "three/tsl";
import { LAYER } from "./look.ts";
import type { WeaponTemplate } from "./held-weapon.ts";
import { pickupLook, type PickupLook, type SpawnState, type WeaponTable } from "../../world/src/weapons.ts";

interface Model { parts: { mesh: THREE.InstancedMesh; local: THREE.Matrix4 }[]; rootInverse: THREE.Matrix4; rootScale: THREE.Vector3 }

const MIRROR = new THREE.Matrix4().makeScale(-1, 1, 1);
const m4 = new THREE.Matrix4(), m5 = new THREE.Matrix4(), col = new THREE.Color(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0), v = new THREE.Vector3(), s = new THREE.Vector3();

export class Pickups {
  readonly group = new THREE.Group();
  private spots: THREE.Vector3[] = [];
  private state: Record<number, SpawnState> = {};
  private noGun = false;
  private looks: (PickupLook | null)[] = [];
  private weapons: WeaponTable = {};
  private readonly models = new Map<string, Model | "loading" | "failed">();
  private glow: THREE.Sprite | null = null;
  private glowPos!: THREE.InstancedBufferAttribute;
  /** rgb: tier colour, a: opacity */
  private glowTint!: THREE.InstancedBufferAttribute;
  /** where each spawn's glow sits (ev.io places it once, where the pickup first appears) */
  private glowAt: (THREE.Vector3 | null)[] = [];
  private whiteLight: THREE.Texture | null = null;
  /** draws this frame: model parts drawn + 1 for the glows (stats) */
  draws = 0;
  /** spots shown this frame (stats, harness) */
  shown: THREE.Vector3[] = [];

  private readonly loadModel: (path: string) => Promise<WeaponTemplate | null>;
  private readonly publicDir: string;
  private readonly pathOf: (url: string) => string;
  constructor(scene: THREE.Scene, loadModel: (path: string) => Promise<WeaponTemplate | null>,
    publicDir: string, pathOf: (url: string) => string, glowTexture: Promise<THREE.Texture | null>) {
    this.loadModel = loadModel; this.publicDir = publicDir; this.pathOf = pathOf;
    this.group.name = "pickups";
    scene.add(this.group);
    glowTexture.then((t) => { this.whiteLight = t; this.buildGlow(); });
  }

  private readonly loads = new Set<Promise<unknown>>();
  /** Resolves when the models asked for so far have loaded (for the shader warm-up). */
  loaded(): Promise<unknown> { return Promise.allSettled([...this.loads]); }

  /** The map's spawn spots, already mirrored on X like the map. */
  setMap(spots: THREE.Vector3[]): void {
    for (const m of this.models.values()) if (typeof m === "object") for (const p of m.parts) p.mesh.removeFromParent();
    this.models.clear();
    this.spots = spots;
    this.glowAt = spots.map(() => null);
    this.buildGlow();
    this.refresh(this.weapons); // spawns may have come before the map
  }

  setSpawns(spawns: Record<number, SpawnState>, noGun: boolean, weapons: WeaponTable): void {
    this.state = spawns; this.noGun = noGun;
    this.refresh(weapons);
  }

  refresh(weapons: WeaponTable): void {
    this.weapons = weapons;
    this.looks = this.spots.map((_, i) => (this.state[i] ? pickupLook(this.state[i], weapons, this.noGun, this.publicDir) : null));
  }

  private buildGlow() {
    this.glow?.removeFromParent();
    this.glow = null;
    const n = this.spots.length;
    if (!this.whiteLight || n === 0) return;
    this.glowPos = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
    this.glowTint = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
    const mat = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false });
    mat.positionNode = instancedDynamicBufferAttribute(this.glowPos, "vec3" as const);
    // per-instance data is read in the vertex stage and handed on (a varying)
    mat.colorNode = texture(this.whiteLight).mul(vec4(varying(instancedDynamicBufferAttribute(this.glowTint, "vec4" as const))));
    // 4 m wide (ev.io's scale 4). Not through sprite.scale: r184 applies the sprite's own transform to
    // the instanced positions too, which would put every glow 4x as far from the origin.
    mat.scaleNode = float(4);
    const sprite = new THREE.Sprite(mat);
    sprite.frustumCulled = false;
    sprite.count = 0;
    sprite.layers.set(LAYER.PLAYERS);
    this.group.add(sprite);
    this.glow = sprite;
  }

  private model(url: string): Model | null {
    const path = this.pathOf(url);
    const m = this.models.get(path);
    if (m === "loading" || m === "failed") return null;
    if (m) return m;
    this.models.set(path, "loading");
    const load = this.loadModel(path);
    this.loads.add(load); load.finally(() => this.loads.delete(load)).catch(() => {});
    load.then((t) => {
      if (!t) { this.models.set(path, "failed"); return; }
      const root = t.object;
      root.updateMatrixWorld(true);
      const model: Model = { parts: [], rootInverse: root.matrixWorld.clone().invert(), rootScale: root.scale.clone() };
      const cap = Math.max(1, this.spots.length);
      root.traverse((o) => {
        const src = o as THREE.Mesh;
        if (!src.isMesh) return;
        const mesh = new THREE.InstancedMesh(src.geometry, src.material, cap);
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.count = 0;
        // ev.io's models are mirrored. three turns the faces round for a mirrored mesh, but does not see a mirror in the
        // instances (the pickups were inside out): so the mesh has the mirror, and each instance undoes it
        mesh.scale.x = -1;
        mesh.frustumCulled = false; // spots spread over the map; few triangles
        mesh.receiveShadow = src.receiveShadow;
        mesh.layers.set(LAYER.PLAYERS);
        this.group.add(mesh);
        model.parts.push({ mesh, local: model.rootInverse.clone().multiply(src.matrixWorld) });
      });
      this.models.set(path, model);
    });
    return null;
  }

  debug() {
    const g = this.glow;
    return g && { count: g.count, visible: g.visible, layers: g.layers.mask, parent: !!g.parent,  pos0: Array.from(this.glowPos.array.slice(0, 3)), tint0: Array.from(this.glowTint.array.slice(0, 4)), tex: !!this.whiteLight, img: (this.whiteLight?.image as ImageBitmap | undefined)?.width };
  }

  /** Every frame. serverTick: the drawn server tick plus the fraction of the tick. */
  frame(serverTick: number, timeScale: number): void {
    for (const m of this.models.values()) if (typeof m === "object") for (const p of m.parts) p.mesh.count = 0;
    let glows = 0;
    this.shown = [];
    const turn = serverTick * timeScale * 0.1, bob = 0.1 * Math.sin(serverTick * timeScale * 0.1723);
    q.setFromAxisAngle(up, turn);
    for (let i = 0; i < this.spots.length; i++) {
      const look = this.looks[i], st = this.state[i];
      if (!look || !st || st.spawnTick > serverTick) { this.glowAt[i] = null; continue; }
      const model = this.model(look.model);
      v.copy(this.spots[i]); v.y += bob + look.lift;
      this.shown.push(this.spots[i]);
      if (model) {
        s.copy(model.rootScale);
        if (look.scale !== 1) s.setScalar(look.scale); // ev.io: scale.set(.5, .5, .5) on NFT models
        m4.compose(v, q, s);
        for (const p of model.parts) p.mesh.setMatrixAt(p.mesh.count++, m5.multiplyMatrices(m4, p.local).premultiply(MIRROR));
      }
      if (look.glow && this.glow) {
        const at = (this.glowAt[i] ??= v.clone());
        this.glowPos.setXYZ(glows, at.x, at.y, at.z);
        col.setHex(look.glow.color, THREE.LinearSRGBColorSpace); // no colour management, as ev.io (r116)
        this.glowTint.setXYZW(glows, col.r, col.g, col.b, look.glow.opacity);
        glows++;
      }
    }
    this.draws = 0;
    for (const m of this.models.values()) if (typeof m === "object") for (const p of m.parts) {
      p.mesh.instanceMatrix.needsUpdate = true;
      p.mesh.visible = p.mesh.count > 0;
      if (p.mesh.visible) this.draws++;
    }
    if (this.glow) {
      this.glow.count = glows;
      this.glow.visible = glows > 0;
      this.glowPos.needsUpdate = this.glowTint.needsUpdate = true;
      if (glows) this.draws++;
    }
  }
}

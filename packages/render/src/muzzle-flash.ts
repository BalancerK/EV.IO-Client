// Muzzle flashes of other players, as ev.io 1-7-1 draws them (PlayerAnimationController:
// _createMuzzleFlash, _onShoot, _renderMuzzleFlash):
// - a shot is when ticksSinceLastShot goes down; none for melee weapons;
// - the flash shows until one local tick after the shot, at the gun's BIND_BULLET node, its group
//   turned so +z points against the gun's own +z (lookAt(position - gun direction));
// - seven 1x1 planes scaled by the player's scale: one facing along the barrel at z 0.1 (rolled at
//   random each shot, enemy_muzzle_flash.png) and six at z 0.5 at random turns around the barrel
//   (enemy_muzzle_flash_side.png). All double-sided, transparent, no depth write.
// Drawing (perf): ev.io has 7 meshes per player; here all front planes are one InstancedMesh and all
// side planes another, so every flash in view takes 2 draw calls together.
import * as THREE from "three/webgpu";
import { LAYER } from "./look.ts";

interface Flash { last: number; until: number; front: number; sides: number[] }

const SIDES = 6;
const tmpObj = new THREE.Object3D(), tmpTarget = new THREE.Vector3(), tmpDir = new THREE.Vector3();
const group = new THREE.Matrix4(), local = new THREE.Matrix4(), out = new THREE.Matrix4();
const q = new THREE.Quaternion(), e = new THREE.Euler(), p = new THREE.Vector3(), s = new THREE.Vector3();

class PlaneBatch {
  readonly mesh: THREE.InstancedMesh;
  private n = 0;
  private readonly geometry: THREE.PlaneGeometry;
  private readonly material: THREE.Material;
  private capacity: number;
  constructor(geometry: THREE.PlaneGeometry, material: THREE.Material, capacity: number, name: string) {
    this.geometry = geometry; this.material = material; this.capacity = capacity;
    this.mesh = this.make(name);
  }
  private make(name: string) {
    const m = new THREE.InstancedMesh(this.geometry, this.material, this.capacity);
    m.name = name; m.frustumCulled = false; m.count = 0; m.layers.set(LAYER.PLAYERS);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    return m;
  }
  begin() { this.n = 0; }
  add(matrix: THREE.Matrix4) {
    if (this.n === this.capacity) return; // grown at end() for the next frame
    this.mesh.setMatrixAt(this.n++, matrix);
  }
  /** returns a replacement mesh when the batch had to grow */
  end(wanted: number): THREE.InstancedMesh | null {
    this.mesh.count = this.n;
    this.mesh.visible = this.n > 0;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (wanted <= this.capacity) return null;
    while (this.capacity < wanted) this.capacity *= 2;
    return this.make(this.mesh.name);
  }
}

export class MuzzleFlashes {
  readonly group = new THREE.Group();
  private readonly flashes = new Map<object, Flash>();
  private front: PlaneBatch | null = null;
  private side: PlaneBatch | null = null;
  private frontWanted = 0;
  private sideWanted = 0;
  shown = 0;
  /** flashes started since load (checks) */
  fired = 0;

  constructor(scene: THREE.Scene, textures: Promise<[THREE.Texture, THREE.Texture] | null>) {
    this.group.name = "muzzle flashes";
    scene.add(this.group);
    const plane = new THREE.PlaneGeometry(1, 1);
    const material = (map: THREE.Texture) => new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false, side: THREE.DoubleSide });
    textures.then((t) => {
      if (!t) return;
      this.front = new PlaneBatch(plane, material(t[0]), 8, "muzzle flash fronts");
      this.side = new PlaneBatch(plane, material(t[1]), 8 * SIDES, "muzzle flash sides");
      this.group.add(this.front.mesh, this.side.mesh);
    });
  }

  begin() { this.shown = 0; this.frontWanted = 0; this.sideWanted = 0; this.front?.begin(); this.side?.begin(); }

  /**
   * One player, every frame. gun: the gun in hand (null without one); f: the local tick + subtick
   * (ev.io's localTickExact); drawn: whether the player's body is drawn this frame.
   */
  frame(owner: object, ticksSinceLastShot: number, melee: boolean, gun: THREE.Object3D | null, scale: number, f: number, drawn: boolean) {
    let fl = this.flashes.get(owner);
    if (!fl) this.flashes.set(owner, (fl = { last: ticksSinceLastShot, until: -Infinity, front: 0, sides: new Array(SIDES).fill(0) }));
    if (ticksSinceLastShot < fl.last && !melee) {
      fl.front = Math.random() * 2 * Math.PI;
      for (let i = 0; i < SIDES; i++) fl.sides[i] = Math.random() * 2 * Math.PI;
      fl.until = f + 1;
      this.fired++;
    }
    fl.last = ticksSinceLastShot;
    if (fl.until < f || !drawn || !gun || !this.front || !this.side) return;
    const bullet = gun.getObjectByName("BIND_BULLET");
    if (!bullet) return;
    // the group: at the bullet node, +z against the gun's +z (as Object3D.lookAt for a non-camera)
    bullet.getWorldPosition(tmpObj.position);
    gun.getWorldDirection(tmpDir);
    tmpObj.quaternion.identity();
    tmpObj.lookAt(tmpTarget.copy(tmpObj.position).sub(tmpDir));
    group.compose(tmpObj.position, tmpObj.quaternion, s.set(1, 1, 1));
    s.setScalar(scale);
    out.multiplyMatrices(group, local.compose(p.set(0, 0, 0.1), q.setFromEuler(e.set(0, 0, fl.front)), s));
    this.front.add(out); this.frontWanted++;
    for (let i = 0; i < SIDES; i++) {
      out.multiplyMatrices(group, local.compose(p.set(0, 0, 0.5), q.setFromEuler(e.set(0.5 * Math.PI, fl.sides[i], 0.5 * Math.PI)), s));
      this.side.add(out); this.sideWanted++;
    }
    this.shown++;
  }

  /** A player left: forget them. */
  drop(owner: object) { this.flashes.delete(owner); }

  end() {
    for (const [k, b] of [["front", this.front], ["side", this.side]] as const) {
      if (!b) continue;
      const grown = b.end(k === "front" ? this.frontWanted : this.sideWanted);
      if (grown) { b.mesh.removeFromParent(); (b as any).mesh = grown; this.group.add(grown); }
    }
  }

  get draws(): number { return (this.front?.mesh.visible ? 1 : 0) + (this.side?.mesh.visible ? 1 : 0); }
}

// Many camera-facing sprites sharing one texture, drawn in one draw call (perf): one instanced
// THREE.Sprite whose instances carry position, size, rotation, opacity and tint. Refilled every frame:
// begin(), add() per sprite, end().
// r184 notes: the sprite's own transform also applies to the instanced positions, so it stays at the
// origin with scale 1 and the size goes in scaleNode; per-instance data read in the fragment stage goes
// through a varying. Instances are not sorted back to front (ev.io sorted each sprite): for soft, faint
// sprites like smoke the difference is small.
import * as THREE from "three/webgpu";
import { float, floor, instancedDynamicBufferAttribute, mod, texture, uv, varying, vec2, vec4 } from "three/tsl";
import { LAYER } from "./look.ts";

// TSL expressions whose types @types/three cannot express (untyped operator nodes, unions too large
// for TypeScript); type-only, the shader is the same.
type TslAny = any;
export class SpriteBatch {
  readonly sprite: THREE.Sprite;
  private capacity: number;
  private pos!: THREE.InstancedBufferAttribute;
  /** size, rotation, opacity */
  private sro!: THREE.InstancedBufferAttribute;
  private tint!: THREE.InstancedBufferAttribute;
  /** the sheet frame of each sprite (cells > 1) */
  private frame!: THREE.InstancedBufferAttribute;
  private n = 0;
  /** a sheet of cells x cells frames, the first at the top left (ev.io's offset (c/n, (-1-r)/n)) */
  private readonly cells: number;

  private readonly map: THREE.Texture;
  /** height / width of every sprite (ev.io's shield: 4.7 / 2.4) */
  private readonly aspect: number;
  constructor(map: THREE.Texture, capacity = 64, name = "sprites", cells = 1, aspect = 1) {
    this.map = map;
    this.cells = cells;
    this.aspect = aspect;
    this.capacity = capacity;
    this.sprite = new THREE.Sprite(this.material());
    this.sprite.name = name;
    this.sprite.frustumCulled = false;
    this.sprite.count = 0;
    this.sprite.visible = false;
    this.sprite.layers.set(LAYER.PLAYERS);
  }

  private material(): THREE.SpriteNodeMaterial {
    this.pos = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3);
    this.sro = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3);
    this.tint = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3).fill(1), 3);
    this.frame = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity), 1);
    const sro = instancedDynamicBufferAttribute(this.sro, "vec3" as const);
    const m = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false });
    m.positionNode = instancedDynamicBufferAttribute(this.pos, "vec3" as const);
    m.scaleNode = vec2(sro.x, sro.x.mul(this.aspect));
    m.rotationNode = sro.y;
    const n = this.cells;
    let map: TslAny = texture(this.map);
    if (n > 1) {
      const f: TslAny = varying(instancedDynamicBufferAttribute(this.frame, "float" as const));
      const col = mod(f, n), row = floor(f.div(n));
      map = texture(this.map, uv().add(vec2(col, float(n - 1).sub(row))).div(n));
    }
    m.colorNode = map.mul(vec4(varying(instancedDynamicBufferAttribute(this.tint, "vec3" as const)) as TslAny, varying(sro.z)));
    return m;
  }

  begin(): void { this.n = 0; }

  add(x: number, y: number, z: number, size: number, rotation: number, opacity: number, r = 1, g = 1, b = 1, frame = 0): void {
    if (this.n === this.capacity) this.grow();
    const i = this.n++;
    this.pos.setXYZ(i, x, y, z);
    this.sro.setXYZ(i, size, rotation, opacity);
    this.tint.setXYZ(i, r, g, b);
    if (this.cells > 1) this.frame.setX(i, frame);
  }

  end(): void {
    this.sprite.count = this.n;
    this.sprite.visible = this.n > 0;
    this.pos.needsUpdate = this.sro.needsUpdate = this.tint.needsUpdate = this.frame.needsUpdate = true;
  }

  get size(): number { return this.n; }

  private grow() {
    const old = [this.pos, this.sro, this.tint, this.frame];
    (this.sprite.material as THREE.Material).dispose();
    this.capacity *= 2;
    this.sprite.material = this.material();
    [this.pos, this.sro, this.tint, this.frame].forEach((a, k) => (a.array as Float32Array).set(old[k].array as Float32Array));
  }
}

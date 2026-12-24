// Name tags and health bars, drawn cheaply. ev.io gives each player a 256x128 canvas (name in bold
// 34px Arial at (128, 75), at most 200 px wide; bar at (46, 84), 160x10) and re-uploads every canvas
// to the GPU every frame. Here:
// - every name sits in one shared atlas (64 cells of 256x128), drawn once when the name first shows;
// - the bar is computed in the fragment shader from per-instance values (health, armour, colour), so
//   health changes upload nothing;
// - all tags are two instanced sprites: one depth-tested (enemies), one drawn over walls.
// Rules (who, colours, size, depth test) are in packages/world/src/name-tags.ts.
import * as THREE from "three/webgpu";
import { clamp, float, Fn, floor, fwidth, max, mix, instancedDynamicBufferAttribute, mod, texture, uv, varying, vec2, vec3, vec4 } from "three/tsl";
import { LAYER } from "./look.ts";

const CELL_W = 256, CELL_H = 128, COLS = 8, ROWS = 8, CELLS = COLS * ROWS;
const ATLAS_W = CELL_W * COLS, ATLAS_H = CELL_H * ROWS;
// ev.io's colours, used as they are (no colour management, as ev.io's three r116)
const hex = (h: number) => vec3(((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255);
const RED = hex(0xd82f2f), GREEN = hex(0x42ea6d), BLUE = hex(0x6464ff), WHITE = hex(0xffffff);

class TagBatch {
  readonly sprite: THREE.Sprite;
  private pos!: THREE.InstancedBufferAttribute;
  /** size x, size y, atlas cell */
  private size!: THREE.InstancedBufferAttribute;
  /** health, armour, bar height (0-1), friend (0/1) */
  private bar!: THREE.InstancedBufferAttribute;
  private n = 0;
  private capacity = 16;

  private readonly atlas: ReturnType<typeof texture>;
  private readonly depthTest: boolean;
  constructor(atlas: ReturnType<typeof texture>, depthTest: boolean) {
    this.atlas = atlas; this.depthTest = depthTest;
    this.sprite = new THREE.Sprite(this.material());
    this.sprite.name = depthTest ? "name tags" : "name tags (over walls)";
    this.sprite.frustumCulled = false;
    // ev.io sorts every tag and smoke puff by distance, so smoke in front of a tag covers it. Our
    // smoke is one batch (not sorted), so instead the tags go first among the transparent things and
    // their solid pixels write depth: what is in front is drawn over them, what is behind is hidden
    this.sprite.renderOrder = -1;
    this.sprite.layers.set(LAYER.PLAYERS);
    this.sprite.count = 0;
    this.sprite.visible = false;
  }

  private material(): THREE.SpriteNodeMaterial {
    this.pos = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3);
    this.size = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3);
    this.bar = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 4), 4);
    const size = instancedDynamicBufferAttribute(this.size, "vec3" as const), bar = varying(instancedDynamicBufferAttribute(this.bar, "vec4" as const)), cell = varying(size.z);
    const m = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: true, depthTest: this.depthTest, alphaTest: 0.3 });
    m.sizeAttenuation = false;
    m.fog = false;
    m.positionNode = instancedDynamicBufferAttribute(this.pos, "vec3" as const);
    m.scaleNode = vec2(size.x, size.y);
    m.colorNode = Fn(() => {
      // canvas pixels of this cell, y down as in ev.io's canvas
      const px = uv().x.mul(CELL_W), py = float(1).sub(uv().y).mul(CELL_H);
      // (rounded: interpolated over the sprite, cell 8 can come as 7.9999, another name)
      const at = floor(cell.add(0.5)), col = mod(at, COLS), row = floor(at.div(COLS));
      const text = this.atlas.sample(vec2(col.mul(CELL_W).add(px).div(ATLAS_W), row.mul(CELL_H).add(py).div(ATLAS_H)));
      // the bar's edges over one screen pixel: cut hard, they jump by whole pixels as the player moves
      const wx = max(fwidth(px), 1e-4), wy = max(fwidth(py), 1e-4), upTo = (edge: any, v: any, w: any) => clamp(edge.sub(v).div(w).add(0.5), 0, 1);
      const inBar = upTo(px, float(46), wx).mul(upTo(float(206), px, wx)).mul(upTo(py, float(89).sub(bar.z.mul(5)), wy)).mul(upTo(float(89).add(bar.z.mul(5)), py, wy)).mul(bar.z.greaterThan(0.01).select(1, 0));
      const team = bar.w.greaterThan(0.5).select(GREEN, RED);
      const healthEnd = float(46).add(bar.x.mul(160)), armourEnd = float(46).add(bar.y.mul(160));
      const health = mix(WHITE, team, upTo(healthEnd, px, wx));
      const fill = mix(health, BLUE, upTo(armourEnd, px, wx).mul(bar.y.greaterThan(0).select(1, 0)));
      const alpha = max(inBar, text.a);
      return vec4(mix(text.rgb, fill, inBar.div(max(alpha, 1e-4))), alpha);
    })();
    return m;
  }

  begin() { this.n = 0; }

  add(x: number, y: number, z: number, a: number, cell: number, health: number, armor: number, barHeight: number, friend: boolean) {
    if (this.n === this.capacity) this.grow();
    const i = this.n++;
    this.pos.setXYZ(i, x, y, z);
    this.size.setXYZ(i, 2 * a, a, cell);
    this.bar.setXYZW(i, health, armor, barHeight, friend ? 1 : 0);
  }

  end() {
    this.sprite.count = this.n;
    this.sprite.visible = this.n > 0;
    this.pos.needsUpdate = this.size.needsUpdate = this.bar.needsUpdate = true;
  }

  private grow() {
    const old = [this.pos, this.size, this.bar];
    (this.sprite.material as THREE.Material).dispose();
    this.capacity *= 2;
    this.sprite.material = this.material();
    [this.pos, this.size, this.bar].forEach((a, k) => (a.array as Float32Array).set(old[k].array as Float32Array));
  }
}

export class NameTags {
  readonly group = new THREE.Group();
  private readonly canvas = new OffscreenCanvas(ATLAS_W, ATLAS_H);
  private readonly ctx = this.canvas.getContext("2d")!;
  /** the atlas texture, shared by both batches; its value is replaced when names are added */
  private readonly atlas = texture(NameTags.atlasTexture(null));
  private readonly walled: TagBatch;
  private readonly overWalls: TagBatch;
  /** name -> atlas cell, and the frame it was last drawn in (cells of unseen names are reused) */
  private readonly cells = new Map<string, { cell: number; frame: number }>();
  private frame = 0;
  private dirty = false;
  private uploading = false;
  shown = 0;

  private static atlasTexture(image: ImageBitmap | null): THREE.Texture {
    const t = new THREE.Texture(image ?? new ImageData(1, 1));
    t.colorSpace = THREE.NoColorSpace;
    t.flipY = false; // the shader reads cells top-down, as the canvas
    t.needsUpdate = true;
    return t;
  }

  constructor(scene: THREE.Scene) {
    this.group.name = "name tags";
    this.walled = new TagBatch(this.atlas, true);
    this.overWalls = new TagBatch(this.atlas, false);
    this.group.add(this.walled.sprite, this.overWalls.sprite);
    scene.add(this.group);
  }

  begin() { this.frame++; this.shown = 0; this.walled.begin(); this.overWalls.begin(); }

  /** a: ev.io's tag size (tagScale); x, y, z: the tag's centre. */
  add(name: string, x: number, y: number, z: number, a: number, health: number, armor: number, barHeight: number, friend: boolean, throughWalls: boolean) {
    const cell = this.cellOf(name);
    if (cell < 0) return;
    (throughWalls ? this.overWalls : this.walled).add(x, y, z, a, cell, health, armor, barHeight, friend);
    this.shown++;
  }

  end() {
    this.walled.end(); this.overWalls.end();
    if (this.dirty && !this.uploading) {
      // r184 (WebGPU) builds no mipmaps from an OffscreenCanvas source, so far tags lost their names;
      // from an ImageBitmap it does. A new name shows one frame later.
      this.dirty = false; this.uploading = true;
      // Updating a texture in place left its mipmaps stale as well; only a texture's first upload
      // builds them. So each change is a new texture (names are added rarely).
      createImageBitmap(this.canvas).then((b) => {
        const old = this.atlas.value as THREE.Texture;
        this.atlas.value = NameTags.atlasTexture(b);
        old.dispose();
        if (old.image instanceof ImageBitmap) old.image.close();
      }).finally(() => { this.uploading = false; });
    }
  }

  get draws(): number { return (this.walled.sprite.visible ? 1 : 0) + (this.overWalls.sprite.visible ? 1 : 0); }

  private cellOf(name: string): number {
    const c = this.cells.get(name);
    if (c) { c.frame = this.frame; return c.cell; }
    let cell = this.cells.size;
    if (cell >= CELLS) {
      // reuse the cell of the name unseen the longest (never one drawn this frame)
      let oldest: [string, { cell: number; frame: number }] | null = null;
      for (const e of this.cells) if (e[1].frame < this.frame && (!oldest || e[1].frame < oldest[1].frame)) oldest = e;
      if (!oldest) return -1;
      this.cells.delete(oldest[0]);
      cell = oldest[1].cell;
    }
    this.cells.set(name, { cell, frame: this.frame });
    const x = (cell % COLS) * CELL_W, y = Math.floor(cell / COLS) * CELL_H, g = this.ctx;
    g.clearRect(x, y, CELL_W, CELL_H);
    g.textAlign = "center";
    g.font = "bold 34px Arial";
    g.fillStyle = "#ffffff";
    g.fillText(name, x + 128, y + 75, 200);
    this.dirty = true;
    return cell;
  }
}

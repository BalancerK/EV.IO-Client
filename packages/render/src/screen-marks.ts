// What changes every frame on the screen in a fight, drawn with the picture itself (perf): the damage
// numbers of our hits, the two red arcs towards whoever hit us, and the reload ring. As page layers they cost most exactly in a fight: the
// numbers had the whole HUD canvas painted again every frame, the arcs were a full-screen layer mixed
// into the page every frame for half a second. Here they are at most three small draws in the last pass
// of the frame: the gun's if a gun is shown, else the world's (so there is a mesh of each in both
// scenes, sharing geometry and material).
// Rules: numbers in packages/world/src/damage-numbers.ts (70·h px Arial, centred, the line 30·h px under
// the box's centre). Arcs as ev.io's CustomPostFXRenderer: radius 0.5 and 0.45 of half the screen
// height, 0.04 and 0.02 thick, π/4 wide, fading over 0.5 s, whiter while fresh, added to the picture. The ring: radius 40 px, 6 px
// thick, white at 0.3, filling clockwise from the top over the reload.
import * as THREE from "three/webgpu";
import { attribute, clamp, float, fwidth, instancedDynamicBufferAttribute, positionGeometry, texture, uniform, uv, varying, vec2, vec4 } from "three/tsl";
import type { ScreenNumber } from "../../world/src/damage-numbers.ts";
import { LAYER } from "./look.ts";

type TslAny = any;
/** From the HUD worker: the reload in progress (its start and end, ms since the epoch), or none. */
export interface ReloadMessage { type: "reload"; ring: { start: number; end: number } | null }
/** the picture of the digits: cells of CELL_W x CELL_H, drawn at FONT px on the line LINE */
const FONT = 128, CELL_W = 80, CELL_H = 128, LINE = 112, DIGITS = "0123456789-";
/** Arial: every digit is 0.556 em wide */
const ADVANCE = 0.556;
const MAX_GLYPHS = 160;
export const ARC_LIFE_MS = 500;

export interface Glyph { /** the cell's middle and half size, in clip space */ x: number; y: number; hw: number; hh: number; cell: number }
/** Where a number's digits go (w, h: the screen in CSS px). */
export function layoutNumber(n: { x: number; y: number; h: number; text: string }, w: number, h: number, out: Glyph[] = []): Glyph[] {
  const size = 70 * n.h, s = size / FONT, step = ADVANCE * size, line = n.y + 30 * n.h, cy = line + (CELL_H / 2 - LINE) * s;
  for (let i = 0; i < n.text.length; i++) {
    const cell = DIGITS.indexOf(n.text[i]);
    if (cell < 0) continue;
    const cx = n.x + (i - (n.text.length - 1) / 2) * step;
    out.push({ x: (2 * cx) / w - 1, y: 1 - (2 * cy) / h, hw: (CELL_W * s) / w, hh: (CELL_H * s) / h, cell });
  }
  return out;
}

/** The arcs' colour (already times its strength) for left, 1 to 0 over half a second. */
export function arcColor(left: number): [number, number, number] {
  const white = 0.5 * Math.max(0, left - 0.8), bright = Math.min(1, 1.25 * left);
  return [bright, bright * white, bright * white];
}

const COLORS = new Map<string, [number, number, number]>();
function rgb(css: string): [number, number, number] {
  let c = COLORS.get(css);
  if (!c) { const k = new THREE.Color(css); COLORS.set(css, (c = [k.r, k.g, k.b])); }
  return c;
}

export class ScreenMarks {
  private readonly rect = new THREE.InstancedBufferAttribute(new Float32Array(MAX_GLYPHS * 4), 4);
  private readonly tint = new THREE.InstancedBufferAttribute(new Float32Array(MAX_GLYPHS * 4), 4);
  private readonly cell = new THREE.InstancedBufferAttribute(new Float32Array(MAX_GLYPHS), 1);
  private readonly digits = texture(blank());
  private readonly arc = uniform(new THREE.Vector2());
  private readonly arcTint = uniform(new THREE.Vector3());
  /** [in the world's scene, in the gun's] */
  private readonly numberMeshes: THREE.Mesh[];
  private readonly arcMeshes: THREE.Mesh[];
  private readonly ringMeshes: THREE.Mesh[];
  /** the ring: how far it is filled; a pixel in clip space */
  private readonly ring = uniform(new THREE.Vector3());
  private readonly glyphs: Glyph[] = [];
  private shotAngle = 0;
  private shotAt = -1e9;
  /** frames each scene still draws both once, empty: their shaders are made before the first hit */
  private readonly prime = [3, 3];

  constructor(world: THREE.Scene, gun: THREE.Scene) {
    const make = (g: THREE.BufferGeometry, m: THREE.Material, name: string) => [world, gun].map((scene, i) => {
      const mesh = new THREE.Mesh(g, m);
      mesh.name = name; mesh.frustumCulled = false; mesh.renderOrder = 1e6; mesh.visible = false;
      if (i === 0) mesh.layers.set(LAYER.PLAYERS); // not in the shadow map or the minimap's picture
      scene.add(mesh);
      return mesh;
    });
    this.numberMeshes = make(new THREE.PlaneGeometry(2, 2), this.numberMaterial(), "damage numbers");
    this.arcMeshes = make(arcGeometry(), this.arcMaterial(), "hit direction");
    this.ringMeshes = make(ringGeometry(), this.ringMaterial(), "reload ring");
    void digitPicture().then((t) => { const old = this.digits.value; this.digits.value = t; old.dispose(); }, () => { /* no numbers */ });
  }

  private numberMaterial(): THREE.Material {
    const rect: TslAny = instancedDynamicBufferAttribute(this.rect, "vec4" as const), tint: TslAny = varying(instancedDynamicBufferAttribute(this.tint, "vec4" as const));
    const cell: TslAny = instancedDynamicBufferAttribute(this.cell, "float" as const);
    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthTest: false, depthWrite: false, fog: false });
    m.vertexNode = vec4(rect.xy.add(positionGeometry.xy.mul(rect.zw)) as TslAny, 0, 1);
    const at = varying(vec2(uv().x.add(cell).div(DIGITS.length), float(1).sub(uv().y)));
    m.colorNode = vec4(tint.rgb, tint.a.mul(this.digits.sample(at as TslAny).a));
    return m;
  }

  private arcMaterial(): THREE.Material {
    // position: along (-1..1), across (-1..1), nothing; ring: radius, half its thickness
    const p: TslAny = positionGeometry, ring: TslAny = attribute("ring", "vec2");
    const a: TslAny = this.arc.x.add(p.x.mul(Math.PI / 8)), r: TslAny = ring.x.add(p.y.mul(ring.y));
    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthTest: false, depthWrite: false, fog: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
    m.vertexNode = vec4(a.cos().mul(r).mul(this.arc.y), a.sin().mul(r), 0, 1);
    const v: TslAny = (varying(p.y) as TslAny).abs();
    m.colorNode = vec4(this.arcTint as TslAny, clamp(float(1).sub(v).div(fwidth(v).max(1e-4)), 0, 1) as TslAny);
    return m;
  }

  private ringMaterial(): THREE.Material {
    // position: along (0..1), across (-1..1), nothing
    const p: TslAny = positionGeometry, ring: TslAny = this.ring, a = float(Math.PI / 2).sub(p.x.mul(ring.x).mul(2 * Math.PI)) as TslAny, r = p.y.mul(3).add(40);
    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthTest: false, depthWrite: false, fog: false, side: THREE.DoubleSide });
    m.vertexNode = vec4(a.cos().mul(r).mul(ring.y), a.sin().mul(r).mul(ring.z), 0, 1);
    const v: TslAny = (varying(p.y) as TslAny).abs();
    m.colorNode = vec4(1, 1, 1, clamp(float(1).sub(v).div(fwidth(v).max(1e-4)), 0, 1).mul(0.3) as TslAny);
    return m;
  }

  /** The shaders are made anew (anti-aliasing or shadows switched): again before they are needed. */
  again() { this.prime[0] = this.prime[1] = 3; }

  /** A damage event on us: the angle from our yaw to the shooter. */
  shotFrom(angle: number, now: number) { this.shotAngle = angle; this.shotAt = now; }

  /** Every frame, before it is drawn. gun: the gun's pass comes last; w, h: the screen in CSS px. */
  frame(numbers: readonly ScreenNumber[], reload: ReloadMessage["ring"], now: number, w: number, h: number, gun: boolean) {
    const last = gun ? 1 : 0, priming = this.prime[last] > 0;
    if (priming) this.prime[last]--;
    let n = 0;
    for (const s of numbers) {
      this.glyphs.length = 0;
      const [r, g, b] = rgb(s.color), alpha = Math.min(1, s.alpha);
      for (const q of layoutNumber(s, w, h, this.glyphs)) {
        if (n === MAX_GLYPHS) break;
        this.rect.setXYZW(n, q.x, q.y, q.hw, q.hh); this.tint.setXYZW(n, r, g, b, alpha); this.cell.setX(n++, q.cell);
      }
    }
    if (n) this.rect.needsUpdate = this.tint.needsUpdate = this.cell.needsUpdate = true;
    else if (priming) { this.rect.setXYZW(0, 0, 0, 0, 0); this.rect.needsUpdate = true; }
    const left = 1 - (now - this.shotAt) / ARC_LIFE_MS, arcs = left > 0;
    this.arc.value.set(this.shotAngle, h / w);
    if (arcs) this.arcTint.value.set(...arcColor(left)); else this.arcTint.value.set(0, 0, 0);
    const done = reload ? (performance.timeOrigin + now - reload.start) / (reload.end - reload.start) : 1, turning = done > 0 && done < 1;
    this.ring.value.set(turning ? done : 0, 2 / w, 2 / h);
    for (let i = 0; i < 2; i++) {
      const here = i === last, a = this.numberMeshes[i] as THREE.Mesh & { count: number };
      a.visible = here && (n > 0 || priming); a.count = Math.max(n, 1);
      this.arcMeshes[i].visible = here && (arcs || priming);
      this.ringMeshes[i].visible = here && (turning || priming);
    }
  }
}

function blank(): THREE.Texture { const t = new THREE.DataTexture(new Uint8Array(4), 1, 1); t.needsUpdate = true; return t; }

async function digitPicture(): Promise<THREE.Texture> {
  const c = new OffscreenCanvas(CELL_W * DIGITS.length, CELL_H), g = c.getContext("2d")!;
  g.font = `normal ${FONT}px Arial`; g.textAlign = "center"; g.textBaseline = "alphabetic"; g.fillStyle = "#fff";
  for (let i = 0; i < DIGITS.length; i++) g.fillText(DIGITS[i], (i + 0.5) * CELL_W, LINE);
  const t = new THREE.Texture(await createImageBitmap(c)); // (an ImageBitmap: r184 makes mipmaps of these)
  t.colorSpace = THREE.NoColorSpace; t.flipY = false; t.needsUpdate = true;
  return t;
}

function ringGeometry(): THREE.BufferGeometry {
  const STEPS = 64, pos: number[] = [], index: number[] = [];
  for (let i = 0; i <= STEPS; i++) for (const v of [-1, 1]) pos.push(i / STEPS, v, 0);
  for (let i = 0; i < STEPS; i++) { const k = 2 * i; index.push(k, k + 2, k + 1, k + 1, k + 2, k + 3); }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(index);
  return g;
}

function arcGeometry(): THREE.BufferGeometry {
  const STEPS = 16, pos: number[] = [], ring: number[] = [], index: number[] = [];
  for (const [radius, half] of [[0.5, 0.02], [0.45, 0.01]]) {
    const o = pos.length / 3;
    for (let i = 0; i <= STEPS; i++) for (const v of [-1, 1]) { pos.push((2 * i) / STEPS - 1, v, 0); ring.push(radius, half); }
    for (let i = 0; i < STEPS; i++) { const k = o + 2 * i; index.push(k, k + 2, k + 1, k + 1, k + 2, k + 3); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("ring", new THREE.Float32BufferAttribute(ring, 2));
  g.setIndex(index);
  return g;
}

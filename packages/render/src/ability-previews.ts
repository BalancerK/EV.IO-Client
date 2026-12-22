// ev.io's PersonalEffectsRenderer previews of an armed ability:
// - the teleport's landing: a double pyramid (0.6 scale, 1.2 up, 1 down, 1 wide), pink 0xffaaaa at 0.6,
//   turning 0.14 rad a tick;
// - a held throwable's path: a white ribbon at 0.6 (0.8 m wide), widening to 1.8 m before its last
//   point, an arrow head.
import * as THREE from "three/webgpu";
import { LAYER } from "./look.ts";

const RIBBON_POINTS = 30; // ev.io's 60 vertices

export class AbilityPreviews {
  private readonly figure: THREE.Mesh;
  private readonly ribbon: THREE.Mesh;
  private readonly ribbonPos: THREE.BufferAttribute;

  constructor(scene: THREE.Scene) {
    const g = new THREE.BufferGeometry();
    const v = [[0, 1.2, 0], [-0.5, 0.1, 0.5], [0.5, 0.1, 0.5], [-0.5, 0.1, -0.5], [0.5, 0.1, -0.5], [0, -1, 0]];
    const faces = [[0, 1, 2], [0, 1, 3], [0, 2, 4], [0, 3, 4], [5, 1, 2], [5, 1, 3], [5, 2, 4], [5, 3, 4]];
    g.setAttribute("position", new THREE.Float32BufferAttribute(faces.flat().flatMap((i) => v[i]), 3)); // flat faces (ev.io's face normals)
    g.computeVertexNormals();
    this.figure = new THREE.Mesh(g, new THREE.MeshPhongMaterial({ side: THREE.DoubleSide, color: 0xffaaaa, transparent: true, opacity: 0.6 }));
    this.figure.scale.setScalar(0.6);
    this.figure.visible = false;
    this.figure.frustumCulled = false;
    this.figure.layers.set(LAYER.PLAYERS);
    scene.add(this.figure);

    const r = new THREE.BufferGeometry();
    this.ribbonPos = new THREE.BufferAttribute(new Float32Array(RIBBON_POINTS * 2 * 3), 3);
    this.ribbonPos.setUsage(THREE.DynamicDrawUsage);
    r.setAttribute("position", this.ribbonPos);
    const idx: number[] = [];
    for (let k = 0; k < RIBBON_POINTS - 1; k++) idx.push(2 * k, 2 * k + 1, 2 * k + 2, 2 * k + 2, 2 * k + 1, 2 * k + 3);
    r.setIndex(idx);
    this.ribbon = new THREE.Mesh(r, new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, transparent: true, opacity: 0.6, depthWrite: false }));
    this.ribbon.visible = false;
    this.ribbon.frustumCulled = false;
    this.ribbon.layers.set(LAYER.PLAYERS);
    scene.add(this.ribbon);
  }

  /** tp: the landing (none: hidden); arc: the path's points; tickExact: ev.io's localTickExact */
  frame(tp: [number, number, number] | undefined, arc: number[] | undefined, tickExact: number) {
    this.figure.visible = !!tp;
    if (tp) { this.figure.position.set(tp[0], tp[1], tp[2]); this.figure.rotation.y = 0.14 * tickExact; }
    const n = arc ? Math.min(arc.length / 3, RIBBON_POINTS - 1) : 0;
    this.ribbon.visible = n >= 3;
    if (n < 3) return;
    const a = this.ribbonPos.array as Float32Array, P = (k: number) => [arc![3 * k], arc![3 * k + 1], arc![3 * k + 2]];
    // ev.io's sideways direction: across the path's first step, flat
    const [x0, , z0] = P(0), [x1, , z1] = P(1);
    let sx = -(z1 - z0), sz = x1 - x0;
    const l = Math.hypot(sx, sz) || 1; sx /= l; sz /= l;
    const put = (k: number, x: number, y: number, z: number, w: number) => { a.set([x + sx * w, y, z + sz * w], 6 * k); a.set([x - sx * w, y, z - sz * w], 6 * k + 3); };
    for (let k = 0; k < n - 1; k++) { const [x, y, z] = P(k); put(k, x, y, z, 0.4); }
    { const [x, y, z] = P(n - 2); put(n - 1, x, y, z, 0.9); }
    const [ex, ey, ez] = P(n - 1);
    for (let k = n; k < RIBBON_POINTS; k++) put(k, ex, ey, ez, 0);
    this.ribbonPos.needsUpdate = true;
  }
}

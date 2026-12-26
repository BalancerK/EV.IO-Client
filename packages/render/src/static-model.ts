// Scene tree + static meshes -> three objects (ev.io: buildThreeModel).
//
// Like ev.io: one Group per node with its local transform, a Mesh where the node has a mesh, one
// geometry group per submesh, uv1 = lightmap uvs (tiled/offset per node) or the colour uvs, and the
// whole model mirrored on X (the files are left-handed). The mirror is why positions coming from
// the game state need no conversion.
import * as THREE from "three/webgpu";
import type { ObjectMesh, SceneNode } from "../../assets/src/evformat.ts";
import type { MaterialSet } from "./materials.ts";

export interface StaticModelStats { nodes: number; meshes: number; groups: number; triangles: number }

export function buildStaticModel(root: SceneNode, meshes: ObjectMesh[], materials: MaterialSet, castShadows: boolean, chunk = false): { object: THREE.Group; stats: StaticModelStats } {
  const stats: StaticModelStats = { nodes: 0, meshes: 0, groups: 0, triangles: 0 };
  const top = new THREE.Group();
  add(top, root, meshes, materials, castShadows, stats, chunk ? new THREE.Matrix4() : null);
  top.scale.x *= -1;
  return { object: top, stats };
}

function add(parent: THREE.Object3D, node: SceneNode, meshes: ObjectMesh[], materials: MaterialSet, cast: boolean, stats: StaticModelStats, world: THREE.Matrix4 | null): void {
  stats.nodes++;
  const t = node.transform;
  const at = world && world.clone().multiply(new THREE.Matrix4().compose(new THREE.Vector3(t.position.x, t.position.y, t.position.z), new THREE.Quaternion(t.rotation.x, t.rotation.y, t.rotation.z, t.rotation.w), new THREE.Vector3(t.scale.x, t.scale.y, t.scale.z)));
  const o = node.features & 2 && node.targetObjectIndex !== undefined && meshes[node.targetObjectIndex]
    ? meshObject(node, meshes[node.targetObjectIndex], materials, cast, stats, at)
    : new THREE.Group();
  if (node.features & 1) o.name = node.name ?? "";
  parent.add(o);
  o.position.set(t.position.x, t.position.y, t.position.z);
  o.quaternion.set(t.rotation.x, t.rotation.y, t.rotation.z, t.rotation.w);
  o.scale.set(t.scale.x, t.scale.y, t.scale.z);
  for (const c of node.children) add(o, c, meshes, materials, cast, stats, at);
}

function meshObject(node: SceneNode, mesh: ObjectMesh, materials: MaterialSet, cast: boolean, stats: StaticModelStats, world: THREE.Matrix4 | null): THREE.Object3D {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(mesh.vertexBuffer, 3));
  if (mesh.features & 1 && mesh.normalBuffer) g.setAttribute("normal", new THREE.BufferAttribute(mesh.normalBuffer, 3));
  if (mesh.features & 2 && mesh.uvBuffer) {
    const uv = new THREE.BufferAttribute(mesh.uvBuffer, 2);
    g.setAttribute("uv", uv);
    if (!(mesh.features & 4)) g.setAttribute("uv1", uv);
  }
  if (mesh.features & 4 && mesh.lightUvBuffer) {
    const src = mesh.lightUvBuffer, out = new Float32Array(src.length);
    const tx = node.lightmapTilingX ?? 0, ty = node.lightmapTilingY ?? 0, ox = node.lightmapOffsetX ?? 0, oy = node.lightmapOffsetY ?? 0;
    for (let i = 0; i < src.length; i += 2) { out[i] = src[i] * tx + ox; out[i + 1] = src[i + 1] * ty + oy; }
    g.setAttribute("uv1", new THREE.BufferAttribute(out, 2));
  }
  const lightmapIndex = node.features & 8 ? node.lightmapTextureIndex! : -1;
  const materialIndex = (i: number) => node.materialIndices?.[i] ?? 0;
  // ev.io: cast and receive only for nodes flagged 16 whose materials are all opaque
  const receives = !!(node.features & 16) && mesh.submeshes.every((_, i) => !materials.isTransparent(materialIndex(i))), shadows = cast && receives;
  if (world) return chunked(g, mesh, mesh.submeshes.map((_, i) => materials.get(materialIndex(i), lightmapIndex, shadows)), shadows, world, stats);
  let total = 0;
  for (const s of mesh.submeshes) total += s.indexBuffer.length;
  const index = new Uint32Array(total);
  const mats: THREE.Material[] = [];
  let at = 0;
  mesh.submeshes.forEach((s, i) => {
    index.set(s.indexBuffer, at);
    g.addGroup(at, s.indexBuffer.length, i);
    at += s.indexBuffer.length;
    mats.push(materials.get(materialIndex(i), lightmapIndex, shadows));
  });
  g.setIndex(new THREE.BufferAttribute(index, 1));
  const m = new THREE.Mesh(g, mats);
  m.castShadow = shadows; m.receiveShadow = shadows;
  m.userData.receives = receives; // (the gun in first person: no shadow map, shaded by first-person.ts)
  stats.meshes++; stats.groups += mesh.submeshes.length; stats.triangles += total / 3;
  return m;
}

// ev.io's maps come merged by material into meshes of up to 22k triangles that reach over 100 m, with their middles
// anywhere: hardly one is ever off the screen, and "near things first" cannot work, so half the map's graphics time went
// into surfaces another then covered. So each is cut into compact pieces: only the order of its triangles changes. Each
// frame the pieces in view are drawn, the near ones first, as ranges of the one mesh. (As meshes of their own they cost
// more than they saved: 12 us of processor for each draw three sets up.)
/** a piece: at most this wide (m) and this many triangles, but not cut under so few */
const CHUNK = { size: 40, most: 4000, least: 600 };

/** A map mesh of one material, in pieces. three draws its ranges as it does a BatchedMesh's: see drawPieces. */
export class PiecedMesh extends THREE.Mesh {
  /** for each piece: first index, count */
  readonly ranges: Uint32Array;
  /** for each piece: middle and radius, in the mesh's own space */
  readonly balls: Float64Array;
  /** draw no further pieces after this many indices (the near ones hide most) */
  most = Infinity;
  _multiDrawStarts: Uint32Array; _multiDrawCounts: Uint32Array; _multiDrawCount = 1;
  constructor(g: THREE.BufferGeometry, material: THREE.Material[], ranges: Uint32Array, balls: Float64Array) {
    super(g, material);
    this.ranges = ranges; this.balls = balls; this.frustumCulled = false;
    this._multiDrawStarts = new Uint32Array(ranges.length / 2); this._multiDrawCounts = new Uint32Array(ranges.length / 2);
    this._multiDrawCounts[0] = g.index!.count; // all of it, until told
  }
}

/** Has the WebGPU renderer draw a PiecedMesh's ranges. (Only while it draws: a mesh known as batched gets a batch's shader.) */
export function drawPieces(backend: { draw(o: { object: THREE.Object3D }, info: unknown): void }): void {
  const draw = backend.draw;
  backend.draw = function (o, info) {
    const m = o.object as PiecedMesh & { isBatchedMesh?: boolean };
    if (!m.ranges) return draw.call(this, o, info);
    m.isBatchedMesh = true;
    try { draw.call(this, o, info); } finally { m.isBatchedMesh = false; }
  };
}

interface DrawnObject { object: PiecedMesh; camera: THREE.Camera; getMonitor(): object; context: { sampleCount: number } }
interface Rest { drawn: DrawnObject; shader: object; due: number; lights: unknown; version: number; samples: number; x: number; y: number; z: number }
/** every map surface is worked out again at the latest after this many of three's frames (about 60 pictures) */
const REST_FRAMES = 200;
/**
 * Has three draw the map's surfaces without working them out again. For every surface in every frame it looks up its
 * state, compares its settings and works out its values (all of them, for a material with shader parts of our own, as the
 * shadow rule); a map's surfaces hold nothing that changes, but for what a whole picture shares (the camera, the
 * lights), which the first surface of each shader brings. A surface still takes the long way when it is new, when it moved,
 * when its lights or the anti-aliasing changed, after `wake` (the shadows, battle royale's fog), and in turn every
 * REST_FRAMES, so nothing missed here stays wrong.
 */
export function restPieces(renderer: THREE.Renderer): { wake(): void } {
  type Draw = (object: THREE.Object3D, material: THREE.Material, scene: THREE.Scene, camera: THREE.Camera, lights: unknown, group: unknown, clipping: unknown, pass?: string) => void;
  const r = renderer as unknown as { _renderObjectDirect: Draw; _currentRenderContext: object; _currentRenderBundle: object | null; info: unknown;
    _objects: { get(...a: unknown[]): DrawnObject }; _pipelines: { isReady(o: DrawnObject): boolean }; _nodes: { nodeFrame: { renderId: number; frameId: number } }; backend: { draw(o: DrawnObject, info: unknown): void } };
  const long = r._renderObjectDirect, firsts = new WeakMap<object, number>();
  /** by picture (the screen, the map's plan), then by surface */
  let contexts = new WeakMap<object, WeakMap<THREE.Object3D, Rest>>(), turn = 0;
  r._renderObjectDirect = function (object, material, scene, camera, lights, group, clipping, pass) {
    const m = object as PiecedMesh;
    // (adverts change their picture; they are not toon materials)
    if (!m.ranges || pass || r._currentRenderBundle || !(material as { isMeshToonNodeMaterial?: boolean }).isMeshToonNodeMaterial) return long.call(r, object, material, scene, camera, lights, group, clipping, pass);
    const context = r._currentRenderContext as { sampleCount: number }, { renderId, frameId } = r._nodes.nodeFrame, e = m.matrixWorld.elements;
    let known = contexts.get(context); if (!known) contexts.set(context, known = new WeakMap());
    const s = known.get(m);
    if (s && frameId < s.due && firsts.get(s.shader) === renderId && s.lights === lights && s.version === material.version && s.samples === context.sampleCount && s.x === e[12] && s.y === e[13] && s.z === e[14]) {
      s.drawn.camera = camera;
      r.backend.draw(s.drawn, r.info);
      return;
    }
    long.call(r, object, material, scene, camera, lights, group, clipping, pass);
    const drawn = r._objects.get(object, material, scene, camera, lights, context, clipping, pass), shader = drawn.getMonitor();
    firsts.set(shader, renderId);
    if (!r._pipelines.isReady(drawn)) { known.delete(m); return; }
    // (new ones come due one after another, not all in one frame)
    if (!s || s.drawn !== drawn || frameId >= s.due) known.set(m, { drawn, shader, due: frameId + (s ? REST_FRAMES : 1 + (turn++ % REST_FRAMES)), lights, version: material.version, samples: context.sampleCount, x: e[12], y: e[13], z: e[14] });
    else { s.lights = lights; s.version = material.version; s.samples = context.sampleCount; s.x = e[12]; s.y = e[13]; s.z = e[14]; }
  };
  return { wake() { contexts = new WeakMap(); } };
}

function chunked(g: THREE.BufferGeometry, mesh: ObjectMesh, mats: THREE.Material[], shadows: boolean, world: THREE.Matrix4, stats: StaticModelStats): THREE.Group {
  const group = new THREE.Group(), pos = mesh.vertexBuffer;
  stats.meshes++;
  mesh.submeshes.forEach((s, i) => {
    stats.groups++; stats.triangles += s.indexBuffer.length / 3;
    if (!s.indexBuffer.length) return;
    // an advert's surface is one picture: whole
    const pieces = mats[i].name === "_Billboard" ? [Uint32Array.from(s.indexBuffer)] : cutTriangles(pos, s.indexBuffer, world);
    const all = new Uint32Array(s.indexBuffer.length), ranges = new Uint32Array(pieces.length * 2), balls = new Float64Array(pieces.length * 4), whole = new THREE.Box3(), box = new THREE.Box3();
    let at = 0;
    pieces.forEach((index, n) => {
      all.set(index, at); ranges[n * 2] = at; ranges[n * 2 + 1] = index.length; at += index.length;
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, far = 0;
      for (let j = 0; j < index.length; j++) { const v = index[j] * 3, x = pos[v], y = pos[v + 1], z = pos[v + 2]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; if (z < z0) z0 = z; if (z > z1) z1 = z; }
      box.min.set(x0, y0, z0); box.max.set(x1, y1, z1); whole.union(box);
      const x = (x0 + x1) / 2, y = (y0 + y1) / 2, z = (z0 + z1) / 2;
      for (let j = 0; j < index.length; j++) { const v = index[j] * 3, d = (pos[v] - x) ** 2 + (pos[v + 1] - y) ** 2 + (pos[v + 2] - z) ** 2; if (d > far) far = d; }
      balls.set([x, y, z, Math.sqrt(far)], n * 4);
    });
    const c = new THREE.BufferGeometry();
    for (const [k, a] of Object.entries(g.attributes)) c.setAttribute(k, a);
    c.setIndex(new THREE.BufferAttribute(all, 1));
    c.addGroup(0, all.length, 0);
    c.boundingBox = whole; c.boundingSphere = whole.getBoundingSphere(new THREE.Sphere()); // (three would take all the shared vertices)
    const m = new PiecedMesh(c, [mats[i]], ranges, balls);
    m.castShadow = shadows; m.receiveShadow = shadows;
    group.add(m);
  });
  return group;
}

/** (20,000 triangles: with 40,000 or all of them the frame took longer, Radeon 780M, at full and at half size) */
const DEPTH_MOST = 3 * 2e4;
/**
 * The map once more, depth only: all its pieces in one mesh, so that the near ones of every material come first. Drawn before
 * the rest, it has the card leave out whatever lies behind before working out its colour. A little further back than the map
 * itself (polygonOffset), which is worked out by another way and must not lose to it.
 */
export function depthModel(root: THREE.Object3D): PiecedMesh | null {
  const found: PiecedMesh[] = []; let vertices = 0, indices = 0, pieces = 0;
  const look = (o: THREE.Object3D) => {
    if (o.name.startsWith("BIND_")) return; // (battle royale's ship, which is taken out of the map)
    const m = o as PiecedMesh;
    if (m.ranges && (m.material as THREE.Material[]).every((x) => !x.transparent && x.side === THREE.FrontSide)) { found.push(m); indices += m.geometry.index!.count; pieces += m.ranges.length / 2; }
    o.children.forEach(look);
  };
  look(root);
  if (!indices) return null;
  // only the vertices these pieces use, in the map's space
  const index = new Uint32Array(indices), ranges = new Uint32Array(pieces * 2), balls = new Float64Array(pieces * 4), b = new THREE.Sphere(), out: Float32Array[] = [];
  let at = 0, n = 0;
  for (const m of found) {
    const pos = m.geometry.attributes.position.array, from = m.geometry.index!.array, e = m.matrixWorld.elements, to = new Int32Array(pos.length / 3).fill(-1), own = new Float32Array(pos.length); let k = 0;
    // (the model is mirrored: its triangles turn the other way round once the mirror is in the vertices)
    const flip = m.matrixWorld.determinant() < 0;
    for (let i = 0; i < from.length; i += 3) for (let c = 0; c < 3; c++) {
      const v = from[i + (flip && c ? 3 - c : c)];
      if (to[v] < 0) { const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2]; own[k * 3] = e[0] * x + e[4] * y + e[8] * z + e[12]; own[k * 3 + 1] = e[1] * x + e[5] * y + e[9] * z + e[13]; own[k * 3 + 2] = e[2] * x + e[6] * y + e[10] * z + e[14]; to[v] = k++; }
      index[at + i + c] = vertices + to[v];
    }
    for (let i = 0; i < m.ranges.length / 2; i++, n++) { ranges[n * 2] = at + m.ranges[i * 2]; ranges[n * 2 + 1] = m.ranges[i * 2 + 1]; b.center.fromArray(m.balls, i * 4); b.radius = m.balls[i * 4 + 3]; b.applyMatrix4(m.matrixWorld); balls.set([b.center.x, b.center.y, b.center.z, b.radius], n * 4); }
    out.push(own.slice(0, k * 3)); at += from.length; vertices += k;
  }
  const all = new Float32Array(vertices * 3); let w = 0; for (const o of out) { all.set(o, w); w += o.length; }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(all, 3)); g.setIndex(new THREE.BufferAttribute(index, 1)); g.addGroup(0, indices, 0);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
  const mat = new THREE.MeshBasicMaterial({ colorWrite: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 4, fog: false });
  const m = new PiecedMesh(g, [mat], ranges, balls);
  m.renderOrder = -1000; m.name = "depth";
  m.most = DEPTH_MOST;
  return m;
}

/** Which pieces of a map's meshes are in view, the near ones first. Nothing in a map moves: their places are worked out once. */
export class PieceCuller {
  private readonly planes = new Float64Array(24);
  private readonly meshes: { m: PiecedMesh; balls: Float64Array; near: Float64Array; order: number[] }[] = [];
  constructor(roots: THREE.Object3D[]) {
    const b = new THREE.Sphere();
    for (const root of roots) root.traverse((o) => {
      const m = o as PiecedMesh; if (!m.ranges) return;
      const n = m.ranges.length / 2, balls = new Float64Array(n * 4);
      for (let i = 0; i < n; i++) { b.center.fromArray(m.balls, i * 4); b.radius = m.balls[i * 4 + 3]; b.applyMatrix4(m.matrixWorld); balls.set([b.center.x, b.center.y, b.center.z, b.radius], i * 4); }
      this.meshes.push({ m, balls, near: new Float64Array(n), order: [] });
    });
  }
  /** all: every piece (the shadow map is drawn in this frame) */
  frame(planes: THREE.Plane[], eye: THREE.Vector3, all: boolean): void {
    const P = this.planes, ex = eye.x, ey = eye.y, ez = eye.z;
    planes.forEach((p, i) => { P[i * 4] = p.normal.x; P[i * 4 + 1] = p.normal.y; P[i * 4 + 2] = p.normal.z; P[i * 4 + 3] = p.constant; });
    for (const e of this.meshes) {
      const { m, balls, near, order } = e; order.length = 0;
      for (let i = 0, k = 0; k < balls.length; i++, k += 4) {
        const x = balls[k], y = balls[k + 1], z = balls[k + 2], r = balls[k + 3]; let see = true;
        if (!all) for (let j = 0; j < 24; j += 4) if (P[j] * x + P[j + 1] * y + P[j + 2] * z + P[j + 3] < -r) { see = false; break; }
        if (!see) continue;
        const d = (x - ex) * (x - ex) + (y - ey) * (y - ey) + (z - ez) * (z - ez); near[i] = d; // (squared: only compared)
        let at = order.length; order.push(i); // (few, and nearly in order: insertion)
        while (at > 0 && near[order[at - 1]] > d) { order[at] = order[at - 1]; at--; }
        order[at] = i;
      }
      m.visible = order.length > 0;
      if (!m.visible) continue;
      const s = m._multiDrawStarts, c = m._multiDrawCounts, R = m.ranges; let n = 0;
      let left = m.most;
      for (const i of order) {
        if (left <= 0) break;
        left -= R[i * 2 + 1];
        const from = R[i * 2], count = R[i * 2 + 1];
        if (n && s[n - 1] / 4 + c[n - 1] === from) c[n - 1] += count; else { s[n] = from * 4; c[n++] = count; }
      }
      m._multiDrawCount = n;
      m.geometry.boundingSphere!.center.fromArray(m.balls, order[0] * 4); // (what three sorts the meshes by)
    }
  }
}

/** Triangles cut in two along their longest side until compact, each piece in its first order (neighbours stay neighbours,
 * which the card's vertex cache needs). world: the mesh's place (its scale). */
export function cutTriangles(pos: ArrayLike<number>, index: ArrayLike<number>, world: THREE.Matrix4, limits = CHUNK): Uint32Array[] {
  const n = index.length / 3, mid = new Float32Array(n * 3), e = world.elements, out: Uint32Array[] = [];
  for (let t = 0; t < n; t++) {
    const a = index[t * 3] * 3, b = index[t * 3 + 1] * 3, c = index[t * 3 + 2] * 3;
    const x = (pos[a] + pos[b] + pos[c]) / 3, y = (pos[a + 1] + pos[b + 1] + pos[c + 1]) / 3, z = (pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3;
    for (let k = 0; k < 3; k++) mid[t * 3 + k] = e[k] * x + e[4 + k] * y + e[8 + k] * z + e[12 + k];
  }
  const list = Uint32Array.from({ length: n }, (_, i) => i);
  const spare = new Uint32Array(n);
  const cut = (from: number, to: number) => {
    let a = 0, side = -1, sum = 0;
    for (let k = 0; k < 3; k++) {
      let lo = Infinity, hi = -Infinity, s = 0;
      for (let i = from; i < to; i++) { const v = mid[list[i] * 3 + k]; if (v < lo) lo = v; if (v > hi) hi = v; s += v; }
      if (hi - lo > side) { side = hi - lo; a = k; sum = s; }
    }
    if (to - from >= limits.least * 2 && (side > limits.size || to - from > limits.most)) {
      const at = sum / (to - from); let l = from, r = 0;
      for (let i = from; i < to; i++) { const t = list[i]; if (mid[t * 3 + a] < at) list[l++] = t; else spare[r++] = t; }
      for (let i = 0; i < r; i++) list[l + i] = spare[i];
      if (l > from && l < to) { cut(from, l); cut(l, to); return; }
    }
    const o = new Uint32Array((to - from) * 3);
    for (let i = from, k = 0; i < to; i++) { const t = list[i] * 3; o[k++] = index[t]; o[k++] = index[t + 1]; o[k++] = index[t + 2]; }
    out.push(o);
  };
  if (n) cut(0, n);
  return out;
}

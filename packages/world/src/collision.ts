// The map's collision triangles, for cosmetic physics (ragdolls) and line-of-sight tests on the client.
// Which triangles: as ev.io's collision environment, the meshes of scene nodes with feature 4, in world
// space, mirrored on X like the rest of the map; each triangle carries its node's collision layer.
// Ragdoll points are ev.io "projectile colliders", whose layer mask is all bits: every collidable
// triangle counts.
// Lookups: a grid of 4 m cells on X/Z (ev.io bins its triangles the same way); a triangle sits in
// every cell its bounds touch.
// The sphere move is simpler than ev.io's sweep (moveProjectileBy): the sphere stops where its
// path first touches a triangle face, then is pushed out of any triangle it overlaps. Exact enough
// for ragdolls, which only need to rest on floors and not pass through walls.
import type { ObjectMesh, SceneNode } from "../../assets/src/evformat.ts";

const CELL = 4;

export class CollisionWorld {
  /** 9 floats per triangle (3 corners) */
  readonly tris: Float32Array;
  /** unit normal per triangle */
  private readonly normals: Float32Array;
  private readonly cells = new Map<number, number[]>();
  private readonly stamp: Uint32Array;
  private query = 0;
  private readonly found: number[] = [];

  constructor(tris: Float32Array) {
    this.tris = tris;
    const n = tris.length / 9;
    this.normals = new Float32Array(n * 3);
    this.stamp = new Uint32Array(n);
    for (let t = 0; t < n; t++) {
      const o = t * 9;
      const ux = tris[o + 3] - tris[o], uy = tris[o + 4] - tris[o + 1], uz = tris[o + 5] - tris[o + 2];
      const vx = tris[o + 6] - tris[o], vy = tris[o + 7] - tris[o + 1], vz = tris[o + 8] - tris[o + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l; ny /= l; nz /= l;
      this.normals[t * 3] = nx; this.normals[t * 3 + 1] = ny; this.normals[t * 3 + 2] = nz;
      const x0 = Math.floor(Math.min(tris[o], tris[o + 3], tris[o + 6]) / CELL), x1 = Math.floor(Math.max(tris[o], tris[o + 3], tris[o + 6]) / CELL);
      const z0 = Math.floor(Math.min(tris[o + 2], tris[o + 5], tris[o + 8]) / CELL), z1 = Math.floor(Math.max(tris[o + 2], tris[o + 5], tris[o + 8]) / CELL);
      for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
        const k = key(x, z);
        let c = this.cells.get(k);
        if (!c) this.cells.set(k, (c = []));
        c.push(t);
      }
    }
  }

  get triangleCount(): number { return this.tris.length / 9; }

  /** Triangles whose cells overlap the box (each once). */
  private gather(minX: number, minZ: number, maxX: number, maxZ: number): number[] {
    const out = this.found;
    out.length = 0;
    if (++this.query === 0xffffffff) { this.stamp.fill(0); this.query = 1; }
    const x0 = Math.floor(minX / CELL), x1 = Math.floor(maxX / CELL), z0 = Math.floor(minZ / CELL), z1 = Math.floor(maxZ / CELL);
    if ((x1 - x0 + 1) * (z1 - z0 + 1) > 4096) return out; // a nonsense move (teleport, NaN): skip
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
      const c = this.cells.get(key(x, z));
      if (c) for (const t of c) if (this.stamp[t] !== this.query) { this.stamp[t] = this.query; out.push(t); }
    }
    return out;
  }

  /**
   * Moves a sphere of radius r from p by d; p is changed to where it ends. Returns whether it touched
   * a triangle (ev.io: collider.collided).
   */
  moveSphere(p: { x: number; y: number; z: number }, d: { x: number; y: number; z: number }, r: number): boolean {
    const tx = p.x + d.x, ty = p.y + d.y, tz = p.z + d.z;
    const list = this.gather(Math.min(p.x, tx) - r, Math.min(p.z, tz) - r, Math.max(p.x, tx) + r, Math.max(p.z, tz) + r);
    const T = this.tris, N = this.normals;
    // first contact of the moving sphere with a triangle face
    let tMin = 1, hit = false;
    for (const t of list) {
      const o = t * 9, nx = N[t * 3], ny = N[t * 3 + 1], nz = N[t * 3 + 2];
      let d0 = (p.x - T[o]) * nx + (p.y - T[o + 1]) * ny + (p.z - T[o + 2]) * nz;
      let d1 = (tx - T[o]) * nx + (ty - T[o + 1]) * ny + (tz - T[o + 2]) * nz;
      let s = 1;
      if (d0 < 0) { d0 = -d0; d1 = -d1; s = -1; } // either side
      if (d0 < r || d1 >= r) continue; // already touching (push-out handles it) or not reaching the plane
      const k = (d0 - r) / (d0 - d1);
      if (k >= tMin) continue;
      // centre at contact, projected on the plane
      const cx = p.x + d.x * k - s * nx * r, cy = p.y + d.y * k - s * ny * r, cz = p.z + d.z * k - s * nz * r;
      if (insideTriangle(T, o, nx, ny, nz, cx, cy, cz)) { tMin = k; hit = true; }
    }
    p.x += d.x * tMin; p.y += d.y * tMin; p.z += d.z * tMin;
    // push out of triangles the sphere overlaps (edges and corners included)
    for (let pass = 0; pass < 2; pass++) {
      let moved = false;
      for (const t of list) {
        closestOnTriangle(T, t * 9, p.x, p.y, p.z, cp);
        const ex = p.x - cp[0], ey = p.y - cp[1], ez = p.z - cp[2], dist2 = ex * ex + ey * ey + ez * ez;
        if (dist2 >= r * r) continue;
        const dist = Math.sqrt(dist2);
        let ux: number, uy: number, uz: number;
        if (dist > 1e-6) { ux = ex / dist; uy = ey / dist; uz = ez / dist; }
        else { ux = N[t * 3]; uy = N[t * 3 + 1]; uz = N[t * 3 + 2]; }
        const push = r - dist;
        p.x += ux * push; p.y += uy * push; p.z += uz * push;
        hit = moved = true;
      }
      if (!moved) break;
    }
    return hit;
  }

  /** Whether the segment a-b crosses no triangle (ev.io: colliderPool.pointIsVisible). */
  visible(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): boolean {
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
    const list = this.gather(Math.min(a.x, b.x), Math.min(a.z, b.z), Math.max(a.x, b.x), Math.max(a.z, b.z));
    const T = this.tris;
    for (const t of list) if (segmentHitsTriangle(T, t * 9, a.x, a.y, a.z, dx, dy, dz)) return false;
    return true;
  }

  /**
   * The first triangle along a ray (ev.io: collision.raycast, for where a bullet stops): the distance,
   * the point and the triangle's normal turned towards the ray's origin, or null within maxDist.
   * Walked in pieces of RAY_PIECE m, so a long ray only gathers the cells near the first hit.
   */
  raycast(o: { x: number; y: number; z: number }, dir: { x: number; y: number; z: number }, maxDist: number): { distance: number; x: number; y: number; z: number; nx: number; ny: number; nz: number } | null {
    const l = Math.hypot(dir.x, dir.y, dir.z) || 1, ux = dir.x / l, uy = dir.y / l, uz = dir.z / l;
    const T = this.tris;
    for (let from = 0; from < maxDist; from += RAY_PIECE) {
      const to = Math.min(maxDist, from + RAY_PIECE);
      const ax = o.x + ux * from, az = o.z + uz * from, bx = o.x + ux * to, bz = o.z + uz * to;
      const list = this.gather(Math.min(ax, bx), Math.min(az, bz), Math.max(ax, bx), Math.max(az, bz));
      let best = Infinity, bestT = -1;
      // whole-ray parameter (segment o to o + u * maxDist), so pieces agree on distances
      for (const t of list) {
        const s = segmentTriangleT(T, t * 9, o.x, o.y, o.z, ux * maxDist, uy * maxDist, uz * maxDist);
        if (s < best) { best = s; bestT = t; }
      }
      const d = best * maxDist;
      if (bestT >= 0 && d <= to + 1e-6) {
        let nx = this.normals[bestT * 3], ny = this.normals[bestT * 3 + 1], nz = this.normals[bestT * 3 + 2];
        if (nx * ux + ny * uy + nz * uz > 0) { nx = -nx; ny = -ny; nz = -nz; }
        return { distance: d, x: o.x + ux * d, y: o.y + uy * d, z: o.z + uz * d, nx, ny, nz };
      }
    }
    return null;
  }
}

const RAY_PIECE = 16;

const key = (x: number, z: number) => (x + 32768) * 65536 + (z + 32768);
const cp = new Float64Array(3);

function insideTriangle(T: Float32Array, o: number, nx: number, ny: number, nz: number, px: number, py: number, pz: number): boolean {
  for (let e = 0; e < 3; e++) {
    const a = o + e * 3, b = o + ((e + 1) % 3) * 3;
    const ex = T[b] - T[a], ey = T[b + 1] - T[a + 1], ez = T[b + 2] - T[a + 2];
    const qx = px - T[a], qy = py - T[a + 1], qz = pz - T[a + 2];
    // (edge x toPoint) . normal must not be negative
    if ((ey * qz - ez * qy) * nx + (ez * qx - ex * qz) * ny + (ex * qy - ey * qx) * nz < -1e-7) return false;
  }
  return true;
}

/** Closest point on a triangle (Ericson, Real-Time Collision Detection 5.1.5). */
function closestOnTriangle(T: Float32Array, o: number, px: number, py: number, pz: number, out: Float64Array): void {
  const ax = T[o], ay = T[o + 1], az = T[o + 2], bx = T[o + 3], by = T[o + 4], bz = T[o + 5], cx = T[o + 6], cy = T[o + 7], cz = T[o + 8];
  const abx = bx - ax, aby = by - ay, abz = bz - az, acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) { out[0] = ax; out[1] = ay; out[2] = az; return; }
  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) { out[0] = bx; out[1] = by; out[2] = bz; return; }
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); out[0] = ax + abx * v; out[1] = ay + aby * v; out[2] = az + abz * v; return; }
  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) { out[0] = cx; out[1] = cy; out[2] = cz; return; }
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); out[0] = ax + acx * w; out[1] = ay + acy * w; out[2] = az + acz * w; return; }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    out[0] = bx + (cx - bx) * w; out[1] = by + (cy - by) * w; out[2] = bz + (cz - bz) * w; return;
  }
  const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
  out[0] = ax + abx * v + acx * w; out[1] = ay + aby * v + acy * w; out[2] = az + abz * v + acz * w;
}

/** Möller–Trumbore, both sides, for 0 < t < 1. */
function segmentHitsTriangle(T: Float32Array, o: number, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): boolean {
  const t = segmentTriangleT(T, o, ox, oy, oz, dx, dy, dz);
  return t > 1e-4 && t < 1 - 1e-4;
}

/** Where the segment o + t·d (0 < t < 1) crosses the triangle (either side), or Infinity. */
function segmentTriangleT(T: Float32Array, o: number, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): number {
  const e1x = T[o + 3] - T[o], e1y = T[o + 4] - T[o + 1], e1z = T[o + 5] - T[o + 2];
  const e2x = T[o + 6] - T[o], e2y = T[o + 7] - T[o + 1], e2z = T[o + 8] - T[o + 2];
  const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(det) < 1e-9) return Infinity;
  const inv = 1 / det, sx = ox - T[o], sy = oy - T[o + 1], sz = oz - T[o + 2];
  const u = (sx * px + sy * py + sz * pz) * inv;
  if (u < 0 || u > 1) return Infinity;
  const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
  const v = (dx * qx + dy * qy + dz * qz) * inv;
  if (v < 0 || u + v > 1) return Infinity;
  const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
  return t > 0 && t < 1 ? t : Infinity;
}

/**
 * The collidable triangles of a map or model scene tree: nodes with feature 4, their mesh in world
 * space, X mirrored (ev.io: x *= -1, as for the drawn map).
 */
export function collisionTriangles(root: SceneNode, meshes: ObjectMesh[]): Float32Array {
  const out: number[] = [];
  const walk = (node: SceneNode, parent: Float64Array) => {
    const m = mul(parent, trs(node.transform));
    if (node.features & 4 && node.targetObjectIndex !== undefined && node.collisionLayer !== 0) {
      const mesh = meshes[node.targetObjectIndex];
      if (mesh) {
        const v = mesh.vertexBuffer;
        for (const s of mesh.submeshes) for (const i of s.indexBuffer) {
          const x = v[i * 3], y = v[i * 3 + 1], z = v[i * 3 + 2];
          out.push(-(m[0] * x + m[4] * y + m[8] * z + m[12]), m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
        }
      }
    }
    for (const c of node.children) walk(c, m);
  };
  walk(root, IDENTITY);
  return new Float32Array(out);
}

const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** Column-major 4x4 from position, quaternion and scale. */
function trs(t: SceneNode["transform"]): Float64Array {
  const { x, y, z, w } = t.rotation, s = t.scale;
  const x2 = x + x, y2 = y + y, z2 = z + z, xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
  return new Float64Array([
    (1 - (yy + zz)) * s.x, (xy + wz) * s.x, (xz - wy) * s.x, 0,
    (xy - wz) * s.y, (1 - (xx + zz)) * s.y, (yz + wx) * s.y, 0,
    (xz + wy) * s.z, (yz - wx) * s.z, (1 - (xx + yy)) * s.z, 0,
    t.position.x, t.position.y, t.position.z, 1,
  ]);
}

function mul(a: Float64Array, b: Float64Array): Float64Array {
  const o = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let v = 0;
    for (let k = 0; k < 4; k++) v += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = v;
  }
  return o;
}

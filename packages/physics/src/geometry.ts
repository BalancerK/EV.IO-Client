// The map's collision geometry for prediction, the same arrays the sim builds (UI Enhancer
// sim/physics_world.js walkScene + _geometryFromEvmap): every scene node with feature 4 and a mesh,
// transformed to world space, then X mirrored with the winding swapped; one collision group (the
// node's collision layer) per triangle. The arrays go to the movement code's own classifyGeometry and
// buildPhysicsWorld(geom, 100), so client and sim collide against the same world.
//
// The matrix code follows the sim's line for line (row/column order and summation order), so the
// vertices are equal to the sim's bit for bit, not just close (test: physics-geometry).
import type { MapFile, SceneNode } from "../../assets/src/evformat.ts";

export interface PhysicsGeometry { vertices: Float32Array; indices: Uint32Array; groupIds: Uint32Array }

type M = number[];
const IDENTITY: M = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function trsToMatrix(t: SceneNode["transform"]): M {
  const { x: tx, y: ty, z: tz } = t.position;
  const { x: qx, y: qy, z: qz, w: qw } = t.rotation;
  const { x: sx, y: sy, z: sz } = t.scale;
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2;
  const yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

function matMul(a: M, b: M): M {
  const o = new Array<number>(16).fill(0);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let k = 0; k < 4; k++) s += a[i + k * 4] * b[k + j * 4]; o[i + j * 4] = s; }
  return o;
}

export function physicsGeometry(map: MapFile): PhysicsGeometry {
  const verts: number[] = [], idxs: number[] = [], groups: number[] = [];
  const walk = (node: SceneNode, parent: M) => {
    const world = matMul(parent, trsToMatrix(node.transform));
    if (node.features & 4 && node.targetObjectIndex !== undefined) {
      const mesh = map.meshes[node.targetObjectIndex];
      if (mesh && mesh.vertexBuffer.length > 0) {
        const base = verts.length / 3, v = mesh.vertexBuffer, m = world;
        for (let i = 0; i < v.length; i += 3) {
          const x = v[i], y = v[i + 1], z = v[i + 2];
          verts.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
        }
        for (const s of mesh.submeshes) {
          const ib = s.indexBuffer;
          for (let i = 0; i < ib.length; i++) {
            if (i % 3 === 0) groups.push(node.collisionLayer);
            idxs.push(ib[i] + base);
          }
        }
      }
    }
    for (const c of node.children) walk(c, world);
  };
  walk(map.rootObject, IDENTITY);
  for (let i = 0; i < verts.length; i += 3) verts[i] *= -1;
  for (let i = 0; i < idxs.length; i += 3) { const t = idxs[i]; idxs[i] = idxs[i + 1]; idxs[i + 1] = t; }
  return { vertices: new Float32Array(verts), indices: new Uint32Array(idxs), groupIds: new Uint32Array(groups) };
}

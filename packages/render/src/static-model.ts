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

export function buildStaticModel(root: SceneNode, meshes: ObjectMesh[], materials: MaterialSet, castShadows: boolean): { object: THREE.Group; stats: StaticModelStats } {
  const stats: StaticModelStats = { nodes: 0, meshes: 0, groups: 0, triangles: 0 };
  const top = new THREE.Group();
  add(top, root, meshes, materials, castShadows, stats);
  top.scale.x *= -1;
  return { object: top, stats };
}

function add(parent: THREE.Object3D, node: SceneNode, meshes: ObjectMesh[], materials: MaterialSet, cast: boolean, stats: StaticModelStats): void {
  stats.nodes++;
  const o = node.features & 2 && node.targetObjectIndex !== undefined && meshes[node.targetObjectIndex]
    ? meshObject(node, meshes[node.targetObjectIndex], materials, cast, stats)
    : new THREE.Group();
  if (node.features & 1) o.name = node.name ?? "";
  parent.add(o);
  const t = node.transform;
  o.position.set(t.position.x, t.position.y, t.position.z);
  o.quaternion.set(t.rotation.x, t.rotation.y, t.rotation.z, t.rotation.w);
  o.scale.set(t.scale.x, t.scale.y, t.scale.z);
  for (const c of node.children) add(o, c, meshes, materials, cast, stats);
}

function meshObject(node: SceneNode, mesh: ObjectMesh, materials: MaterialSet, cast: boolean, stats: StaticModelStats): THREE.Mesh {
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
  const shadows = cast && !!(node.features & 16) && mesh.submeshes.every((_, i) => !materials.isTransparent(materialIndex(i)));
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
  stats.meshes++; stats.groups += mesh.submeshes.length; stats.triangles += total / 3;
  return m;
}

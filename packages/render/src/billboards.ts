// Map billboards (world/billboards.ts): every mesh slot whose material is a billboard ("_Billboard",
// see materials.ts) gets its own unlit material with a random advert image, as ev.io's
// _mixBillboards does. Each mesh is already its own draw, so this adds no draws. Images are
// fetched when first picked and kept for later maps; until one arrives the slot keeps the plain
// placeholder.
import * as THREE from "three/webgpu";
import { parseBillboards, pickBillboard, type BillboardImage } from "../../world/src/billboards.ts";

type Fetch = (path: string) => Promise<Uint8Array>;

export class Billboards {
  private images: Promise<BillboardImage[]> | null = null;
  private readonly textures = new Map<string, Promise<THREE.Texture | null>>();
  /** billboard slots in the current map, and those showing an image */
  slots = 0;
  shown = 0;
  private map = 0;
  private meshes: { mesh: THREE.Mesh; group: number }[] = [];

  /** Checks: each billboard's centre and the normal of its first triangle, in world space. */
  spots(): { centre: number[]; normal: number[] }[] {
    return this.meshes.map(({ mesh, group }) => {
      const g = mesh.geometry, idx = g.index!, pos = g.attributes.position;
      const grp = g.groups.find((x) => x.materialIndex === group)!;
      mesh.updateWorldMatrix(true, false);
      const box = new THREE.Box3(), v = new THREE.Vector3(), tri = [0, 1, 2].map(() => new THREE.Vector3());
      for (let k = grp.start; k < grp.start + grp.count; k++) box.expandByPoint(v.fromBufferAttribute(pos, idx.getX(k)).applyMatrix4(mesh.matrixWorld));
      tri.forEach((t, j) => t.fromBufferAttribute(pos, idx.getX(grp.start + j)).applyMatrix4(mesh.matrixWorld));
      const n = new THREE.Vector3().subVectors(tri[2], tri[1]).cross(v.subVectors(tri[0], tri[1])).normalize();
      return { centre: box.getCenter(new THREE.Vector3()).toArray(), normal: n.toArray() };
    });
  }

  private readonly fetchBytes: Fetch;
  constructor(fetchBytes: Fetch) { this.fetchBytes = fetchBytes; }

  /** Fills the billboards of a newly built map model. */
  async fill(model: THREE.Object3D): Promise<void> {
    const map = ++this.map;
    const slots: { mats: THREE.Material[]; i: number }[] = [];
    this.meshes = [];
    model.traverse((o) => {
      const m = (o as THREE.Mesh).isMesh ? (o as THREE.Mesh).material : null;
      if (Array.isArray(m)) m.forEach((x, i) => { if (x.name === "_Billboard") { slots.push({ mats: m, i }); this.meshes.push({ mesh: o as THREE.Mesh, group: i }); } });
    });
    this.slots = slots.length; this.shown = 0;
    if (!slots.length) return;
    const images = await (this.images ??= this.fetchBytes("/billboards").then((b) => parseBillboards(JSON.parse(new TextDecoder().decode(b)))).catch(() => []));
    await Promise.all(slots.map(async (s) => {
      const pick = pickBillboard(images);
      if (!pick) return;
      const tex = await this.texture(pick.path);
      if (!tex || map !== this.map) return;
      const mat = new THREE.MeshBasicMaterial({ map: tex, side: THREE.FrontSide, shadowSide: THREE.DoubleSide });
      mat.name = "_Billboard[]";
      s.mats[s.i] = mat;
      this.shown++;
    }));
  }

  private texture(path: string): Promise<THREE.Texture | null> {
    let t = this.textures.get(path);
    if (!t) {
      // as three r116's TextureLoader: flipped, clamped, mipmapped, no colour conversion
      t = this.fetchBytes(path).then(async (b) => {
        const bitmap = await createImageBitmap(new Blob([b as BlobPart]), { imageOrientation: "flipY", premultiplyAlpha: "none", colorSpaceConversion: "none" });
        const tex = new THREE.Texture(bitmap);
        tex.flipY = false;
        tex.colorSpace = THREE.NoColorSpace;
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.needsUpdate = true;
        return tex;
      }).catch(() => null);
      this.textures.set(path, t);
    }
    return t;
  }
}

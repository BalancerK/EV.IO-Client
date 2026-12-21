// Image bytes from the model files -> three textures, decoded off the main thread.
// ev.io used TextureLoader (an <img>, flipped on upload, repeat wrap, mipmaps, linear filtering).
import * as THREE from "three/webgpu";
import type { Texture } from "../../assets/src/evformat.ts";

export async function decodeTexture(t: Texture): Promise<THREE.Texture> {
  const blob = new Blob([t.bytes as BlobPart], { type: t.format === "png" ? "image/png" : "image/jpeg" });
  const bitmap = await createImageBitmap(blob, { imageOrientation: "flipY", premultiplyAlpha: "none", colorSpaceConversion: "none" });
  const tex = new THREE.Texture(bitmap);
  tex.flipY = false; // already flipped while decoding
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** All textures of a file; a texture that fails to decode becomes null (ev.io would never resolve it). */
export function decodeTextures(list: Texture[]): Promise<(THREE.Texture | null)[]> {
  return Promise.all(list.map((t) => decodeTexture(t).catch(() => null)));
}

export async function decodeCubeTexture(faces: Texture[]): Promise<THREE.CubeTexture> {
  const images = await Promise.all(faces.map((t) => createImageBitmap(new Blob([t.bytes as BlobPart]), { colorSpaceConversion: "none" })));
  const cube = new THREE.CubeTexture(images);
  cube.colorSpace = THREE.NoColorSpace;
  cube.needsUpdate = true;
  return cube;
}

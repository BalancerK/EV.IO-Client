// Readers for ev.io's binary asset formats: .evmap (0x03), .evskin (0x04), .evanim (0x05), .evobj (0x06).
// The layout follows ev.io's own readers (client 1-7-1: BinaryBufferReader and readEV*File), checked
// against them on real files by tools/compare-readers.ts. Quirks are kept on purpose, because the
// files were written for that reader:
//   - a bounded vec2/vec3 buffer whose flag byte is 0 is empty, and the flag byte is NOT consumed;
//   - u32 is assembled with bit shifts, so values >= 2^31 come out negative;
//   - map light-probe harmonics are read but every coefficient is (1,1,1);
//   - reading past the end of the file is not an error: a byte reads as undefined and multi-byte
//     values are assembled from zeros (no file checked so far needs this; kept because it is ev.io's behaviour).
// Differences from ev.io's objects, by design: vectors/quaternions/colours are plain objects,
// matrices are 16 numbers in three.js element order (column-major), textures are raw bytes with
// their format instead of base64 data URLs.

export interface Vec2 { x: number; y: number }
export interface Vec3 { x: number; y: number; z: number }
export interface Vec4 { x: number; y: number; z: number; w: number }
export type Quat = Vec4;
export interface Color { r: number; g: number; b: number }
export interface Texture { format: "png" | "jpeg"; bytes: Uint8Array }

export class BinaryReader {
  readonly bytes: Uint8Array;
  private readonly view: DataView;
  index = 0;

  constructor(buffer: ArrayBuffer | Uint8Array) {
    this.bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
  }

  u8(): number { return this.bytes[this.index++]; }
  i16(): number { const v = this.fits(2) ? this.view.getInt16(this.index, true) : (this.past(2) << 16) >> 16; this.index += 2; return v; }
  u16(): number { const v = this.fits(2) ? this.view.getUint16(this.index, true) : this.past(2); this.index += 2; return v; }
  /** As ev.io: (b3 << 24 | b2 << 16 | b1 << 8 | b0), a signed 32-bit result. */
  u32(): number { const v = this.fits(4) ? this.view.getInt32(this.index, true) : this.past(4) | 0; this.index += 4; return v; }
  f32(): number {
    let v: number;
    if (this.fits(4)) v = this.view.getFloat32(this.index, true);
    else { const t = new DataView(new ArrayBuffer(4)); t.setUint32(0, this.past(4) >>> 0, true); v = t.getFloat32(0, true); }
    this.index += 4; return v;
  }
  private fits(n: number): boolean { return this.index + n <= this.bytes.length; }
  /** Little-endian value of n bytes at the cursor, bytes past the end counting as 0 (as ev.io). */
  private past(n: number): number { let v = 0; for (let k = n - 1; k >= 0; k--) v = (v << 8) | (this.bytes[this.index + k] ?? 0); return v; }

  byteArray(n: number): Uint8Array { const v = this.bytes.slice(this.index, this.index + n); this.index += n; return v; }
  u16Array(n: number): Uint16Array { const v = new Uint16Array(this.copy(2 * n)); return v; }
  u16ArrayWithLen16(): Uint16Array { return this.u16Array(this.u16()); }
  f32Array(n: number): Float32Array { return new Float32Array(this.copy(4 * n)); }
  private copy(n: number): ArrayBuffer {
    const start = this.bytes.byteOffset + this.index, end = Math.min(start + n, this.bytes.byteOffset + this.bytes.byteLength);
    this.index += n;
    return this.bytes.buffer.slice(start, end) as ArrayBuffer;
  }

  vec3(): Vec3 { return { x: this.f32(), y: this.f32(), z: this.f32() }; }
  vec4(): Vec4 { return { x: this.f32(), y: this.f32(), z: this.f32(), w: this.f32() }; }
  quat(): Quat { return this.vec4(); }
  /** 16 floats as written (row by row), returned in three.js element order (column-major). */
  mat4(): number[] {
    const f: number[] = []; for (let i = 0; i < 16; i++) f.push(this.f32());
    const e = new Array<number>(16);
    for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) e[c * 4 + r] = f[r * 4 + c];
    return e;
  }
  rgb24(): Color { return { r: this.u8() / 255, g: this.u8() / 255, b: this.u8() / 255 }; }
  rgb32(): [Color, number] { const c = this.rgb24(); return [c, this.u8() / 255]; }
  string(): string { const n = this.u8(); let s = ""; for (let i = 0; i < n; i++) s += String.fromCharCode(this.bytes[this.index + i]); this.index += n; return s; }

  /** Positions quantised to 16 bits inside a float32 box. Flag 0 = empty (flag not consumed). */
  boundedVec3Buffer(): Float32Array {
    if (this.bytes[this.index] === 0) return new Float32Array(0);
    this.index++;
    const x0 = this.f32(), y0 = this.f32(), z0 = this.f32();
    const dx = this.f32() - x0, dy = this.f32() - y0, dz = this.f32() - z0;
    const n = 3 * this.u16(), out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const q = this.u16() / 65535, axis = i % 3;
      out[i] = axis === 0 ? dx * q + x0 : axis === 1 ? dy * q + y0 : dz * q + z0;
    }
    return out;
  }
  boundedVec2Buffer(): Float32Array {
    if (this.bytes[this.index] === 0) return new Float32Array(0);
    this.index++;
    const x0 = this.f32(), y0 = this.f32(), dx = this.f32() - x0, dy = this.f32() - y0;
    const n = 2 * this.u16(), out = new Float32Array(n);
    for (let i = 0; i < n; i++) { const q = this.u16() / 65535; out[i] = i % 2 === 0 ? dx * q + x0 : dy * q + y0; }
    return out;
  }
  /** Palette UVs: 4 bits per vertex, a cell of a 4x4 grid (centre of the cell). */
  paletteUvBuffer(): Float32Array {
    const n = this.u16(), out = new Float32Array(2 * n);
    for (let v = 0; v < n; v++) {
      const b = this.bytes[this.index + (v >> 1)], nib = v % 2 > 0 ? (b & 0xf0) >> 4 : b & 0x0f;
      out[2 * v] = 0.125 + 0.25 * (nib & 3);
      out[2 * v + 1] = 0.125 + 0.25 * ((nib & 12) >> 2);
    }
    this.index += (n + 1) >> 1;
    return out;
  }

  list<T>(item: (r: BinaryReader) => T): T[] { const n = this.u16(), out: T[] = []; for (let i = 0; i < n; i++) out.push(item(this)); return out; }
}

// ── shared parts ─────────────────────────────────────────────────────────────────────────────────

export function readTexture(r: BinaryReader): Texture {
  const kind = r.u8(), bytes = r.byteArray(r.u32());
  if (kind === 0) return { format: "png", bytes };
  if (kind === 1) return { format: "jpeg", bytes };
  throw new Error("Unsupported texture format " + kind);
}

export interface Material {
  features: number; features2?: number; color?: Color; colorAlpha?: number; colorMapIndex?: number;
  emissionColor?: Color; emissionMapIndex?: number; emissionIntensity?: number; metallic?: number; metallicMapIndex?: number;
  roughness?: number; roughnessMapIndex?: number; occlusionMapIndex?: number; occlusionMultiplier?: number; normalMapIndex?: number; uvScaleOffset?: Vec4;
}
export function readMaterial(r: BinaryReader): Material {
  const f = r.u8(), m: Material = { features: f };
  if (f & 128) m.features2 = r.u8();
  if (f & 1) { const [c, a] = r.rgb32(); m.color = c; m.colorAlpha = a; }
  if (f & 2) m.colorMapIndex = r.u16();
  if (f & 4) m.emissionColor = r.rgb24();
  if (f & 8) m.emissionMapIndex = r.u16();
  if (f & 16) m.emissionIntensity = r.f32();
  if (f & 32) m.metallic = r.f32();
  if (f & 64) m.metallicMapIndex = r.u16();
  if (f & 128) {
    const g = m.features2!;
    if (g & 1) m.roughness = r.f32();
    if (g & 2) m.roughnessMapIndex = r.i16();
    if (g & 4) m.occlusionMapIndex = r.i16();
    if (g & 8) m.occlusionMultiplier = r.f32();
    if (g & 16) m.normalMapIndex = r.i16();
    if (g & 32) m.uvScaleOffset = { x: r.f32(), y: r.f32(), z: r.f32(), w: r.f32() };
  }
  return m;
}
export interface ToonMaterial {
  color: Color; mainTextureIndex: number; ambientColor: Vec4; specularColor: Vec4; glossiness: number;
  rimColor: Vec4; rimAmount: number; rimThreshold: number; outlineThickness: number; outlineColor: Color;
}
export function readToonMaterial(r: BinaryReader): ToonMaterial {
  return {
    color: r.rgb32()[0], mainTextureIndex: r.u16(), ambientColor: r.vec4(), specularColor: r.vec4(), glossiness: r.f32(),
    rimColor: r.vec4(), rimAmount: r.f32(), rimThreshold: r.f32(), outlineThickness: r.f32(), outlineColor: r.rgb32()[0],
  };
}
/** shader 0 standard, 1 toon, 2 unlit colour, 3 (and unknown) none. */
export interface MaterialEx { shader: number; material: Material | ToonMaterial | { color: Color } | undefined }
export function readMaterialEx(r: BinaryReader): MaterialEx {
  const shader = r.u8();
  const material = shader === 0 ? readMaterial(r) : shader === 1 ? readToonMaterial(r) : shader === 2 ? { color: r.rgb24() } : undefined;
  return { shader, material };
}

/** Static mesh (maps and objects). features: 1 normals, 2 uvs, 4 lightmap uvs, 8 palette uvs (sets bit 2). */
export interface ObjectMesh { features: number; vertexBuffer: Float32Array; submeshes: { indexBuffer: Uint16Array }[]; normalBuffer?: Float32Array; uvBuffer?: Float32Array; lightUvBuffer?: Float32Array }
export function readObjectMesh(r: BinaryReader): ObjectMesh {
  const f = r.u8(), m: ObjectMesh = { features: f, vertexBuffer: r.boundedVec3Buffer(), submeshes: r.list((q) => ({ indexBuffer: q.u16Array(q.u16()) })) };
  if (f & 1) m.normalBuffer = r.boundedVec3Buffer();
  if (f & 2) m.uvBuffer = r.boundedVec2Buffer();
  if (f & 4) m.lightUvBuffer = r.boundedVec2Buffer();
  if (f & 8) { m.features |= 2; m.uvBuffer = r.paletteUvBuffer(); }
  return m;
}

export interface SceneNode {
  features: number; transform: { position: Vec3; rotation: Quat; scale: Vec3 }; children: SceneNode[];
  name?: string; targetObjectIndex?: number; materialIndices?: Uint16Array; collisionLayer: number;
  lightmapTextureIndex?: number; lightmapTilingX?: number; lightmapTilingY?: number; lightmapOffsetX?: number; lightmapOffsetY?: number;
}
export function readSceneNode(r: BinaryReader): SceneNode {
  const f = r.u8();
  const n: SceneNode = { features: f, transform: { position: r.vec3(), rotation: r.quat(), scale: r.vec3() }, children: [], collisionLayer: 1 };
  n.children = r.list(readSceneNode);
  if (f & 1) n.name = r.string();
  if (f !== 0) n.targetObjectIndex = r.u16();
  if (f & 2) n.materialIndices = r.u16ArrayWithLen16();
  n.collisionLayer = f & 32 ? r.u32() : 1;
  if (f & 8) { n.lightmapTextureIndex = r.u16(); n.lightmapTilingX = r.f32(); n.lightmapTilingY = r.f32(); n.lightmapOffsetX = r.f32(); n.lightmapOffsetY = r.f32(); }
  return n;
}

const expect = (r: BinaryReader, magic: number, kind: string) => {
  if (r.u8() !== magic) throw new Error(`${kind} format error: expected first byte 0x0${magic}`);
  return r.u8();
};

// ── .evskin ──────────────────────────────────────────────────────────────────────────────────────

export interface SkinTransform { name: string; parentIndex: number; position: Vec3; rotation: Quat; scale: Vec3; meshIndex: number }
export interface BoneWeight { boneIndex0: number; boneIndex1: number; boneIndex2: number; boneIndex3: number; weight0: number; weight1: number; weight2: number; weight3: number }
export interface SkinnedMesh {
  normalBuffer: Float32Array; vertexBuffer: Float32Array; submeshes: { materialIndex: number; indexBuffer: Uint16Array }[];
  bindposes: number[][]; bones: Uint16Array; boneWeights: BoneWeight[];
}
export interface SkinnedModel { features: number; textures: Texture[]; materials?: Material[]; materialsEx?: MaterialEx[]; transforms: SkinTransform[]; meshes: SkinnedMesh[] }
export function readSkinnedModel(input: ArrayBuffer | Uint8Array): SkinnedModel {
  const r = new BinaryReader(input), f = expect(r, 4, "evskin");
  const m: SkinnedModel = { features: f, textures: r.list(readTexture), transforms: [], meshes: [] };
  if (f & 8) m.materialsEx = r.list(readMaterialEx); else m.materials = r.list(readMaterial);
  m.transforms = r.list((q) => ({ name: q.string(), parentIndex: q.i16(), position: q.vec3(), rotation: q.quat(), scale: q.vec3(), meshIndex: q.i16() }));
  m.meshes = r.list((q) => {
    const normalBuffer = q.f32Array(3 * q.u16()), vertexBuffer = q.f32Array(3 * q.u16());
    return {
      normalBuffer, vertexBuffer,
      submeshes: q.list((s) => { const materialIndex = s.i16(); return { materialIndex, indexBuffer: s.u16Array(s.u16()) }; }),
      bindposes: q.list((s) => s.mat4()),
      bones: q.u16ArrayWithLen16(),
      boneWeights: q.list((s) => ({ boneIndex0: s.u16(), boneIndex1: s.u16(), boneIndex2: s.u16(), boneIndex3: s.u16(), weight0: s.f32(), weight1: s.f32(), weight2: s.f32(), weight3: s.f32() })),
    };
  });
  // Present in some files, unused by ev.io's client: read past them.
  if (f & 1) { r.string(); r.list((q) => q.string()); }
  if (f & 2) { r.string(); r.list((q) => q.list((s) => s.string())); }
  return m;
}

// ── .evanim ──────────────────────────────────────────────────────────────────────────────────────

export interface AnimationKey { time: number; value: number; inTangent: number; outTangent: number }
export interface AnimationTrack { kind: number; targetTransformIndex: number; keys: AnimationKey[] }
export interface Animation { name: string; tracks: AnimationTrack[] }
export interface AnimationFile { features: number; targetTransformPaths: string[]; animations: Animation[]; ragdollRootName?: string; ragdollLimbs?: string[][] }
export function readAnimationFile(input: ArrayBuffer | Uint8Array): AnimationFile {
  const r = new BinaryReader(input), f = expect(r, 5, "evanim");
  const a: AnimationFile = {
    features: f,
    targetTransformPaths: r.list((q) => q.string()),
    animations: r.list((q) => ({ name: q.string(), tracks: q.list((t) => ({ kind: t.u8(), targetTransformIndex: t.i16(), keys: t.list((k) => ({ time: k.f32(), value: k.f32(), inTangent: k.f32(), outTangent: k.f32() })) })) })),
  };
  if (f & 1) { a.ragdollRootName = r.string(); a.ragdollLimbs = r.list((q) => q.list((s) => s.string())); }
  return a;
}

// ── .evobj ───────────────────────────────────────────────────────────────────────────────────────

export interface ObjectModel {
  features: number; meshes: ObjectMesh[]; textures: Texture[]; materials?: Material[]; materialsEx?: MaterialEx[]; rootObject: SceneNode;
  firstPersonOffset?: Vec3; playerBindPos?: Vec3; playerBindRot?: Quat; playerBindScale?: Vec3; playerBindParent?: string;
}
export function readObjectModel(input: ArrayBuffer | Uint8Array): ObjectModel {
  const r = new BinaryReader(input), f = expect(r, 6, "evobj");
  const meshes = r.list(readObjectMesh), textures = r.list(readTexture);
  const m = { features: f, meshes, textures } as ObjectModel;
  if (f & 4) m.materialsEx = r.list(readMaterialEx); else m.materials = r.list(readMaterial);
  m.rootObject = readSceneNode(r);
  if (f & 1) m.firstPersonOffset = r.vec3();
  if (f & 2) { m.playerBindPos = r.vec3(); m.playerBindRot = r.quat(); m.playerBindScale = r.vec3(); m.playerBindParent = r.string(); }
  return m;
}

// ── .evmap ───────────────────────────────────────────────────────────────────────────────────────

export interface DirectionalLight { direction: Vec3; color: Color; intensity: number; features: number; shadowStrength: number }
export interface MapFile {
  features: number; featuresExt: number; meshes: ObjectMesh[]; textures: Texture[]; materials?: Material[]; materialsEx?: MaterialEx[];
  rootObject: SceneNode;
  weaponSpawns?: Vec3[]; weaponSpawnsEx?: { features: number; position: Vec3; spawnList: number }[];
  playerSpawns: { position: Vec4; neutral: boolean; team1: boolean; team2: boolean }[];
  directionalLights: DirectionalLight[];
  shadowSettings: { position: Vec3; far: number; halfWidth: number; halfHeight: number };
  skybox: { frontIndex: number; backIndex: number; upIndex: number; downIndex: number; rightIndex: number; leftIndex: number } | null;
  gradientSkybox: { features: number; bottom: Color; horizon: Color; top: Color } | null;
  fogColor: Color; fogDensity: number;
  hemisphereSkyColor?: Color; hemisphereGroundColor?: Color; hemisphereIntensity?: number;
  lightProbes?: { position: Vec3; harmonics: { coefficients: Vec3[] } }[];
  cameraPaths?: { nodes: { position: Vec3; rotation: Quat; secsToNextNode: number }[] }[];
  aiNavNodes?: { features: number; position: Vec3; neighborIndices: number[]; layer: string }[];
  battleRoyaleCircle?: Vec4;
  flagSpawns?: { features: number; position: Vec3 }[];
  teleporters?: { features: number; position: Vec3; rotation: number; radius: number; destinationIndices: number[]; gameMode: string }[];
  bombSites?: { position: Vec3; radius: number }[];
  cameraFarPlane?: number;
}
export function readMapFile(input: ArrayBuffer | Uint8Array): MapFile {
  const r = new BinaryReader(input), f = expect(r, 3, "evmap");
  const m = { features: f, featuresExt: 0 } as MapFile;
  if (f & 128) m.featuresExt = r.u8();
  const x = m.featuresExt;
  m.meshes = r.list(readObjectMesh);
  m.textures = r.list(readTexture);
  if (f & 64) m.materialsEx = r.list(readMaterialEx); else m.materials = r.list(readMaterial);
  m.rootObject = readSceneNode(r);
  if (f & 32) m.weaponSpawnsEx = r.list((q) => { const wf = q.u8(); return { features: wf, position: q.vec3(), spawnList: wf & 1 ? q.u32() : q.u8() }; });
  else m.weaponSpawns = r.list((q) => q.vec3());
  m.playerSpawns = r.list(x & 64
    ? (q) => { const position = q.vec4(), b = q.u8(); return { position, neutral: !!(b & 1), team1: !!(b & 2), team2: !!(b & 4) }; }
    : (q) => ({ position: q.vec4(), neutral: true, team1: false, team2: false }));
  m.directionalLights = r.list((q) => {
    const l: DirectionalLight = { direction: q.vec3(), color: q.rgb24(), intensity: q.f32(), features: q.u8(), shadowStrength: 1 };
    if (l.features !== 255 && l.features & 2) l.shadowStrength = q.f32();
    return l;
  });
  m.shadowSettings = { position: r.vec3(), far: r.f32(), halfWidth: r.f32(), halfHeight: r.f32() };
  m.skybox = null; m.gradientSkybox = null;
  if (f & 4) m.gradientSkybox = { features: r.u8(), bottom: r.rgb24(), horizon: r.rgb24(), top: r.rgb24() };
  else m.skybox = { frontIndex: r.u16(), backIndex: r.u16(), upIndex: r.u16(), downIndex: r.u16(), rightIndex: r.u16(), leftIndex: r.u16() };
  m.fogColor = r.rgb24(); m.fogDensity = r.f32();
  if (!(f & 8)) { r.rgb24(); r.f32(); }
  if (f & 1) { m.hemisphereSkyColor = r.rgb24(); m.hemisphereGroundColor = r.rgb24(); m.hemisphereIntensity = r.f32(); }
  if (f & 2) m.lightProbes = r.list((q) => ({ position: q.vec3(), harmonics: { coefficients: q.list((s) => { s.vec3(); return { x: 1, y: 1, z: 1 }; }) } }));
  if (f & 16) m.cameraPaths = r.list((q) => ({ nodes: q.list((s) => ({ position: s.vec3(), rotation: s.quat(), secsToNextNode: s.f32() })) }));
  if (x & 1) m.aiNavNodes = r.list((q) => { const nf = q.u8(); return { features: nf, position: q.vec3(), neighborIndices: Array.from(q.u16Array(q.u16())), layer: nf & 1 ? q.string() : "" }; });
  if (x & 2) m.battleRoyaleCircle = r.vec4();
  if (x & 32) m.flagSpawns = r.list((q) => ({ features: q.u8(), position: q.vec3() }));
  if (x & 4) m.teleporters = r.list((q) => { const tf = q.u8(); return { features: tf, position: q.vec3(), rotation: q.f32(), radius: q.f32(), destinationIndices: Array.from(q.u16Array(q.u16())), gameMode: tf & 1 ? q.string() : "" }; });
  if (x & 128) m.bombSites = r.list((q) => ({ position: q.vec3(), radius: q.f32() }));
  if (x & 8) m.cameraFarPlane = r.f32();
  return m;
}

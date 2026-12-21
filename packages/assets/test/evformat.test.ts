// Synthetic files for each format. The same reader was checked field by field against ev.io's own
// readers on 27 real files (tools/compare-readers.ts; files are not part of this repository).
import test from "node:test";
import assert from "node:assert/strict";
import { BinaryReader, readAnimationFile, readMapFile, readObjectModel, readSkinnedModel } from "../src/evformat.ts";

class Writer {
  private out: number[] = [];
  u8(...v: number[]) { this.out.push(...v.map((x) => x & 255)); return this; }
  u16(...v: number[]) { for (const x of v) this.u8(x, x >> 8); return this; }
  i16(...v: number[]) { return this.u16(...v.map((x) => x & 0xffff)); }
  u32(...v: number[]) { for (const x of v) this.u8(x, x >> 8, x >> 16, x >>> 24); return this; }
  f32(...v: number[]) { const d = new DataView(new ArrayBuffer(4)); for (const x of v) { d.setFloat32(0, x, true); this.u8(d.getUint8(0), d.getUint8(1), d.getUint8(2), d.getUint8(3)); } return this; }
  str(s: string) { this.u8(s.length); for (const c of s) this.u8(c.charCodeAt(0)); return this; }
  bytes() { return new Uint8Array(this.out); }
}
const node = (w: Writer) => w.u8(0).f32(0, 0, 0, 0, 0, 0, 1, 1, 1, 1).u16(0); // features 0, transform, no children

test("primitives: little-endian, signed u32 as ev.io, string, matrix order", () => {
  const w = new Writer().i16(-2).u16(65535).u32(0x80000001).f32(1.5).str("ab");
  for (let i = 0; i < 16; i++) w.f32(i);
  const r = new BinaryReader(w.bytes());
  assert.deepEqual([r.i16(), r.u16(), r.u32(), r.f32(), r.string()], [-2, 65535, -2147483647, 1.5, "ab"]);
  const m = r.mat4();
  assert.equal(m[1], 4); // written row by row, three.js elements are column-major
  assert.equal(m[4], 1);
});

test("bounded vec3 buffer: dequantised in its box; flag 0 = empty and not consumed", () => {
  const w = new Writer().u8(1).f32(0, 10, -1, 2, 20, 1).u16(2).u16(0, 65535, 32768, 65535, 0, 0).u8(0, 7);
  const r = new BinaryReader(w.bytes());
  const v = r.boundedVec3Buffer();
  assert.deepEqual(Array.from(v), [0, 20, Math.fround(2 * (32768 / 65535) - 1), 2, 10, -1]);
  assert.equal(r.boundedVec3Buffer().length, 0);
  assert.equal(r.u8(), 0, "the 0 flag is still there");
  assert.equal(r.u8(), 7);
});

test("palette uvs: a nibble per vertex, centre of a 4x4 cell", () => {
  const r = new BinaryReader(new Writer().u16(3).u8(0x51, 0x0f).bytes());
  assert.deepEqual(Array.from(r.paletteUvBuffer()), [0.375, 0.125, 0.375, 0.375, 0.875, 0.875]);
  assert.equal(r.index, 2 + 2);
});

test("reading past the end gives zeros (bytes: undefined), as ev.io", () => {
  const r = new BinaryReader(new Uint8Array([1]));
  assert.equal(r.u16(), 1);
  assert.equal(r.f32(), 0);
  assert.equal(r.u8(), undefined);
});

test(".evobj: mesh, palette uvs, texture, material, scene node, first-person offset", () => {
  const w = new Writer().u8(6, 1);
  w.u16(1).u8(8).u8(1).f32(0, 0, 0, 1, 1, 1).u16(1).u16(0, 0, 0).u16(1).u16(3).u16(0, 0, 0).u16(1).u8(0x02); // 1 mesh, palette uv
  w.u16(1).u8(0).u32(3).u8(1, 2, 3);                    // texture png, 3 bytes
  w.u16(1).u8(1 | 2).u8(255, 0, 0, 128).u16(0);       // material: colour + map
  node(w);
  w.f32(0.1, 0.2, 0.3);
  const m = readObjectModel(w.bytes());
  assert.equal(m.meshes[0].features, 8 | 2);
  assert.deepEqual(Array.from(m.meshes[0].uvBuffer!), [0.625, 0.125]);
  assert.deepEqual(m.textures[0], { format: "png", bytes: new Uint8Array([1, 2, 3]) });
  assert.deepEqual(m.materials![0].color, { r: 1, g: 0, b: 0 });
  assert.equal(m.materials![0].colorAlpha, 128 / 255);
  assert.equal(m.rootObject.collisionLayer, 1);
  assert.deepEqual(m.firstPersonOffset, { x: Math.fround(0.1), y: Math.fround(0.2), z: Math.fround(0.3) });
});

test(".evskin and .evanim", () => {
  const s = new Writer().u8(4, 0).u16(0).u16(0).u16(1).str("Hips").i16(-1).f32(0, 0, 0, 0, 0, 0, 1, 1, 1, 1).i16(0).u16(0).bytes();
  const skin = readSkinnedModel(s);
  assert.equal(skin.transforms[0].name, "Hips");
  assert.equal(skin.transforms[0].parentIndex, -1);
  const a = new Writer().u8(5, 1).u16(1).str("Hips").u16(1).str("run").u16(1).u8(2).i16(0).u16(1).f32(0, 1, 0, 0).str("Hips").u16(1).u16(1).str("Spine").bytes();
  const anim = readAnimationFile(a);
  assert.equal(anim.animations[0].tracks[0].keys[0].value, 1);
  assert.deepEqual(anim.ragdollLimbs, [["Spine"]]);
});

test(".evmap: gradient sky, fog, new spawns, teleporter, bomb sites, far plane", () => {
  const w = new Writer().u8(3, 128 | 4 | 8).u8(64 | 4 | 128 | 8);
  w.u16(0).u16(0).u16(0); node(w);                   // no meshes, textures, materials; root
  w.u16(0);                                          // weapon spawns (old form)
  w.u16(1).f32(1, 2, 3, 0.5).u8(2);                  // player spawn, team 1
  w.u16(0).f32(0, 0, 0, 100, 50, 50);                // lights, shadow settings
  w.u8(0).u8(0, 0, 0, 128, 128, 128, 255, 255, 255); // gradient sky
  w.u8(10, 20, 30).f32(0.01);                        // fog
  w.u16(1).u8(1).f32(5, 0, 5, 0.5, 2).u16(2).u16(0, 1).str("bomb"); // teleporter
  w.u16(1).f32(9, 0, 9, 4);                          // bomb site
  w.f32(800);                                        // far plane
  const m = readMapFile(w.bytes());
  assert.deepEqual(m.playerSpawns[0], { position: { x: 1, y: 2, z: 3, w: 0.5 }, neutral: false, team1: true, team2: false });
  assert.equal(m.skybox, null);
  assert.equal(m.gradientSkybox!.top.r, 1);
  assert.deepEqual(m.teleporters![0].destinationIndices, [0, 1]);
  assert.equal(m.teleporters![0].gameMode, "bomb");
  assert.equal(m.bombSites![0].radius, 4);
  assert.equal(m.cameraFarPlane, 800);
});

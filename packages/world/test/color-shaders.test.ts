import assert from "node:assert/strict";
import { test } from "node:test";
import type { Material, MaterialEx } from "../../assets/src/evformat.ts";
import { applyColorShader, parseColorShaders, permutations, shaderName } from "../src/color-shaders.ts";

test("permutations in ev.io's order", () => {
  assert.deepEqual(permutations([1, 2, 3]), [[1, 2, 3], [1, 3, 2], [2, 1, 3], [2, 3, 1], [3, 1, 2], [3, 2, 1]]);
  assert.deepEqual(permutations([7]), [[7]]);
});

test("shaders from the skin list: one per colour order", () => {
  const s = parseColorShaders([
    { title: "Dawn", field_color_data: '{"colors": ["#010203", "#040506"], "emmissiveColor": "#ff0022"}' },
    { title: "Plain", field_color_data: null },
  ]);
  assert.deepEqual([...s.keys()], ["Dawn_v1", "Dawn_v2"]);
  assert.deepEqual(s.get("Dawn_v2"), { name: "Dawn_v2", colors: [0x040506, 0x010203], emissive: 0xff0022 });
});

test("shader names per part", () => {
  assert.equal(shaderName("A_v1*B_v2*C_v3", "skin"), "A_v1");
  assert.equal(shaderName("A_v1*B_v2*C_v3", "gun"), "B_v2");
  assert.equal(shaderName("A_v1*none*C_v3", "gun"), undefined);
  assert.equal(shaderName("A_v1", "sword"), "A_v1");
  assert.equal(shaderName("", "skin"), undefined);
});

const plain = (r: number): Material => ({ features: 1, color: { r, g: r, b: r }, colorAlpha: 1 });
const glowing: Material = { features: 1 | 4, color: { r: 1, g: 1, b: 1 }, colorAlpha: 1, emissionColor: { r: 0, g: 1, b: 0 } };
const shader = { name: "T_v1", colors: [0xff0000, 0x00ff00], emissive: 0x0000ff };

test("colours in order, emission replaced, count restarts per mesh, last mesh wins", () => {
  const mats = [plain(0.1), glowing, plain(0.2), plain(0.3)];
  // mesh 1 sees 0, 1, 2, 3: 0 → red, 1 → emissive, 2 → green, 3 → red
  let out = applyColorShader(mats, [[0, 1, 2, 3]], shader);
  assert.deepEqual(out.map((m) => m.color), [{ r: 1, g: 0, b: 0 }, { r: 1, g: 1, b: 1 }, { r: 0, g: 1, b: 0 }, { r: 1, g: 0, b: 0 }]);
  assert.deepEqual(out[1].emissionColor, { r: 0, g: 0, b: 1 });
  assert.equal(mats[0].color!.r, 0.1, "inputs unchanged");
  // a second mesh sees only 3 (then 2): its count starts again, so 3 → red, 2 → green
  out = applyColorShader(mats, [[0, 2], [3, 3, 2]], shader);
  assert.deepEqual(out[2].color, { r: 0, g: 1, b: 0 });
  assert.deepEqual(out[3].color, { r: 1, g: 0, b: 0 });
});

test("a non-toon material stops the walk (ev.io throws there)", () => {
  const ex: MaterialEx[] = [{ shader: 0, material: plain(0.1) }, { shader: 1, material: { color: { r: 1, g: 1, b: 1 } } }, { shader: 0, material: plain(0.3) }];
  const out = applyColorShader(ex, [[0, 1, 2]], shader);
  assert.deepEqual((out[0].material as Material).color, { r: 1, g: 0, b: 0 });
  assert.equal(out[1], ex[1]);
  assert.equal(out[2], ex[2], "after the stop: unchanged");
});

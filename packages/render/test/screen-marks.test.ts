import { test } from "node:test";
import assert from "node:assert/strict";
import { arcColor, layoutNumber } from "../src/screen-marks.ts";

test("layoutNumber: digits side by side around the number's place, the line 30·h px under it", () => {
  const [a, b] = layoutNumber({ x: 640, y: 360, h: 1, text: "10" }, 1280, 720);
  assert.deepEqual([a.cell, b.cell], [1, 0]);
  assert.ok(Math.abs(a.x + b.x) < 1e-12); // centred
  assert.ok(Math.abs((b.x - a.x) * 640 - 0.556 * 70) < 1e-9); // one digit apart, 70 px Arial
  // the cell's bottom is 16/128 of it under the line at 360 + 30
  const bottom = 360 - (a.y - a.hh) * 360;
  assert.ok(Math.abs(bottom - (390 + (16 / 128) * 70)) < 1e-9);
  assert.equal(layoutNumber({ x: 0, y: 0, h: 1, text: "NaN" }, 1280, 720).length, 0);
});

test("arcColor: whiter while fresh, full until 0.1 s, then fading", () => {
  assert.deepEqual(arcColor(1).map((x) => +x.toFixed(6)), [1, 0.1, 0.1]);
  assert.deepEqual(arcColor(0.8), [1, 0, 0]);
  assert.deepEqual(arcColor(0.4), [0.5, 0, 0]);
});

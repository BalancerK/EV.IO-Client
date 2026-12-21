import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBillboards, pickBillboard } from "../src/billboards.ts";

const list = [
  { title: "Memes", field_weighted_chance_to_appear: "50", field_billboard: "/a.jpg, /b.jpg, /c.jpg, /d.jpg, /e.jpg" },
  { title: "Store", field_weighted_chance_to_appear: "10", field_billboard: "/s1.jpg, /s2.jpg" },
  { title: "Off", field_weighted_chance_to_appear: "0", field_billboard: "/x.jpg" },
];

test("entries keep at most 3 images, weights split per image, zero weight dropped", () => {
  const imgs = parseBillboards(list, () => 0.3);
  assert.equal(imgs.filter((i) => i.title === "Memes").length, 3);
  assert.ok(imgs.filter((i) => i.title === "Memes").every((i) => Math.abs(i.weight - 50 / 3) < 1e-9));
  assert.deepEqual(imgs.filter((i) => i.title === "Store").map((i) => [i.path, i.weight]), [["/s1.jpg", 5], ["/s2.jpg", 5]]);
  assert.equal(imgs.some((i) => i.title === "Off"), false);
});

test("weighted pick by running weight", () => {
  const imgs = [{ path: "/a", weight: 30, title: "" }, { path: "/b", weight: 10, title: "" }];
  assert.equal(pickBillboard(imgs, () => 0)!.path, "/a");
  assert.equal(pickBillboard(imgs, () => 0.75)!.path, "/a"); // 30 of 40
  assert.equal(pickBillboard(imgs, () => 0.76)!.path, "/b");
  assert.equal(pickBillboard([], () => 0.5), null);
});

test("over many picks, images show about as often as their weight", () => {
  const imgs = parseBillboards(list);
  let seed = 1;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const n = 20000;
  let store = 0;
  for (let i = 0; i < n; i++) if (pickBillboard(imgs, rand)!.title === "Store") store++;
  assert.ok(Math.abs(store / n - 10 / 60) < 0.02, String(store / n));
});

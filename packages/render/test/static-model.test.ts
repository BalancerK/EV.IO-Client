import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three";
import { cutTriangles, PieceCuller, PiecedMesh } from "../src/static-model.ts";

test("a map's mesh is cut into compact pieces: every triangle once, in its order, none cut too small", () => {
  // 60 x 60 squares of 2 m, in two halves of the list that both cover the whole floor
  const pos: number[] = [], index: number[] = [], N = 60;
  for (let z = 0; z <= N; z++) for (let x = 0; x <= N; x++) pos.push(x, 0, z);
  for (const odd of [0, 1]) for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) if ((x + z) % 2 === odd) { const a = z * (N + 1) + x; index.push(a, a + 1, a + N + 1, a + 1, a + N + 2, a + N + 1); }
  const pieces = cutTriangles(pos, index, new THREE.Matrix4().makeScale(2, 2, 2) as never, { size: 40, most: 4000, least: 100 });
  const key = (a: ArrayLike<number>, i: number) => a[i] + "," + a[i + 1] + "," + a[i + 2], order = new Map<string, number>();
  for (let i = 0; i < index.length; i += 3) order.set(key(index, i), i);
  let n = 0;
  for (const p of pieces) {
    let last = -1; const xs: number[] = [];
    for (let i = 0; i < p.length; i += 3) { const at = order.get(key(p, i))!; assert.ok(at > last); last = at; order.delete(key(p, i)); xs.push(pos[p[i] * 3] * 2); n++; }
    assert.ok(Math.max(...xs) - Math.min(...xs) <= 44, "compact");
  }
  assert.deepEqual([n, order.size], [index.length / 3, 0]);
  assert.ok(pieces.length >= 9 && pieces.length <= 40, String(pieces.length));
  assert.equal(cutTriangles(pos, index.slice(0, 300), new THREE.Matrix4() as never).length, 1);
});

test("the pieces in view are drawn, near ones first and neighbours as one range; the depth draw stops at its limit", () => {
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(9), 3)); g.setIndex(new THREE.BufferAttribute(new Uint32Array(12), 1)); g.boundingSphere = new THREE.Sphere();
  // four pieces of one triangle at x = 0, 10, 20 and -50, seen from x = 19 with everything under x = -10 out of view
  const m = new PiecedMesh(g as never, [], Uint32Array.from([0, 3, 3, 3, 6, 3, 9, 3]), Float64Array.from([0, 0, 0, 1, 10, 0, 0, 1, 20, 0, 0, 1, -50, 0, 0, 1]));
  const c = new PieceCuller([m as never]), planes = [1, 0, 0, 0, 0, 0].map((x) => new THREE.Plane(new THREE.Vector3(x, 0, 0), 10)) as never, eye = new THREE.Vector3(19, 0, 0) as never;
  const drawn = () => Array.from({ length: m._multiDrawCount }, (_, i) => [m._multiDrawStarts[i] / 4, m._multiDrawCounts[i]]);
  c.frame(planes, eye, false); assert.deepEqual(drawn(), [[6, 3], [3, 3], [0, 3]]);
  c.frame(planes, new THREE.Vector3(1, 0, 0) as never, false); assert.deepEqual(drawn(), [[0, 9]]);
  c.frame(planes, eye, true); assert.equal(drawn().reduce((s, x) => s + x[1], 0), 12);
  m.most = 4; c.frame(planes, eye, false); assert.deepEqual(drawn(), [[6, 3], [3, 3]]);
  c.frame([1, 0, 0, 0, 0, 0].map(() => new THREE.Plane(new THREE.Vector3(1, 0, 0), -99)) as never, eye, false); assert.equal(m.visible, false);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CollisionWorld, collisionTriangles } from "../src/collision.ts";

// a 20 x 20 m floor at y = 0 and a wall at x = 2 (y 0..4, z -10..10)
const floor = [-10, 0, -10, 10, 0, -10, 10, 0, 10, -10, 0, -10, 10, 0, 10, -10, 0, 10];
const wall = [2, 0, -10, 2, 4, -10, 2, 4, 10, 2, 0, -10, 2, 4, 10, 2, 0, 10];
const world = new CollisionWorld(new Float32Array([...floor, ...wall]));

test("a falling sphere rests on the floor", () => {
  const p = { x: 0, y: 1, z: 0 };
  assert.equal(world.moveSphere(p, { x: 0, y: -3, z: 0 }, 0.1), true);
  assert.ok(Math.abs(p.y - 0.1) < 1e-4, `y ${p.y}`);
  const q = { x: 0, y: 1, z: 0 };
  assert.equal(world.moveSphere(q, { x: 0, y: -0.5, z: 0 }, 0.1), false, "no contact on a short move");
  assert.ok(Math.abs(q.y - 0.5) < 1e-6);
});

test("a sphere stops at a wall and does not tunnel", () => {
  const p = { x: 0, y: 2, z: 0 };
  assert.equal(world.moveSphere(p, { x: 5, y: 0, z: 0 }, 0.1), true);
  assert.ok(p.x <= 1.9 + 1e-4 && p.x > 1.8, `x ${p.x}`);
});

test("a sphere inside a corner is pushed out", () => {
  const p = { x: 1.95, y: 0.05, z: 0 };
  assert.equal(world.moveSphere(p, { x: 0, y: 0, z: 0 }, 0.1), true);
  assert.ok(p.x <= 1.9 + 1e-4 && p.y >= 0.1 - 1e-4, `${p.x} ${p.y}`);
});

test("line of sight", () => {
  assert.equal(world.visible({ x: 0, y: 1, z: 0 }, { x: 1.5, y: 1, z: 5 }), true);
  assert.equal(world.visible({ x: 0, y: 1, z: 0 }, { x: 5, y: 1, z: 0 }), false, "through the wall");
  assert.equal(world.visible({ x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 }), false, "through the floor");
});

test("raycast: the first triangle, its normal facing the shooter; none past maxDist", () => {
  const r = world.raycast({ x: 0, y: 1, z: 0 }, { x: 2, y: 0, z: 0 }, 200)!;
  assert.ok(Math.abs(r.distance - 2) < 1e-6 && Math.abs(r.x - 2) < 1e-6, JSON.stringify(r));
  assert.deepEqual([r.nx, r.ny, r.nz].map((v) => Math.round(v) + 0), [-1, 0, 0]);
  const down = world.raycast({ x: 0, y: 1, z: 0 }, { x: 0.6, y: -0.8, z: 0 }, 200)!;
  assert.ok(Math.abs(down.y) < 1e-6 && Math.abs(down.distance - 1.25) < 1e-6 && down.ny > 0.99, JSON.stringify(down));
  // from behind the wall, looking back: hits its other side, normal towards +x
  assert.ok(world.raycast({ x: 5, y: 1, z: 0 }, { x: -1, y: 0, z: 0 }, 200)!.nx > 0.99);
  assert.equal(world.raycast({ x: 0, y: 1, z: 0 }, { x: 2, y: 0, z: 0 }, 1.5), null);
  // a long ray far from anything at first: found in a later piece
  assert.ok(Math.abs(world.raycast({ x: -40, y: 1, z: 0 }, { x: 1, y: 0, z: 0 }, 200)!.distance - 42) < 1e-4);
  assert.equal(world.raycast({ x: 0, y: 1, z: 0 }, { x: 0, y: 1, z: 0 }, 200), null, "the sky");
});

test("collision triangles of a real map", async () => {
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(readFileSync("work/assets/_sites_default_files_maps_XmasEvasion22.evmap")); } catch { return; } // ev.io file, not in the repo
  const { readMapFile } = await import("../../assets/src/evformat.ts");
  const map = readMapFile(bytes);
  const w = new CollisionWorld(collisionTriangles(map.rootObject, map.meshes));
  assert.ok(w.triangleCount > 1000, `${w.triangleCount} triangles`);
  // every spawn has a floor under it (spawn x mirrored, as ev.io does)
  for (const s of map.playerSpawns) {
    const p = { x: -s.position.x, y: s.position.y + 1, z: s.position.z };
    assert.equal(w.moveSphere(p, { x: 0, y: -10, z: 0 }, 0.1), true, `floor under spawn ${JSON.stringify(s.position)}`);
    assert.ok(p.y > s.position.y - 1.5, `rests near the spawn height: ${p.y} vs ${s.position.y}`);
  }
});

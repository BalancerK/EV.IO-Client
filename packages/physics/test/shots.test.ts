// Shot rays: the expected numbers were computed once from ev.io's own hashString/randOnDisc and
// three's Euler "YXZ" rotation (none of their code is here).
import { test } from "node:test";
import assert from "node:assert/strict";
import { hashString, randOnDisc, rotateYawPitch, shotRays, shotMessage } from "../src/shots.ts";

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} vs ${b}`);

test("hashString and randOnDisc give ev.io's numbers", () => {
  const want = [0.936647690134123, 0.9388982539530843, 0.727917592972517, 0.29630773700773716, 0.44575226958841085];
  ["", "0", "12340", "012340", "999990"].forEach((s, i) => close(hashString(s), want[i]));
  const disc = [[-0.05125899263670677, -0.3670661515932291], [-0.26244215398921183, 0.2531810308287912], [-0.9250763210949714, 0.32811706460755774]];
  ["12340", "50", "999990"].forEach((s, i) => { const d = randOnDisc(s); close(d.x, disc[i][0]); close(d.y, disc[i][1]); });
});

test("rotation by yaw and pitch is three's Euler YXZ", () => {
  const l = Math.hypot(0.05, -0.02, -1);
  const r = rotateYawPitch({ x: 0.05 / l, y: -0.02 / l, z: -1 / l }, 2.1, 0.3);
  close(r.x, -0.8537625676489088); close(r.y, 0.27601354697498515); close(r.z, 0.44148159640898976);
});

test("one ray, spread on the tick's disc; ids and the sim's message", () => {
  const [r] = shotRays({}, "p7", 1234, { x: 1, y: 2, z: 3 }, 0, 0, 0.1, false);
  const c = randOnDisc("12340"), l = Math.hypot(0.1 * c.x, 0.1 * c.y, 1);
  close(r.direction.x, (0.1 * c.x) / l); close(r.direction.y, (0.1 * c.y) / l); close(r.direction.z, -1 / l);
  assert.equal(r.id, "0:p7:1234");
  assert.match(shotMessage(r), /^#SHOT#1,2,3,-?0\.\d+,-?0\.\d+,-0\.99\d,0:p7:1234$/);
  // no spread: straight ahead (yaw 0, pitch 0 looks down -z)
  const [s] = shotRays({}, "p7", 1, { x: 0, y: 0, z: 0 }, 0, 0, 0, false);
  assert.deepEqual([s.direction.x, s.direction.y, s.direction.z].map((v) => +v.toFixed(9) + 0), [0, 0, -1]);
});

test("several projectiles: two rings, ids by index; projectiles fire no rays", () => {
  const rays = shotRays({ countProjectiles: 8, sprayPatternSpread: 0.2 }, "a", 5, { x: 0, y: 0, z: 0 }, 0, 0, 0, false);
  assert.equal(rays.length, 8);
  assert.deepEqual(rays.map((r) => r.id), [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `${i}:a:5`));
  const radius = (r: { direction: { x: number; y: number; z: number } }) => Math.hypot(r.direction.x, r.direction.y) / -r.direction.z;
  close(radius(rays[0]), 0.1); close(radius(rays[4]), 0.2);
  assert.deepEqual(shotRays({ projectileSpeed: 3 }, "a", 5, { x: 0, y: 0, z: 0 }, 0, 0, 0, false), []);
});

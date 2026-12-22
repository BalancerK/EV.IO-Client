// The predictor's own logic, with a stand-in for ev.io's movement code (nothing of ev.io's here):
// frames merged per tick, look summed and pitch clamped, the 1e-4 comparison, correct-and-replay.
import { test } from "node:test";
import assert from "node:assert/strict";
import names from "../names/1-7-1.json" with { type: "json" };
import { Predictor, type InputFrame, type Physics } from "../src/predictor.ts";

class V { x: number; y: number; z: number; constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; } clone() { return new V(this.x, this.y, this.z); } }
const seen: { held: number[]; pressed: number[] }[] = [];
// stand-in movement: forward (0) moves +1 on x per tick
const fake: Physics = {
  _THREE: { Vector3: V },
  createPlayerState: (id, p, yaw) => ({ Q7q6byi: id, Qdsukt4: new V(p.x, p.y, p.z), Qqg4go0: yaw, Qcrzrpr: 0, Q9t2fit: true }),
  makeRawFrames: (f) => f,
  makeGameSettings: () => ({}),
  classifyGeometry: () => null,
  buildPhysicsWorld: () => null,
  tickRecoilPitch: () => {},
  tickMovement: (_s, ps, frames) => {
    const f = (frames as { held: Set<number>; pressed: Set<number> }[])[0];
    seen.push({ held: [...f.held].sort(), pressed: [...f.pressed].sort() });
    if (f.held.has(0)) ps.Qdsukt4.x += 1;
  },
};
const world = { Qcw4fab() {} };
const frame = (held: number[], pressed: number[] = [], look: [number, number] = [0, 0]): InputFrame => ({ subtick: 1, held, pressed, released: [], look });

test("a tick's frames are merged: held and pressed unioned, look summed, pitch clamped per frame", () => {
  seen.length = 0;
  const p = new Predictor(fake, world, { dataById: {} }, names.names);
  p.reset({ id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true });
  p.step(0, [frame([0], [0], [0.1, 1.0]), frame([7], [7], [0.2, 1.0])], 10);
  assert.deepEqual(seen[0], { held: [0, 7], pressed: [0, 7] });
  assert.ok(Math.abs(p.get("yaw") - 0.3) < 1e-12);
  assert.equal(p.get("pitch"), Math.PI / 2);
  assert.equal(p.get("position").x, 1);
});

test("a matching server state is no correction; a diverging one is taken and the later ticks replayed", () => {
  const p = new Predictor(fake, world, { dataById: {} }, names.names);
  p.reset({ id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true });
  for (let t = 0; t < 5; t++) p.step(t, [frame([0])], 10 + t); // x = 1..5
  const server = (x: number) => ({ id: "a", position: { x, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true });
  assert.equal(p.reconcile(1, server(2 + 5e-5)), ""); // within 1e-4
  assert.match(p.reconcile(2, server(10)), /^position\.x/);
  assert.equal(p.stats.corrections, 1);
  assert.equal(p.stats.replayed, 2); // ticks 3 and 4
  assert.equal(p.get("position").x, 12);
  assert.equal(p.reconcile(99, server(0)), ""); // no such tick in the ring
  assert.equal(p.stats.noMatch, 1);
});

test("zoom: aim held with a weapon that zooms, alive and not reloading; the switch restarts its counter", () => {
  const p = new Predictor(fake, world, { dataById: { 1: { zoom: 30 }, 2: {} } }, names.names);
  const me = (weapon: number, reload = -1) => ({ id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true, health: 100, equippedWeaponId: weapon, weaponReloadingCooldownCountdown: reload, ticksSinceSwitchedZoom: 50, isDancing: true });
  p.reset(me(1));
  p.step(0, [frame([6])], 10);
  assert.equal(p.get("zooming"), true);
  assert.equal(p.get("ticksSinceSwitchedZoom"), 0);
  assert.equal(p.get("isDancing"), false);
  p.step(1, [frame([6])], 11);
  assert.equal(p.get("ticksSinceSwitchedZoom"), 1);
  p.reset(me(2)); // no zoom on this weapon
  p.step(2, [frame([6])], 12);
  assert.equal(p.get("zooming"), false);
  p.reset(me(1, 5)); // reloading
  p.step(3, [frame([6])], 13);
  assert.equal(p.get("zooming"), false);
});

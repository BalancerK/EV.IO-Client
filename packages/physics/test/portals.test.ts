// A map's teleporters in the player's tick (portals.ts).
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { hashString, portalsOf, stepPortals } from "../src/portals.ts";

const raw = (x: number, rotation: number, to: number[], gameMode = "") => ({ position: { x: -x, y: 0, z: 0 }, rotation, radius: 1, destinationIndices: to, gameMode });
const pads = portalsOf([raw(0, 270, [1]), raw(50, 180, [0]), raw(100, 270, [1], "survival")]);
const me = (x: number) => ({ position: { x, y: 0, z: 0 }, velocity: { x: 0, y: 1, z: 2 }, yaw: 0.5 });

test("in: at the exit, yaw and velocity turned; not straight back; again only after stepping out", () => {
  const m = me(0.5), r = stepPortals(m, -1, pads, false);
  assert.deepEqual(r, { inside: 1, teleported: true, moved: true });
  assert.equal(m.position.x, 50);
  assert.ok(Math.abs(m.yaw - (0.5 + Math.PI / 2 + Math.PI)) < 1e-12);
  assert.ok(Math.abs(m.velocity.x + 2) < 1e-12 && Math.abs(m.velocity.z) < 1e-12 && m.velocity.y === 1);
  assert.equal(stepPortals(m, r.inside, pads, false).moved, false);
  assert.equal(stepPortals(me(20), 1, pads, false).inside, -1);
});
test("battle royale: thrown 300 up; a portal to another mode only raises the flag", () => {
  const m = me(0); stepPortals(m, -1, pads, true);
  assert.deepEqual([m.position.x, m.position.y], [0, 300]);
  assert.deepEqual(stepPortals(me(100), -1, pads, false), { inside: 2, teleported: true, moved: false });
});
const sim = path.resolve(process.env.EVIO_UI_ENHANCER || path.join(import.meta.dirname, "../../../../research-notes/EV.IO UI Enhancer"), "sim/map_teleporters.js");
test("the same as the server's portals (when the sim is here)", { skip: !existsSync(sim) }, () => {
  const s = createRequire(import.meta.url)(sim), many = portalsOf([raw(0, 270, [1, 2, 3]), raw(50, 10, [0]), raw(80, 200, [0]), raw(120, 90, [0])]);
  const theirs = many.map((p) => ({ Qdsukt4: { x: p.x, y: p.y, z: p.z }, Qrmqlp: p.rotation, Quwa9s1: p.radius, Qcnqzx4: p.to, Qrtt124: "" }));
  const exits = new Set<number>();
  for (let i = 0; i < 200; i++) {
    const m = me(-1.5 + i * 0.015137), q = { Qdsukt4: { ...m.position }, Qyaswvo: { ...m.velocity }, Qqg4go0: m.yaw, Qu5q59u: -1 };
    const r = stepPortals(m, -1, many, false); s.applyMapTeleporters(q, theirs, 1, null, false);
    exits.add(r.inside);
    assert.equal(r.inside, q.Qu5q59u); assert.equal(m.yaw, q.Qqg4go0);
    for (const k of ["x", "y", "z"] as const) { assert.equal(m.position[k], q.Qdsukt4[k]); assert.ok(Math.abs(m.velocity[k] - q.Qyaswvo[k]) < 1e-12); }
  }
  assert.ok(exits.size >= 3); assert.ok(hashString("1.5") >= 0 && hashString("1.5") < 1);
});

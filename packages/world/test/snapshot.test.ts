import test from "node:test";
import assert from "node:assert/strict";
import { F, HEADER, P, PLAYER_STRIDE, SnapshotPacker } from "../src/snapshot.ts";

const player = (over: Record<string, unknown> = {}) => ({
  joinState: 1, position: { x: 1, y: 2, z: 3 }, velocity: { x: 0.5, y: 0, z: -0.5 }, yaw: 1.5, pitch: -0.2, scale: 1,
  health: 100, crouching: true, grounded: true, name: "a", team: 2, ...over,
});

test("packs players into stable slots with flags; roster only when it changes", () => {
  const p = new SnapshotPacker();
  const a = p.pack({ tick: 7, roomParams: { timeScale: 1 }, players: { x1: player(), b2: player({ isBot: true, joinState: 0 }) } });
  assert.equal(a.buffer[0], 7);
  assert.equal(a.buffer[2], 2);
  assert.deepEqual(a.roster!.map((r) => [r.slot, r.id, r.isBot]), [[0, "x1", false], [1, "b2", true]]);
  const o = HEADER + 0 * PLAYER_STRIDE;
  assert.deepEqual([a.buffer[o + P.X], a.buffer[o + P.Y], a.buffer[o + P.Z], a.buffer[o + P.VZ]], [1, 2, 3, -0.5]);
  assert.equal(a.buffer[o + P.FLAGS], F.PRESENT | F.IN_GAME | F.CROUCHING | F.GROUNDED);
  assert.equal(a.buffer[HEADER + PLAYER_STRIDE + P.FLAGS] & F.IN_GAME, 0, "joinState 0 is not in game");

  const b = p.pack({ tick: 8, players: { x1: player({ position: { x: 9, y: 2, z: 3 } }), b2: player({ isBot: true, joinState: 0 }) } });
  assert.equal(b.roster, null, "same players: no roster");
  assert.equal(b.buffer[o + P.X], 9);

  const c = p.pack({ tick: 9, players: { b2: player({ isBot: true }), n3: player({ name: "n" }) } });
  assert.deepEqual(c.roster!.map((r) => [r.slot, r.id]), [[0, "n3"], [1, "b2"]], "a freed slot is reused; b2 keeps its slot");
});

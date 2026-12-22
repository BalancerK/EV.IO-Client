// The takeover's client loop (ev.io's NetSyncClientSession), with a stand-in for ev.io's movement
// code: one packet per tick with that tick's frames, ev.io's tick numbers continued, frames kept for
// a frame's catch-up ticks, one server state consumed per tick.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decode, encode } from "@msgpack/msgpack";
import names from "../../physics/names/1-7-1.json" with { type: "json" };
import type { Physics } from "../../physics/src/predictor.ts";
import { Takeover } from "../src/takeover.ts";

class V { x: number; y: number; z: number; constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; } clone() { return new V(this.x, this.y, this.z); } }
const fake: Physics = {
  _THREE: { Vector3: V },
  createPlayerState: (id, p, yaw) => ({ Q7q6byi: id, Qdsukt4: new V(p.x, p.y, p.z), Qqg4go0: yaw, Qcrzrpr: 0, Q9t2fit: true }),
  makeRawFrames: (f) => f,
  makeGameSettings: () => ({}),
  classifyGeometry: () => null,
  buildPhysicsWorld: () => null,
  tickRecoilPitch: () => {},
  tickMovement: (_s, ps, frames) => { if ((frames as { held: Set<number> }[])[0].held.has(0)) ps.Qdsukt4.x += 1; },
};
const player = (x: number) => ({ id: "a", joinState: 1, position: { x, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true });
const view = (tick: number, x: number) => ({ tick, tickVer: 0, fullGameState: { players: { a: player(x) } } });
const walk = { held: [0], pressed: [], released: [], look: [0, 0] as [number, number] };

async function started() {
  let t = 1000;
  const tk = new Takeover(names.names, () => t);
  await tk.usePhysics(fake);
  tk.useWorld("map", { Qcw4fab() {} });
  assert.equal(tk.start(view(100, 0), "a"), false); // no weapon list yet
  tk.setWeapons({ data: [{ type: "node--weapon", attributes: { drupal_internal__nid: 4, field_weapon_data: "{}" } }] });
  assert.equal(tk.start(view(100, 0), "a"), false); // ev.io has sent nothing yet
  tk.onEvioSent(encode([99, 0, 100, 0, 41, []]).slice().buffer);
  assert.equal(tk.start({ tick: 100, tickVer: 0, fullGameState: { players: { a: { ...player(0), joinState: 0 } } } }, "a"), false); // not in the match
  assert.equal(tk.start(view(100, 0), "a"), true);
  return { tk, at: (ms: number) => { t = 1000 + ms; } };
}

test("one packet per tick, with the tick's frames and their subtick times; ev.io's tick numbers continue", async () => {
  const { tk, at } = await started();
  at(0); assert.deepEqual(tk.frame(walk)!.packets, []);
  at(30); assert.deepEqual(tk.frame(walk)!.packets, []);
  at(60);
  const { packets, pose } = tk.frame(walk)!;
  assert.equal(packets.length, 1);
  const p = decode(packets[0]) as any[];
  assert.deepEqual(p.slice(0, 5), [100, 0, 100, 0, 42]);
  assert.deepEqual(p[5].map((f: any[]) => f[0]), [0, 0.6]);
  assert.deepEqual(p[5][0][1], [[0], [], [], [0, 0], null, null]);
  assert.equal(tk.stats.predicted, 1);
  assert.deepEqual(pose!.cur.position, [1, 0, 0]);
  assert.deepEqual([pose!.prev.position, pose!.tick, pose!.held], [[0, 0, 0], 42, [0]]);
  assert.equal(tk.stats.starved, 1); // no server state queued for that tick
});

test("a frame that runs two ticks sends its frames with both; states are consumed one per tick", async () => {
  const { tk, at } = await started();
  at(0); tk.frame(walk);
  at(60); tk.frame(walk); // tick 42 (frame at 0); acc 10
  tk.onState(view(101, 1), 42, 0, "a");
  at(180); // acc 130: ticks 43 and 44, both with the frame of 60
  const { packets } = tk.frame(walk)!;
  const [a, b] = packets.map((x) => decode(x) as any[]);
  assert.deepEqual([a[4], b[4]], [43, 44]);
  assert.equal(a[5].length, 1);
  assert.deepEqual(a[5], b[5]);
  // as ev.io: a tick sends its packet, then consumes a state; the next packet names it
  assert.deepEqual([a.slice(0, 4), b.slice(0, 4)], [[100, 0, 100, 0], [100, 0, 101, 0]]);
  assert.equal(tk.stats.checked, 1);
  assert.equal(tk.stats.corrections, 0);
  tk.onState(view(102, 9), 43, 0, "a"); // the server disagrees: corrected
  at(230); tk.frame(walk);
  assert.equal(tk.stats.corrections, 1);
});

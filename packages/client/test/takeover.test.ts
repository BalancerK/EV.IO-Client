// The takeover's client loop (ev.io's NetSyncClientSession), with a stand-in for ev.io's movement
// code: one packet per tick with that tick's frames, ev.io's tick numbers continued, frames kept for
// a frame's catch-up ticks, one server state consumed per tick.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decode, encode } from "@msgpack/msgpack";
import names from "../../physics/names/1-7-1.json" with { type: "json" };
import type { Physics } from "../../physics/src/predictor.ts";
import { ViewClock } from "../../world/src/view-clock.ts";
import { Takeover } from "../src/takeover.ts";
import type { PoseMessage } from "../../world/src/snapshot.ts";

class V { x: number; y: number; z: number; constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; } clone() { return new V(this.x, this.y, this.z); } }
const fake: Physics = {
  _THREE: { Vector3: V },
  createPlayerState: (id, p, yaw) => ({ Q7q6byi: id, Qdsukt4: new V(p.x, p.y, p.z), Qqg4go0: yaw, Qcrzrpr: 0, Q9t2fit: true }),
  makeRawFrames: (f) => f,
  makeGameSettings: () => ({}),
  classifyGeometry: () => null,
  buildPhysicsWorld: () => null,
  tickRecoilPitch: (ps) => { ps.Qezh4wz = Number.isFinite(ps.Qezh4wz) ? ps.Qezh4wz + 1 : 9999; }, // as physics_extracted: the shot counter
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
  const r = tk.frame(walk)!, packets = r.packets, pose = r.pose as PoseMessage;
  assert.equal(packets.length, 1);
  const p = decode(packets[0]) as any[];
  assert.deepEqual(p.slice(0, 5), [100, 0, 100, 0, 42]);
  // as ev.io: frames without a fire pulse are merged into the later one; W pressed in the first
  assert.deepEqual(p[5].map((f: any[]) => f[0]), [0.6]);
  // shaped as ev.io's frames: no analog values ([]), the event map with the idle keep-alive in slot 4
  assert.deepEqual(p[5][0][1], [[0], [0], [], [0, 0], [], { 4: 0 }]);
  assert.equal(tk.stats.predicted, 1);
  assert.deepEqual(pose!.cur.position, [1, 0, 0]);
  assert.deepEqual([pose!.prev.position, pose!.tick, pose!.held], [[0, 0, 0], 42, [0]]);
  assert.equal(tk.stats.starved, 1); // no server state queued for that tick
});

test("a tick with no server state: targets stand still for our shots, as drawn and as the server is told", async () => {
  const { tk, at } = await started();
  at(0); tk.frame(walk);
  for (const [i, x] of [[1, 5], [2, 6]]) tk.onState({ tick: 100 + i, tickVer: 0, fullGameState: { players: { a: player(0), b: { ...player(x), id: "b" } } } }, 41 + i, 0, "a");
  const p = (tk as any).predictor, x = () => [p.prevPeers.b?.Qdsukt4.x, p.peers.b?.Qdsukt4.x];
  at(60); tk.frame(walk); at(115); tk.frame(walk);
  assert.deepEqual(x(), [5, 6]);
  at(170); tk.frame(walk); // nothing came
  assert.deepEqual(x(), [6, 6]);
  assert.deepEqual([(tk as any).view0.tick, (tk as any).view1.tick], [102, 102]);
});

test("states piled up in a hiccup: our shots jump to the same state as the drawing", async () => {
  const { tk, at } = await started(), drawn = new ViewClock<number>();
  at(0); tk.frame(walk); drawn.push(100, 0); drawn.frame(1000);
  for (let i = 1; i <= 15; i++) { tk.onState(view(100 + i, 0), 41 + i, 0, "a"); drawn.push(100 + i, 0); }
  at(60); tk.frame(walk); drawn.frame(1060);
  assert.equal((tk as any).view1.tick, 114);
  assert.equal(drawn.view1, 114);
  at(115); tk.frame(walk); drawn.frame(1115);
  assert.deepEqual([(tk as any).view0.tick, (tk as any).view1.tick], [drawn.view0, drawn.view1]);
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

test("fire: held fire makes ev.io's pulse (18) once per cooldown; the shot lands on the next tick", async () => {
  let t = 1000;
  const tk = new Takeover(names.names, () => t);
  await tk.usePhysics(fake);
  tk.useWorld("map", { Qcw4fab() {} });
  tk.setWeapons({ data: [{ type: "node--weapon", attributes: { drupal_internal__nid: 4, field_weapon_data: '{"cooldown":"3","clipSize":"30","cooldown2":"40"}' } }] });
  tk.onEvioSent(encode([99, 0, 100, 0, 41, []]).slice().buffer);
  const armed = { ...player(0), health: 100, equippedWeaponId: 4, weapons: { 4: { ammo: 90, clip: 2, tier: 0 } } };
  assert.equal(tk.start({ tick: 100, tickVer: 0, fullGameState: { players: { a: armed } } }, "a"), true);
  const fire = { held: [5], pressed: [], released: [], look: [0, 0] as [number, number] };
  const frame = (ms: number, f = fire) => { t = 1000 + ms; return tk.frame(f)!; };
  frame(0); // the pulse: allowed, the shot waits for the tick
  assert.equal(tk.stats.shots, 1);
  frame(20);
  const sent = decode(frame(60).packets[0]) as any[];
  // the pulse's frame and the next (which releases 18) are not merged: [held, pressed, released]
  assert.deepEqual(sent[5].map((f: any[]) => f[1].slice(0, 3)), [[[5, 18], [5, 18], []], [[5], [], [18]]]);
  // the tick applied it: one round gone, the shot counter at 0, reloading not started (1 left)
  const pose = frame(61).pose as PoseMessage;
  assert.equal(pose.cur.ticksSinceLastShot, 0);
  // the pulse comes back after the cooldown (3 ticks = 150 ms); in between none
  for (let ms = 70; ms < 150; ms += 10) frame(ms);
  assert.equal(tk.stats.shots, 1);
  frame(160);
  assert.equal(tk.stats.shots, 2);
});

test("hits: the server's hit event with our shot's id confirms it; nothing but input is sent", async () => {
  let t = 1000;
  const tk = new Takeover(names.names, () => t);
  // every ray hits player b
  await tk.usePhysics({ ...fake, hitscanPlayers: () => ({ victimSid: "b", headshot: false, point: { x: 0, y: 1, z: -5 } }) });
  tk.useWorld("map", { Qcw4fab() {} });
  tk.setWeapons({ data: [{ type: "node--weapon", attributes: { drupal_internal__nid: 4, field_weapon_data: '{"cooldown":"3","clipSize":"30","cooldown2":"40"}' } }] });
  tk.onEvioSent(encode([99, 0, 100, 0, 41, []]).slice().buffer);
  const armed = { ...player(0), health: 100, equippedWeaponId: 4, weapons: { 4: { ammo: 90, clip: 30, tier: 0 } } };
  const b = { ...player(0), health: 100 };
  const players = { a: armed, b };
  assert.equal(tk.start({ tick: 100, tickVer: 0, fullGameState: { players } }, "a"), true);
  tk.onState({ tick: 101, tickVer: 0, fullGameState: { players } }, -1, 0, "a");
  const fire = { held: [5], pressed: [], released: [], look: [0, 0] as [number, number] };
  tk.frame({ ...fire, held: [] }); // the clock starts
  t = 1060;
  const r = tk.frame(fire)!; // a tick (state 101 consumed), then the shot
  assert.equal(r.bullets.length, 6); // one ray
  assert.equal("rays" in r, false);
  assert.equal(tk.stats.hits.predicted, 1);
  // the server's event for that shot id, by us, on b
  tk.onState({ tick: 102, tickVer: 0, fullGameState: { players, events: { damageEvents: { "0:a:101": { originId: "a", targetId: "b" }, "x": { originId: "c", targetId: "a" } } } } }, -1, 0, "a");
  t = 1120;
  tk.frame({ ...fire, held: [] });
  assert.deepEqual(tk.stats.hits, { predicted: 1, confirmed: 1, serverOnly: 0, wrong: 0, otherVictim: 0 });
});

test("ev.io's signals go with our packet when it could not send them itself, once, and only then", async () => {
  const signal = (map: Record<number, unknown>) => encode([99, 0, 100, 0, 41, [[1, [[], [], [], [0, 0], [], map]]]]).slice().buffer;
  const { tk, at } = await started();
  const events = (ms: number) => { at(ms); return (decode(tk.frame(walk)!.packets[0]) as any[])[5][0][1][5]; };
  at(0); tk.frame(walk);
  tk.onEvioSent(signal({ 1: true, 4: 77 }), false); // sent by ev.io: not again
  assert.deepEqual(Object.keys(events(60)), ["4"]);
  tk.onEvioSent(signal({ 2: true, 4: 77, 5: "b", 8: false, 12: 0 }), true); // held back: respawn, third person, no bots
  const e = events(120);
  assert.deepEqual([Object.keys(e), e[2], e[8], e[12]], [["2", "4", "8", "12"], true, false, 0]);
  assert.notEqual(e[4], 77);
  assert.deepEqual(Object.keys(events(180)), ["4"]);
});

test("a laser's bullet sizzles where it meets the map, when it gets there", async () => {
  let t = 1000;
  const tk = new Takeover(names.names, () => t);
  await tk.usePhysics({ ...fake, raycastWorld: () => ({ x: 27, y: 0, z: 0, nx: 0, ny: 1, nz: 0 }) } as unknown as Physics);
  tk.useWorld("map", { Qcw4fab() {} });
  tk.setWeapons({ data: [{ type: "node--weapon", attributes: { drupal_internal__nid: 9, field_weapon_data: '{"pseudoProjectileSpeed":"27.0","dieSound":"sizzle1"}' } }] });
  tk.onEvioSent(encode([99, 0, 100, 0, 41, []]).slice().buffer);
  const me = { ...player(0), health: 1, equippedWeaponId: 9, weapons: {} }, other = { ...me, id: "b" };
  assert.equal(tk.start({ tick: 100, tickVer: 0, fullGameState: { players: { a: me, b: other } } }, "a"), true);
  tk.frame(walk);
  const shot = (index: number) => ({ owner: "b", origin: [0, 0, 0] as [number, number, number], direction: [1, 0, 0] as [number, number, number], index });
  tk.stateSounds({ players: { a: me, b: other }, tick: 101 }, [shot(0), shot(3)], "a");
  t += 5;
  const heard = tk.frame(walk)!.sounds.filter((s) => s.name === "sizzle1");
  assert.equal(heard.length, 1);
  assert.equal(heard[0].delayMs, 50); // 27 m at 27 m a tick
  assert.ok(heard[0].volume > 0.1 && heard[0].volume < 0.2);
});

test("while the page is busy the ticks go on with what was held, without a new fire pulse", async () => {
  const { tk, at } = await started(), fire = { ...walk, held: [0, 5] };
  at(0); tk.frame(walk);
  at(70); tk.frame({ ...fire, look: [0, 0] }, [], true);
  at(140);
  const filled = tk.frame({ ...fire, look: [0, 0] }, [], true)!.packets.flatMap((p) => (decode(p) as any[])[5].map((f: any[]) => f[1][0]));
  assert.ok(filled.length > 0 && filled.every((held: number[]) => held.includes(0) && !held.includes(18)));
  at(200); tk.frame(fire); at(260); // the page is back: its fire counts
  assert.ok(tk.frame(fire)!.packets.some((p) => (decode(p) as any[])[5].some((f: any[]) => f[1][0].includes(18) || f[1][1].includes(18))));
});

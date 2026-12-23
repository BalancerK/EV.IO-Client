import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import schema171 from "../schema/1-7-1.json" with { type: "json" };
import { StateDecoder, type Schema, type SchemaEntry } from "../src/decode.ts";

const decoder = new StateDecoder(schema171 as Schema);
const all = (es: SchemaEntry[]): SchemaEntry[] => es.flatMap((e) => [e, ...(e.entries ? all(e.entries) : [])]);
const byOp = new Map(all(schema171.schema as SchemaEntry[]).filter((e) => e.op !== undefined).map((e) => [e.op!, e]));

test("schema 1-7-1: 341 opcodes, the kinds of the reverse-engineering table", () => {
  const kinds: Record<string, number> = {};
  for (const e of byOp.values()) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
  assert.equal(byOp.size, 341);
  assert.deepEqual(kinds, { "absent++": 13, set: 294, "absent--": 6, map: 12, vec3: 16 });
  assert.deepEqual([55, 67, 74, 81, 88].map((op) => byOp.get(op)!.ageOut), [5, 5, 5, 5, 5]);
});

test("set, absent++ / absent--, and defaults", () => {
  const first = decoder.decode(null, [1, 100, 4, 100, 7, 2400, 15, "maps/x.evmap", 17, "deathmatch"]);
  assert.equal(first.consumed, 10);
  const g = first.state.fullGameState;
  assert.equal(first.state.tick, 100);
  assert.deepEqual([g.tick, g.ticksLeftInRound, g.roomParams.mapUrl, g.roomParams.gameModeId], [100, 2400, "maps/x.evmap", "deathmatch"]);
  const next = decoder.decode(first.state, []); // empty tick: counters run on their own, the rest holds
  assert.deepEqual([next.state.tick, next.state.fullGameState.tick, next.state.fullGameState.ticksLeftInRound], [101, 101, 2399]);
  assert.equal(next.state.fullGameState.roomParams.mapUrl, "maps/x.evmap");
  assert.equal(first.state.fullGameState.tick, 100, "the previous state is not changed");
});

test("maps of plain values: dmagedByPerc and items hold numbers (official servers)", () => {
  const s = decoder.decode(null, [244, 7, 184, 3, 183, 0.25, 184, 9, 183, 1, 154, 2, 153, 4]).state;
  const p = s.fullGameState.players[7];
  assert.deepEqual(p.dmagedByPerc, { 3: 0.25, 9: 1 });
  const s2 = decoder.decode(s, [244, 7, 184, -1, 3]).state;
  assert.deepEqual(s2.fullGameState.players[7].dmagedByPerc, { 9: 1 });
});

test("players: entry fields, vector modes, nested weapon map, delete", () => {
  const p1 = decoder.decode(null, [244, 7, 90, 7, 135, 4, 132, 30, 133, 12, 135, 262, 134, 1, 136, 0, 1, 2, 3, 244, 9, 90, 9]).state;
  const a = p1.fullGameState.players[7];
  assert.equal(a.id, 7);
  assert.deepEqual(a.position, { x: 1, y: 2, z: 3 });
  assert.deepEqual(a.weapons, { 4: { ammo: 30, clip: 12 }, 262: { tier: 1 } });
  assert.deepEqual(a.abilityBuild, []); // created by default, as ev.io does
  assert.equal(p1.fullGameState.players[9].id, 9);
  // mode 5 = only y; then the second player is deleted
  const p2 = decoder.decode(p1, [244, 7, 136, 5, 8, 244, -1, 9]).state;
  assert.deepEqual(p2.fullGameState.players[7].position, { x: 1, y: 8, z: 3 });
  assert.equal(9 in p2.fullGameState.players, false);
});

test("event maps age out after 5 packets, counting the packet that brought them", () => {
  let s = decoder.decode(null, [67, "b1", 57, "b1", 58, 0, 59, 3]).state; // 58 = eventAge
  // Without 58 the age is undefined + 1 = NaN and the entry never ages out, in ev.io's client as here.
  assert.ok(Number.isNaN(decoder.decode(null, [67, "b2", 57, "b2"]).state.fullGameState.events.damageEvents.b2.eventAge));
  assert.equal(s.fullGameState.events.damageEvents.b1.eventAge, 1);
  for (let k = 2; k <= 4; k++) { s = decoder.decode(s, []).state; assert.equal(s.fullGameState.events.damageEvents.b1.eventAge, k); }
  s = decoder.decode(s, []).state;
  assert.equal("b1" in s.fullGameState.events.damageEvents, false);
});

test("an out-of-order opcode is read at its own place; everything it passed is lost", () => {
  // PROTOCOL.md: "42 placed between 7 and 8 → skipped 8, 15, 17, 18, 19 → no map URL"
  const body = [7, 2400, 42, 1, 8, 3, 15, "maps/x.evmap"];
  const r = decoder.decode(null, body);
  assert.equal(r.consumed, 4); // 7 and 42 read; 8 and 15 were passed by the scan
  assert.equal(r.state.fullGameState.roundCounter, 0); // ev.io's starting values, not the packet's
  assert.equal(r.state.fullGameState.roomParams.mapUrl, "");
});

test("what the server leaves out has ev.io's starting value", () => {
  const g = decoder.decode(null, [7, 999998, 280, 4]).state.fullGameState;
  assert.equal(g.gameStartedAt, 999999); // a battle royale not started: its ship burns only after the start
  assert.equal(g.zoneStartRadius, 70);
});

// Cross-check with the UI Enhancer's server: what it writes, a decoder taken from ev.io's client
// must read to the end. Skipped when that repository is not next to this one.
const builderPath = path.resolve(import.meta.dirname, "../../../../research-notes/EV.IO UI Enhancer/sim/state_builder.js");
test("the UI Enhancer server's first-spawn packet decodes to the end", { skip: !fs.existsSync(builderPath) && "UI Enhancer not found" }, async () => {
  const { buildFirstSpawnBody, buildStatePacket } = await import(pathToFileURL(builderPath).href);
  const body = buildFirstSpawnBody({ playerId: 5, displayName: "tester", tick: 40, spawn: { x: 10, y: 2, z: -4, yaw: 1 } });
  const r = decoder.decode(null, body);
  assert.equal(r.consumed, body.length, `scan stopped at body[${r.consumed}] = ${JSON.stringify(body[r.consumed])}`);
  const me = r.state.fullGameState.players[5];
  assert.ok(me, "player 5 decoded");
  assert.equal(me.position.x, 10);
  assert.equal(me.position.z, -4);
  const packet = buildStatePacket({ playerId: 5, tick: 40 });
  assert.equal(packet.length, 3);
  assert.equal(decoder.decode(null, packet[2]).consumed, packet[2].length);
});

// The committed schema must be what the extractor derives from the pinned 1-7-1 bundle (kept in the
// renderer tests; not part of this repository). Skipped when that file is not there.
const pinnedBundle = path.resolve(import.meta.dirname, "../../../../renderer-tests/snapshot/bundle.js");
test("schema/1-7-1.json is what tools/extract-decoder.ts derives from the 1-7-1 bundle", { skip: !fs.existsSync(pinnedBundle) && "pinned bundle not found" }, async () => {
  const { execFileSync } = await import("node:child_process");
  const os = await import("node:os");
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "evio-schema-")), "schema.json");
  execFileSync(process.execPath, [path.resolve(import.meta.dirname, "../../../tools/extract-decoder.ts"), pinnedBundle, out + ".raw", out]);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), schema171);
});

// A real match recorded by tools/record-match.ts (UI Enhancer custom lobby, ev.io's own client).
// When it was recorded, ev.io's decoder produced exactly the states this decoder does for every
// packet (work/compare-report.json). Here: the whole chain decodes to the end, deterministically.
test("recorded custom-lobby match: every packet decodes to the end", async () => {
  const zlib = await import("node:zlib");
  const fx = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.resolve(import.meta.dirname, "fixtures/custom-lobby-1-7-1.json.gz"))).toString("utf8"));
  const d = new StateDecoder(schema171 as Schema);
  let s = fx.initial, players = 0;
  for (const [n, body] of fx.bodies.entries()) {
    const r = d.decode(s, body);
    assert.equal(r.consumed, body.length, `packet ${n}: scan stopped at ${r.consumed} of ${body.length}`);
    s = r.state; players = Math.max(players, Object.keys(s.fullGameState.players ?? {}).length);
  }
  assert.ok(fx.bodies.length > 500 && players >= 5, `${fx.bodies.length} packets, ${players} players`);
  assert.ok(d.seenOps.size >= 60, `opcodes exercised: ${d.seenOps.size}`);
});

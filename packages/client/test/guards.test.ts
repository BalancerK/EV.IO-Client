import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { encode } from "@msgpack/msgpack";
import schema171 from "../../protocol/schema/1-7-1.json" with { type: "json" };
import { StateDecoder, type Schema, type StateView } from "../../protocol/src/decode.ts";
import { buildProblem, evioBuild, readStatePacket, SUPPORTED_BUILD } from "../src/guards.ts";

test("the build from ev.io's game file's address; only 1-7-1 is taken over", () => {
  assert.equal(evioBuild(["https://ev.io/x.js", "https://ev.io/dist/1-7-1/public/bundle.js?v=3"]), "1-7-1");
  assert.equal(evioBuild(["blob:https://ev.io/abc"]), null);
  assert.equal(buildProblem(SUPPORTED_BUILD), null);
  assert.match(buildProblem("1-7-2")!, /ev.io build 1-7-2/);
  assert.match(buildProblem(null)!, /unknown/);
});

const fixture = () => JSON.parse(zlib.gunzipSync(fs.readFileSync(path.resolve(import.meta.dirname, "../../protocol/test/fixtures/custom-lobby-1-7-1.json.gz"))).toString("utf8")) as { initial: StateView; bodies: unknown[][] };
const bytes = (p: unknown) => new Uint8Array(encode(p));

test("a recorded custom match passes the guard: no fault in any packet", () => {
  const fx = fixture(), d = new StateDecoder(schema171 as Schema);
  let s: StateView = fx.initial, n = 0;
  for (const body of fx.bodies) {
    const r = readStatePacket(d, s, bytes([0, n++, body]));
    assert.ok(r.ok, !r.ok ? `packet ${n}: ${r.reason}` : "");
    s = r.result!.state;
  }
});

test("every injected fault is caught, at any point of the recorded match", () => {
  const fx = fixture(), d = new StateDecoder(schema171 as Schema);
  const faults: [string, (body: unknown[]) => Uint8Array, RegExp][] = [
    ["cut short", (b) => bytes([0, 1, b]).slice(0, 5), /cannot read/],
    ["not msgpack", () => new Uint8Array([0xc1, 0xc1, 0xc1]), /cannot read/],
    ["another shape", (b) => bytes([0, b]), /shape/],
    ["a text body", () => bytes([0, 1, "x"]), /shape/],
    ["an unknown opcode first", (b) => bytes([0, 1, [9999, 1, ...b]]), /do not know \(opcode 9999 at 0/],
    ["an unknown opcode last", (b) => bytes([0, 1, [...b, 9999, 1]]), /do not know \(opcode 9999/],
    ["a value where an opcode goes", (b) => bytes([0, 1, ["x", ...b]]), /do not know/],
  ];
  let s: StateView = fx.initial, caught = 0, tried = 0;
  for (const [i, body] of fx.bodies.entries()) {
    if (i % 50 === 7) for (const [name, make, why] of faults) {
      tried++;
      const r = readStatePacket(d, s, make(body));
      assert.ok(!r.ok, `packet ${i}, ${name}: not caught`);
      assert.match(r.reason, why, `packet ${i}, ${name}`);
      caught++;
    }
    s = readStatePacket(d, s, bytes([0, i, body])).result!.state;
  }
  assert.ok(tried > 50 && caught === tried, `${caught}/${tried}`);
});

test("a connection's first packet without its tick counts from ev.io's empty view (0); a lost tick is a fault", () => {
  const decoder = new StateDecoder(schema171 as Schema);
  // official servers leave the tick out of a new room's first packet: ev.io counts it from 0
  const first = readStatePacket(decoder, null, encode([0, 0, [7, 4800]]));
  assert.equal(first.ok, true);
  assert.equal(first.result!.state.tick, 1);
  assert.equal(first.result!.state.fullGameState.tick, 1);
  assert.equal(first.result!.state.fullGameState.ticksLeftInRound, 4800);
  // a state that lost its tick (decoded onto a view that had none) is refused
  const lost = readStatePacket(decoder, { fullGameState: {} }, encode([0, 0, []]));
  assert.equal(lost.ok, false);
  assert.match((lost as { reason: string }).reason, /without a tick/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { decode, encode } from "@msgpack/msgpack";
import { TickShift } from "../src/tick-shift.ts";
import { installSocketTap } from "../src/socket-tap.ts";

const buf = (v: unknown) => { const b = encode(v); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer; };
const input = (tick: number) => [70000, 1, 70001, 2, tick, [[0.5, [[0], [], [], [0.1, -0.2], [], { 4: 7 }]]]];
const read = (d: ArrayBuffer) => decode(new Uint8Array(d)) as any[];

test("after a give-back ev.io's ticks go on from ours, and its echoes come back in its own numbers", () => {
  const s = new TickShift(), plain = buf(input(200));
  assert.equal(s.outgoing(plain, false), plain, "untouched before any takeover");
  s.sentOurs(buf(input(1678)));
  s.giveBack();
  for (const [mine, sent] of [[215, 1679], [216, 1680], [70000, 71464]]) assert.deepEqual(read(s.outgoing(buf(input(mine)), false)), input(sent));
  assert.deepEqual(read(s.incoming(buf([0, 1680, [1, "x"]]))), [0, 216, [1, "x"]]);
  assert.equal(read(s.incoming(buf([0, -1, []])))[1], -1, "no echo stays none");
  assert.equal(read(s.incoming(buf([-3, 5, []])))[1], -1, "an echo from before its count");
});

test("ev.io starting its count again: while we play ours goes on; otherwise the server forgets too", () => {
  const s = new TickShift();
  s.sentOurs(buf(input(900)));
  s.evioRestarted(true);
  s.outgoing(buf(input(3)), true);
  s.giveBack();
  assert.equal(read(s.outgoing(buf(input(9)), false))[4], 901);
  s.evioRestarted(false);
  assert.equal(read(s.outgoing(buf(input(1)), false))[4], 1);
});

test("ev.io started over while we play: no echo of our ticks until it has the game back", () => {
  const s = new TickShift(), echo = (n: number) => read(s.incoming(buf([0, n, []])))[1];
  s.sentOurs(buf(input(900)));
  assert.equal(echo(900), 900);
  s.evioRestarted(true);
  assert.equal(echo(900), -1);
  assert.equal(echo(-1), -1);
  s.giveBack();
  assert.equal(echo(900), -1);
  assert.equal(read(s.outgoing(buf(input(12)), false))[4], 901);
  assert.equal(echo(901), 12);
});

test("the socket tap: ev.io's handler and packets around a takeover (the in-page socket's own dispatch)", () => {
  class Sock {
    readyState = 1; sent: any[] = []; onmessage: any = null; l: Record<string, any[]> = {};
    addEventListener(t: string, f: any) { (this.l[t] ??= []).push(f); }
    send(d: any) { this.sent.push(d); }
    get(data: any) { this.onmessage?.({ data }); for (const f of this.l.message ?? []) f({ data }); }
  }
  const g = globalThis as any, before = [g.window, g.WebSocket];
  g.window = { WebSocket: Sock };
  try {
    const events: any[] = [], gate = installSocketTap((e) => events.push(e));
    const sock = new g.window.WebSocket("wss://evio-x.rivet.game/"), heard: any[] = [];
    sock.onmessage = (ev: any) => heard.push(ev.data);
    gate.on = true;
    sock.send(buf(input(10)));
    assert.equal(sock.sent.length, 0, "held back while we play");
    gate.sendOwn(encode(input(50)));
    gate.on = false;
    sock.send(buf(input(11)));
    assert.equal(read(sock.sent[1])[4], 51);
    sock.get(buf([0, 51, []])); sock.get("ID1");
    assert.equal(read(heard[0])[1], 11);
    assert.equal(heard[1], "ID1");
    const inbound = events.filter((e) => e.kind === "binary");
    assert.equal(read(inbound[0].data)[1], 51, "our own copy keeps the server's numbers");
    assert.equal(read(events.filter((e) => e.kind === "sent").at(-1).data)[4], 51, "our next takeover starts from there");
  } finally { [g.window, g.WebSocket] = before; }
});

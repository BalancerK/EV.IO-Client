// The game connection in our worker and its stand-in on the page, joined by queues as the browser joins them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encode as pack } from "@msgpack/msgpack";
import type { TapEvent } from "../src/socket-tap.ts";
import { pageSockets } from "../src/page-socket.ts";
import { WorkerSockets, type SocketAsk, type SocketTell } from "../src/worker-socket.ts";

class Fake {
  static made: Fake[] = [];
  readyState = 0; binaryType = "blob"; protocol = "p"; extensions = ""; sent: unknown[] = []; url: string;
  onopen?: () => void; onmessage?: (e: { data: unknown }) => void; onclose?: (e: unknown) => void; onerror?: () => void;
  constructor(url: string) { if (url.includes("bad")) throw new Error("bad url"); this.url = url; Fake.made.push(this); }
  send(d: unknown) { this.sent.push(d); }
  close(code = 1000, reason = "") { this.readyState = 3; this.onclose?.({ code, reason, wasClean: true }); }
  up() { this.readyState = 1; this.onopen?.(); }
}
const URL1 = "wss://evio-abc.rivet.game/";
const input = (tick: number) => { const b = pack([0, 0, 5, 0, tick, []]); return b.slice().buffer as ArrayBuffer; };
const state = (echo: number) => { const b = pack([0, echo, []]); return b.slice().buffer as ArrayBuffer; };

/** toWorker and toPage hold messages until run: they are on their way */
function world() {
  Fake.made = [];
  const taps: TapEvent[] = [], toWorker: SocketAsk[] = [], toPage: SocketTell[] = [];
  const worker = new WorkerSockets((e) => taps.push(e), (m) => toPage.push(structuredClone(m)), Fake as unknown as typeof WebSocket);
  const page = pageSockets((m) => toWorker.push(structuredClone(m)), WebSocket);
  const down = () => { for (const m of toPage.splice(0)) page.hear(m); }, up = () => { for (const m of toWorker.splice(0)) worker.ask(m); };
  return { taps, worker, page, up, down, both: () => { for (let i = 0; i < 4; i++) { up(); down(); } } };
}
const tickOf = (d: unknown) => new Uint8Array(d as ArrayBuffer);

test("the stand-in goes through the browser socket's states, events and errors", () => {
  const w = world(), s = w.page.create(URL1), seen: string[] = [];
  assert.ok(s instanceof WebSocket);
  assert.equal(s.readyState, 0); assert.equal(s.OPEN, 1);
  s.binaryType = "arraybuffer";
  s.onopen = () => seen.push("open"); s.onmessage = (e) => seen.push(typeof e.data === "string" ? e.data : "binary " + e.data.byteLength); s.onclose = (e) => seen.push("close " + e.code + e.wasClean);
  s.addEventListener("message", () => seen.push("listener"));
  assert.throws(() => s.send("x"), { name: "InvalidStateError" });
  w.both(); Fake.made[0].up(); w.both();
  assert.equal(s.readyState, 1); assert.equal(s.protocol, "p"); assert.equal(Fake.made[0].binaryType, "arraybuffer");
  Fake.made[0].onmessage!({ data: "IDme" }); Fake.made[0].onmessage!({ data: state(-1) });
  w.both();
  s.send("`2`{}"); w.both();
  assert.deepEqual(Fake.made[0].sent, ["`2`{}"]);
  s.close(); assert.equal(s.readyState, 2); w.both();
  assert.equal(s.readyState, 3);
  assert.deepEqual(seen, ["open", "IDme", "listener", "binary " + state(-1).byteLength, "listener", "close 1000true"]);
  assert.deepEqual(w.taps.map((t) => t.kind), ["open", "text", "binary", "close"]);
  assert.equal((w.taps[0] as { official: boolean }).official, true);
});

test("an address that cannot be opened, and a worker that is gone, end as a lost connection", () => {
  const w = world(), s = w.page.create("wss://evio-bad/"), t = w.page.create(URL1), seen: string[] = [];
  s.onerror = () => seen.push("error"); s.onclose = (e) => seen.push("close " + e.code); t.onclose = (e) => seen.push("t " + e.code);
  w.both();
  assert.deepEqual(seen, ["error", "close 1006"]);
  w.page.lost();
  assert.deepEqual(seen, ["error", "close 1006", "t 1006"]);
  assert.equal(t.readyState, 3);
});

test("while we play ev.io's input is read, not sent, even what left the page before it knew; ours is sent", () => {
  const w = world(), s = w.page.create(URL1);
  w.both(); Fake.made[0].up(); w.both();
  s.send(input(7)); w.both();
  assert.equal(Fake.made[0].sent.length, 1);
  assert.equal(w.worker.sendOwn(new Uint8Array(input(8))), false, "not playing");
  w.worker.setPlaying(true);
  s.send(input(8)); w.up(); // the page does not know yet
  w.down(); s.send(input(9)); s.send(";chat"); s.send("#SHOT#1"); w.both();
  assert.deepEqual(w.taps.filter((t) => t.kind === "sent").map((t) => (t as { held: boolean }).held), [false, true, true]);
  assert.deepEqual(Fake.made[0].sent.slice(1), [";chat"]);
  assert.equal(w.worker.sendOwn(new Uint8Array(input(10))), true);
  assert.equal(Fake.made[0].sent.length, 3);
});

test("given back, ev.io's ticks go on from our last one and the echoes come in its own numbers", () => {
  const w = world(), s = w.page.create(URL1), echoes: Uint8Array[] = [];
  s.binaryType = "arraybuffer"; s.onmessage = (e) => echoes.push(new Uint8Array(e.data));
  w.both(); Fake.made[0].up(); w.worker.setPlaying(true); w.both();
  w.worker.sendOwn(new Uint8Array(input(500))); w.worker.sendOwn(new Uint8Array(input(501)));
  w.worker.setPlaying(false); w.both();
  s.send(input(40)); w.both();
  assert.deepEqual([...tickOf(Fake.made[0].sent.at(-1)).slice(5, 10)], [0xd2, 0, 0, 1, 502 - 256]);
  Fake.made[0].onmessage!({ data: state(502) }); w.both();
  assert.deepEqual([...echoes.at(-1)!.slice(2, 7)], [0xd2, 0, 0, 0, 40]);
});

test("ev.io starts its count again while we play: a packet already on its way brings no echo of ours either", () => {
  const w = world(), s = w.page.create(URL1), echoes: Uint8Array[] = [];
  s.binaryType = "arraybuffer"; s.onmessage = (e) => echoes.push(new Uint8Array(e.data));
  w.both(); Fake.made[0].up(); w.worker.setPlaying(true); w.both();
  Fake.made[0].onmessage!({ data: state(90) }); // left the worker
  s.send("!3");
  w.both();
  assert.deepEqual([...echoes[0].slice(2, 7)], [0xd2, 255, 255, 255, 255]);
  assert.ok(w.taps.some((t) => t.kind === "restart"));
});

test("a newer socket is the game's; the old one's packets and close are not ours any more", () => {
  const w = world(), a = w.page.create(URL1); let closed = 0;
  a.onclose = () => closed++;
  w.both(); Fake.made[0].up(); w.page.create(URL1); w.both(); Fake.made[1].up();
  Fake.made[0].onmessage!({ data: "old" }); Fake.made[0].close(); Fake.made[1].onmessage!({ data: "new" }); w.both();
  assert.equal(closed, 1);
  assert.deepEqual(w.taps.map((t) => t.kind === "text" ? t.data : t.kind), ["open", "open", "new"]);
  assert.equal(w.worker.here, true);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { HUD_PARTS } from "../src/state.ts";

// The HUD worker, run here on canvases that only count: what is painted again for which change.
const painted: Record<string, number> = {}, placed: Record<string, unknown> = {}, toRender: any[] = [];
let frame: (() => void) | null = null;
const g = globalThis as any;
g.self = g;
g.requestAnimationFrame = (f: () => void) => { frame = f; return 1; };
g.postMessage = (m: any) => { if (m.type === "place") Object.assign(placed, m.parts); };
g.fetch = async () => { throw new Error("no network"); };
await import("../src/worker.ts");
const context = (name: string) => new Proxy({}, { get: (_, k) => (k === "clearRect" ? () => { painted[name] = (painted[name] ?? 0) + 1; } : k === "measureText" ? () => ({ width: 40 }) : k === "createLinearGradient" ? () => ({ addColorStop() {} }) : () => {}), set: () => true });
const canvases = Object.fromEntries(HUD_PARTS.map((n) => [n, { width: 0, height: 0, getContext: () => context(n) }]));
const port: any = {}, render: any = { postMessage: (m: any) => toRender.push(m) };
const step = () => { const f = frame; frame = null; f?.(); };
const after = (f: () => void) => { for (const k in painted) delete painted[k]; f(); step(); return Object.keys(painted).sort(); };
const base = { panels: true, health: 1, armor: 0, stamina: 1, cards: [{ id: 0, fill: 1, count: 1 }], weapons: [{ id: 4, ammo: "50 / 200", active: true }, { id: 8, ammo: "", active: false }], timer: "3:00", timerIcon: true, timerLines: [], reload: null, flash: null };
const send = (s: object) => port.onmessage({ data: { type: "state", s: { ...base, ...s } } });

test("the HUD's parts: only what changed is painted, and the reload goes to the render worker", () => {
  g.onmessage({ data: { type: "init", canvases, w: 1920, h: 1080, dpr: 1.25, port, render } });
  g.onmessage({ data: { type: "show", on: true } });
  assert.deepEqual(after(() => send({})), ["abilities", "ammo", "bars", "top", "weapons"]);
  assert.deepEqual(after(() => send({})), []);
  assert.deepEqual(after(() => send({ health: 0.5 })), ["bars"]);
  assert.deepEqual(after(() => send({ health: 0.5, weapons: [{ id: 4, ammo: "49 / 200", active: true }, base.weapons[1]] })), ["ammo"]);
  assert.deepEqual(after(() => send({ timer: "2:59" })), ["ammo", "bars", "top"]);
  assert.deepEqual(after(() => send({ timer: "2:59", reload: { left: 20, total: 40, tickMs: 50 } })), []);
  const ring = toRender.at(-1).ring;
  assert.equal(ring.end - ring.start, 2000);
  after(() => send({ timer: "2:59" })); assert.equal(toRender.at(-1).ring, null);
  // a flash covers the screen until it has faded
  after(() => send({ timer: "2:59", flash: { strength: 3, since: 0, timeScale: 1, tickMs: 50 } }));
  assert.deepEqual((placed.flash as number[]).map(Math.round), [0, 0, 1920, 1080]);
  after(() => send({ timer: "2:59" })); assert.equal(placed.flash, null);
  // on whole screen pixels
  const [x, , w] = placed.bars as number[]; assert.ok(Number.isInteger(x * 1.25) && Number.isInteger(w * 1.25));
  after(() => g.onmessage({ data: { type: "show", on: false } }));
  assert.ok(Object.values(placed).every((v) => v === null));
});

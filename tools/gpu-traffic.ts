// What a frame costs the graphics card and the memory it shares with the processor on an integrated card: every render
// pass (size, format, samples, what is loaded and stored, its time), every upload in bytes, and what is held in memory.
// The recorded match, first person; WebGPU's own calls are wrapped inside our render worker (this tool only).
//   TRAFFIC_SPLIT=1: instead, the graphics time with one part of the drawing off at a time, taken in turns, frames not held to the display
//   EVIO_GPU=low: the integrated card. TRAFFIC_SCALE=0.5  TRAFFIC_Q="&noaa&noshadows"  TRAFFIC_VIEWS=3
import { spawn } from "node:child_process";
import path from "node:path";
import { chromium } from "playwright";
import { HOOK, printTraffic } from "./gpu-hook.ts";
import { root } from "./harness.ts";

const low = process.env.EVIO_GPU === "low", scale = Number(process.env.TRAFFIC_SCALE ?? 1), q = process.env.TRAFFIC_Q ?? "", VIEWS = Number(process.env.TRAFFIC_VIEWS ?? 3);
const split = process.env.TRAFFIC_SPLIT === "1", unsynced = split || process.env.TRAFFIC_UNSYNCED === "1";
// TRAFFIC_PATCH="from=>to;;from=>to": texts of the render worker replaced, to try a variant
const patched = (t: string) => { for (const x of (process.env.TRAFFIC_PATCH ?? "").split(";;").filter(Boolean)) { const [from, to] = x.split("=>"); if (!t.includes(from)) throw new Error("TRAFFIC_PATCH: not found: " + from); t = t.replaceAll(from, to); } return t; };
const port = String(5180 + (process.pid % 200));
const server = spawn(process.execPath, [path.join(root, "tools/viewer.ts")], { cwd: root, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, VIEWER_PORT: port } });
await new Promise<void>((ok, fail) => { server.stdout!.on("data", (d) => { if (String(d).includes("viewer:")) ok(); }); server.on("exit", (c) => fail(new Error("viewer exited " + c))); });
const b = await chromium.launch({ channel: "msedge", headless: true, args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist", "--enable-webgpu-developer-features", ...(unsynced ? ["--disable-gpu-vsync", "--disable-frame-rate-limit"] : []), ...(low ? ["--force_low_power_gpu"] : ["--force_high_performance_gpu"])]  });
try {
  const ctx = await b.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: scale }), p = await ctx.newPage();
  await ctx.route(/render-worker/, async (r) => { const a = await r.fetch(); await r.fulfill({ response: a, body: HOOK + patched(await a.text()) }); });
  await p.goto(`http://127.0.0.1:${port}/?perf${q}`);
  await p.waitForFunction(() => (globalThis as any).__viewerStats?.status === "map ready", null, { timeout: 60000 });
  await p.addStyleTag({ content: "#stats{display:none}" });
  await p.evaluate(() => (globalThis as any).__viewer.camera({ mode: "first" }));
  await p.waitForTimeout(3000);
  const start = () => p.evaluate(() => new BroadcastChannel("traffic").postMessage("start"));
  const stop = (): Promise<any> => p.evaluate(() => new Promise((ok) => { const c = new BroadcastChannel("traffic-out"); c.onmessage = (e) => { c.close(); ok(e.data); }; new BroadcastChannel("traffic").postMessage("stop"); }));
  if (split) {
    const perf = (m: object) => p.evaluate((m) => (globalThis as any).__viewer.perf(m), m), size = (f: number) => p.setViewportSize({ width: 1920 * f, height: 1080 * f });
    const parts: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ["everything", async () => {}, async () => {}],
      ["no anti-aliasing", () => perf({ antialias: false }), () => perf({ antialias: true })],
      ["no map", () => perf({ map: false }), () => perf({ map: true })],
      ["no players", () => p.evaluate(() => (globalThis as any).__viewer.camera({ players: false })), () => p.evaluate(() => (globalThis as any).__viewer.camera({ players: true }))],
      ["no effects", () => perf({ effects: false }), () => perf({ effects: true })],
      ["no pickups", () => perf({ pickups: false }), () => perf({ pickups: true })],
      ["half size", () => size(0.5), () => size(1)],
      ["quarter size", () => size(0.25), () => size(1)],
    ];
    const got = new Map<string, number[]>();
    for (let round = 0; round < 3; round++) for (const [name, off, on] of parts) {
      await off(); await p.waitForTimeout(350); await start(); await p.waitForTimeout(900);
      const r = await stop(); await on(); await p.waitForTimeout(100);
      let ms = 0; for (const [, v] of r.passes) if (v.timed) ms += v.ms / v.timed * v.n / r.frames;
      got.set(name, [...(got.get(name) ?? []), ms]);
    }
    console.log(`== ${low ? "integrated" : "strong"} card, x ${scale} ${q}: graphics ms a frame, three rounds`);
    for (const [k, v] of got) console.log(`  ${k.padEnd(18)} ${(v.reduce((a, c) => a + c, 0) / v.length).toFixed(3)}   ${v.map((x) => x.toFixed(2)).join(" ")}`);
  } else {
  await start(); const said: any[] = [];
  for (let i = 0; i < VIEWS; i++) { for (let k = 0; k < 3; k++) { await p.waitForTimeout(1000); said.push(await p.evaluate(() => (globalThis as any).__viewerStats)); } await p.evaluate(() => (globalThis as any).__viewer.camera({ next: 1 })); }
  const mean = (k: string) => (said.reduce((a, x) => a + (x[k] ?? 0), 0) / said.length).toFixed(2);
  console.log(`worker: ${mean("fps")} fps, ${mean("frameMs")} ms of processor a frame`);
  const r = await stop();
  printTraffic(`${low ? "integrated" : "strong"} card, 1920x1080 x ${scale} ${q}`, r);
  }
} finally { await b.close(); server.kill(); }
process.exit(0);

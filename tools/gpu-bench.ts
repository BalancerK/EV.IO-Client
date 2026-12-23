// GPU time per frame under another project's bench conditions (its docs/RENDER_SCALE.md, tools/perf/map-bench.ts):
// headless Edge, 1920x1080, no frame cap, timestamp queries. The recorded match (Winter-Evasion, 9 players), seen by 7 of its players.
//   EVIO_GPU=low: the integrated card (else the strong one)      node tools/gpu-bench.ts   -> work/gpu-<vendor>.json
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { root } from "./harness.ts";

const CASES = [
  { name: "100 %, MSAA, shadows", scale: 1, q: "" },
  { name: "100 %, no MSAA, shadows", scale: 1, q: "&noaa" },
  { name: "50 %, MSAA, shadows", scale: 0.5, q: "" },
  { name: "50 %, no MSAA, shadows", scale: 0.5, q: "&noaa" },
  { name: "30 %, no MSAA, no shadows", scale: 0.3, q: "&noaa&noshadows" },
];
const low = process.env.EVIO_GPU === "low", VIEWS = 7;
const server = spawn(process.execPath, [path.join(root, "tools/viewer.ts")], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
await new Promise<void>((ok, fail) => { server.stdout!.on("data", (d) => { if (String(d).includes("viewer:")) ok(); }); server.on("exit", (c) => fail(new Error("viewer exited " + c))); });
const avg = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
const browser = await chromium.launch({ channel: "msedge", headless: true, args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist", "--disable-gpu-vsync", "--disable-frame-rate-limit", "--enable-webgpu-developer-features", ...(low ? ["--force_low_power_gpu"] : [])] });
const rows: unknown[] = []; let gpu = "";
try {
  for (const c of CASES) {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: c.scale });
    await page.goto("http://127.0.0.1:5178/?perf" + c.q);
    gpu = await page.evaluate(async () => { const i = (await (navigator as any).gpu.requestAdapter())?.info; return `${i?.vendor} ${i?.architecture} ${i?.description ?? ""}`.trim(); });
    await page.waitForFunction(() => (globalThis as any).__viewerStats?.status === "map ready", null, { timeout: 60000 });
    await page.addStyleTag({ content: "#stats{display:none}" });
    await page.evaluate(() => (globalThis as any).__viewer.camera({ mode: "first" }));
    await page.waitForTimeout(4000);
    const views: number[][] = []; let s: any;
    for (let v = 0; v < VIEWS; v++) {
      await page.waitForTimeout(1200);
      const r: number[][] = [];
      for (let k = 0; k < 3; k++) { await page.waitForTimeout(500); s = await page.evaluate(() => (globalThis as any).__viewerStats); r.push([s.gpuMs, s.fps, s.frameMs, s.drawCalls, s.triangles / 1000]); }
      views.push(r[0]!.map((_, i) => avg(r.map((x) => x[i]!))));
      await page.evaluate(() => (globalThis as any).__viewer.camera({ next: 1 }));
    }
    const col = (i: number) => views.map((v) => v[i]!);
    const row = { case: c.name, canvas: s.resolution?.slice(1).join("x"), players: s.players, gpuMs: +avg(col(0)).toFixed(2), gpuWorst: +Math.max(...col(0)).toFixed(2), fps: Math.round(avg(col(1))), fpsWorst: Math.round(Math.min(...col(1))), cpuMs: +avg(col(2)).toFixed(2), draws: Math.round(avg(col(3))), kTris: Math.round(avg(col(4))), backend: s.backend };
    rows.push(row); console.log(gpu, JSON.stringify(row));
    await page.close();
  }
} finally { await browser.close(); server.kill(); }
fs.writeFileSync(path.join(root, `work/gpu-${low ? "low" : "high"}.json`), JSON.stringify({ gpu, rows }, null, 1));

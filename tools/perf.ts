// Performance pass: what each part of our drawing costs, on the recorded match (9 players, Winter-Evasion).
// Starts the viewer, opens it at 1920x1080 with GPU timing, and for each CPU throttle (1x, 4x: Chrome's
// CPU throttling, as a low-end machine) and each camera (a fixed overview from the spawn, and following a
// player) measures every configuration: everything on, then one part off at a time. Configurations run
// forwards then backwards (A B C .. C B A), since single runs swing more than the changes measured;
// each result is the median of its one-second readings.
// Reported per frame: frameMs (render worker CPU, the whole frame), renderMs (the render call alone),
// gpuMs (GPU time, WebGPU timestamp queries), draw calls. FPS is capped by the display, so not reported.
//   EVIO_BROWSER=<chromium> node tools/perf.ts            -> work/perf.json
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { root } from "./harness.ts";

const SECONDS = Number(process.env.PERF_SECONDS ?? 4);
const THROTTLES = (process.env.PERF_THROTTLES ?? "1,4").split(",").map(Number);
const CONFIGS: { name: string; camera?: object; perf?: object }[] = [
  { name: "all" },
  { name: "no shadows", perf: { shadows: false } },
  { name: "no players", camera: { players: false, tags: false } },
  { name: "no tags", camera: { tags: false } },
  { name: "no guns", camera: { weapons: false } },
  { name: "no pickups", perf: { pickups: false } },
  { name: "no effects", perf: { effects: false } },
  { name: "no map", perf: { map: false } },
];
// PERF_CONFIGS="all,no players", PERF_VIEWS="overview": focused runs
const only = process.env.PERF_CONFIGS?.split(","), CONFIG_RUN = only ? CONFIGS.filter((c) => only.includes(c.name)) : CONFIGS;
const VIEWS = (process.env.PERF_VIEWS ?? "overview,follow").split(",") as ("overview" | "follow")[];
const UNDO = { camera: { players: true, weapons: true, tags: true }, perf: { shadows: true, pickups: true, effects: true, map: true } };

const server = spawn(process.execPath, [path.join(root, "tools/viewer.ts")], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
await new Promise<void>((resolve, reject) => {
  server.stdout!.on("data", (d) => { if (String(d).includes("viewer:")) resolve(); });
  server.on("exit", (c) => reject(new Error("viewer exited " + c)));
});
const profile = fs.mkdtempSync(path.join(root, "work/profile-perf-"));
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.EVIO_BROWSER, headless: false, viewport: { width: 1920, height: 1080 }, args: ["--enable-unsafe-webgpu", "--enable-webgpu-developer-features", "--enable-dawn-features=allow_unsafe_apis"],
});
try {
  const page = await ctx.newPage();
  await page.goto("http://127.0.0.1:5178/?perf");
  await page.waitForFunction(() => (globalThis as any).__viewerStats?.status === "map ready", null, { timeout: 120000 });
  await page.addStyleTag({ content: "#stats{display:none}" });
  await page.waitForTimeout(6000); // characters, guns and pickups loaded
  const cdp = await ctx.newCDPSession(page);
  const stats = () => page.evaluate(() => (globalThis as any).__viewerStats);

  async function measure(): Promise<Record<string, number>> {
    await page.waitForTimeout(1500); // pipelines rebuilt, a fresh stats second
    const rows: any[] = [];
    let lastAt = "";
    for (let i = 0; i < SECONDS * 4 && rows.length < SECONDS; i++) {
      await page.waitForTimeout(250);
      const s = await stats();
      const key = JSON.stringify([s.frameMs, s.renderMs, s.fps]);
      if (key !== lastAt) { rows.push(s); lastAt = key; }
    }
    const med = (k: string) => { const v = rows.map((r) => r[k]).filter((x) => typeof x === "number").sort((a, b) => a - b); return v.length ? v[v.length >> 1] : NaN; };
    return { frameMs: med("frameMs"), renderMs: med("renderMs"), updateMs: med("updateMs"), mixerMs: med("mixerMs"), gpuMs: med("gpuMs"), drawCalls: med("drawCalls"), fps: med("fps") };
  }

  const out: any[] = [];
  for (const throttle of THROTTLES) {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
    for (const view of VIEWS) {
      await page.evaluate((v) => (globalThis as any).__viewer.camera({ mode: v === "overview" ? "free" : "follow" }), view);
      const runs: Record<string, Record<string, number>[]> = {};
      for (const order of [CONFIG_RUN, [...CONFIG_RUN].reverse()]) {
        for (const c of order) {
          if (c.camera) await page.evaluate((m) => (globalThis as any).__viewer.camera(m), c.camera);
          if (c.perf) await page.evaluate((m) => (globalThis as any).__viewer.perf(m), c.perf);
          (runs[c.name] ??= []).push(await measure());
          await page.evaluate((u) => { const v = (globalThis as any).__viewer; v.camera(u.camera); v.perf(u.perf); }, UNDO);
        }
      }
      for (const c of CONFIG_RUN) {
        const r = runs[c.name], avg = (k: string) => +((r[0][k] + r[1][k]) / 2).toFixed(2);
        const row = { throttle, view, config: c.name, frameMs: avg("frameMs"), renderMs: avg("renderMs"), updateMs: avg("updateMs"), mixerMs: avg("mixerMs"), gpuMs: avg("gpuMs"), drawCalls: avg("drawCalls"), spread: +Math.abs(r[0].frameMs - r[1].frameMs).toFixed(2) };
        out.push(row);
        console.error(JSON.stringify(row));
      }
    }
  }
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  const s = await stats();
  const result = { backend: s.backend, gpuTimer: s.gpuTimer, map: s.map, players: s.players, resolution: "1920x1080", seconds: SECONDS, rows: out };
  fs.writeFileSync(path.join(root, "work/perf.json"), JSON.stringify(result, null, 1));
  console.log(JSON.stringify(result, null, 1));
} finally {
  await ctx.close();
  server.kill();
  fs.rmSync(profile, { recursive: true, force: true });
}

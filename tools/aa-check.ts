// Anti-aliasing changed on the running renderer: the longest gap between frames when it is changed.
// The recorded match, hidden Edge, the graphics driver's kept shaders off. Then the same by itself: a page too big for the card.
//   EVIO_GPU=low node tools/aa-check.ts
import { spawn } from "node:child_process";
import path from "node:path";
import { chromium } from "playwright";
import { root } from "./harness.ts";
import { readViewSettings } from "../packages/client/src/input.ts";
const server = spawn(process.execPath, [path.join(root, "tools/viewer.ts")], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
await new Promise<void>((ok, fail) => { server.stdout!.on("data", (d) => { if (String(d).includes("viewer:")) ok(); }); server.on("exit", (c) => fail(new Error("viewer exited " + c))); });
try {
  {
    const browser = await chromium.launch({ channel: "msedge", headless: true, args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist", "--enable-webgpu-developer-features", "--disable-gpu-shader-disk-cache", ...(process.env.EVIO_GPU === "low" ? ["--force_low_power_gpu"] : [])] });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    const errors: string[] = [];
    page.on("console", (m) => { if (/error|warn/.test(m.type())) errors.push(m.text().slice(0, 200)); });
    await page.goto("http://127.0.0.1:5178/?perf");
    await page.waitForFunction(() => (globalThis as any).__viewerStats?.status === "map ready", null, { timeout: 60000 });
    await page.addStyleTag({ content: "#stats{display:none}" });
    await page.evaluate(() => (globalThis as any).__viewer.camera({ mode: "first" }));
    await page.waitForTimeout(5000);
    const watch = (ms: number) => page.evaluate(async (ms) => { let gap = 0, s: any, last: any; const t = performance.now(); while (performance.now() - t < ms) { s = (globalThis as any).__viewerStats; if (s !== last) { gap = Math.max(gap, s.gapMax); last = s; } await new Promise((r) => setTimeout(r, 50)); } return { gapMax: gap, fps: s.fps, gpuMs: s.gpuMs, live: s.gpuFrameMs, aa: s.antialias, size: s.resolution, draws: s.drawCalls }; }, ms);
    console.log("before:", JSON.stringify(await watch(3000)));
    for (const on of [false, true]) {
      await page.evaluate((m) => (globalThis as any).__viewer.perf(m), { antialias: on });
      console.log("  to", on ? "on: " : "off:", JSON.stringify(await watch(5000)), "after:", JSON.stringify(await watch(2500)));
      await page.screenshot({ path: path.join(root, `work/shots/aa-${on ? "on" : "off"}.png`) });
    }
    // by itself, with ev.io's default settings: a picture too big for the card, then a small one
    await page.setViewportSize({ width: Number(process.env.AA_WIDTH ?? 5120), height: Number(process.env.AA_WIDTH ?? 5120) * 9 / 16 });
    await page.evaluate((s) => (globalThis as any).__viewer.view(s), { ...readViewSettings(null), frameCap: 480 });
    for (let i = 0; i < 12; i++) console.log("  too big:", JSON.stringify(await watch(1000)));
    await page.setViewportSize({ width: 1280, height: 720 });
    for (let i = 0; i < 12; i++) console.log("  small:", JSON.stringify(await watch(2000)));
    console.log("  messages:", [...new Set(errors)].join(" | ") || "none");
    await browser.close();
  }
} finally { server.kill(); }

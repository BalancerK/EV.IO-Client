// M4 (steps 4.2 and 4.4): a session on ev.io's OFFICIAL servers, played by the user by hand. No
// script plays: this tool opens the browser, records, and saves when the window is closed.
//
//   EVIO_BROWSER="C:/.../opera.exe" node tools/official-session.ts
//   EVIO_TAKEOVER=1   our client can take over (F8), step 4.4; without it our client only watches
//   EVIO_SESSION_SECONDS=n   close by itself after n seconds (a smoke test of the tool, without playing)
//
// What it does:
//   - a copy of the UI Enhancer in work/harness-ext-official, with one passive bundle patch: ev.io's
//     state decoder (applyGameStateDiff) is recorded lightly (tools/recorder.ts): each packet's body,
//     and ev.io's whole state only where a chain starts and every 100 packets (a checkpoint). The first
//     version copied the state twice for every packet, which stuttered ev.io's drawing
//   - Opera with that copy and our client (hidden; F9 shows it), on https://ev.io/. The profile is kept
//     in work/official-profile, so a login lasts between sessions; the tool never reads cookies,
//     storage or anything the page sends (the join message carries a login token)
//   - every 10 s, our decoder decodes the chains, compared with ev.io's state at the checkpoints
//   - when the window closes: work/official/<time>/ report.json (counts, mismatching paths, opcodes our
//     schema lacks), packets.json.gz (the incoming state bodies, as chains for replay tests), and
//     record.json (our client's session record: faults, takeovers, give-backs)
// All of it stays in work/ (not in git): the state packets hold other players' names.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { chromium } from "playwright";
import { makeHarnessExtension, root } from "./harness.ts";
import { startHealthLog } from "./health-log.ts";
import { Comparer, pullRecorder, RECORDER_PATCH, recorderScript } from "./recorder.ts";
import schema171 from "../packages/protocol/schema/1-7-1.json" with { type: "json" };
import { StateDecoder, type Schema } from "../packages/protocol/src/decode.ts";

if (!process.env.EVIO_BROWSER) throw new Error("EVIO_BROWSER: path to a Chromium browser (e.g. Opera Air)");
const takeover = process.env.EVIO_TAKEOVER === "1";
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.join(root, "work/official", stamp);
const dist = path.join(root, "dist/viewer");
const built = (f: string) => fs.readFileSync(path.join(dist, f), "utf8");
const codeBase = "https://ev.io/__evio_client/";

const ext = makeHarnessExtension("harness-ext-official", [RECORDER_PATCH]);
// closing the window opens ev.io's "leave the page?" prompt while the browser goes away: Playwright's answer to
// it then fails outside any call of ours, which once ended this tool before it saved
process.on("unhandledRejection", (e) => { console.log("(ignored)", String((e as Error)?.message ?? e).split("\n")[0]); });
const profile = process.env.EVIO_SESSION_PROFILE ?? path.join(root, "work/official-profile");
fs.mkdirSync(profile, { recursive: true });
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.EVIO_BROWSER, headless: process.env.EVIO_HEADLESS === "1", // (hidden: checks of the tool)
  viewport: null,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--enable-unsafe-webgpu", "--start-maximized"],
});
// our client's files, answered inside the browser (no local network); the movement code only for the takeover
const simFiles = new Set(["three.core.min.js", "three.module.min.js", "physics_extracted.js"]);
await ctx.route(codeBase + "**", (route) => {
  const parts = new URL(route.request().url()).pathname.split("/"), name = parts.pop()!;
  if (takeover && parts.at(-1) === "sim" && simFiles.has(name)) return route.fulfill({ status: 200, contentType: "text/javascript", body: fs.readFileSync(path.join(ext, "sim", name), "utf8") });
  if (!/^(live|render|hud)-worker\.js$/.test(name)) return route.fulfill({ status: 404 });
  return route.fulfill({ status: 200, contentType: "text/javascript", body: built(name) });
});
const config = { codeBase, mode: "off", diagnose: true, ...(takeover ? { physicsBase: codeBase + "sim/" } : {}) };
await ctx.addInitScript({ content: `if (window.top === window) {\nglobalThis.__EVIO_CLIENT__ = ${JSON.stringify(config)};\n${built("overlay.js")}\n}` });
await ctx.addInitScript({ content: recorderScript(false) });
// stutter (M4 4.4): the page's own frame gaps (ev.io's frames while it plays; our input loop's while we do)
await ctx.addInitScript(() => {
  if (window.top !== window) return;
  const w = globalThis as any; w.__pageGap = { max: 0, over50: 0, frames: 0 }; let t = 0;
  const f = (now: number) => { const g = w.__pageGap; if (t) { const d = now - t; if (d > g.max) g.max = d; if (d > 50) g.over50++; } g.frames++; t = now; requestAnimationFrame(f); };
  requestAnimationFrame(f);
  // for a late frame (render's stall log): the page's own long tasks, and the window hidden or left
  const log: unknown[] = (w.__pageLog = []);
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.duration > 80) log.push({ at: Math.round(performance.timeOrigin + e.startTime), task: Math.round(e.duration) }); }).observe({ entryTypes: ["longtask"] }); } catch { /* not in this browser */ }
  for (const k of ["blur", "focus"]) addEventListener(k, () => log.push({ at: Date.now(), window: k }));
  document.addEventListener("visibilitychange", () => log.push({ at: Date.now(), window: document.visibilityState }));
});

const comparer = new Comparer(new StateDecoder(schema171 as Schema)), report = { started: stamp, takeover, ...comparer.report };
let record: unknown = null;
// what a page reload would lose: every page load's record, and the late frames with their causes
const records = new Map<string, unknown>(), stalls = new Map<string, unknown>(), pageLog: unknown[] = [];
// once a second: who plays, both clients' frames, packet arrival, the takeover's state queue
const timeline: Record<string, unknown>[] = [];
let lastTake: any = null;
const sample = async () => {
  const p = ctx.pages()[0];
  if (!p) return;
  const s = await p.evaluate(() => {
    const w = globalThis as any, c = w.__evioClient, g = w.__pageGap; if (!c || !g) return null;
    const st = c.stats, out = { page: { ...g, max: Math.round(g.max) }, render: st.render && { fps: st.render.fps, gapMax: st.render.gapMax, workMax: st.render.workMax, slow: st.render.slowFrames, fetched: st.render.fetchedFiles, memory: st.render.memory, resolution: st.render.resolution, gpuFrameMs: st.render.gpuFrameMs, players: st.render.players }, live: st.live && { arrivalGapMax: st.live.arrivalGapMax, gaps100: st.live.arrivalGaps100 }, takeover: c.takeoverState?.on ? st.takeover : null };
    w.__pageGap = { max: 0, over50: 0, frames: 0 };
    return { ...out, stalls: st.render?.stalls ?? [], log: (w.__pageLog ?? []).splice(0) };
  }).catch(() => null);
  if (!s) return;
  for (const x of s.stalls as any[]) stalls.set(x.at + ":" + x.gap, x);
  pageLog.push(...(s.log as unknown[]));
  const t = s.takeover;
  const row: Record<string, unknown> = { t: Math.round((Date.now() - startedAt) / 1000), playing: t ? "ours" : "ev.io", page: s.page, render: t ? s.render : undefined, arrival: s.live };
  if (t) row.queue = { starved: t.starved - (lastTake?.starved ?? t.starved), skipped: t.skipped - (lastTake?.skipped ?? t.skipped), corrections: t.corrections - (lastTake?.corrections ?? t.corrections) };
  // what differed at each new correction (the page keeps the last 40)
  if (t) { const n = Math.min(t.diffs?.length ?? 0, t.corrections - (lastTake?.corrections ?? t.corrections)); if (n > 0) row.diffs = t.diffs.slice(-n); }
  lastTake = t;
  timeline.push(row);
};
const startedAt = Date.now();
const sampler = setInterval(() => { sample().catch(() => {}); }, 1000);
const page = ctx.pages()[0] ?? (await ctx.newPage());
await page.goto("https://ev.io/", { waitUntil: "domcontentloaded", timeout: 90000 });
console.log(`official session: play in the browser window${takeover ? " (F8: our client takes over, F7: save its record)" : " (our client only watches; F9 shows it)"}; close the window to save`);

// our client must be there, or F8 does nothing (a crash at start once went unseen until the user played)
for (let i = 0; i < 30 && !(await page.evaluate(() => !!(globalThis as any).__evioClient).catch(() => false)); i++) await new Promise((r) => setTimeout(r, 500));
if (!(await page.evaluate(() => !!(globalThis as any).__evioClient).catch(() => false))) console.log("PROBLEM: our client did not start on the page:", await page.evaluate(() => (globalThis as any).__evioClientError ?? "no error kept (node tools/boot-check.ts shows it)").catch(String));
else console.log("our client is running on the page");

const pull = async () => {
  const p = ctx.pages()[0];
  if (!p) return;
  for (const item of await pullRecorder(p)) comparer.add(item);
  const rec = await p.evaluate(() => (globalThis as any).__evioClient?.record ?? null).catch(() => null);
  if (rec) { record = rec; records.set((rec as any).started, rec); }
  Object.assign(report, comparer.report);
};
// saved while playing too (the packets, the largest file, once a minute): nothing much is lost if this tool ends early
const save = (packets: boolean) => {
  if (!report.packets && !record) return;
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 1));
  if (packets) fs.writeFileSync(path.join(outDir, "packets.json.gz"), zlib.gzipSync(JSON.stringify({ build: "1-7-1", source: "official servers, the user's own play (tools/official-session.ts)", chains: comparer.chains })));
  if (record) fs.writeFileSync(path.join(outDir, "record.json"), JSON.stringify(records.size > 1 ? [...records.values()] : record, null, 1));
  fs.writeFileSync(path.join(outDir, "stalls.json"), JSON.stringify({ frames: [...stalls.values()], page: pageLog }, null, 0));
  fs.writeFileSync(path.join(outDir, "timeline.json"), JSON.stringify(timeline));
};
// memory, processor and graphics card each second, kept through a crash of the PC
fs.mkdirSync(outDir, { recursive: true });
const stopHealth = startHealthLog(path.join(outDir, "health.jsonl"), () => { const r = timeline.at(-1) as any; return r && { t: r.t, playing: r.playing, fps: r.render?.fps }; });
process.on("exit", stopHealth);
let closed = false, pulls = 0;
ctx.on("close", () => { closed = true; });
const timer = setInterval(() => { pull().then(() => save(++pulls % 6 === 0)).catch(() => {}); }, 10000);
let lastLine = "";
const until = process.env.EVIO_SESSION_SECONDS ? Date.now() + 1000 * Number(process.env.EVIO_SESSION_SECONDS) : Infinity;
while (!closed && ctx.pages().length && Date.now() < until) {
  await new Promise((r) => setTimeout(r, 5000));
  const line = `${report.packets} packets, ${report.equal} of ${report.checkpoints} checkpoints equal to ev.io's, ${report.scanStopped} with data we do not know`;
  if (line !== lastLine) { console.log(line); lastLine = line; }
}
await pull().catch(() => {});
if (until !== Infinity) console.log("smoke:", JSON.stringify(await ctx.pages()[0]?.evaluate(() => ({ client: !!(globalThis as any).__evioClient, recorder: !!(globalThis as any).__evioRec, compat: (globalThis as any).__EVIO_EXT_COMPAT__?.state, build: (globalThis as any).__evioClient?.record?.build, socket: (globalThis as any).__evioClient?.socket, cameraRefused: (() => { try { (globalThis as any).__evioClient.camera({ mode: "free" }); return false; } catch { return true; } })() })).catch((e) => String(e))));
clearInterval(timer); clearInterval(sampler); stopHealth();
await ctx.close().catch(() => {});

save(true);
console.log(`saved in ${outDir}: ${report.packets} packets (${report.chains} chains), ${report.equal} of ${report.checkpoints} checkpoints equal to ev.io's decoding, ${report.scanStopped} with data we do not know ${JSON.stringify(report.unknownOps)}`);
console.log("paths that differ:", JSON.stringify(Object.entries(report.mismatchPaths).sort((a, b) => b[1] - a[1]).slice(0, 10)));
console.log(`changed by ev.io's client between packets (not decoding) at ${report.outside} checkpoints:`, JSON.stringify(Object.entries(report.outsidePaths).sort((a, b) => b[1] - a[1]).slice(0, 10)));

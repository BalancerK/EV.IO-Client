// M4 (steps 4.2 and 4.4): a session on ev.io's OFFICIAL servers, played by the user by hand. No
// script plays: this tool opens the browser, records, and saves when the window is closed.
//
//   EVIO_BROWSER="C:/.../opera.exe" node tools/official-session.ts
//   EVIO_TAKEOVER=1   our client can take over (F8), step 4.4; without it our client only watches
//   EVIO_SESSION_SECONDS=n   close by itself after n seconds (a smoke test of the tool, without playing)
//
// What it does:
//   - a copy of the UI Enhancer in work/harness-ext-official, with one passive bundle patch: every call
//     of ev.io's state decoder (applyGameStateDiff) is recorded as (previous view, body, ev.io's result)
//   - Opera with that copy and our client (hidden; F9 shows it), on https://ev.io/. The profile is kept
//     in work/official-profile, so a login lasts between sessions; the tool never reads cookies,
//     storage or anything the page sends (the join message carries a login token)
//   - every 2 s, our decoder decodes the same bodies from the same previous views, compared with ev.io's
//   - when the window closes: work/official/<time>/ report.json (counts, mismatching paths, opcodes our
//     schema lacks), packets.json.gz (the incoming state bodies, as chains for replay tests), and
//     record.json (our client's session record: faults, takeovers, give-backs)
// All of it stays in work/ (not in git): the state packets hold other players' names.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { chromium } from "playwright";
import { makeHarnessExtension, root } from "./harness.ts";
import schema171 from "../packages/protocol/schema/1-7-1.json" with { type: "json" };
import { StateDecoder, type Schema, type StateView } from "../packages/protocol/src/decode.ts";

if (!process.env.EVIO_BROWSER) throw new Error("EVIO_BROWSER: path to a Chromium browser (e.g. Opera Air)");
const takeover = process.env.EVIO_TAKEOVER === "1";
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.join(root, "work/official", stamp);
const dist = path.join(root, "dist/viewer");
const built = (f: string) => fs.readFileSync(path.join(dist, f), "utf8");
const codeBase = "https://ev.io/__evio_client/";

const ext = makeHarnessExtension("harness-ext-official", [{
  name: "EV.IO-Client official session: record applyGameStateDiff calls (passive)",
  from: "t.applyGameStateDiff=function(e,a){var n=(0,t.cloneGameStateView)(e)",
  to: "t.applyGameStateDiff=function(e,a){return globalThis.__evioRecDiff?globalThis.__evioRecDiff(e,a,t.__evioApplyDiff):t.__evioApplyDiff(e,a)},t.__evioApplyDiff=function(e,a){var n=(0,t.cloneGameStateView)(e)",
}]);
const profile = path.join(root, "work/official-profile");
fs.mkdirSync(profile, { recursive: true });
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.EVIO_BROWSER, headless: false, viewport: null,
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
const config = { codeBase, mode: "off", ...(takeover ? { physicsBase: codeBase + "sim/" } : {}) };
await ctx.addInitScript({ content: `if (window.top === window) {\nglobalThis.__EVIO_CLIENT__ = ${JSON.stringify(config)};\n${built("overlay.js")}\n}` });
// the recorder: plain copies of ev.io's state before and after each decoded packet
await ctx.addInitScript(() => {
  const g = globalThis as any;
  const norm = (v: any): any => {
    if (v === null || typeof v !== "object") return v;
    if (v.isVector3) return { x: v.x, y: v.y, z: v.z };
    if (Array.isArray(v)) return v.map(norm);
    const o: any = {};
    for (const k of Object.keys(v)) if (typeof v[k] !== "function") o[k] = norm(v[k]);
    return o;
  };
  const rec = (g.__evioRec = { calls: [] as any[], last: null as any });
  g.__evioRecDiff = (e: any, a: any[], apply: (e: any, a: any[]) => any) => {
    const n = apply(e, a);
    if (rec.calls.length < 20000) rec.calls.push({ prev: norm(e), body: a.slice(), next: norm(n), chained: e != null && e === rec.last });
    rec.last = n;
    return n;
  };
});

const decoder = new StateDecoder(schema171 as Schema);
const report = { started: stamp, takeover, calls: 0, equal: 0, scanStopped: 0, unknownOps: {} as Record<string, number>, mismatchPaths: {} as Record<string, number>, mismatches: [] as unknown[], chains: 0 };
const chains: { initial: StateView; bodies: unknown[][] }[] = [];
let record: unknown = null;
const page = ctx.pages()[0] ?? (await ctx.newPage());
await page.goto("https://ev.io/", { waitUntil: "domcontentloaded", timeout: 90000 });
console.log(`official session: play in the browser window${takeover ? " (F8: our client takes over, F7: save its record)" : " (our client only watches; F9 shows it)"}; close the window to save`);

const pull = async () => {
  const p = ctx.pages()[0];
  if (!p) return;
  const got = await p.evaluate(() => { const g = globalThis as any, r = g.__evioRec; if (!r) return null; const c = r.calls; r.calls = []; return { calls: c, record: g.__evioClient?.record ?? null }; }).catch(() => null);
  if (!got) return;
  if (got.record) record = got.record;
  for (const c of got.calls) {
    report.calls++;
    const ours = decoder.decode(c.prev, c.body);
    if (ours.consumed !== c.body.length) { report.scanStopped++; const op = String(c.body[ours.consumed]); report.unknownOps[op] = (report.unknownOps[op] ?? 0) + 1; }
    const diffs: string[] = [];
    diff(ours.state, c.next, "", diffs);
    if (!diffs.length) report.equal++;
    else {
      for (const d of diffs) { const k = d.replace(/\.\d+(?=\.|$)/g, ".#").replace(/: .*/, ""); report.mismatchPaths[k] = (report.mismatchPaths[k] ?? 0) + 1; }
      if (report.mismatches.length < 10) report.mismatches.push({ call: report.calls, consumed: ours.consumed, length: c.body.length, diffs: diffs.slice(0, 15) });
    }
    if (!c.chained || !chains.length) { chains.push({ initial: c.prev, bodies: [] }); report.chains++; }
    chains.at(-1)!.bodies.push(c.body);
  }
};
let closed = false;
ctx.on("close", () => { closed = true; });
const timer = setInterval(() => { pull().catch(() => {}); }, 2000);
let lastLine = "";
const until = process.env.EVIO_SESSION_SECONDS ? Date.now() + 1000 * Number(process.env.EVIO_SESSION_SECONDS) : Infinity;
while (!closed && ctx.pages().length && Date.now() < until) {
  await new Promise((r) => setTimeout(r, 5000));
  const line = `${report.calls} packets, ${report.equal} equal to ev.io's, ${report.scanStopped} with data we do not know`;
  if (line !== lastLine) { console.log(line); lastLine = line; }
}
await pull().catch(() => {});
if (until !== Infinity) console.log("smoke:", JSON.stringify(await ctx.pages()[0]?.evaluate(() => ({ client: !!(globalThis as any).__evioClient, recorder: !!(globalThis as any).__evioRec, compat: (globalThis as any).__EVIO_EXT_COMPAT__?.state, build: (globalThis as any).__evioClient?.record?.build })).catch((e) => String(e))));
clearInterval(timer);
await ctx.close().catch(() => {});

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 1));
fs.writeFileSync(path.join(outDir, "packets.json.gz"), zlib.gzipSync(JSON.stringify({ build: "1-7-1", source: "official servers, the user's own play (tools/official-session.ts)", chains })));
if (record) fs.writeFileSync(path.join(outDir, "record.json"), JSON.stringify(record, null, 1));
console.log(`saved in ${outDir}: ${report.calls} packets (${report.chains} chains), ${report.equal} equal to ev.io's decoding, ${report.scanStopped} with data we do not know ${JSON.stringify(report.unknownOps)}`);
console.log("paths that differ:", JSON.stringify(Object.entries(report.mismatchPaths).sort((a, b) => b[1] - a[1]).slice(0, 10)));

// Differences between our state and ev.io's, as "path: ours vs evio". NaN equals NaN.
function diff(a: any, b: any, at: string, out: string[]) {
  if (out.length >= 40) return;
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return;
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[k], b[k], at + "." + k, out);
    return;
  }
  out.push(`${at}: ${JSON.stringify(a)?.slice(0, 60)} vs ${JSON.stringify(b)?.slice(0, 60)}`);
}

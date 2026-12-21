// M1 harness: a private custom-lobby match on the UI Enhancer's own sim, with ev.io's own client.
// Every call of ev.io's state decoder (applyGameStateDiff) is recorded as (previous view, body,
// ev.io's result); our decoder decodes the same body from the same previous view and the two
// results are compared. The chained packet stream is saved as a test fixture.
//
//   EVIO_BROWSER="C:/.../opera.exe" node tools/record-match.ts
//   EVIO_UI_ENHANCER (default: ../research-notes/EV.IO UI Enhancer)  EVIO_SECONDS (40)  EVIO_BOTS (8)
//   EVIO_MAP (Winter-Evasion)
//
// The extension is copied to work/harness-ext and given ONE extra bundle patch there (never in the
// UI Enhancer itself): applyGameStateDiff is renamed and a recorder put in front of it. Official
// servers are not contacted: game WebSockets are closed by the harness, and the lobby is hosted in
// the extension.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { launchWithExtension, makeHarnessExtension, openCustomLobby, root } from "./harness.ts";
import schema171 from "../packages/protocol/schema/1-7-1.json" with { type: "json" };
import { StateDecoder, type Schema, type StateView } from "../packages/protocol/src/decode.ts";

const seconds = Number(process.env.EVIO_SECONDS || 40), bots = Number(process.env.EVIO_BOTS || 8);
const map = process.env.EVIO_MAP || "Winter-Evasion";

// 1) harness copy of the extension, with the recorder patch
const ext = makeHarnessExtension("harness-ext", [{
  name: "EV.IO-Client harness: record applyGameStateDiff calls",
  from: "t.applyGameStateDiff=function(e,a){var n=(0,t.cloneGameStateView)(e)",
  to: "t.applyGameStateDiff=function(e,a){return globalThis.__evioRecDiff?globalThis.__evioRecDiff(e,a,t.__evioApplyDiff):t.__evioApplyDiff(e,a)},t.__evioApplyDiff=function(e,a){var n=(0,t.cloneGameStateView)(e)",
}]);

// 2) browser, lobby, bots
const { ctx, profile } = await launchWithExtension(ext, true);
const decoder = new StateDecoder(schema171 as Schema);
const report = { map, bots, seconds, calls: 0, chained: 0, equal: 0, scanStopped: 0, mismatches: [] as any[], mismatchPaths: {} as Record<string, number> };
const fixture = { build: "1-7-1", source: "UI Enhancer custom-lobby sim, recorded by tools/record-match.ts", map, bots, initial: null as StateView | null, bodies: [] as unknown[][] };
try {
  const { page, worker } = await openCustomLobby(ctx, "evio-client-harness", map, () => {
    const g = globalThis as any;
    // Plain copy of ev.io's state: Vector3 → {x,y,z}; class instances → own enumerable fields.
    const norm = (v: any): any => {
      if (v === null || typeof v !== "object") return v;
      if (v.isVector3) return { x: v.x, y: v.y, z: v.z };
      if (Array.isArray(v)) return v.map(norm);
      const o: any = {};
      for (const k of Object.keys(v)) if (typeof v[k] !== "function") o[k] = norm(v[k]);
      return o;
    };
    const rec = (g.__evioRec = { on: false, calls: [] as any[], last: null as any });
    g.__evioRecDiff = (e: any, a: any[], apply: (e: any, a: any[]) => any) => {
      const n = apply(e, a);
      if (rec.on) rec.calls.push({ prev: norm(e), body: a.slice(), next: norm(n), chained: e != null && e === rec.last });
      rec.last = n;
      return n;
    };
  });
  await worker.evaluate(`for (let i = 0; i < ${bots}; i++) sim.gameServer.spawnBot({});`);
  await page.locator("#canvas").click();
  await new Promise((r) => setTimeout(r, 3000));
  await page.evaluate(() => { (globalThis as any).__evioRec.on = true; });

  // 3) pull and compare every 2 s
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 2000));
    const calls = await page.evaluate(() => { const r = (globalThis as any).__evioRec; const c = r.calls; r.calls = []; return c; });
    for (const c of calls) {
      report.calls++;
      const ours = decoder.decode(c.prev, c.body);
      if (ours.consumed !== c.body.length) report.scanStopped++;
      const diffs: string[] = [];
      diff(ours.state, c.next, "", diffs);
      if (!diffs.length) report.equal++;
      else {
        for (const d of diffs) { const k = d.replace(/\.\d+(?=\.|$)/g, ".#").replace(/: .*/, ""); report.mismatchPaths[k] = (report.mismatchPaths[k] || 0) + 1; }
        if (report.mismatches.length < 5) report.mismatches.push({ call: report.calls, consumed: ours.consumed, length: c.body.length, diffs: diffs.slice(0, 15) });
      }
      if (c.chained || !fixture.initial) {
        if (!fixture.initial) fixture.initial = c.prev;
        fixture.bodies.push(c.body);
        if (c.chained) report.chained++;
      }
    }
  }
} finally {
  await ctx.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
fs.mkdirSync(path.join(root, "work"), { recursive: true });
fs.writeFileSync(path.join(root, "work/compare-report.json"), JSON.stringify(report, null, 1));
const fixtureFile = path.join(root, "packages/protocol/test/fixtures/custom-lobby-1-7-1.json.gz");
fs.mkdirSync(path.dirname(fixtureFile), { recursive: true });
fs.writeFileSync(fixtureFile, zlib.gzipSync(JSON.stringify(fixture), { level: 9 }));
console.log(JSON.stringify({ opcodesSeen: decoder.seenOps.size, calls: report.calls, chained: report.chained, equal: report.equal, scanStopped: report.scanStopped, fixturePackets: fixture.bodies.length, topMismatchPaths: Object.entries(report.mismatchPaths).sort((a, b) => b[1] - a[1]).slice(0, 15) }, null, 1));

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

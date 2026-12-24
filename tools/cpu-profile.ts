// Where the render worker's time goes: a sampling profile (every 0.1 ms) of the worker on the recorded match, by function
// and by source file, a frame's share in ms. Waits inside browser calls show as (program) or the call's own name.
//   EVIO_GPU=low: the integrated card. PROFILE_SCALE=0.3: small picture. PROFILE_SYNCED=1: at the display's rate.
//   PROFILE_OFF=map,players,effects,pickups: without those
import { spawn } from "node:child_process";
import path from "node:path";
import { chromium } from "playwright";
import { root } from "./harness.ts";
const low = process.env.EVIO_GPU === "low", scale = Number(process.env.PROFILE_SCALE ?? 1), synced = process.env.PROFILE_SYNCED === "1";
const port = Number(process.env.VIEWER_PORT ?? 5178);
const server = spawn(process.execPath, [path.join(root, "tools/viewer.ts")], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
await new Promise<void>((ok, fail) => { server.stdout!.on("data", (d) => { if (String(d).includes("viewer:")) ok(); }); server.on("exit", (c) => fail(new Error("viewer exited " + c))); });
const b = await chromium.launch({ channel: "msedge", headless: true, args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist", ...(synced ? [] : ["--disable-gpu-vsync", "--disable-frame-rate-limit"]), ...(low ? ["--force_low_power_gpu"] : [])] });
try {
  const p = await b.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: scale });
  const cdp = await p.context().newCDPSession(p);
  const sessions: { id: string; url: string }[] = [];
  let seq = 0; const waiting = new Map<number, (v: any) => void>();
  cdp.on("Target.attachedToTarget", (e: any) => sessions.push({ id: e.sessionId, url: e.targetInfo.url }));
  cdp.on("Target.receivedMessageFromTarget", (e: any) => { const m = JSON.parse(e.message); if (m.id) { waiting.get(m.id)?.(m.result ?? m.error); waiting.delete(m.id); } });
  await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: false } as any);
  const call = (id: string, method: string, params: object = {}) => new Promise<any>((ok) => { const n = ++seq; waiting.set(n, ok); void cdp.send("Target.sendMessageToTarget", { sessionId: id, message: JSON.stringify({ id: n, method, params }) } as any); });
  await p.goto(`http://127.0.0.1:${port}/?noaa`);
  await p.waitForFunction(() => (globalThis as any).__viewerStats?.status === "map ready", null, { timeout: 60000 });
  await p.addStyleTag({ content: "#stats{display:none}" });
  await p.evaluate(() => (globalThis as any).__viewer.camera({ mode: "free" }));
  for (const k of (process.env.PROFILE_OFF ?? "").split(",").filter(Boolean)) await p.evaluate((k) => k === "players" ? (globalThis as any).__viewer.camera({ players: false, tags: false }) : (globalThis as any).__viewer.perf({ [k]: false }), k);
  await p.waitForTimeout(4000);
  const w = sessions.find((s) => /render-worker/.test(s.url))!;
  await call(w.id, "Profiler.enable"); await call(w.id, "Profiler.setSamplingInterval", { interval: 100 });
  const f0: any[] = []; await call(w.id, "Profiler.start");
  for (let i = 0; i < 10; i++) { await p.waitForTimeout(1000); f0.push(await p.evaluate(() => (globalThis as any).__viewerStats)); }
  const { profile } = await call(w.id, "Profiler.stop");
  const avg = (k: string) => f0.reduce((s, x) => s + x[k], 0) / f0.length, frames = avg("fps") * ((profile.endTime - profile.startTime) / 1e6);
  console.log(`${low ? "780M" : "5060"} scale ${scale} ${synced ? "synced" : "unsynced"}: fps ${avg("fps").toFixed(0)}, frame ${avg("frameMs").toFixed(2)} ms (render call ${avg("renderMs").toFixed(2)}, before it ${avg("updateMs").toFixed(2)}, mixers ${avg("mixerMs").toFixed(2)}), draws ${avg("drawCalls").toFixed(0)}`);
  const nodes = new Map<number, any>(profile.nodes.map((n: any) => [n.id, n])), parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const self = new Map<string, number>(), total = new Map<string, number>();
  const name = (n: any) => { const f = n.callFrame; return (f.functionName || "(anonymous)") + (f.url ? `:${f.lineNumber + 1}` : ""); };
  profile.samples.forEach((id: number, i: number) => {
    const dt = (profile.timeDeltas[i] ?? 0) / 1000; const seen = new Set<string>();
    self.set(name(nodes.get(id)), (self.get(name(nodes.get(id))) ?? 0) + dt);
    for (let k: number | undefined = id; k !== undefined; k = parent.get(k)) { const s = name(nodes.get(k)); if (!seen.has(s)) { seen.add(s); total.set(s, (total.get(s) ?? 0) + dt); } }
  });
  const top = (m: Map<string, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${(v / frames).toFixed(3)} ${k}`).join("\n  ");
  console.log(" self, ms a frame:\n  " + top(self, 28)); console.log(" with what they call:\n  " + top(total, 45));
} finally { await b.close(); server.kill(); }

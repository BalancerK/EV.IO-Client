// The lobby server's first map (the UI Enhancer's sim/bundle.js, run here): nothing is fetched until hosting starts; ev.io
// not answering fails the start with the reason, and the next start works; a map chosen before it stays.
//   node tools/start-map-check.ts      (gets Bishop from ev.io once)
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { enhancer } from "./harness.ts";

const URL_ = "https://ev.io/sites/default/files/maps/HUT8Bishop.evmap", code = fs.readFileSync(path.join(enhancer, "sim/bundle.js"), "utf8");
let failed = 0;
const check = (name: string, ok: unknown, more: unknown = "") => { if (!ok) failed++; console.log(ok ? "ok  " : "FAIL", name, more); };
const map = new Uint8Array(await (await fetch(URL_)).arrayBuffer());

function extension() {
  const store = new Map<string, Response>(), state = { up: false, asked: 0, during: null as null | (() => Promise<unknown>) };
  const key = (r: any) => (typeof r === "string" ? r : r.url);
  const cache = { match: async (r: any) => store.get(key(r))?.clone(), put: async (r: any, v: Response) => { store.set(key(r), v); }, keys: async () => [...store.keys()].map((url) => ({ url })) };
  const quiet = { log() {}, warn() {}, error() {}, info() {}, debug() {} };
  const ctx: any = vm.createContext({ console: quiet, setTimeout: (f: any, ms: number) => setTimeout(f, Math.min(ms, 20)), clearTimeout, setInterval: () => 0, clearInterval, performance, TextEncoder, TextDecoder, Response, AbortController, URL, crypto, structuredClone, queueMicrotask,
    process: { env: {}, argv: [], on() {}, exitCode: 0 }, chrome: { runtime: { getURL: () => { throw new Error("a file of the extension was asked for"); } }, storage: { local: { get: async () => ({}), set: async () => {} } } },
    caches: { open: async () => cache },
    fetch: async (u: string) => { if (!String(u).endsWith(".evmap")) throw new Error("offline"); state.asked++; await state.during?.(); if (!state.up) throw new Error("Failed to fetch"); return new Response(map.slice()); } });
  ctx.self = ctx.globalThis = ctx; vm.runInContext(code + "\nself.EvioSim = EvioSim;", ctx);
  return { sim: ctx.EvioSim.default, state };
}
const said = (p: Promise<unknown>) => p.then(() => "", (e) => String(e.message));
{
  const { sim, state } = extension(); await new Promise((r) => setTimeout(r, 300));
  check("woken, not hosting: no map asked for", state.asked === 0 && !sim.physicsWorld.world);
  const why = await said(sim.gameServer.bootServer());
  check("ev.io not answering: three tries, then the reason", state.asked === 3 && /first map could not be loaded from ev\.io/.test(why), why);
  check("and no server without a map", !sim.gameServer.getHandleConnection());
  state.up = true; const again = await said(sim.gameServer.bootServer());
  check("the next start works", !again && !!sim.gameServer.getHandleConnection() && sim.physicsWorld.spawnPoints.length > 10, `${again}${sim.physicsWorld.spawnPoints?.length} spawns, gravity set: ${Number.isFinite(sim.physicsWorld.gameSettings.Qn0kxxb)}`);
  const asked = state.asked; await sim.gameServer.bootServer(); check("started once", state.asked === asked);
}
{
  const { sim, state } = extension(); state.up = true;
  state.during = async () => { state.during = null; await sim.gameServer.switchMap(new Map(), "Winter-Bishop"); }; // chosen while Bishop is on its way
  await sim.gameServer.bootServer(); check("a map chosen meanwhile stays", sim.physicsWorld.activeMapName === "Winter-Bishop", sim.physicsWorld.activeMapName);
}
console.log(failed ? `${failed} failed` : "all ok"); process.exit(failed ? 1 : 0);

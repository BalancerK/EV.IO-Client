// Headless prediction check (M3 step 3.1). Starts EV.IO-Custom-Server (unmodified; its settings file
// and map cache redirected into work/, no admin page, no bots), joins it as a client over a WebSocket,
// plays a scripted route and predicts every tick with our Predictor, reconciling against the server's
// states exactly as ev.io's client does. Reports how often the prediction diverged.
//
// No ev.io page and no browser: the server is local, the client is this script.
//   node tools/predict-check.ts            EVIO_TICKS=1200 (default), EVIO_SEED=1, EVIO_PORT=18190
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { decode as unpack, encode as pack } from "@msgpack/msgpack";
import schema from "../packages/protocol/schema/1-7-1.json" with { type: "json" };
import names from "../packages/physics/names/1-7-1.json" with { type: "json" };
import { StateDecoder, type Schema, type StateView } from "../packages/protocol/src/decode.ts";
import { readMapFile } from "../packages/assets/src/evformat.ts";
import { physicsGeometry } from "../packages/physics/src/geometry.ts";
import { Predictor, type InputFrame, type Physics } from "../packages/physics/src/predictor.ts";
import { weaponDataById } from "../packages/physics/src/weapon-data.ts";
import { enhancer } from "./places.ts";

const root = path.resolve(import.meta.dirname, "..");
const SERVER = path.resolve(root, "../EV.IO-Custom-Server");
const SIM = path.join(enhancer, "sim");
const PORT = Number(process.env.EVIO_PORT ?? 18190);
const TICKS = Number(process.env.EVIO_TICKS ?? 1200);
let seed = Number(process.env.EVIO_SEED ?? 1);
const rand = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);

// ── the scripted route ──────────────────────────────────────────────────────────────────────────
// actions: 0 fwd, 1 back, 2/3 strafe, 4 jump, 7 sprint, 8 crouch/slide, 9 teleport
interface Phase { until: number; name: string; held: number[]; look?: [number, number]; press?: (t: number) => number[] }
const phases: Phase[] = [
  { until: 40, name: "idle", held: [] },
  { until: 100, name: "walk", held: [0] },
  { until: 160, name: "sprint+turn", held: [0, 7], look: [0.03, 0] },
  { until: 220, name: "sprint+jumps", held: [0, 7], press: (t) => (t % 15 === 0 ? [4] : []) },
  { until: 260, name: "slide", held: [0, 7, 8] },
  { until: 320, name: "strafe+look", held: [2], look: [-0.02, 0.01] },
  { until: 360, name: "back", held: [1] },
  { until: 380, name: "teleport", held: [0], press: (t) => (t === 365 ? [9] : []) },
  { until: Infinity, name: "random", held: [] },
];
let randomHeld: number[] = [], randomLook: [number, number] = [0, 0];
function inputFor(t: number, prevHeld: number[]): { phase: string; frame: InputFrame } {
  const ph = phases.find((p) => t < p.until)!;
  let held = ph.held, look = ph.look ?? [0, 0], extra = ph.press?.(t) ?? [];
  if (ph.name === "random") {
    if (t % 10 === 0) {
      const pool = [0, 0, 0, 1, 2, 3, 7, 7, 8];
      randomHeld = [...new Set(Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pool[Math.floor(rand() * pool.length)]))];
      randomLook = [(rand() - 0.5) * 0.12, (rand() - 0.5) * 0.04];
    }
    held = randomHeld; look = randomLook;
    if (rand() < 0.04) extra = [4];
  }
  const heldAll = [...new Set([...held, ...extra])];
  const pressed = heldAll.filter((k) => !prevHeld.includes(k));
  const released = prevHeld.filter((k) => !heldAll.includes(k));
  return { phase: ph.name, frame: { subtick: 1, held: heldAll, pressed, released, look } };
}

// ── server ──────────────────────────────────────────────────────────────────────────────────────
fs.mkdirSync(path.join(root, "work/server"), { recursive: true });
const server = spawn(process.execPath, ["local_ws_server.js"], {
  cwd: SERVER,
  env: {
    ...process.env,
    EVIO_LOCAL_HOST: "127.0.0.1", EVIO_LOCAL_PORT: String(PORT), EVIO_ADMIN: "0", EVIO_BOT_COUNT: "0", EVIO_SWORD_BOT_COUNT: "0",
    EVIO_CLICK_TO_PLAY: "0", EVIO_SETTINGS_FILE: path.join(root, "work/server/settings.json"), EVIO_MAP_CACHE: path.join(root, "work/server/map-cache"),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const serverLog: string[] = [];
server.stdout.on("data", (d) => serverLog.push(String(d)));
server.stderr.on("data", (d) => serverLog.push(String(d)));
const stop = () => { try { server.kill(); } catch { /* gone */ } };
process.on("exit", stop);

async function connect(): Promise<WebSocket> {
  for (let i = 0; i < 100; i++) {
    const ws = await new Promise<WebSocket | null>((res) => {
      const w = new WebSocket(`ws://127.0.0.1:${PORT}`);
      w.binaryType = "arraybuffer";
      w.onopen = () => res(w); w.onerror = () => res(null);
    });
    if (ws) return ws;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("server did not start:\n" + serverLog.join("").slice(-2000));
}

// ── client ──────────────────────────────────────────────────────────────────────────────────────
const phys = (await import(pathToFileURL(path.join(SIM, "physics_extracted.js")).href)).default as Physics;
const decoder = new StateDecoder(schema as unknown as Schema);
const ws = await connect();
let state = null as StateView | null, myId = "", weapons: { dataById: Record<number, unknown> } | null = null;
let predictor: Predictor | null = null, mapUrl = "", lastServerTick = 0, lastEcho = -1, accepted = false;
const perPhase = new Map<string, { ticks: number; corrections: number; firstDiff: string }>();
const phaseOfTick = new Map<number, string>();
const diffs: string[] = [];

async function mapBytes(url: string): Promise<Uint8Array> {
  const p = new URL(url, "https://ev.io").pathname;
  const cached = path.join(root, "work/assets", p.replace(/\//g, "_"));
  if (fs.existsSync(cached)) return fs.readFileSync(cached);
  const b = new Uint8Array(await (await fetch(new URL(p, "https://ev.io"))).arrayBuffer());
  fs.writeFileSync(cached, b);
  return b;
}
let world: unknown = null, worldFor = "";
async function ensureWorld(url: string) {
  if (worldFor === url) return;
  worldFor = url;
  const g = physicsGeometry(readMapFile(await mapBytes(url)));
  world = phys.buildPhysicsWorld(phys.classifyGeometry(g.vertices, g.indices, g.groupIds), 100);
  console.error(`map ${url}: ${g.indices.length / 3} triangles`);
}

ws.onmessage = async (ev) => {
  if (typeof ev.data === "string") {
    const text = ev.data;
    if (text.startsWith("ID")) { myId = text.slice(2).trim(); ws.send(";" + JSON.stringify({ uid: "predict-check", displayName: "PredictCheck", token: "test" })); }
    else if (text === ";1") { accepted = true; ws.send("`18`" + JSON.stringify(0)); }
    else if (text.startsWith("`") && text.length > 64) { try { const r = JSON.parse(text.slice(1)); weapons = weaponDataById(r.rawWeaponsData ?? r); } catch { /* not the list */ } }
    return;
  }
  const packet = unpack(new Uint8Array(ev.data as ArrayBuffer)) as [number, number, unknown[]];
  if (!Array.isArray(packet) || !Array.isArray(packet[2])) return;
  state = decoder.decode(state, packet[2]).state;
  const g = state.fullGameState;
  if (g.roomParams?.mapUrl && g.roomParams.mapUrl !== mapUrl) { mapUrl = g.roomParams.mapUrl; await ensureWorld(mapUrl); }
  lastServerTick = g.tick ?? lastServerTick;
  const me = g.players?.[myId];
  const echo = packet[1];
  if (!me || !predictor) return;
  predictor.setPeers(g.players, myId);
  lastEcho = echo;
  if (me.joinState !== 1) return; // reconciliation is off while dead / not playing (ev.io: joinState)
  const diff = predictor.reconcile(echo, me);
  const phase = phaseOfTick.get(echo) ?? "?";
  const s = perPhase.get(phase) ?? { ticks: 0, corrections: 0, firstDiff: "" };
  if (diff) { s.corrections++; s.firstDiff ||= `t${echo} ${diff}`; if (diffs.length < 12) diffs.push(`t${echo} [${phase}] ${diff}`); }
  perPhase.set(phase, s);
};

// wait for the join, the weapon list, the map and our player
for (let i = 0; i < 200 && !(accepted && weapons && world && state?.fullGameState.players?.[myId]?.joinState === 1); i++) await new Promise((r) => setTimeout(r, 50));
if (!state?.fullGameState.players?.[myId]) { console.error("never spawned"); console.error(serverLog.join("").slice(-3000)); process.exit(1); }
predictor = new Predictor(phys, world, weapons ?? { dataById: {} }, names.names);
predictor.reset(state.fullGameState.players[myId]);

// 20 Hz on absolute deadlines (the sim does the same)
let next = performance.now(), prevHeld: number[] = [];
const t0 = performance.now();
for (let t = 0; t < TICKS; t++) {
  next += 50;
  const { phase, frame } = inputFor(t, prevHeld);
  prevHeld = frame.held;
  phaseOfTick.set(t, phase);
  const s = perPhase.get(phase) ?? { ticks: 0, corrections: 0, firstDiff: "" };
  s.ticks++; perPhase.set(phase, s);
  const serverTick = lastServerTick + Math.max(1, t - lastEcho);
  predictor.step(t, [frame], serverTick);
  const f = [frame.subtick, [frame.held, frame.pressed, frame.released, frame.look, null, null]];
  ws.send(pack([lastServerTick - 1, 0, lastServerTick, 0, t, [f]]));
  const wait = next - performance.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}
await new Promise((r) => setTimeout(r, 300));
ws.close();
stop();

const st = predictor.stats;
console.log(JSON.stringify({
  ticks: st.ticks, checked: st.checked, corrections: st.corrections, noMatch: st.noMatch, replayed: st.replayed,
  correctionRate: +(st.corrections / Math.max(1, st.checked)).toFixed(4), maxError: +st.maxError.toFixed(4), seconds: +((performance.now() - t0) / 1000).toFixed(1),
}));
for (const [k, v] of perPhase) console.log(k.padEnd(14), "ticks", String(v.ticks).padStart(4), "corrections", String(v.corrections).padStart(4), v.firstDiff);
for (const d of diffs) console.log("  " + d);
process.exit(0);

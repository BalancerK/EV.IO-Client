// Headless timing check (M4 4.4): our client's network side and drawing clock against ev.io's OFFICIAL
// servers, without a browser. Seconds instead of minutes.
//
//   node tools/headless.ts
//
// 1. Makes a private room through ev.io's official matchmaker (POST /matchmaker/rooms, the request ev.io's
//    Private Game menu sends; no account, nobody else in it: the M4 rule) and joins it as a guest (uid 17,
//    no token) over a plain WebSocket.
// 2. Runs our real code on it: guards and decoder, the takeover and prediction (the UI Enhancer's sim
//    physics, loaded at runtime), the drawing thread's view clock and eye (eye.ts). Only the GPU is left out.
// 3. Models the browser's threads: the page samples input on its frames; the net worker predicts; the pose
//    reaches the drawing thread HOP ms later, which draws on its own frames, PHASE ms after the page's.
//    EVIO_PIPELINE=single samples and draws in one frame, as ev.io does: the difference is our threads' cost.
// 4. Plays a script: ev.io plays first (our canvas hidden, as before F8), then walk, stop, turn, walk while
//    turning, jump; and reports input-to-screen delay, uneven frames, corrections, how far the drawn world
//    is behind the newest server state, the server's echo time and packet arrival gaps.
//
// Options (env): EVIO_REGION (sin), EVIO_MAP_ID (93 Bishop), EVIO_BOTS (0), EVIO_FPS (144), EVIO_PHASE (ms,
// half a frame), EVIO_HOP (ms, 1), EVIO_PIPELINE (ours | single), EVIO_EVIO_SECONDS (3: ev.io plays first),
// EVIO_SECONDS (script length factor 1), EVIO_FRAMES=file.csv (every drawn frame);
// the room's own settings: EVIO_GRAVITY (0.07), EVIO_TIMESCALE (1), EVIO_DMG (1), EVIO_DOUBLE_TICKS=1.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { encode, decode } from "@msgpack/msgpack";
import schema from "../packages/protocol/schema/1-7-1.json" with { type: "json" };
import names from "../packages/physics/names/1-7-1.json" with { type: "json" };
import { emptyStateView, StateDecoder, type Schema, type StateView } from "../packages/protocol/src/decode.ts";
import { readStatePacket } from "../packages/client/src/guards.ts";
import { Takeover } from "../packages/client/src/takeover.ts";
import type { Physics } from "../packages/physics/src/predictor.ts";
import type { InputSample } from "../packages/client/src/input.ts";
import { SnapshotPacker, type PoseMessage } from "../packages/world/src/snapshot.ts";
import { ViewClock } from "../packages/world/src/view-clock.ts";
import { placeEye, poseLerp, type FpFrame } from "../packages/render/src/eye.ts";
import { readMapFile } from "../packages/assets/src/evformat.ts";
import { physicsGeometry } from "../packages/physics/src/geometry.ts";

const env = process.env;
const ROOT = path.resolve(import.meta.dirname, "..");
const SIM = env.EVIO_SIM ?? "C:/Users/Balan/OneDrive/Desktop/research-notes/EV.IO UI Enhancer/sim/";
const REGIONS: Record<string, string> = {
  atl: "https://ev-game-na.159.65.175.174.sslip.io",
  fra: "https://ev-game-eu.139.59.151.96.sslip.io",
  sin: "https://ev-game-asia.188.166.184.152.sslip.io",
};
const REGION = env.EVIO_REGION ?? "sin";
const FPS = Number(env.EVIO_FPS ?? 144), FRAME = 1000 / FPS;
const SINGLE = env.EVIO_PIPELINE === "single";
const PHASE = SINGLE ? 0 : Number(env.EVIO_PHASE ?? FRAME / 2), HOP = SINGLE ? 0 : Number(env.EVIO_HOP ?? 1);
const EVIO_FIRST = Number(env.EVIO_EVIO_SECONDS ?? 3) * 1000;
const K = Number(env.EVIO_SECONDS ?? 1);
const now = () => performance.timeOrigin + performance.now(); // ms since the epoch, as the takeover's clock

// ---------------------------------------------------------------- the room (official matchmaker)
async function makeRoom() {
  const params = { mapId: Number(env.EVIO_MAP_ID ?? 93), gameModeId: "deathmatch", duration: 4800, gravity: Number(env.EVIO_GRAVITY ?? 0.07), dmgMultiplier: Number(env.EVIO_DMG ?? 1), playerCount: 10, timeScale: Number(env.EVIO_TIMESCALE ?? 1),
    team1Lives: null, team2Lives: null, maxActivePlayers: null, botCount: Number(env.EVIO_BOTS ?? 0), botStrength: 1, killsToWin: null, doubleTicks: env.EVIO_DOUBLE_TICKS === "1",
    tournament: false, twitchStream: "", matchId: null };
  const r = await fetch(REGIONS[REGION] + "/matchmaker/rooms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ regionId: REGION, isPublic: false, params }), cache: "no-store" });
  if (!r.ok) throw new Error("the matchmaker answered " + r.status);
  return (await r.json()) as { id: string; connectionUrl: string };
}

// ---------------------------------------------------------------- our client's parts
const takeover = new Takeover(names.names, now);
takeover.official = true; // (always a room of ev.io's own servers)
takeover.evioClockRule = env.EVIO_SYNC === "consumed";
const decoder = new StateDecoder(schema as unknown as Schema);
const packer = new SnapshotPacker();
const clock = new ViewClock<Float32Array>();
let state: StateView = emptyStateView();
let localId: string | null = null;

async function loadParts() {
  const phys = (await import(pathToFileURL(path.join(SIM, "physics_extracted.js")).href)).default as Physics;
  await takeover.usePhysics(phys);
  takeover.setWeapons(JSON.parse(fs.readFileSync(path.join(SIM, "weapons.json"), "utf8")));
  return phys;
}
/** The map's collision world, the file cached in work/maps. */
async function useMap(phys: Physics, url: string) {
  const file = path.join(ROOT, "work/maps", path.basename(new URL(url).pathname));
  if (!fs.existsSync(file)) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, new Uint8Array(await (await fetch(url)).arrayBuffer())); }
  const g = physicsGeometry(readMapFile(new Uint8Array(fs.readFileSync(file))));
  takeover.useWorld(url, phys.buildPhysicsWorld(phys.classifyGeometry(g.vertices, g.indices, g.groupIds), 100));
}

// ---------------------------------------------------------------- the script
// seconds after the takeover -> input; look in ev.io's units (radians, as InputSample.look)
const TURN = 2.5; // rad/s
function script(t: number): { held: number[]; look: number; part: string } {
  const s = t / 1000 / K;
  if (s < 1) return { held: [], look: 0, part: "settle" };
  if (s < 4) return { held: [0], look: 0, part: "walk" };
  if (s < 5) return { held: [], look: 0, part: "stop" };
  if (s < 7) return { held: [], look: TURN, part: "turn" };
  if (s < 8) return { held: [], look: 0, part: "still" };
  if (s < 10) return { held: [0], look: TURN, part: "walk+turn" };
  if (s < 10.05) return { held: [0, 4], look: 0, part: "jump" };
  if (s < 12) return { held: [0], look: 0, part: "jump" };
  return { held: [], look: 0, part: "end" };
}
const SCRIPT_MS = 12000 * K;

// ---------------------------------------------------------------- run
interface Tick { tick: number; at: number; period: number; pos: number[]; prevPos: number[] }
interface Drawn { t: number; part: string; x: number; y: number; z: number; yaw: number; lerp: number; tick: number; behind: number; poseAge: number; inputs: number }

async function main() {
  const phys = await loadParts();
  const room = await makeRoom();
  console.log(`room: ${room.id} (private, official matchmaker, ${REGION}); pipeline ${SINGLE ? "single (as ev.io)" : `ours: page and drawing frames ${PHASE.toFixed(1)} ms apart, pose hop ${HOP} ms`}; ${FPS} fps`);
  const ws = new WebSocket(room.connectionUrl);
  ws.binaryType = "arraybuffer";
  let accepted = false, newestTick = 0, lastArrival = 0, mapReady: Promise<void> | null = null;
  const gaps: number[] = [], sentAt = new Map<number, number>(), echoes: number[] = [];
  const prevTicks = { a: 0, b: 0 };
  let clientTick = 0, playSent = false, fault = "";
  const signals: string[] = [];
  let maxSent = 0;
  const lookSum = [0, 0], lookAt = new Map<number, number[]>(), yawLog: { echo: number; look: number[]; yaw: number; pitch: number }[] = [];
  const rawEcho: { at: number; echo: number; buffered: number; sentMax: number }[] = [];
  const echoLog: { at: number; ms: number; sync: number; echo: number; sent: number; ours: number }[] = [];
  let received = 0, closedAt = "";
  const softDisconnects: number[] = [];
  const texts: string[] = [], joinAt = now();
  const arrivals: number[] = [], sends: number[] = [];
  const t0Ref = { t: 0 };
  ws.onmessage = (ev) => {
    const at = now();
    if (typeof ev.data === "string") {
      const m = ev.data;
      texts.push(`${(at - joinAt).toFixed(0)} ms: ${m.slice(0, 90)}`);
      if (m.startsWith("ID")) { localId = m.slice(2); ws.send(";" + JSON.stringify({ uid: 17, token: "", mmLobbyId: room.id, buildIdentifier: "1.6.4-release-no-obf", id: "", adminPass: "", isShareGame: false })); }
      else if (m.startsWith(";")) { accepted = m.startsWith(";1"); if (!accepted) fault = "join refused: " + m.slice(0, 60); }
      else if (m.startsWith("!")) {
        signals.push(m.slice(1));
        // SERVER_SOFT_DISCONNECT: as ev.io's NetSyncClientSession.tick, answer !3 and start again from the empty view
        if (m === "!0") { softDisconnects.push(at); ws.send("!3"); state = emptyStateView(); }
      }
      return;
    }
    received++; arrivals.push(at);
    if (lastArrival) gaps.push(at - lastArrival);
    lastArrival = at;
    const read = readStatePacket(decoder, state, new Uint8Array(ev.data as ArrayBuffer));
    if (!read.ok) { fault ||= read.reason; if (takeover.active) takeover.stop(); if (!read.result) return; }
    const packet = read.packet!;
    state = read.result!.state;
    const g = state.fullGameState;
    const url = g.roomParams?.mapUrl;
    if (url && !mapReady) mapReady = useMap(phys, new URL(url, "https://ev.io/").href);
    const echo = typeof packet[1] === "number" ? packet[1] : -1, sync = typeof packet[0] === "number" ? packet[0] : 0;
    rawEcho.push({ at, echo, buffered: ws.bufferedAmount, sentMax: maxSent });
    if (sentAt.has(echo)) { echoes.push(at - sentAt.get(echo)!); echoLog.push({ at, ms: at - sentAt.get(echo)!, sync, echo, sent: clientTick, ours: takeover.stats.localTick }); sentAt.delete(echo); }
    const me = localId ? g.players?.[localId] : null;
    if (me && lookAt.has(echo)) yawLog.push({ echo, look: lookAt.get(echo)!, yaw: me.yaw, pitch: me.pitch });
    takeover.onState(state, echo, sync, localId);
    const { buffer } = packer.pack(g);
    clock.push(buffer, sync);
    newestTick = buffer[0];
    prevTicks.a = prevTicks.b; prevTicks.b = state.tick ?? 0;
  };
  ws.onclose = (e) => { closedAt ||= `closed ${(now() - (t0Ref.t || now())).toFixed(0)} ms into the script (code ${e.code} ${e.reason})`; };
  const opened = new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error("the game socket failed")); });
  await opened;
  const until = async (cond: () => boolean, ms: number, what: string) => { const end = now() + ms; while (!cond()) { if (fault) throw new Error(fault); if (now() > end) throw new Error("timed out: " + what); await new Promise((r) => setTimeout(r, 5)); } };
  await until(() => accepted && !!mapReady, 15000, "join and the map's address");
  await mapReady;

  // ev.io's stand-in before the takeover: its input packets (idle, the first with "play"), one per tick
  const evioPacket = () => {
    const frame = [1, [[], [], [], [0, 0], [], playSent ? { 4: 0 } : { 0: true, 4: 0 }]];
    playSent = true;
    const p = encode([prevTicks.a, 0, prevTicks.b, 0, ++clientTick, [frame]]);
    sentAt.set(clientTick, now()); sends.push(now()); maxSent = Math.max(maxSent, clientTick);
    takeover.onEvioSent(p.slice().buffer);
    ws.send(p as Uint8Array<ArrayBuffer>);
  };
  const evioStart = now();
  while (now() - evioStart < EVIO_FIRST || !takeover.start(state, localId)) {
    if (fault) throw new Error(fault);
    if (now() - evioStart > EVIO_FIRST + 15000) throw new Error("no takeover: " + takeover.stats.ready);
    while (clientTick < Math.floor((now() - evioStart) / 50) + 1) evioPacket();
    await new Promise((r) => setTimeout(r, 5));
  }
  console.log(`takeover after ${((now() - evioStart) / 1000).toFixed(1)} s of ev.io playing (drawing hidden: the world clock not run)`);

  const receivedBefore = received;
  // the frame loops: page frames sample and predict; drawing frames place the eye and run the world clock
  const t0 = now();
  t0Ref.t = t0;
  let nextPage = t0, nextDraw = t0 + PHASE, yaw = 0;
  const poses: { at: number; pose: PoseMessage }[] = [];
  const ticks: Tick[] = [];
  let pose: PoseMessage | null = null, crouchTick = -1, poseTick = -1, inputsSinceDraw = 0, lastPart = "";
  const drawn: Drawn[] = [], partStart: Record<string, number> = {};
  const camera = { position: { x: 0, y: 0, z: 0, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } }, rotation: { x: 0, y: 0, set(x: number, y: number) { this.x = x; this.y = y; } } };
  while (now() - t0 < SCRIPT_MS) {
    if (fault) throw new Error(fault);
    const t = now();
    if (t >= nextPage) {
      const dt = nextPage === t0 ? 0 : FRAME;
      nextPage += FRAME;
      const s = script(t - t0);
      if (s.part !== lastPart) { partStart[s.part] ??= t; lastPart = s.part; }
      const sample: InputSample = { held: s.held, pressed: [], released: [], look: [s.look * dt / 1000, 0] };
      yaw += sample.look[0];
      lookSum[0] += sample.look[0]; lookSum[1] += sample.look[1];
      const r = takeover.frame(sample);
      for (const p of r?.packets ?? []) { const d = decode(p) as unknown[]; sentAt.set(d[4] as number, t); maxSent = Math.max(maxSent, d[4] as number); lookAt.set(d[4] as number, [...lookSum]); if (!env.EVIO_NOSEND) ws.send(p as Uint8Array<ArrayBuffer>); }
      if (r?.pose && (r.pose as PoseMessage).type === "pose") { const ps = r.pose as PoseMessage; poses.push({ at: t + HOP, pose: ps }); if (ps.tick !== ticks.at(-1)?.tick) ticks.push({ tick: ps.tick, at: ps.at, period: ps.period, pos: ps.cur.position as unknown as number[], prevPos: ps.prev.position as unknown as number[] }); }
      inputsSinceDraw++;
      if (SINGLE) nextDraw = t; // drawn in the same frame
    }
    if (t >= nextDraw) {
      nextDraw = SINGLE ? Infinity : nextDraw + FRAME;
      while (poses.length && poses[0].at <= t) pose = poses.shift()!.pose;
      clock.frame(t);
      if (pose) {
        const lerp = poseLerp(pose, t), newTick = pose.tick !== poseTick;
        poseTick = pose.tick;
        if (newTick && pose.cur.crouching !== pose.prev.crouching) crouchTick = pose.tick;
        const f: FpFrame = { cur: pose.cur, prev: pose.prev, tick: pose.tick, lerp, newTick, timeScale: 1, yaw: pose.yaw, pitch: pose.pitch, held: new Set(pose.held) };
        placeEye(camera, f, crouchTick);
        const p = camera.position;
        drawn.push({ t: t - t0, part: script(t - t0).part, x: p.x, y: p.y, z: p.z, yaw: camera.rotation.y, lerp, tick: pose.tick, behind: newestTick - (clock.view1?.[0] ?? newestTick), poseAge: t - pose.at, inputs: inputsSinceDraw });
      }
      inputsSinceDraw = 0;
    }
    await new Promise((r) => (env.EVIO_SPIN ? setTimeout(r, Number(env.EVIO_SPIN)) : setImmediate(r)));
  }
  ws.close();
  console.log("last arrivals (ms from the script's start):", arrivals.slice(-6).map((a) => (a - t0).toFixed(0)).join(" "), "| last stand-in sends:", sends.slice(-3).map((a) => (a - t0).toFixed(0)).join(" "));
  console.log("room settings we play by:", JSON.stringify(takeover.stats.room));
  if (env.EVIO_TEXTS) console.log("text messages:\n  " + texts.join("\n  "));
  console.log(`soft disconnects (the server's !0): ${softDisconnects.length ? softDisconnects.map((a) => ((a - t0) / 1000).toFixed(2) + " s").join(", ") + " (from the script's start)" : "none"}`);
  console.log("first / last state packet:", (arrivals[0] - joinAt).toFixed(0), "/", (arrivals.at(-1)! - joinAt).toFixed(0), "ms after connecting");
  console.log(`state packets: ${receivedBefore} before the takeover, ${received - receivedBefore} during the script; our joinState ${localId ? state.fullGameState.players?.[localId]?.joinState : "-"}; socket ${closedAt || "open"}`);
  if (signals.length) console.log("server signals (!):", [...new Set(signals)].join(", "));
  report(drawn, partStart, t0, gaps, echoes);
  // the mouse to the server: our look sent against the yaw the server gave us, over the whole script
  if (yawLog.length > 10) {
    const a = yawLog[0], b = yawLog.at(-1)!;
    const unwrap = (xs: number[]) => { const o = [xs[0]]; for (let i = 1; i < xs.length; i++) { let d = xs[i] - xs[i - 1]; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; o.push(o[i - 1] + d); } return o; };
    const yaws = unwrap(yawLog.map((x) => x.yaw));
    const resid = yawLog.map((x, i) => yaws[i] - yaws[0] - (x.look[0] - a.look[0]));
    if (env.EVIO_YAW) for (let i = 0; i < yawLog.length; i++) if (Math.abs(resid[i]) > 0.001 || (i > 0 && Math.abs(resid[i - 1]) > 0.001)) console.log(`  echo ${yawLog[i].echo}: server - ours ${resid[i].toFixed(4)} rad (${(resid[i] / (TURN / 20)).toFixed(2)} ticks of turning); sent look ${(yawLog[i].look[0] - a.look[0]).toFixed(4)}`);
    console.log(`mouse to the server: look sent ${(b.look[0] - a.look[0]).toFixed(4)} rad, the server's yaw moved ${(yaws.at(-1)! - yaws[0]).toFixed(4)} rad (ratio ${((yaws.at(-1)! - yaws[0]) / (b.look[0] - a.look[0])).toFixed(4)}); per echoed tick the server's yaw minus ours: max ${Math.max(...resid.map(Math.abs)).toFixed(5)} rad over ${yawLog.length} ticks`);
  }
  // the server's echo of our ticks, second by second: how late the server applies our input, and its sync
  const scriptEchoes = rawEcho.filter((x) => x.at >= t0).map((x) => x.sentMax - x.echo);
  const behindSecs = new Set(rawEcho.filter((x) => x.at >= t0 && x.sentMax - x.echo < -1).map((x) => Math.floor((x.at - t0) / 1000))).size;
  console.log(`behind the server's clock (our lead under -1 tick, its input for a tick late): in ${behindSecs} of ${Math.round(SCRIPT_MS / 1000)} s, lowest lead ${Math.min(...scriptEchoes)} ticks; stalls over 250 ms: ${gaps.filter((g) => g > 250).length}`);
  if (env.EVIO_TABLE) console.log("second: echo ms (median / max), sync (min..max), our tick - echoed tick");
  for (let sec = -Math.ceil(EVIO_FIRST / 1000); env.EVIO_TABLE && sec < SCRIPT_MS / 1000; sec++) {
    const e = echoLog.filter((x) => x.at - t0 >= sec * 1000 && x.at - t0 < (sec + 1) * 1000);
    const raw = rawEcho.filter((x) => x.at - t0 >= sec * 1000 && x.at - t0 < (sec + 1) * 1000);
    const repeats = raw.filter((x, i) => i > 0 && x.echo === raw[i - 1].echo).length;
    // our lead: the highest tick we had sent when the state came, minus the tick it echoes
    const lead = raw.map((x) => x.sentMax - x.echo);
    const rawNote = raw.length ? ` [${raw.length} states, ${repeats} repeat the echo before; lead ${Math.min(...lead)}..${Math.max(...lead)} ticks, unsent bytes max ${Math.max(...raw.map((x) => x.buffered))}]` : " [no state]";
    if (!e.length) { console.log(`  ${String(sec).padStart(3)}: no echo${rawNote}`); continue; }
    console.log(`  ${String(sec).padStart(3)}: ${median(e.map((x) => x.ms)).toFixed(0)} / ${Math.max(...e.map((x) => x.ms)).toFixed(0)} ms, sync ${Math.min(...e.map((x) => x.sync))}..${Math.max(...e.map((x) => x.sync))}${rawNote}`);
  }
  smoothness(drawn, ticks, t0);
  if (env.EVIO_FRAMES) fs.writeFileSync(env.EVIO_FRAMES, "t,part,x,y,z,yaw,lerp,tick,behind,poseAge,inputs\n" + drawn.map((d) => [d.t.toFixed(2), d.part, d.x.toFixed(4), d.y.toFixed(4), d.z.toFixed(4), d.yaw.toFixed(5), d.lerp.toFixed(3), d.tick, d.behind, d.poseAge.toFixed(1), d.inputs].join(",")).join("\n"));
}

// ---------------------------------------------------------------- the report
const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const pct = (a: number[], q: number) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0; };

function report(drawn: Drawn[], partStart: Record<string, number>, t0: number, gaps: number[], echoes: number[]) {
  const st = takeover.stats;
  console.log(`prediction: ${st.corrections} corrections in ${st.checked} checked ticks (${(100 * st.corrections / Math.max(1, st.checked)).toFixed(2)} %), max error ${st.maxError} m, ${st.starved} ticks without a state, ${st.skipped} skipped`);
  const fg = drawn.slice(1).map((d, i) => d.t - drawn[i].t);
  console.log(`our own loop: drawn frame gaps max ${Math.max(...fg).toFixed(1)} ms, over 20 ms: ${fg.filter((g) => g > 20).length} (a stall of ours would show here too)`);
  console.log(`network: packet gaps median ${median(gaps).toFixed(0)} ms, 99th ${pct(gaps, 0.99).toFixed(0)} ms, max ${Math.max(...gaps).toFixed(0)} ms, over 250 ms: ${gaps.filter((g) => g > 250).length}; server echo of our ticks median ${median(echoes).toFixed(0)} ms, 95th ${pct(echoes, 0.95).toFixed(0)} ms`);
  // the drawn world: how many states behind the newest (the drawing pause before the takeover, then steady)
  const firstSecond = drawn.filter((d) => d.t < 1000), rest = drawn.filter((d) => d.t >= 1000);
  console.log(`world drawn behind the newest state: first second max ${Math.max(0, ...firstSecond.map((d) => d.behind))} states, after it median ${median(rest.map((d) => d.behind))}, max ${Math.max(0, ...rest.map((d) => d.behind))}`);
  // delays: from the page frame where the input changed to the first drawn frame showing it
  const at = (part: string) => (partStart[part] ?? NaN) - t0;
  const firstAfter = (from: number, test: (d: Drawn, i: number) => boolean) => { const i = drawn.findIndex((d, i) => d.t >= from && i > 0 && test(d, i)); return i < 0 ? NaN : drawn[i].t - from; };
  const moved = (d: Drawn, i: number) => Math.hypot(d.x - drawn[i - 1].x, d.z - drawn[i - 1].z) > 0.001;
  const turned = (d: Drawn, i: number) => Math.abs(d.yaw - drawn[i - 1].yaw) > 1e-6;
  const ms = (x: number) => (Number.isFinite(x) ? x.toFixed(1) + " ms" : "never");
  console.log(`delay to the screen: walk starts ${ms(firstAfter(at("walk"), moved))}, stops ${ms(firstAfter(at("stop"), (d, i) => !moved(d, i)))}; turn starts ${ms(firstAfter(at("turn"), turned))}, stops ${ms(firstAfter(at("still"), (d, i) => !turned(d, i)))}`);
  // evenness: per drawn frame, the step against the part's median step (frames 2 s into walking / turning)
  const even = (part: string, from: number, len: number, step: (d: Drawn, i: number) => number) => {
    const idx = drawn.map((d, i) => i).filter((i) => i > 0 && drawn[i].part === part && drawn[i].t >= at(part) + from && drawn[i].t < at(part) + from + len);
    const steps = idx.map((i) => step(drawn[i], i) / (drawn[i].t - drawn[i - 1].t));
    const m = median(steps);
    const off = idx.filter((_, k) => Math.abs(steps[k] - m) > 0.5 * m);
    const still = idx.filter((_, k) => steps[k] < 0.1 * m).length, jumps = idx.filter((_, k) => steps[k] > 1.5 * m).length;
    const inputs = off.map((i) => drawn[i].inputs);
    return `${off.length} of ${idx.length} frames off by over 50 % (still ${still}, double ${jumps}; their page samples: ${[0, 1, 2, 3].map((n) => `${n}: ${inputs.filter((x) => (n === 3 ? x >= 3 : x === n)).length}`).join(", ")}), median ${(m * 1000).toFixed(3)}/s`;
  };
  console.log(`walking (position): ${even("walk", 1000 * K, 2000 * K, (d, i) => Math.hypot(d.x - drawn[i - 1].x, d.z - drawn[i - 1].z))}`);
  console.log(`turning (yaw):      ${even("turn", 300 * K, 1500 * K, (d, i) => Math.abs(d.yaw - drawn[i - 1].yaw))}`);
  console.log(`walk+turn (yaw):    ${even("walk+turn", 300 * K, 1500 * K, (d, i) => Math.abs(d.yaw - drawn[i - 1].yaw))}`);
  console.log(`walk+turn (pos):    ${even("walk+turn", 300 * K, 1500 * K, (d, i) => Math.hypot(d.x - drawn[i - 1].x, d.z - drawn[i - 1].z))}`);
  const lerps = drawn.filter((d) => d.part === "walk").map((d) => d.lerp);
  console.log(`pose: lerp over 1 (extrapolating) in ${lerps.filter((l) => l > 1).length} of ${lerps.length} walking frames, at the 1.5 cap in ${lerps.filter((l) => l >= 1.5).length}; pose age median ${median(drawn.map((d) => d.poseAge)).toFixed(1)} ms`);
}

/**
 * Drawing against the ideal path: the predicted tick positions, each reached one period after its tick's
 * time (drawn one tick behind, as ev.io), joined by straight lines; known in full only after the run, so
 * it never extrapolates. Walls, speed and turning are in the path; what is left is the drawing's timing.
 */
function smoothness(drawn: Drawn[], ticks: Tick[], t0: number) {
  if (ticks.length < 3) return;
  // the path's points: tick k's position at its time + its period (where lerp reaches 1)
  const pts = ticks.map((k) => ({ t: k.at + k.period - t0, p: k.pos }));
  const ideal = (t: number) => {
    let i = pts.findIndex((q) => q.t >= t);
    if (i <= 0) return null;
    const a = pts[i - 1], b = pts[i], f = (t - a.t) / (b.t - a.t);
    return [a.p[0] + (b.p[0] - a.p[0]) * f, a.p[2] + (b.p[2] - a.p[2]) * f];
  };
  const parts = new Map<string, { n: number; off: number; back: number; err: number[] }>();
  for (let i = 1; i < drawn.length; i++) {
    const d = drawn[i], e = drawn[i - 1];
    const i1 = ideal(d.t), i0 = ideal(e.t);
    if (!i1 || !i0) continue;
    const ds = [d.x - e.x, d.z - e.z], is = [i1[0] - i0[0], i1[1] - i0[1]];
    const dl = Math.hypot(ds[0], ds[1]), il = Math.hypot(is[0], is[1]);
    const r = parts.get(d.part) ?? { n: 0, off: 0, back: 0, err: [] };
    r.n++;
    if (il > 0.002 || dl > 0.002) {
      if (Math.abs(dl - il) > 0.5 * Math.max(il, 0.002)) r.off++;
      if (ds[0] * is[0] + ds[1] * is[1] < 0) r.back++;
    }
    r.err.push(Math.hypot(d.x - i1[0], d.z - i1[1]));
    parts.set(d.part, r);
  }
  console.log("against the ideal path (the predicted ticks evenly in time):");
  for (const [part, r] of parts) console.log(`  ${part.padEnd(10)} ${r.off} of ${r.n} frames' steps off by over 50 %, ${r.back} stepping back; distance from the path median ${(1000 * median(r.err)).toFixed(1)} mm, max ${(1000 * Math.max(...r.err)).toFixed(1)} mm`);
}

main().then(() => process.exit(0), (e) => { console.error("Error:", e?.message ?? e); process.exit(1); });

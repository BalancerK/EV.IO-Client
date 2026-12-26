// Takeover check (M3 step 3.2): our client plays a harness custom lobby itself. ev.io's client joins,
// then sleeps; our overlay reads real keys and mouse (Playwright's, trusted events), predicts with
// ev.io's movement code (loaded at runtime from the extension copy's sim/) and sends the input. It
// reports how often the server disagreed with the prediction, then gives the game back (F8) and
// checks that ev.io's client plays again.
//
//   EVIO_BROWSER=".../msedge.exe" node tools/takeover-check.ts
//   EVIO_MAP (Winter-Evasion)  EVIO_BOTS (2)  EVIO_SECONDS (40)
//   EVIO_BOT_DAMAGE (0: harmless bots), EVIO_BOT_LEVEL (1-10), EVIO_ROUND_TICKS (a short match), EVIO_GAME_MODE (from the next game)
//   EVIO_SIM ("gravity=8,…": the server's own settings, before we play)  EVIO_HIDE_HUD=1 (ev.io's HUD hidden at F8)
//   EVIO_BASELINE=1: no takeover: ev.io's own client plays the same route, and its corrections are
//   counted from its console ("Prediction diverged ..."), for comparison
//   EVIO_PHASES=fps (with EVIO_UNCAPPED=1): frames a second while walking and turning, ours (the render
//   worker's) or, with EVIO_BASELINE=1, ev.io's (the page's frames; our hidden canvas does not draw).
//   EVIO_CORES=n: the browser held to n CPU cores (a low-end PC; Chrome's CPU throttling misses workers)
//   EVIO_BUFFER: the sim's inputBufferDepth for this lobby (its default 0 simulates a client tick on
//   its first packet, carrying the tick's later frames to the next one; ev.io's client would see the
//   same corrections)
//
// Uses the built client in dist/viewer (`npm run viewer:build`). Everything the page loads from us
// comes through https://ev.io/__evio_client/, answered inside the browser (no local network).
import { WATCH } from "./helper-watch.ts";
import { execFile } from "node:child_process";
import { readInputConfig, readViewSettings } from "../packages/client/src/input.ts";
import fs from "node:fs";
import path from "node:path";
import { pullRecorder, RECORDER_PATCH, recorderScript } from "./recorder.ts";
import { HOOK as TRAFFIC, printTraffic } from "./gpu-hook.ts";
import { CAMERA_PATCH, HARMLESS_BOTS, JITTER, openOfficialPrivate, type FilePatch, joinCustomLobby, launchWithExtension, makeHarnessExtension, openCustomLobby, root } from "./harness.ts";

const map = process.env.EVIO_MAP || "Winter-Evasion";
const bots = Number(process.env.EVIO_BOTS ?? 2);
const seconds = Number(process.env.EVIO_SECONDS || 40);
const baseline = process.env.EVIO_BASELINE === "1";
const dist = path.join(root, "dist/viewer");
const built = (f: string) => fs.readFileSync(path.join(dist, f), "utf8");
const outDir = path.join(root, "work/shots", process.env.EVIO_RUN ?? "") /* EVIO_RUN=name: its own pictures and extension copy, so runs can go side by side */;
fs.mkdirSync(outDir, { recursive: true });
const codeBase = "https://ev.io/__evio_client/";
/** ev.io takes stored settings as they are: the ones not given need its defaults, or its page breaks. */
function fullSettings(given: Record<string, unknown>) {
  const v = readViewSettings(null), { zooms, ...view } = v;
  return { masterVolume: 0.5, ambientVolume: 0.5, uiScale: 1, primaryWeaponId: 4, ...view, ...zooms, inputs: readInputConfig(null), ...given };
}
const initScript = `if (window.top === window) {\nglobalThis.__EVIO_CLIENT__ = ${JSON.stringify({ codeBase, physicsBase: codeBase + "sim/", mode: "off", harness: true, diagnose: true, catchUp: process.env.EVIO_CATCHUP !== "0" })};\n${built("overlay.js")}\n}`;

// bots never fire, unless a run lets them (EVIO_BOT_DAMAGE > 0, for deaths: step 3.7b)
// EVIO_DEBUG_SIM: count the bots' fire frames and the hits they land (globalThis.__botDebug in the sim's worker)
const BOT_DEBUG: FilePatch[] = process.env.EVIO_DEBUG_SIM ? [
  { file: "sim/bundle.js", from: "      if (fire) held.push(5);\n      return [dtSeconds, [held, pressed, [], lookDelta]];", to: "      if (fire) held.push(5);\n      if (fire) { const d = (globalThis.__botDebug ??= { fire: 0, hits: 0, targets: {} }); d.fire++; d.targets[ai3.targetId] = (d.targets[ai3.targetId] || 0) + 1; }\n      return [dtSeconds, [held, pressed, [], lookDelta]];" },
  { file: "sim/bundle.js", from: "    if (!victim || victim.deathStateTimer > 0 || victim.healthPoints <= 0) return;\n    const baseDmg = WEAPON_DMG[shooter.equippedWeaponId];", to: "    if (!victim || victim.deathStateTimer > 0 || victim.healthPoints <= 0) return;\n    const baseDmg = WEAPON_DMG[shooter.equippedWeaponId];\n    { const d = (globalThis.__botDebug ??= { fire: 0, hits: 0, targets: {} }); if (sessions.get(shooter._ownerSid)?.isBot) d.hits++; }" },
] : [];
// EVIO_RECORDER=heavy|light: the official session's recorder in ev.io's page (its cost: run with EVIO_BASELINE=1, EVIO_PHASES=fps)
// the "portal" and "bomb" phases: the sim copy puts the player in front of the map's first portal, or a planted bomb in front of them
const PLACE: FilePatch = { file: "sim/bundle.js", from: "        applyMapTeleporters(ps2, physics_world_default.teleporters,", to: `        if (globalThis.__place) { globalThis.__place = false; const t = physics_world_default.teleporters.find((q) => q.Qcnqzx4.length > 0), d = t.Quwa9s1 + 1.8, a = ps2.Qqg4go0; ps2.Qdsukt4.x = t.Qdsukt4.x + Math.sin(a) * d; ps2.Qdsukt4.y = t.Qdsukt4.y - 1; ps2.Qdsukt4.z = t.Qdsukt4.z + Math.cos(a) * d; ps2.Qu5q59u = -1; }
        if (globalThis.__shove && !ps2.Q9t2fit) { globalThis.__shove = false; ps2.Qdsukt4.x += 100; }
        if (globalThis.__layBomb && match.bomb) { globalThis.__layBomb = false; match.bomb.carrier = null; match.bomb.plantedAt = serverTick; match.bomb.pos = { x: ps2.Qdsukt4.x - Math.sin(ps2.Qqg4go0) * 6, y: ps2.Qdsukt4.y + 1, z: ps2.Qdsukt4.z - Math.cos(ps2.Qqg4go0) * 6 }; }
        applyMapTeleporters(ps2, physics_world_default.teleporters,` };
// phases that set a scene up: worker.evaluate puts a function in __hook, run once in the sim copy's next match tick
const HOOK: FilePatch = { file: "sim/bundle.js", from: "  function tickMatch(sessions) {", to: `  function tickMatch(sessions) {
    if (globalThis.__hook) { const f = globalThis.__hook; globalThis.__hook = null; try { globalThis.__hookResult = f({ sessions, match, world: physics_world_default, me: [...sessions.values()].find((s) => s.accepted && !s.isBot), bots: [...sessions.values()].filter((s) => s.accepted && s.isBot), giveBomb: _giveBomb, infect: setInfected, pickups: _pickupState, newRound: () => startNewRound(sessions), brAgain: () => brBeginWaiting(sessions, true), switchMap: typeof switchMap === "function" ? switchMap : null, tick: _live.globalTick || 0,
      move: (s, x, y, z) => { const p = s.playerState; Object.assign(p.position, { x, y, z }); if (p._ps) { Object.assign(p._ps.Qdsukt4, { x, y, z }); } } }) ?? "ok"; } catch (e) { globalThis.__hookResult = "error " + e.message; } }` };
// the "ammo" phase: every gun empty, no reserve (the sim itself never lets a gun run dry)
const EMPTY: FilePatch = { file: "sim/bundle.js", from: "    if (WEAPON_MELEE[nid]) return { reserve: 999999, magazine: 999999 };", to: "    if (globalThis.__empty && !WEAPON_MELEE[nid]) return { reserve: 0, magazine: 0 };\n    if (WEAPON_MELEE[nid]) return { reserve: 999999, magazine: 999999 };" };
// EVIO_DUST=1: the sim copy's maps have drifting dust (no map of ev.io's list has it now)
const DUST: FilePatch = { file: "sim/bundle.js", from: "  function currentMapEffects() {", to: "  function currentMapEffects() {\n    return { lightning: false, rain: false, snow: false, dust: true, wind: false };" };
// ev.io's HUD as the page has it: place, shown or not, classes, text
const HUD = `JSON.stringify([...document.querySelectorAll("#game_hud, #game_hud *, #canvas, #minimap_canvas, #canvas_crosshair, #chat-window, #killMessagesDiv, #vignetteDiv, #speedLinesDiv, body > *")].filter((e) => !e.id.startsWith("evio-client") && !["SCRIPT", "STYLE", "LINK"].includes(e.tagName)).map((e, i) => { const s = getComputedStyle(e), r = e.getBoundingClientRect(); return [e.id || e.className || e.tagName + i, s.display === "none" ? "hidden" : s.visibility + " o" + s.opacity + " z" + s.zIndex + " " + [r.x, r.y, r.width, r.height].map(Math.round), String(e.className).slice(0, 60), e.children.length ? "" : (e.textContent || "").slice(0, 40)]; }))`;
const recorder = process.env.EVIO_RECORDER as "heavy" | "light" | undefined;
// EVIO_JITTER=period,min,max (ms): the sim's packets held back in bursts, as an official server's arrive
const jitter = process.env.EVIO_JITTER ? process.env.EVIO_JITTER.split(",").map(Number) : null;
// EVIO_HELPER=1: ev.io's own client only as a helper, as in the extension; 0: whole, but watched (evcost)
const lite = process.env.EVIO_HELPER;
// EVIO_SKIN=field=model URL: everyone's gun has this skin (the "skin" phase, with EVIO_GUN: the weapon's id)
const [skinField, skinModel] = (process.env.EVIO_SKIN ?? "").split("=");
const SKIN: FilePatch = { file: "sim/bundle.js", from: "roster.push({ user: s2.sessionId, field: PROP_KEY_SKIN_URL, value: s2.skinUrl });", to: `roster.push({ user: s2.sessionId, field: PROP_KEY_SKIN_URL, value: s2.skinUrl }); roster.push({ user: s2.sessionId, field: ${JSON.stringify(skinField)}, value: ${JSON.stringify(skinModel)} });` };
const ext = makeHarnessExtension("harness-ext-takeover" + (process.env.EVIO_RUN ? "-" + process.env.EVIO_RUN : ""), [...(recorder ? [RECORDER_PATCH] : []), CAMERA_PATCH], [...(skinModel ? [SKIN] : []), ...(Number(process.env.EVIO_BOT_DAMAGE) > 0 ? [] : [HARMLESS_BOTS]), ...(/boss|specnext|portal|bomb|glide/.test(process.env.EVIO_PHASES ?? "") ? [PLACE] : []), HOOK, ...(/ammo/.test(process.env.EVIO_PHASES ?? "") ? [EMPTY] : []), ...(process.env.EVIO_DUST === "1" ? [DUST] : []), ...BOT_DEBUG, ...(jitter ? [JITTER] : [])]);
const simFiles = new Set(["three.core.min.js", "three.module.min.js", "physics_extracted.js"]);
// EVIO_HEADLESS=1: no window (a Chromium with extensions, e.g. Playwright's own)
const { ctx, profile } = await launchWithExtension(ext, process.env.EVIO_HEADLESS === "1");
await ctx.route(codeBase + "**", (route) => {
  const parts = new URL(route.request().url()).pathname.split("/"), name = parts.pop()!;
  if (parts.at(-1) === "sim" && simFiles.has(name)) return route.fulfill({ status: 200, contentType: "text/javascript", body: fs.readFileSync(path.join(ext, "sim", name), "utf8") });
  if (!/^(live|render|hud)-worker\.js$/.test(name)) return route.fulfill({ status: 404 });
  // EVIO_DRIFT=n: our ticks start n ahead of ev.io's, as after a long game (its clock runs on its own while it sleeps)
  let body = built(name);
  if (name === "live-worker.js" && process.env.EVIO_DRIFT) { const was = body; body = body.replace(/localTick\s*=\s*this\.evioTick/, `localTick=this.evioTick+${Number(process.env.EVIO_DRIFT)}`); if (body === was) throw new Error("EVIO_DRIFT: the takeover's start was not found"); }
  // EVIO_LOSE="regex:n": each file whose address matches fails n times in our workers (a bad connection)
  if (process.env.EVIO_LOSE && name !== "hud-worker.js") { const [re, n] = process.env.EVIO_LOSE.split(/:(?=\d+$)/); body = `{ const f = self.fetch, left = {}; self.__lost = []; self.fetch = (u, o) => { const k = String(u?.url ?? u); if (new RegExp(${JSON.stringify(re)}).test(k) && (left[k] ??= ${Number(n)}) > 0) { left[k]--; self.__lost.push(k.split("/").pop()); return Promise.reject(new TypeError("lost by the check")); } return f.call(self, u, o); }; }\n` + body; }
  // EVIO_PATCH="from=>to": one text of the render worker replaced, to try a variant
  if (name === "render-worker.js" && process.env.EVIO_TRAFFIC === "1") body = TRAFFIC + body;
  if (name === "render-worker.js" && process.env.EVIO_PATCH) for (const x of process.env.EVIO_PATCH.split(";;")) { const [from, to] = x.split("=>"); if (!body.includes(from)) throw new Error("EVIO_PATCH: not found: " + from); body = body.replaceAll(from, to); }
  return route.fulfill({ status: 200, contentType: "text/javascript", body });
});

const state = (page: import("playwright").Page) => page.evaluate(() => {
  const g = globalThis as any;
  return { ...g.__evioClient?.takeoverState, render: g.__evioClient?.stats.render?.status, fps: g.__evioClient?.stats.render?.fps, error: g.__evioClientError, lock: document.pointerLockElement?.id ?? null };
});
let exitCode = 0;
try {
  // EVIO_START_MODE: the game mode from the first join (EVIO_GAME_MODE changes it only from the next game,
  // which ev.io's client does not read: it takes the mode at join)
  if (lite !== undefined) await ctx.addInitScript({ content: WATCH(lite === "1") });
  if (recorder) await ctx.addInitScript({ content: recorderScript(recorder === "heavy") });
  // EVIO_LANG=es-ES: the browser's language, for ev.io's and our translated texts
  await ctx.addInitScript({ content: "{ const s = WebSocket.prototype.send; WebSocket.prototype.send = function (d) { if (d instanceof ArrayBuffer || ArrayBuffer.isView(d)) globalThis.__gameSocket = this; if (typeof d === 'string' && d[0] === '!') (globalThis.__signals ??= []).push(d); return s.call(this, d); }; }" });
  if (process.env.EVIO_LANG) await ctx.addInitScript({ content: `Object.defineProperty(navigator, "language", { get: () => ${JSON.stringify(process.env.EVIO_LANG)} });` });
  if (jitter) await ctx.addInitScript({ content: `globalThis.__evioJitter = ${JSON.stringify(jitter)};` });
  if (process.env.EVIO_LOSE) await ctx.addInitScript({ content: `try { localStorage.setItem("evioAssetCache", "0"); } catch {}` }); // (else the files come from the cache)
  // EVIO_SETTINGS: ev.io's stored settings (localStorage "ev_settings_k", ev.io's format) before ev.io loads
  if (process.env.EVIO_SETTINGS) await ctx.addInitScript({ content: `if (location.hostname === "ev.io" && window.top === window && !sessionStorage.getItem("evioSettingsSet")) { localStorage.setItem("ev_settings_k", ${JSON.stringify(JSON.stringify(fullSettings(JSON.parse(process.env.EVIO_SETTINGS))))}); sessionStorage.setItem("evioSettingsSet", "1"); }` });
  // EVIO_OFFICIAL=1: a private room on ev.io's official servers, made through ev.io's own menu as a guest
  // (only the harness is in it; EVIO_START_MODE picks ev.io's mode id). There is no sim: its settings are skipped
  const official = process.env.EVIO_OFFICIAL === "1";
  const { page, worker } = official
    ? { page: await openOfficialPrivate(ctx, { initScript, bots, mode: process.env.EVIO_START_MODE, map: process.env.EVIO_OFFICIAL_MAP, shots: path.join(root, "work") }), worker: null }
    : await openCustomLobby(ctx, "evio-client-takeover", map, initScript, process.env.EVIO_START_MODE ? { gameMode: process.env.EVIO_START_MODE } : {});
  page.on("console", (m) => { if (/evio-client|error/i.test(m.text())) console.error("[page]", m.text().slice(0, /evio-client tree/.test(m.text()) ? 4000 : 300)); });
  page.on("pageerror", (e) => console.error("[page error]", String(e.stack ?? e).slice(0, 600)));
  const t0run = Date.now(), since = () => ((Date.now() - t0run) / 1000).toFixed(1) + " s";
  page.on("crash", () => console.error("[page crashed]", since()));
  page.on("close", () => console.error("[page closed]", since()));
  ctx.on("close", () => console.error("[browser context closed]", since()));
  ctx.browser()?.on("disconnected", () => console.error("[browser disconnected]", since()));
  for (const w of page.workers()) w.on("close", () => console.error("[worker closed]", w.url().slice(-40), since()));
  page.on("worker", (w) => w.on("close", () => console.error("[worker closed]", w.url().slice(-40), since())));
  await page.evaluate(() => { const l: number[][] = (globalThis as any).__longTasks = []; new PerformanceObserver((o) => { for (const e of o.getEntries()) if (e.duration > 60) l.push([Math.round(performance.timeOrigin + e.startTime), Math.round(e.duration)]); }).observe({ entryTypes: ["longtask"] }); });
  if (official) {
    // never in a room with other people: ev.io's home page joins a public game behind its menu, and "CLICK TO PLAY"
    // can be that game's. Our private room has just started: its first state is one of its first ticks
    await page.waitForFunction(() => (globalThis as any).__evioClient?.stats?.live?.packets >= 40, null, { timeout: 30000 });
    const first = await page.evaluate(() => Number(/tick (\d+)$/.exec((globalThis as any).__evioClient.stats.live.openLog?.[0] ?? "")?.[1] ?? NaN));
    if (!(first <= 100)) throw new Error(`not our new private room (its first tick was ${first}): stopped before joining`);
  }
  console.error("graphics:", await page.evaluate(async () => { const i = (await (navigator as any).gpu?.requestAdapter())?.info, gl = document.createElement("canvas").getContext("webgl2"), x = gl?.getExtension("WEBGL_debug_renderer_info"); return `WebGPU ${i?.vendor} ${i?.architecture}, WebGL ${x && gl!.getParameter(x.UNMASKED_RENDERER_WEBGL)}`; }));
  await page.locator("#canvas").click();
  await page.waitForFunction((off) => off ? (globalThis as any).__evioClient?.stats?.live?.packets > 0 : !!(globalThis as any).__EVIO_EXT_GAME_SOCKET__, official, { timeout: 60000 });
  for (let i = 0; i < 20 && !(await page.evaluate(() => !!document.pointerLockElement)); i++) {
    await page.waitForTimeout(1000);
    await page.bringToFront();
    await page.mouse.click(640, 360);
  }
  if (!(await page.evaluate(() => !!document.pointerLockElement))) throw new Error("ev.io did not enter the game (no pointer lock)");
  if (process.env.EVIO_BUFFER) await worker?.evaluate(`sim.gameServer.settings.set("inputBufferDepth", ${Number(process.env.EVIO_BUFFER)}, "evio-client-takeover")`);
  // EVIO_ROTATION="url url": the maps the matches go through
  if (process.env.EVIO_ROTATION) await worker?.evaluate(`sim.gameServer.settings.set("mapRotation", ${JSON.stringify(process.env.EVIO_ROTATION.split(" ").join(","))}, "evio-client-takeover")`);
  for (const s of (process.env.EVIO_SIM ?? "").split(",").filter(Boolean)) { const [k, v] = s.split("="); await worker?.evaluate(`sim.gameServer.settings.set(${JSON.stringify(k)}, ${Number(v)}, "evio-client-takeover")`); }
  // EVIO_RAY_DEBUG=1: the sim's per-shot log (client ray taken or not, its id) and hits, printed at the end
  if (process.env.EVIO_RAY_DEBUG === "1") await worker?.evaluate(`globalThis.__rayLog = []; { const o = console.log; console.log = (...a) => { const s = a.map(String).join(" "); if (s.includes("[evio-ray]") || s.includes("[evio-local] hit")) __rayLog.push(s); o(...a); }; } sim.gameServer.settings.set("rayDebug", true, "evio-client-takeover");`);
  await worker?.evaluate(`sim.gameServer.settings.set("botDamageMult", ${Number(process.env.EVIO_BOT_DAMAGE ?? 0)}, "evio-client-takeover");${process.env.EVIO_BOT_LEVEL ? ` sim.gameServer.settings.set("botLevel", ${Number(process.env.EVIO_BOT_LEVEL)}, "evio-client-takeover");` : ""} sim.gameServer.settings.set("throwableCooldownScale", 0, "evio-client-takeover");${process.env.EVIO_GAME_MODE ? ` sim.gameServer.settings.set("gameMode", ${JSON.stringify(process.env.EVIO_GAME_MODE)}, "evio-client-takeover");` : ""}${process.env.EVIO_ROUND_TICKS ? ` sim.gameServer.settings.set("roundTicks", ${Number(process.env.EVIO_ROUND_TICKS)}, "evio-client-takeover"); ${["ltsRoundTicks", "sndRoundTicks"].map((k) => `sim.gameServer.settings.set("${k}", ${Math.max(200, Number(process.env.EVIO_ROUND_TICKS))}, "evio-client-takeover");`).join(" ")} sim.gameServer.settings.set("ltsSubRounds", 1, "evio-client-takeover"); sim.gameServer.settings.set("sndSubRounds", 2, "evio-client-takeover");` : ""} for (let i = 0; i < ${bots}; i++) sim.gameServer.spawnBot({});`);
  await page.waitForFunction(() => (globalThis as any).__evioClient?.stats?.live?.packets > 40, null, { timeout: 60000 });

  // ev.io's own corrections (baseline): it logs each one
  let evioDiverged = 0;
  page.on("console", (m) => { if (m.text().startsWith("Prediction diverged")) evioDiverged++; });
  const evioTick = () => page.evaluate(() => (globalThis as any).__evioClient.stats.live?.evioTick ?? -1);
  type Hits = { predicted: number; confirmed: number; serverOnly: number; wrong: number; otherVictim: number };
  type Counts = { localTick: number; corrections: number; checked: number; packetsSent: number; starved: number; shots?: number; hits?: Hits };
  const counts = async (): Promise<Counts & { on: boolean; fps: number; note: string; error: string }> => {
    const s = await state(page);
    if (!baseline) return { ...s.stats, on: s.on, fps: s.fps, note: s.note, error: s.error };
    const t = await evioTick();
    return { localTick: t, corrections: evioDiverged, checked: t, packetsSent: t, starved: 0, on: true, fps: s.fps, note: "", error: s.error };
  };
  if (!baseline) {
    console.log("connection start (before takeover):", JSON.stringify(await page.evaluate(() => (globalThis as any).__evioClient.stats.live?.openLog)));
    // EVIO_TAKEOVER_AFTER=n: ev.io plays n seconds first (W held, as a player walking in)
    if (process.env.EVIO_TAKEOVER_AFTER) { await page.keyboard.down("KeyW"); await page.waitForTimeout(1000 * Number(process.env.EVIO_TAKEOVER_AFTER)); await page.keyboard.up("KeyW"); }
    // take over (as F8 does), then take the pointer lock for our canvas with a click
    const t0 = Date.now();
    if (/toggle/.test(process.env.EVIO_PHASES ?? "")) { await page.waitForTimeout(7000); await page.evaluate(`globalThis.__hudBefore = ${HUD}`); }
    await page.evaluate(() => { (globalThis as any).__uiBefore = JSON.stringify([...document.querySelectorAll<HTMLElement>("body [id], html > [id]")].filter((e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 4 && r.height > 4 && s.display !== "none" && s.visibility !== "hidden" && +s.opacity > 0; }).map((e) => e.id)); });
    await page.screenshot({ path: path.join(outDir, "takeover-evio-before.png") });
    if (lite !== "1") await page.keyboard.press("F8"); else await page.evaluate(() => (globalThis as any).__evioClient.takeover(true)); // the player's way (a helper: F8 leaves); the API below only if it does not take
    for (let i = 0; i < 50 && !(await state(page)).on; i++) await page.waitForTimeout(200);
    let s = await state(page);
    console.log("F8 took over:", s.on);
    while (!s.on && Date.now() - t0 < 60000) {
      await page.evaluate(() => (globalThis as any).__evioClient.takeover(true));
      await page.waitForTimeout(1000);
      s = await state(page);
    }
    if (!s.on) throw new Error("no takeover: " + JSON.stringify(s));
    console.log(`taken over after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    console.log("socket:", await page.evaluate(() => (globalThis as any).__evioClient.socket));
    console.log("connection start:", JSON.stringify(await page.evaluate(() => (globalThis as any).__evioClient.stats.live?.openLog)));
    if (process.env.EVIO_DEBUG_ROUND) for (let i = 0; i < 12; i++) { console.log("round:", JSON.stringify(await page.evaluate(() => { const g = globalThis as any, st = g.__evioClient.stats; return { matchState: st.live?.matchState, ticksLeft: st.live?.ticksLeft, serverTick: st.live?.serverTick, lastDiff: st.takeover?.lastDiff, corrections: st.takeover?.corrections }; }))); await page.waitForTimeout(1500); }
    for (let i = 0; i < 10 && (await state(page)).lock !== "evio-client-canvas"; i++) { await page.mouse.click(640, 360); await page.waitForTimeout(300); }
    console.log("pointer lock:", (await state(page)).lock);
    // the sounds ev.io plays while it sleeps (step 3.6): its Howl's play, counted by file
    await page.evaluate(() => {
      const w = globalThis as any, H = w.Howl?.prototype;
      w.__evioSounds = {};
      if (!H || H.__counted) return;
      const play = H.play; H.__counted = true;
      H.play = function (this: any, ...a: unknown[]) {
        const src = String(Array.isArray(this._src) ? this._src[0] : this._src).split("/").pop() ?? "?";
        if (typeof a[0] !== "number") w.__evioSounds[src] = (w.__evioSounds[src] ?? 0) + 1;
        w.__evioSoundSrc ??= String(Array.isArray(this._src) ? this._src[0] : this._src);
        return play.apply(this, a);
      };
    });
  } else {
    // ev.io plays: wait until it is in the match
    await page.waitForFunction(() => (globalThis as any).__evioClient.stats.live?.joinState === 1, null, { timeout: 60000 });
    console.log("baseline: ev.io's own client plays");
    await page.evaluate(() => (globalThis as any).__evioClient.setMode("off")); // the pictures show ev.io's drawing
    console.log("ev.io's crosshair:", JSON.stringify(await page.evaluate(() => {
      const c = document.getElementById("canvas_crosshair") as HTMLCanvasElement | null;
      if (!c) return null;
      const st = getComputedStyle(c), r = c.getBoundingClientRect();
      return { width: c.width, height: c.height, css: [r.width, r.height], opacity: st.opacity, filter: st.filter, mix: st.mixBlendMode, dpr: devicePixelRatio };
    })));
  }

  // play: a route of walking, sprinting, jumping, sliding and turning, with real input events
  let x = 640;
  const turn = async (px: number) => { x += px; await page.mouse.move(x, 360, { steps: 6 }); };
  const hold = async (keys: string[], ms: number, turnPx = 0) => {
    for (const k of keys) await page.keyboard.down(k);
    const steps = Math.max(1, Math.round(ms / 250));
    for (let i = 0; i < steps; i++) { if (turnPx) await turn(turnPx / steps); await page.waitForTimeout(ms / steps); }
    for (const k of [...keys].reverse()) await page.keyboard.up(k);
  };
  // EVIO_PERF=1 (playing, standing): the render worker's CPU per frame with the gun drawn and not
  // (A-B-B-A, 4 s each), then the same with the page's CPU slowed 4× (Chrome's throttling reaches the
  // page, not workers): our page work is input, the crosshair and ev.io asleep
  if (process.env.EVIO_PERF === "1" && !baseline) {
    const cdp = await ctx.newCDPSession(page);
    const measure = async () => {
      // render stats come once a second; page frames counted by the page's own rAF
      await page.waitForTimeout(1200);
      // page frames: our input loop on the page's own frames (ev.io's are slowed while it sleeps)
      const pageFrames = () => page.evaluate(() => (globalThis as any).__evioClient.stats.pageFrames as number);
      const t0 = await state(page), f0 = await pageFrames(), at0 = Date.now(), ms: number[] = [], draws: number[] = [];
      for (let i = 0; i < 3; i++) {
        await page.waitForTimeout(1000);
        const r = await page.evaluate(() => (globalThis as any).__evioClient.stats.render);
        ms.push(r?.frameMs ?? NaN); draws.push(r?.drawCalls ?? NaN);
      }
      const t1 = await state(page), f1 = await pageFrames(), s = (Date.now() - at0) / 1000;
      const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
      return { frameMs: +mean(ms).toFixed(3), draws: Math.round(mean(draws)), workerFps: t1.fps, pageFps: Math.round((f1 - f0) / s), packetsPerS: +((t1.stats.packetsSent - t0.stats.packetsSent) / s).toFixed(1) };
    };
    const rows: Record<string, unknown>[] = [];
    for (const rate of [1, 4]) {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate });
      for (const gun of [true, false, false, true]) {
        await page.evaluate((g) => (globalThis as any).__evioClient.perf({ gun: g }), gun);
        rows.push({ slowdown: rate + "×", gun, ...(await measure()) });
      }
    }
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    await page.evaluate(() => (globalThis as any).__evioClient.perf({ gun: true }));
    console.table(rows);
  }
  // hits (step 3.4b): aim at the nearest living bot with our own camera (ev.io's sleeps) and fire,
  // following it; the bots cannot hurt us (botDamageMult 0)
  let pxPerRad = 400;
  const aimAtBot = async () => {
    const r = await page.evaluate(async () => { const g = (globalThis as any).__evioClient; return { cam: (await g.probe()).camera, list: await g.players() }; });
    const c = r.cam.position, [pitch, yaw] = r.cam.rotation;
    const bots = (r.list as any[]).filter((p) => !p.local && p.health > 0 && Number.isFinite(p.x));
    if (!bots.length) return false;
    const dist = (p: any) => Math.hypot(p.x - c[0], p.z - c[2]);
    const b = bots.sort((a, b) => dist(a) - dist(b))[0];
    const ty = Math.atan2(-(b.x - c[0]), -(b.z - c[2])), tp = Math.atan2(b.y + 1.2 - c[1], dist(b));
    const dy = Math.atan2(Math.sin(ty - yaw), Math.cos(ty - yaw)), dp = tp - pitch;
    const mx = Math.max(-300, Math.min(300, -dy * pxPerRad)), my = Math.max(-300, Math.min(300, -dp * pxPerRad));
    await page.mouse.move(x += mx, mouseY += my, { steps: 2 });
    await page.waitForTimeout(80);
    const after = (await page.evaluate(async () => (await (globalThis as any).__evioClient.probe()).camera.rotation)) as number[];
    const moved = Math.atan2(Math.sin(after[1] - yaw), Math.cos(after[1] - yaw));
    if (Math.abs(moved) > 0.01 && Math.abs(mx) > 5) pxPerRad = Math.min(5000, Math.max(20, Math.abs(mx / moved)));
    return true;
  };
  let mouseY = 360;
  const fireAtBots = async (ms: number) => {
    const until = Date.now() + ms;
    let firing = false;
    while (Date.now() < until) {
      const aimed = await aimAtBot();
      if (aimed && !firing) { await page.mouse.down(); firing = true; }
      if (!aimed && firing) { await page.mouse.up(); firing = false; }
      if (!aimed) await page.waitForTimeout(150);
    }
    if (firing) await page.mouse.up();
  };
  // first lap: pictures in the middle of some phases (work/shots/takeover-<name>.png)
  let firstLap = true;
  const shot = async (name: string) => { if (firstLap) await page.screenshot({ path: path.join(outDir, `takeover-${baseline ? "evio-" : ""}${name}.png`) }); };
  const running = async () => { for (let i = 0; i < 40 && (await page.evaluate(() => (globalThis as any).__evioClient.stats.live?.matchState)) !== 0; i++) await page.waitForTimeout(500); };
  const hook = async (f: string) => {
    await worker?.evaluate(`globalThis.__hookResult = null; globalThis.__hook = ${f}; undefined`);
    for (let i = 0; i < 40; i++) { const r = await worker?.evaluate("globalThis.__hookResult"); if (r) return r; await page.waitForTimeout(50); }
    return "not run";
  };
  const phases: [string, () => Promise<void>][] = [
    ["stand", () => page.waitForTimeout(2000)],
    ["traffic", async () => {
      // EVIO_TRAFFIC=1: passes, uploads and memory of a real match (gpu-hook.ts), standing, turning and walking
      await page.evaluate(() => new BroadcastChannel("traffic").postMessage("start"));
      await page.keyboard.down("KeyW"); for (let i = 0; i < 8; i++) { await turn(i % 2 ? -150 : 150); await page.waitForTimeout(600); } await page.keyboard.up("KeyW");
      const r = await page.evaluate(() => new Promise((ok) => { new BroadcastChannel("traffic-out").onmessage = (e) => ok(e.data); new BroadcastChannel("traffic").postMessage("stop"); }));
      printTraffic("in play " + JSON.stringify(page.viewportSize()), r);
    }],
    ["evcost", async () => {
      // what ev.io's sleeping client costs: main-thread tasks, memory, WebGL, processor time by process
      await page.waitForTimeout(Number(process.env.EVIO_SETTLE ?? 10) * 1000);
      const c = await ctx.newCDPSession(page); await c.send("Performance.enable");
      const gl0 = await page.evaluate(() => ({ ...(globalThis as any).__gl }));
      const m0 = (await c.send("Performance.getMetrics")).metrics, t0 = Date.now(), cpu0 = await cpuByRole();
      await page.keyboard.down("KeyW"); for (let i = 0; i < 9; i++) { await turn(i % 2 ? -150 : 150); await page.waitForTimeout(700); } await page.keyboard.up("KeyW");
      const cpu1 = await cpuByRole(), dt = (Date.now() - t0) / 1000, m1 = (await c.send("Performance.getMetrics")).metrics;
      const m = (k: string) => (((m1.find((x) => x.name === k)?.value ?? 0) - (m0.find((x) => x.name === k)?.value ?? 0)) / dt * 1000).toFixed(0);
      // whose code runs on the main thread (a separate 6 s: the profiler costs time itself)
      await c.send("Profiler.enable"); await c.send("Profiler.setSamplingInterval", { interval: 500 }); await c.send("Profiler.start");
      await page.keyboard.down("KeyW"); for (let i = 0; i < 9; i++) { await turn(i % 2 ? -150 : 150); await page.waitForTimeout(600); } await page.keyboard.up("KeyW");
      const pr = (await c.send("Profiler.stop")).profile, secs = (pr.endTime - pr.startTime) / 1e6, own = new Map<number, number>();
      pr.samples!.forEach((id, i) => own.set(id, (own.get(id) ?? 0) + pr.timeDeltas![i] / 1000));
      const node = new Map(pr.nodes.map((n) => [n.id, n])), up = new Map<number, number>(); for (const n of pr.nodes) for (const k of n.children ?? []) up.set(k, n.id);
      // a sample belongs to the outermost named script (the task's owner); runs of one owner are one block
      const owner = (id: number) => { let r = ""; for (let n: number | undefined = id; n !== undefined; n = up.get(n)) { const f = node.get(n)!.callFrame; if (f.url) r = f.url; } const f = node.get(id)!.callFrame.functionName; return r ? (r.startsWith("blob:") ? "ev.io" : r.replace(/\?.*/, "").split("/").slice(-2).join("/")) : f; };
      const ownerOf = new Map(pr.nodes.map((n) => [n.id, owner(n.id)])), sum = new Map<string, number>(), top = new Map<string, number>(), blocks: number[] = []; let run = 0;
      pr.samples!.forEach((id, i) => { const o = ownerOf.get(id)!, d = pr.timeDeltas![i] / 1000; sum.set(o, (sum.get(o) ?? 0) + d); if (o === "ev.io") { run += d; const f = node.get(id)!.callFrame, k = `${f.functionName || "?"}@${f.columnNumber}`; top.set(k, (top.get(k) ?? 0) + d); } else if (o !== "(garbage collector)" && run) { blocks.push(run); run = 0; } });
      blocks.sort((a, b) => b - a); const list = (x: Map<string, number>, n: number) => [...x].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${(v / secs).toFixed(1)}`).join(", ");
      console.log(`evcost main thread, ms/s by owner: ${list(sum, 9)}\n  ev.io's blocks: over 4 ms ${(blocks.filter((x) => x > 4).length / secs).toFixed(1)}/s, longest ${blocks.slice(0, 6).map((x) => x.toFixed(0)).join(" ")} ms; its functions: ${list(top, 14)}`);
      await c.send("HeapProfiler.collectGarbage"); const heap = (await c.send("Runtime.getHeapUsage")).usedSize / 1e6, gl = await page.evaluate(() => (globalThis as any).__gl);
      const ps = `$all = Get-CimInstance Win32_Process; $r = $all | ? { $_.CommandLine -like '*${path.basename(profile)}*' }; $r | % { $t = if ($_.CommandLine -match '--type=([a-z-]+)') { $matches[1] } else { 'browser' }; $t + '=' + [math]::Round((Get-Process -Id $_.ProcessId).PrivateMemorySize64 / 1MB) }`;
      const mem: Record<string, number> = {}; for (const x of (await import("node:child_process")).execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8" }).trim().split(/\r?\n/)) { const [k, v] = x.split("="); mem[k] = (mem[k] ?? 0) + Number(v); }
      console.log(`evcost ${lite ?? "-"}: main thread ${m("TaskDuration")} ms/s (script ${m("ScriptDuration")}), heap ${heap.toFixed(0)} MB; ev.io WebGL ${(gl.tex / 1e6).toFixed(0)} MB textures ${(gl.buf / 1e6).toFixed(0)} MB buffers, ${((gl.draws - gl0.draws) / dt).toFixed(0)} draws/s; memory ${JSON.stringify(mem)}; cpu ${JSON.stringify(Object.fromEntries(Object.keys(cpu1).map((k) => [k, Math.round((cpu1[k] - (cpu0[k] ?? 0)) / dt)]).filter(([, v]) => (v as number) > 5)))}`);
    }],
    ["gpuload", async () => {
      // the graphics card's 3D load from this browser by Windows' own count (ours, ev.io's and the browser's putting the page together), 8 readings a second apart
      await page.waitForTimeout(Number(process.env.EVIO_SETTLE ?? 10) * 1000);
      const pids = (await import("node:child_process")).execFileSync("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${path.basename(profile)}*' -and $_.CommandLine -like '*--type=gpu-process*' }).ProcessId -join ','`], { encoding: "utf8" }).trim().split(",");
      const run = (await import("node:child_process")).execFile;
      const read = new Promise<string>((ok) => run("powershell.exe", ["-NoProfile", "-Command", `Get-Counter '\\GPU Engine(pid_${pids[0]}_*)\\Utilization Percentage' -SampleInterval 1 -MaxSamples 8 | ForEach-Object { ($_.CounterSamples | Where-Object { $_.InstanceName -like '*engtype_3d*' } | Measure-Object CookedValue -Sum).Sum }`], { encoding: "utf8" }, (_e, o) => ok(o)));
      let going = true; void read.then(() => { going = false; });
      await page.keyboard.down("KeyW"); for (let i = 0; going && i < 60; i++) { await turn(i % 2 ? -150 : 150); await page.waitForTimeout(500); } await page.keyboard.up("KeyW");
      const v = (await read).trim().split(/\s+/).map((x) => Number(x.replace(",", "."))).filter(Number.isFinite), c = await counts();
      console.log(`graphics load (${baseline ? "ev.io" : "ours"}): ${(v.reduce((a, b) => a + b, 0) / v.length).toFixed(1)} % (${v.map((x) => x.toFixed(0)).join(" ")}), ${JSON.stringify(c.fps)} fps`);
    }],
    ["threads", async () => {
      // processor time of every thread over 5 s of walking and turning (Chrome's trace: the tasks' own thread time), and its largest tasks
      await page.waitForTimeout(Number(process.env.EVIO_SETTLE ?? 20) * 1000); // (after the takeover: sounds decoded, files kept, code compiled)
      const c = await ctx.newCDPSession(page), ev: any[] = [], done = new Promise<void>((ok) => { c.on("Tracing.tracingComplete", () => ok()); });
      c.on("Tracing.dataCollected", (e: any) => { for (const x of e.value) ev.push(x); });
      await c.send("Tracing.start", { traceConfig: { includedCategories: ["toplevel", "devtools.timeline", "v8", "gpu", "blink", "cc", "viz"], excludedCategories: ["*"] }, transferMode: "ReportEvents" } as any);
      await page.keyboard.down("KeyW"); for (let i = 0; i < 7; i++) { await turn(i % 2 ? -150 : 150); await page.waitForTimeout(600); } await page.keyboard.up("KeyW");
      await c.send("Tracing.end"); await done;
      const names = new Map<string, string>(), procs = new Map<number, string>(), by = new Map<string, { ms: number; n: number; parts: Map<string, number> }>();
      for (const e of ev) if (e.ph === "M") { if (e.name === "thread_name") names.set(e.pid + ":" + e.tid, e.args.name); if (e.name === "process_name") procs.set(e.pid, e.args.name); }
      const xs = ev.filter((e) => e.ph === "X" && e.tdur > 0), from = xs.reduce((a, e) => Math.min(a, e.ts), Infinity), to = xs.reduce((a, e) => Math.max(a, e.ts), 0), secs = (to - from) / 1e6;
      const threads = new Map<string, any[]>(); for (const e of xs) { const k = e.pid + ":" + e.tid; (threads.get(k) ?? threads.set(k, []).get(k)!).push(e); }
      for (const [k, list] of threads) {
        list.sort((a, b) => a.ts - b.ts || b.dur - a.dur); const stack: any[] = [], t = { ms: 0, n: 0, parts: new Map<string, number>() };
        for (const e of list) { while (stack.length && stack.at(-1).ts + stack.at(-1).dur <= e.ts) stack.pop(); e.self = e.tdur; if (stack.length) stack.at(-1).self -= e.tdur; else { t.ms += e.tdur / 1000; t.n++; } stack.push(e); }
        for (const e of list) { const d = e.args?.data, what = e.name + (d?.functionName ? ":" + d.functionName : "") + (e.args?.src_func ? ":" + e.args.src_func : ""); t.parts.set(what, (t.parts.get(what) ?? 0) + e.self / 1000); }
        by.set(`${procs.get(Number(k.split(":")[0])) ?? "?"} / ${names.get(k) ?? k}`+ (by.has(`${procs.get(Number(k.split(":")[0])) ?? "?"} / ${names.get(k) ?? k}`) ? " #" + k : ""), t);
      }
      let all = 0; for (const t of by.values()) all += t.ms;
      console.log(`threads (${baseline ? "ev.io" : "ours"}): ${(all / secs).toFixed(0)} ms of processor time a second over ${secs.toFixed(1)} s, render ${JSON.stringify((await counts()).fps)} fps`);
      for (const [k, t] of [...by].sort((a, b) => b[1].ms - a[1].ms).slice(0, 14)) console.log(`  ${(t.ms / secs).toFixed(1).padStart(6)} ms/s  ${k} (${(t.n / secs).toFixed(0)} tasks/s): ${[...t.parts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([n, v]) => `${n} ${(v / secs).toFixed(1)}`).join(", ")}`);
    }],
    ["layers", async () => {
      // what the browser puts together each frame while we play: its layers, their size, and how often each was painted
      const c = await ctx.newCDPSession(page); let last: any[] = [];
      c.on("LayerTree.layerTreeDidChange", (e: any) => { if (e.layers) last = e.layers; });
      await c.send("DOM.enable"); await c.send("LayerTree.enable"); await page.waitForTimeout(2500);
      for (const l of last.filter((l) => l.width * l.height > 40000)) {
        const why = await c.send("LayerTree.compositingReasons", { layerId: l.layerId } as any).catch(() => ({ compositingReasonIds: [] })) as any;
        const n = l.backendNodeId ? (await c.send("DOM.describeNode", { backendNodeId: l.backendNodeId }).catch(() => null) as any)?.node : null;
        console.log(`layer ${l.width}x${l.height} at ${l.offsetX},${l.offsetY} drawn ${l.drawsContent} painted ${l.paintCount} ${n ? n.nodeName + " " + JSON.stringify(n.attributes ?? []).slice(0, 140) : "?"} [${(why.compositingReasonIds ?? []).join(",")}]`);
      }
      console.log("canvases:", JSON.stringify(await page.evaluate(() => [...document.querySelectorAll("canvas")].map((x) => { const s = getComputedStyle(x), r = x.getBoundingClientRect(); return `${x.id || x.className} ${x.width}x${x.height} shown ${Math.round(r.width)}x${Math.round(r.height)} ${s.display} ${s.visibility} o${s.opacity} z${s.zIndex}`; }))));
    }],
    ["sweep", async () => {
      // parts switched off one by one in one session, the full picture measured before each; standing still.
      // EVIO_SWEEP: names, comma separated; EVIO_ROUNDS.
      // Without a cap EVIO_UNCAPPED=1 is not enough: ev.io's own setting holds it at 288 (EVIO_SETTINGS='{"frameCap":2000}')
      const all: Record<string, [object, string]> = {
        noShadows: [{ shadows: false }, ""], noAA: [{ antialias: false }, ""],
        noMap: [{ map: false }, ""], noEffects: [{ effects: false }, ""], noTags: [{ tags: false }, ""], noPickups: [{ pickups: false }, ""],
        noHud: [{}, "#evio-client-hud{display:none!important}"], noPage: [{}, "body *{visibility:hidden!important}#evio-client-hud,#evio-client-label{display:none!important}"],
      };
      const names = (process.env.EVIO_SWEEP ?? Object.keys(all).join(",")).split(","), got = new Map<string, number[][]>();
      const full = { shadows: true, antialias: true, map: true, effects: true, tags: true, pickups: true };
      const measure = async (name: string, m: object, css: string) => {
        // (only what changes is sent: setting shadows or anti-aliasing again can cost a rebuild)
        await page.evaluate(([m, css]) => { const g = globalThis as any; let s = document.getElementById("lab-css"); if (!s) { s = document.createElement("style"); s.id = "lab-css"; document.documentElement.append(s); } s.textContent = css as string; g.__evioClient.perf(m); }, [m, css] as const);
        await page.waitForTimeout(1300);
        const seen: any[] = [], end = Date.now() + 2050; let last = await page.evaluate(() => (globalThis as any).__evioClient.stats.render);
        while (Date.now() < end) { await page.waitForTimeout(150); const r = await page.evaluate(() => (globalThis as any).__evioClient.stats.render); if (r.fps !== last.fps || r.frameMs !== last.frameMs) { seen.push(r); last = r; } }
        if (!seen.length) seen.push(last);
        const mean = (k: string) => seen.reduce((s, r) => s + r[k], 0) / seen.length;
        (got.get(name) ?? got.set(name, []).get(name)!).push([mean("fps"), mean("frameMs"), mean("drawCalls")]);
      };
      const back = (m: object) => Object.fromEntries(Object.keys(m).map((k) => [k, (full as any)[k]]));
      for (let i = 0; i < Number(process.env.EVIO_ROUNDS ?? 1); i++) { let was: object = {}; for (const n of names) { await measure("full", back(was), ""); await measure(n, all[n][0], all[n][1]); was = all[n][0]; } await measure("full", back(was), ""); }
      for (const [n, v] of got) console.log(`sweep ${n.padEnd(10)} fps ${v.map((x) => x[0].toFixed(0)).join(" ")} | worker ms ${v.map((x) => x[1].toFixed(2)).join(" ")} | draws ${v[0][2].toFixed(0)}`);
    }],
    ["fps", async () => {
      // the same walk and turns for both clients; readings once a second
      // page frames: ev.io's (its requestAnimationFrame, counted alongside; while we play it sleeps)
      await page.evaluate(() => { const w = globalThis as any; if (w.__fpsCount !== undefined) return; w.__fpsCount = 0; w.__fpsLong = [0, 0, 0]; let t = 0; const f = (now: number) => { w.__fpsCount++; const d = t ? now - t : 0; t = now; if (d > 25) w.__fpsLong[0]++; if (d > 50) w.__fpsLong[1]++; if (d > w.__fpsLong[2]) w.__fpsLong[2] = d; requestAnimationFrame(f); }; requestAnimationFrame(f); });
      await page.evaluate(() => { (globalThis as any).__fpsLong = [0, 0, 0]; });
      const frames = () => page.evaluate(() => { const g = globalThis as any, c = g.__evioClient.stats; return { page: g.__fpsCount as number, render: c.render as { fps: number; frameMs: number; drawCalls: number; status: string } | null }; });
      // EVIO_PERF_SET='{"shadows":false}': a part of our drawing switched off for the measurement
      if (process.env.EVIO_PERF_SET && !baseline) { await page.evaluate((m) => (globalThis as any).__evioClient.perf(m), JSON.parse(process.env.EVIO_PERF_SET)); await page.waitForTimeout(500); }
      const cpu0 = process.env.EVIO_CPU === "1" ? await cpuByRole() : null;
      const f0 = await frames(), t0 = Date.now(), fps: number[] = [], ms: number[] = [], each: string[] = [];
      await page.keyboard.down("KeyW");
      for (let i = 0; i < 8; i++) {
        await turn(i % 2 ? -150 : 150);
        await page.waitForTimeout(800);
        const r = (await frames()).render;
        if (r && i > 0) { fps.push(r.fps); ms.push(r.frameMs); }
        if (r) { const x = r as any; each.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${x.fps} fps, gap ${x.gapMax}, work ${x.workMax}, frame ${x.frameMs}, card ${x.gpuFrameMs}, draws ${x.drawCalls}, files ${x.fetchedFiles}, aa ${x.antialias}, size ${x.resolution?.[0]}`); }
      }
      await page.keyboard.up("KeyW");
      if (!baseline) {
        console.log("each second:\n  " + each.join("\n  "));
        const late = await page.evaluate((t) => { const r = (globalThis as any).__evioClient.stats.render; return { stalls: (r?.stalls ?? []).filter((x: any) => x.at >= t), built: (r?.built ?? []).filter((x: any) => x[0] >= t) }; }, t0);
        console.log("late frames:", late.stalls.map((x: any) => `${((x.at - t0) / 1000).toFixed(1)}s gap ${x.gap} work ${x.work} busy ${x.busy} gpu ${x.gpu} shaders ${x.shaders}`).join(" | ") || "none", " built:", late.built.map((x: any) => `${((x[0] - t0) / 1000).toFixed(1)}s ${x[1]}`).join(" | ").slice(0, 600) || "none");
      }
      const f1 = await frames(), s = (Date.now() - t0) / 1000;
      if (cpu0) {
        // CPU time per second of the walk, per role (1000 ms/s = one core busy)
        const cpu1 = await cpuByRole(), dt = (Date.now() - t0) / 1000;
        console.log("cpu ms/s:", JSON.stringify(Object.fromEntries(Object.keys(cpu1).map((k) => [k, Math.round((cpu1[k] - (cpu0[k] ?? 0)) / dt)]).filter(([, v]) => (v as number) > 5))));
      }
      const sorted = (a: number[]) => [...a].sort((x, y) => x - y), median = (a: number[]) => sorted(a)[a.length >> 1] ?? NaN;
      console.log(`fps ${baseline ? "ev.io" : "ours"}${process.env.EVIO_CORES ? ` on ${process.env.EVIO_CORES} core(s)` : ""}: page ${((f1.page - f0.page) / s).toFixed(1)} frames/s` +
        (baseline ? `, frames over 25 ms ${(await page.evaluate(() => (globalThis as any).__fpsLong))[0]}, over 50 ms ${(await page.evaluate(() => (globalThis as any).__fpsLong))[1]}, longest ${Math.round((await page.evaluate(() => (globalThis as any).__fpsLong))[2])} ms${recorder ? ` (recorder ${recorder}, ${pulled} packets pulled)` : ""}` : `, render worker (${f1.render?.status}) ${median(fps)} fps (min ${sorted(fps)[0]}), ${median(ms).toFixed(2)} ms CPU a frame, ${f1.render?.drawCalls} draws`));
    }],
    ["walk", () => hold(["KeyW"], 3000)],
    ["walk + turn", () => hold(["KeyW"], 3000, 400)],
    ["smooth", async () => {
      // M4 4.4 stutter: walking straight, how evenly the camera (and another player) moves from frame to
      // frame. Ours: our render worker's frames; baseline: ev.io's camera per page frame
      const frames = 450;
      await page.keyboard.down("KeyW");
      await page.waitForTimeout(700);
      const rows = (baseline
        ? await page.evaluate((n) => new Promise((res) => { const g = globalThis as any, out: number[][] = []; const f = (t: number) => { const c = g.__evioCam; if (c) { const p = c.getWorldPosition(new c.position.constructor()); const row = [performance.timeOrigin + t, p.x, p.y, p.z, c.rotation.y]; const ac = g.__evioGame?._renderer?._playerModelRenderer?._animationControllers ?? {}; const id = Object.keys(ac).find((k) => !k.startsWith("local") && ac[k]._lastSetWorldPos); if (id) { const w = ac[id]._lastSetWorldPos; row.push(id as any, w.x, w.y, w.z); } out.push(row); } if (out.length < n) requestAnimationFrame(f); else res(out); }; requestAnimationFrame(f); }), frames)
        : await page.evaluate((n) => (globalThis as any).__evioClient.trace(n), frames)) as number[][];
      await page.keyboard.up("KeyW");
      const judge = (pts: number[][]) => {
        const v: number[] = [];
        for (let i = 1; i < pts.length; i++) { const dt = (pts[i][0] - pts[i - 1][0]) / 1000; if (dt > 0) v.push(Math.hypot(pts[i][1] - pts[i - 1][1], pts[i][3] - pts[i - 1][3]) / dt); }
        const med = [...v].sort((a, b) => a - b)[v.length >> 1] || 0;
        const uneven = v.filter((x) => Math.abs(x - med) > 0.5 * med).length, stops = v.filter((x) => x < 0.2 * med).length, jumps = v.filter((x) => x > 2 * med).length;
        return `median speed ${med.toFixed(2)} m/s, frames off by over 50 % ${uneven} of ${v.length} (stopped ${stops}, jumped ${jumps})`;
      };
      console.log(`smooth ${baseline ? "ev.io" : "ours"}${jitter ? ` (jitter ${jitter})` : ""}: camera: ${judge(rows)}`);
      {
        const id = rows.find((r) => r.length > 5)?.[5];
        const other = rows.filter((r) => r.length > 5 && r[5] === id).map((r) => [r[0], r[6], r[7], r[8]]);
        if (other.length > 50) console.log(`smooth ${baseline ? "ev.io" : "ours"}: another player (${id}): ${judge(other)}`);
      }
    }],
    // how often the picture really changes: our page frames (the mouse's way in), drawn frames, frames with a new view while the mouse turns and we walk
    // (EVIO_PRETEND=1: in the custom lobby, our client is told what official servers send: 3 s without players, then not joined)
    // the results, then the next map (EVIO_ROTATION, EVIO_ROUND_TICKS=200): everything shown in between, filmed (work/shots/NAME/film)
    ["mapchange", async () => {
      const dir = path.join(outDir, "film"); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
      const cdp = await ctx.newCDPSession(page); let n = 0; const film: string[] = [];
      cdp.on("Page.screencastFrame", (e: any) => { const f = `${String(n++).padStart(4, "0")}.jpg`; fs.writeFileSync(path.join(dir, f), Buffer.from(e.data, "base64")); film.push(`${f} ${Math.round(e.metadata.timestamp * 1000)}`); cdp.send("Page.screencastFrameAck", { sessionId: e.sessionId }).catch(() => {}); });
      await page.evaluate(() => {
        const g = globalThis as any, c = g.__evioClient; g.__log = []; let was = "", cam: any = {};
        const on = (id: string) => { const e = document.getElementById(id); if (!e) return "-"; const s = getComputedStyle(e); return e.getClientRects().length === 0 || s.visibility === "hidden" || s.opacity === "0" ? "0" : "1"; };
        const ask = () => { if (g.__logStop) return; c.probe().then((p: any) => { cam = p; }).catch(() => {}).finally(() => setTimeout(ask, 15)); }; ask();
        const step = () => { const l = c.stats.live, r = c.stats.render;
          const s = `match ${l?.matchState} join ${l?.joinState} | ours ${c.takeoverState?.on ? "plays" : "no"} view ${cam.camBranch} ${r?.status} ${r?.map} | menu ${+document.documentElement.classList.contains("in_menu")} loading ${on("load_div_cont")} results ${on("statsTableDivCont")} evioHud ${on("game_hud")} evioPicture ${on("canvas")} ourPicture ${on("evio-client-canvas")} ourHud ${on("evio-client-hud")} cover ${on("evio-client-cover")}`;
          if (s !== was) g.__log.push([performance.timeOrigin + performance.now(), was = s]); if (!g.__logStop) setTimeout(step, 4); }; step(); });
      const ms = () => page.evaluate(() => (globalThis as any).__evioClient.stats.live?.matchState);
      for (let i = 0; i < 400 && (await ms()) !== 1; i++) await page.waitForTimeout(50);
      if (process.env.EVIO_PRETEND === "1" && !official) await page.evaluate(() => (globalThis as any).__evioClient.pretend());
      await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 640, maxHeight: 360 });
      if (process.env.EVIO_SWITCH) { await page.waitForTimeout(1500); await hook(`({ switchMap, sessions }) => { switchMap(sessions, ${JSON.stringify(process.env.EVIO_SWITCH)}).catch((e) => console.log("switch failed " + e)); }`); } // the server's world too (a rotation leaves it)
      else
      for (let i = 0; i < 400 && (await ms()) === 1; i++) await page.waitForTimeout(50);
      // the menu of the new map: a click a second later, then we play
      for (let i = 0; i < 160 && !(await page.evaluate(() => document.documentElement.classList.contains("in_menu") && !document.getElementById("evio-client-cover") && getComputedStyle(document.getElementById("load_div_cont")!).display === "none")); i++) await page.waitForTimeout(50);
      await page.waitForTimeout(1200); await page.mouse.click(640, 445); if (process.env.EVIO_PRETEND === "1" && !official) { await page.waitForTimeout(150); await page.evaluate(() => (globalThis as any).__evioClient.pretend()); }
      await page.waitForTimeout(3500); await cdp.send("Page.stopScreencast");
      console.log("mapchange css:", await page.evaluate(() => [...document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } }).map((r) => r.cssText).filter((t) => /map_image|map_name|load_div_cont|vert_banner|map_load_spin/.test(t)).join(" ").slice(0, 2500)));
      const log = await page.evaluate(() => { const g = globalThis as any; g.__logStop = true; return g.__log; }) as [number, string][], t0 = log.find((l) => /^match 1/.test(l[1]))?.[0] ?? log[0][0];
      for (const [t, s] of log) if (t >= t0 - 200) console.log(`mapchange ${((t - t0) / 1000).toFixed(3)} ${s}`);
      fs.writeFileSync(path.join(dir, "times.txt"), film.map((f) => { const [a, b] = f.split(" "); return `${a} ${((+b - t0) / 1000).toFixed(3)}`; }).join("\n"));
      console.log("mapchange: film", film.length);
    }],
    // EVIO_SPOT=x,y,z: the slide from one place of the map, whoever else is there; both sides' positions per tick
    ["spot", async () => {
      const [x, y, z] = (process.env.EVIO_SPOT ?? "54,-1.6,12").split(",").map(Number);
      if (!baseline) await running(); else await page.waitForTimeout(3000);
      console.log("spot:", await hook(`({ me, move }) => { move(me, ${x}, ${y}, ${z}); globalThis.__spot = []; globalThis.__spotId = setInterval(() => { const p = me.playerState._ps, q = p.Qdsukt4; __spot.push([q.x, q.y, q.z].map((v) => +v.toFixed(4))); }, 50); return "moved"; }`));
      await page.waitForTimeout(700); await page.keyboard.down("Shift"); await page.keyboard.down("KeyW"); await page.waitForTimeout(800); await page.keyboard.down("KeyC"); await page.waitForTimeout(1200); await page.keyboard.up("KeyC"); await page.keyboard.up("KeyW"); await page.keyboard.up("Shift");
      console.log("spot server:", JSON.stringify(((await worker?.evaluate("clearInterval(__spotId); __spot")) as number[][]).filter((_, i) => i % 5 === 0)));
    }],
    // walking into another player: EVIO_BODY=still (a bot held at one point) or moving (to and fro across our way)
    ["body", async () => {
      if (!baseline) await running(); else await page.waitForTimeout(3000);
      console.log("body:", await hook(`({ me, bots, move }) => { const b = bots[0], q = me.playerState._ps.Qdsukt4, y = me.playerState._ps.Qqg4go0; if (!b) return "no bot"; for (const o of bots.slice(1)) move(o, q.x, q.y + 200, q.z);
        const X = q.x - Math.sin(y) * 2.5 + 0.15 * Math.cos(y), Z = q.z - Math.cos(y) * 2.5 - 0.15 * Math.sin(y), t0 = Date.now(); globalThis.__body = [];
        const id = globalThis.__pin = setInterval(() => { const s = ${process.env.EVIO_BODY === "moving"} ? Math.sin((Date.now() - t0) / 300) * 0.8 : 0, m = me.playerState, r = (o) => o ? [o.x, o.y, o.z].map((v) => +v.toFixed(3)) : null;
          b.playerState.healthPoints = 100; move(b, X + s * Math.cos(y), q.y, Z - s * Math.sin(y));
          __body.push({ me: r(m._ps.Qdsukt4), bot: r(b.playerState.position), sent: r(b.playerState._broadcastPos), crouch: [b.playerState.crouching, b.playerState._ps.Q2r3ysn, b.playerState._ps.Qgvgjyk], hp: b.playerState._ps.Qq7zdfv }); }, 50); return "held 2.5 m ahead"; }`));
      await page.waitForTimeout(500); await page.keyboard.down("KeyW"); await page.waitForTimeout(3000); await page.keyboard.up("KeyW");
      const rows = (await worker?.evaluate("clearInterval(globalThis.__pin); globalThis.__body")) as any[];
      for (let i = 0; i < rows.length; i += 6) console.log("body", JSON.stringify(rows[i]));
    }],
    ["clicks", async () => {
      // sword clicks: every press after the cooldown (16 ticks) swings at once, and nothing swings after the release
      await running(); await page.keyboard.press("KeyZ", { delay: 80 }); await page.waitForTimeout(1500);
      await page.evaluate(() => { const g = globalThis as any; g.__clicks = []; g.__evLate = []; for (const k of ["pointerdown", "pointerup"]) addEventListener(k, (e: any) => (g.__evLate.push(performance.now() - e.timeStamp), g.__clicks.push([performance.timeOrigin + performance.now(), k === "pointerdown" ? 1 : 0, e.button, e.buttons])), true); });
      const click = async (ms: number, rest: number) => { await page.mouse.down(); await page.waitForTimeout(ms); await page.mouse.up(); await page.waitForTimeout(rest); };
      for (let i = 0; i < 14; i++) await click([1, 15, 40, 80, 120][i % 5], 850 + (i * 37) % 200);
      for (let i = 0; i < 16; i++) await click(60, 140 + (i * 53) % 150);
      await page.waitForTimeout(1000);
      for (let i = 0; i < 5; i++) await click(1300 + i * 170, 1200);
      await page.waitForTimeout(600);
      // a release that never comes (as a browser's mouse gestures take it): the next mouse move says no button is down
      const shots = () => page.evaluate(() => { const f = (globalThis as any).__evioClient.stats.takeover.fires; return [f.length, f.at(-1)[0], performance.timeOrigin + performance.now()]; }) as Promise<number[]>;
      { const cdp = await ctx.newCDPSession(page), m = (type: string, buttons: number, x: number) => cdp.send("Input.dispatchMouseEvent", { type, x, y: 360, button: type === "mousePressed" ? "left" : "none", buttons, clickCount: type === "mousePressed" ? 1 : 0 } as any);
        await page.evaluate(() => { (globalThis as any).__keep = (globalThis as any).__clicks.slice(); });
        await m("mousePressed", 1, 640); await page.waitForTimeout(300); await m("mouseMoved", 0, 642); const at = (await shots())[2]; await page.waitForTimeout(2600); const s = await shots();
        console.log(`clicks: a release that never came: last swing ${(s[1] - at).toFixed(0)} ms after the mouse moved on (above 0: it swings on)`); await page.mouse.up(); await page.waitForTimeout(300); }
      const ev = await page.evaluate(() => (globalThis as any).__keep) as number[][], fires = await page.evaluate(() => (globalThis as any).__evioClient.stats.takeover.fires) as number[][];
      const presses = ev.map((e, i) => e[1] ? { down: e[0], up: ev[i + 1]?.[0] ?? Infinity } : null).filter(Boolean) as { down: number; up: number }[], t0 = presses[0].down;
      const info = await page.evaluate(() => { const g = globalThis as any, c = g.__evioClient, l = g.__evLate.slice().sort((a: number, b: number) => a - b); return { feed: c.feedOn, page: `events reach the page after ${l[l.length >> 1]?.toFixed(1)} ms, longest ${l.at(-1)?.toFixed(0)}`, worker: `samples reach the worker after at most ${c.stats.takeover.inputLate} ms`, fps: c.stats.render?.fps }; });
      console.log("clicks:", JSON.stringify(info));
      const end = ev.at(-1)![0] + 1100; // (the lost release below has its own press)
      let late = 0, dead = 0, ready = 0; const lines: string[] = [];
      for (let i = 0; i < presses.length; i++) {
        const p = presses[i], next = presses[i + 1]?.down ?? Infinity, mine = fires.filter((f) => f[0] >= p.down - 2 && f[0] < Math.min(next, end) - 2), before = fires.filter((f) => f[1] === 0 && f[0] < p.down - 2).at(-1)?.[0] ?? -1e9;
        const after = mine.filter((f) => f[0] > p.up + 12); late += after.length;
        if (p.down - before > 800) { ready++; if (!mine.some((f) => f[1] === 0 && f[0] < p.down + 30)) dead++; }
        if (after.length) lines.push("  AFTER: " + JSON.stringify(ev.filter((e) => e[0] >= p.down - 400 && e[0] < p.down + 2000).map((e) => [Math.round(e[0] - p.down), ...e.slice(1)])));
        lines.push(`${(p.down - t0).toFixed(0)}+${(p.up - p.down).toFixed(0)} (last swing ${(p.down - before).toFixed(0)} ago): ${mine.map((f) => `${(f[0] - p.down).toFixed(0)}${f[1] ? "!" + f[1] : ""}`).join(",") || "-"}`);
      }
      console.log(`clicks: ${presses.length}, ready ${ready}, of them without a swing ${dead}; pulses after the release ${late}\n  ` + lines.join("\n  "));
    }],
    ["cadence", async () => {
      if (!baseline) await running();
      await page.keyboard.down("KeyW");
      await page.evaluate(() => { const target = document.pointerLockElement ?? document; const g = globalThis as any; let sum = 0, off = false; g.__sentX = 0;
        // as a real mouse: raw moves at once, one mousemove a page frame with their sum
        const id = setInterval(() => { sum += 2; g.__sentX += 2; target.dispatchEvent(new PointerEvent("pointerrawupdate", { bubbles: true, movementX: 2, movementY: 0 })); }, 2);
        const f = () => { if (sum) { target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, movementX: sum, movementY: 0 })); sum = 0; } if (!off) g.__evioClient.raf(f); }; g.__evioClient.raf(f); g.__turn = () => { off = true; clearInterval(id); f(); }; });
      const read = () => page.evaluate(() => [performance.now(), (globalThis as any).__evioClient.stats.pageFrames]);
      // EVIO_PRESENT=1: the browser's own trace: how often it put a new picture on the (hidden) screen
      const cdp = process.env.EVIO_PRESENT === "1" ? await ctx.newCDPSession(page) : null, seen = new Map<string, number[]>();
      if (cdp) { cdp.on("Tracing.dataCollected", (e: any) => { for (const v of e.value) if (/DrawAndSwap|Swap|Present|BeginFrame$|SubmitCompositorFrame|SwapBuffers/.test(v.name) && /^[BXbIn]$/.test(v.ph)) { const k = v.name + " " + v.pid; (seen.get(k) ?? seen.set(k, []).get(k)!).push(v.ts / 1000); } }); await cdp.send("Tracing.start", { transferMode: "ReportEvents", categories: "viz,gpu,cc,benchmark" } as any); }
      const a = await read(), rows = await page.evaluate(() => (globalThis as any).__evioClient.trace(1200)) as number[][], b = await read();
      if (cdp) { const done = new Promise((r) => cdp.once("Tracing.tracingComplete", r)); await cdp.send("Tracing.end"); await done; for (const [k, v] of [...seen].sort((x, y) => y[1].length - x[1].length).slice(0, 24)) { v.sort((x, y) => x - y); const g = v.slice(1).map((t, i) => t - v[i]).sort((x, y) => x - y); console.log(`  browser: ${k}: ${(v.length / ((v.at(-1)! - v[0]) / 1000)).toFixed(0)}/s, ms between half ${g[g.length >> 1]?.toFixed(1)} 95% ${g[Math.floor(g.length * 0.95)]?.toFixed(1)}`); } }
      await page.evaluate(() => (globalThis as any).__turn()); await page.keyboard.up("KeyW");
      const s = (rows.at(-1)![0] - rows[0][0]) / 1000, gaps: number[] = [], moves: number[] = []; let turned = rows[0][0], moved = rows[0][0], turns = 0, steps = 0;
      for (let i = 1; i < rows.length; i++) { const r = rows[i], q = rows[i - 1]; if (Math.abs(r[4] - q[4]) > 1e-6) { gaps.push(r[0] - turned); turned = r[0]; turns++; } if (Math.hypot(r[1] - q[1], r[3] - q[3]) > 1e-4) { moves.push(r[0] - moved); moved = r[0]; steps++; } }
      const q = (g: number[], f: number) => [...g].sort((x, y) => x - y)[Math.floor(g.length * f)]?.toFixed(1);
      { const at = async () => (await page.evaluate(async () => (await (globalThis as any).__evioClient.probe()).camera.rotation[1])) as number; await page.waitForTimeout(150); let y = 0; for (let i = 1; i < rows.length; i++) y += Math.abs(Math.atan2(Math.sin(rows[i][4] - rows[i - 1][4]), Math.cos(rows[i][4] - rows[i - 1][4]))); console.log(`cadence: turned ${y.toFixed(3)} rad during the trace (${(y / s).toFixed(3)} rad/s), at the end yaw ${(await at()).toFixed(3)}`); }
      console.log(`cadence: drawn ${(rows.length / s).toFixed(0)}/s, page ${((b[1] - a[1]) / (b[0] - a[0]) * 1000).toFixed(0)}/s, new view ${(turns / s).toFixed(0)}/s (ms between: half ${q(gaps, 0.5)}, 95% ${q(gaps, 0.95)}, longest ${q(gaps, 0.9999)}), new place ${(steps / s).toFixed(0)}/s (half ${q(moves, 0.5)}, 95% ${q(moves, 0.95)}, longest ${q(moves, 0.9999)})`);
    }],
    // a bot circling us fast at EVIO_NEAR metres while we strafe: every tag on every drawn frame, and pictures
    ["neartags", async () => {
      const near = Number(process.env.EVIO_NEAR ?? 2.5), others = Number(process.env.EVIO_NEAR_REST ?? 5);
      for (let i = 0; i < 30 && String(await hook("({ bots }) => String(bots.length)")) === "0"; i++) await page.waitForTimeout(300);
      console.log("neartags:", await hook(`(function f(c) { const { me, bots, move, tick } = c, m = me.playerState.position; globalThis.__hook = f;
        bots.forEach((b, i) => { const a = i === 0 ? tick * 0.05 * 8 / ${near} : 0, d = i === 0 ? ${near} : ${others}; const yaw = i === 0 ? Math.PI + Math.sin(a) * 0.6 : Math.PI + (i - bots.length / 2) * 0.16; move(b, m.x - Math.sin(yaw) * d, m.y, m.z - Math.cos(yaw) * d); }); return "bots " + bots.length; })`));
      await page.waitForTimeout(800);
      if (process.env.EVIO_NEAR_TRACE !== "0" && !baseline) {
        const tracing = page.evaluate(() => (globalThis as any).__evioClient.trace(500, true));
        for (const k of ["KeyA", "KeyD", "KeyA", "KeyD"]) { await page.keyboard.down(k); await page.waitForTimeout(800); await page.keyboard.up(k); }
        fs.writeFileSync(path.join(outDir, "neartags.json"), JSON.stringify(await tracing));
      }
      for (let i = 0; i < 8; i++) await shot("neartags-" + i);
      await worker?.evaluate("globalThis.__hook = null; undefined");
    }],
    ["turn", async () => {
      // M4 4.4 "delayed": a steady stream of mouse moves (about every 4 ms, 3 px each, as a real mouse)
      // for 1.5 s; per drawn frame the view's yaw. Delay: first move to the first frame turned, last move
      // to the frame it stops; evenness: frames whose turn is off by over 50 % from the median
      const frames = 500;
      const tracing = baseline
        ? page.evaluate((n) => new Promise((res) => { const g = globalThis as any, out: number[][] = []; const f = (t: number) => { const c = g.__evioCam; if (c) out.push([performance.timeOrigin + t, c.rotation.y, c.rotation.x, c.rotation.z]); if (out.length < n) requestAnimationFrame(f); else res(out); }; requestAnimationFrame(f); }), frames)
        : page.evaluate((n) => (globalThis as any).__evioClient.trace(n), frames);
      await page.waitForTimeout(500);
      const sent = (await page.evaluate(() => new Promise((res) => {
        const target = document.pointerLockElement ?? document;
        const t0 = performance.timeOrigin + performance.now(); let last = t0;
        const id = setInterval(() => {
          const now = performance.timeOrigin + performance.now();
          if (now - t0 > 1500) { clearInterval(id); res([t0, last]); return; }
          target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, movementX: 3, movementY: 0 }));
          last = now;
        }, 4);
      }))) as number[];
      const rows = (await tracing) as number[][];
      // ours: yaw at index 4; ev.io's camera: its rotation (Euler order YXZ in ev.io: y is yaw)
      const yaw = rows.map((r) => [r[0], baseline ? r[1] : r[4]]);
      const unwrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
      const turned = (i: number) => Math.abs(unwrap(yaw[i][1] - yaw[i - 1][1])) > 1e-6;
      let first = -1, stop = -1;
      for (let i = 1; i < yaw.length; i++) { if (turned(i)) { if (first < 0 && yaw[i][0] >= sent[0]) first = i; stop = i; } }
      const steps: number[] = [];
      for (let i = 1; i < yaw.length; i++) if (yaw[i][0] > sent[0] + 150 && yaw[i][0] < sent[1] - 50) steps.push(Math.abs(unwrap(yaw[i][1] - yaw[i - 1][1])) / Math.max(1e-3, yaw[i][0] - yaw[i - 1][0]));
      const med = [...steps].sort((a, b) => a - b)[steps.length >> 1] || 0;
      const uneven = steps.filter((x) => Math.abs(x - med) > 0.5 * med).length, still = steps.filter((x) => x < 0.2 * med).length;
      console.log(`turn ${baseline ? "ev.io" : "ours"}${jitter ? ` (jitter ${jitter})` : ""}: delay to the first turned frame ${first > 0 ? (yaw[first][0] - sent[0]).toFixed(1) : "?"} ms, to the stop ${stop > 0 ? (yaw[stop][0] - sent[1]).toFixed(1) : "?"} ms; frames off by over 50 % ${uneven} of ${steps.length} (still ${still})`);
    }],
    ["settings", async () => {
      // the player's ev.io settings in our first person view: field of view, and turn per mouse pixel
      const stored = await page.evaluate(() => localStorage.getItem("ev_settings_k"));
      console.log("settings stored:", stored?.slice(0, 160));
      const cam = async () => (await page.evaluate(async () => (await (globalThis as any).__evioClient.probe()).camera)) as any;
      await page.evaluate(() => { const w = globalThis as any; w.__mv = { move: [0, 0], raw: [0, 0] }; addEventListener("mousemove", (e) => { w.__mv.move[0] += e.movementX; w.__mv.move[1]++; }, true); addEventListener("pointerrawupdate" as any, (e: any) => { w.__mv.raw[0] += e.movementX; w.__mv.raw[1]++; }, true); });
      const a = await cam();
      for (let i = 0; i < 6; i++) { await page.mouse.move(640 + 10 * (i + 1), 360); await page.waitForTimeout(30); }
      await page.waitForTimeout(400);
      const b = await cam();
      console.log("settings: events (sum of movementX, count):", JSON.stringify(await page.evaluate(() => (globalThis as any).__mv)), "high precision:", await page.evaluate(() => (globalThis as any).__evioClient.keys && JSON.parse(localStorage.getItem("ev_settings_k") ?? "{}").enableHighPrecisionMouseInput));
      console.log(`settings: fov ${a.fov.toFixed(1)}, aspect ${(a.aspect ?? 0).toFixed?.(2)}, turn for 60 px ${(b.rotation[1] - a.rotation[1]).toFixed(3)} rad (ev.io's: 60 x 1/60 x sensitivity.x)`);
    }],
    ["sprint", async () => { await page.keyboard.down("Shift"); await page.keyboard.down("KeyW"); await page.waitForTimeout(1500); await shot("sprint"); await page.waitForTimeout(1500); await page.keyboard.up("KeyW"); await page.keyboard.up("Shift"); }],
    ["strafe", async () => { await hold(["KeyA"], 1500); await hold(["KeyD"], 1500); }],
    ["jumps", async () => { for (let i = 0; i < 4; i++) { await page.keyboard.down("KeyW"); await page.keyboard.press("Space"); await page.waitForTimeout(700); await page.keyboard.up("KeyW"); } }],
    ["slide", async () => { await page.keyboard.down("Shift"); await page.keyboard.down("KeyW"); await page.waitForTimeout(800); await page.keyboard.down("KeyC"); await page.waitForTimeout(1200); await page.keyboard.up("KeyC"); await page.keyboard.up("KeyW"); await page.keyboard.up("Shift"); }],
    ["back + turn", () => hold(["KeyS"], 2000, -300)],
    // firing (step 3.4): held fire, moving and aimed; reload; switching by keys and wheel; the sword
    ["fire", async () => { await page.mouse.down(); await page.waitForTimeout(2000); await page.mouse.up(); }],
    ["fire + walk", async () => { await page.keyboard.down("KeyW"); await page.mouse.down(); await page.waitForTimeout(1500); await shot("fire"); await page.waitForTimeout(500); await page.mouse.up(); await page.keyboard.up("KeyW"); }],
    ["aim + fire", async () => { await page.mouse.down({ button: "right" }); await page.waitForTimeout(400); await page.mouse.down(); await page.waitForTimeout(1500); await page.mouse.up(); await page.mouse.up({ button: "right" }); }],
    ["reload", async () => { await page.keyboard.press("KeyR"); await page.waitForTimeout(900); await shot("reload"); await page.waitForTimeout(1600); }],
    ["switch", async () => { for (const k of ["KeyZ", "Digit1"]) { await page.keyboard.press(k); await page.waitForTimeout(800); } await page.mouse.wheel(0, 100); await page.waitForTimeout(800); await page.mouse.wheel(0, -100); await page.waitForTimeout(800); }],
    ["sword", async () => { await page.keyboard.press("KeyZ"); await page.waitForTimeout(700); await page.mouse.down(); await page.waitForTimeout(1500); await page.mouse.up(); await page.keyboard.press("Digit1"); await page.waitForTimeout(700); }],
    // a bot put 6 m before us in the open (once: held in the air it would fall ever faster on the server, and no shot would count);
    // before "hit bots" and "kill", which otherwise need one to come by
    ["near bot", async () => {
      console.log("near bot:", await hook(`({ me, bots, world, move }) => { const q = world.pickupPoints[0], y = me.playerState._ps.Qqg4go0;
        move(me, q.x + Math.sin(y) * 3, q.y + 0.3, q.z + Math.cos(y) * 3); bots.forEach((b, i) => move(b, q.x - Math.sin(y + i * 0.3) * 3, q.y + 0.3, q.z - Math.cos(y + i * 0.3) * 3)); return bots.length + " bots"; }`)); await page.waitForTimeout(300);
    }],
    // (EVIO_SIM=rayDebug=1: what the server decided about the shots)
    ["hit bots", async () => {
      await worker?.evaluate("globalThis.__shots = []; if (!globalThis.__log) { const l = globalThis.__log = console.log; console.log = (...a) => { const t = a.join(' '); if (/evio-(applyhit|lagcomp|shot|ray)/.test(t)) globalThis.__shots.push(t); l(...a); }; } undefined");
      await fireAtBots(1500); await shot("hit"); await fireAtBots(2500);
      const said = (await worker?.evaluate("globalThis.__shots")) as string[] | undefined; if (said?.length) console.log("server shots:", said.length + "\n  " + said.slice(20, 32).join("\n  "));
    }],
    // step 3.5b: fire at bots until ev.io's kill feed (raised over our drawing) shows a line; a
    // picture just after the first predicted hit (the damage number) and one at the kill
    ["kill", async () => {
      const lines = () => page.evaluate(() => document.getElementById("killMessagesDiv")?.children.length ?? 0);
      const before = await lines(), killed = async () => (await lines()) > before;
      const hitsNow = async () => (await counts()).hits?.predicted ?? 0;
      let numberShot = !firstLap, firing = false;
      const start = await hitsNow(), until = Date.now() + 12000;
      while (Date.now() < until && !(await killed())) {
        const aimed = await aimAtBot();
        if (aimed && !firing) { await page.mouse.down(); firing = true; }
        if (!aimed && firing) { await page.mouse.up(); firing = false; }
        if (!numberShot && (await hitsNow()) > start) { numberShot = true; await shot("number"); }
        if (!aimed) await page.waitForTimeout(150);
      }
      if (firing) await page.mouse.up();
      if (firstLap) console.log("kill line:", await killed());
      await page.waitForTimeout(300); await shot("kill");
    }],
    // step 3.5b: ev.io's chat over our drawing (Enter, type, Enter), then its scoreboard (Tab held);
    // afterwards our input must still play (the walk after it moves us)
    ["end", async () => {
      // step 3.7b: wait for the match's end (EVIO_ROUND_TICKS makes it short), then see what shows
      const live = () => page.evaluate(() => (globalThis as any).__evioClient.stats.live) as Promise<any>;
      const t0 = Date.now();
      while (Date.now() - t0 < 120000 && (await live())?.matchState !== 1) await page.waitForTimeout(250);
      const dom = () => page.evaluate(() => {
        const vis = (e: Element) => (e as HTMLElement).offsetParent !== null && getComputedStyle(e).visibility !== "hidden" && getComputedStyle(e).opacity !== "0";
        const shown = [...document.querySelectorAll("body *[id]")].filter((e) => vis(e) && (e as HTMLElement).offsetWidth > 100 && (e as HTMLElement).offsetHeight > 60 && !/^evio-client/.test(e.id)).map((e) => e.id);
        return { inMenu: document.documentElement.classList.contains("in_menu"), lock: document.pointerLockElement?.id ?? null, shown: shown.slice(0, 25) };
      });
      const start = Date.now();
      for (const ms of [500, 3000, 8000, 15000]) {
        while (Date.now() - start < ms) await page.waitForTimeout(100);
        const l = await live(); const probe = (await page.evaluate(() => (globalThis as any).__evioClient.probe())) as any;
        if (firstLap) { await shot("end-" + ms + "ms"); console.log(`end ${ms}ms: matchState ${l?.matchState} joinState ${l?.joinState} on ${(await state(page)).on} cam ${probe?.camBranch} ${JSON.stringify([probe?.camera?.position, probe?.victors, probe?.gameOverTicks])} ${JSON.stringify(await dom())}`); }
      }
      // the next game: the takeover must carry on (a click takes the pointer back, as in ev.io) and we must move
      const t1 = Date.now();
      while (Date.now() - t1 < 40000 && (await live())?.matchState === 1) await page.waitForTimeout(250);
      await page.waitForTimeout(2000);
      const pos = async () => (await page.evaluate(async () => (await (globalThis as any).__evioClient.players()).find((p: any) => p.local))) as any;
      if (firstLap) { await shot("end-next"); const l = await live(); console.log(`end next game: matchState ${l?.matchState} joinState ${l?.joinState} on ${(await state(page)).on} ${JSON.stringify(await dom())}`); }
      if (process.env.EVIO_DEBUG_NEXT) for (const t of ["before click", "after click"]) {
        if (t === "after click") { await page.mouse.click(640, 360); await page.waitForTimeout(1500); }
        const st = (await page.evaluate(() => { const c = (globalThis as any).__evioClient.stats; const pick = (o: any) => o && Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v !== "object")); return { live: pick(c.live), takeover: pick(c.takeover), inMenu: document.documentElement.classList.contains("in_menu"), lock: document.pointerLockElement?.id ?? null }; })) as any;
        console.log("end next debug", t, JSON.stringify(st).slice(0, 1500));
      } else { await page.mouse.click(640, 360); await page.waitForTimeout(500); }
      const a = await pos(); await page.keyboard.down("w"); await page.waitForTimeout(1000); await page.keyboard.up("w"); await page.waitForTimeout(300); const b = await pos();
      if (firstLap) console.log(`end next game walk: moved ${a && b ? Math.hypot(b.x - a.x, b.z - a.z).toFixed(2) : "?"} m, lock ${await page.evaluate(() => document.pointerLockElement?.id ?? null)}, on ${(await state(page)).on}`);
    }],
    // A match from its end to the next one: which camera, and does the picture stand still?
    // (EVIO_ROUND_TICKS=200 EVIO_SIM=intermissionTicks=160,roundWaitTicks=120; roundEndGameMode=2: a pause between two rounds)
    ["rounds", async () => {
      const look = () => page.evaluate(async () => {
        const c = (globalThis as any).__evioClient, p = await c.probe(), k = document.getElementById("evio-client-canvas") as HTMLCanvasElement;
        const o = document.createElement("canvas"); o.width = 320; o.height = 180; const g = o.getContext("2d")!; g.drawImage(k, 0, 0, 320, 180);
        return { ms: c.stats.live?.matchState, js: c.stats.live?.joinState, cam: p.camBranch, still: p.still, fov: p.fov, at: p.camera.position.map((v: number) => +v.toFixed(2)), me: Object.values(p.players).filter((q: any) => q.visible).length, on: !!c.takeoverState?.on, px: [...g.getImageData(0, 0, 320, 180).data] };
      });
      // EVIO_BEST_BOT=1: a bot has the best score, so the winner camera must go to it (4 m up and to the side)
      if (process.env.EVIO_BEST_BOT === "1") {
        let who = "none"; for (let i = 0; i < 20 && who === "none"; i++) { who = String(await hook("({ bots }) => { const b = bots[1]; if (!b) return 'none'; b.playerState.score = 900; return b.displayName; }")); if (who === "none") await page.waitForTimeout(300); }
        console.log("best bot:", who);
        for (let i = 0; i < 200 && (await page.evaluate(() => (globalThis as any).__evioClient.stats.live?.matchState)) !== 1; i++) await page.waitForTimeout(100);
        for (const ms of [500, 4500]) {
          await page.waitForTimeout(ms);
          console.log(`winner camera after ${ms} ms more:`, JSON.stringify(await page.evaluate(async (ours) => {
            const c = (globalThis as any).__evioClient, at = ours ? (await c.probe()).camera.position : (globalThis as any).__evioCam.position.toArray();
            return (await c.players()).map((p: any) => ({ who: p.local ? "us" : p.name, score: p.score, m: +Math.hypot(p.x - at[0], p.y - at[1], p.z - at[2]).toFixed(1) })).sort((a: any, b: any) => a.m - b.m).slice(0, 3);
          }, !baseline)));
        }
        await shot("winner"); return;
      }
      const seen = new Set<string>(), t0 = Date.now();
      let state = "", since = 0;
      while (Date.now() - t0 < Number(process.env.EVIO_ROUNDS_MS ?? 45000)) {
        const s = await page.evaluate(() => { const l = (globalThis as any).__evioClient.stats.live; return `match ${l?.matchState} join ${l?.joinState}${document.documentElement.classList.contains("in_menu") ? " menu" : ""}`; });
        if (s !== state) { state = s; since = Date.now(); console.log(`rounds ${((Date.now() - t0) / 1000).toFixed(1)} s: ${s}`); }
        if (!seen.has(s) && Date.now() - since > 1500) {
          seen.add(s); const name = "rounds-" + s.replaceAll(" ", "-");
          if (baseline) { await shot(name); await page.waitForTimeout(1200); await shot(name + "-b"); continue; }
          const a = await look(); await shot(name); await page.waitForTimeout(1200); const b = await look(); await shot(name + "-b");
          let n = 0; for (let i = 0; i < a.px.length; i += 4) if (Math.abs(a.px[i] - b.px[i]) + Math.abs(a.px[i + 1] - b.px[i + 1]) + Math.abs(a.px[i + 2] - b.px[i + 2]) > 12) n++;
          console.log(`  ${s}: ${JSON.stringify({ ...a, px: undefined })} -> ${JSON.stringify(b.at)}, ${n} of 57600 pixels changed in 1.2 s${b.px.every((v, i) => i % 4 === 3 || v === 0) ? " (EMPTY picture)" : ""}`);
        }
        await page.waitForTimeout(100);
      }
    }],
    ["killed", async () => {
      // step 3.7b: a bot kills us (run with EVIO_BOT_DAMAGE > 0, EVIO_BOT_LEVEL 10): the death camera turns to the killer
      if (!(Number(process.env.EVIO_BOT_DAMAGE) > 0)) { console.log("killed: skipped (EVIO_BOT_DAMAGE is 0: bots are harmless)"); return; }
      const me = async () => (await page.evaluate(async () => (await (globalThis as any).__evioClient.players()).find((p: any) => p.local))) as any;
      const t0 = Date.now();
      console.log("killed: settings", await worker?.evaluate(`JSON.stringify(["botDamageMult", "botLevel", "botCount"].map((k) => sim.gameServer.settings.get(k)))`));
      let n = 0;
      while (Date.now() - t0 < Number(process.env.EVIO_KILL_WAIT_MS ?? 60000) && (await me())?.health > 0) {
        // walk up to the nearest bot, facing it, without shooting (bots fire at us anyway; ours would kill them)
        await page.keyboard.down("w"); for (let i = 0; i < 4; i++) { await aimAtBot(); await page.waitForTimeout(60); } await page.keyboard.up("w");
        if (n++ % 10 === 0) { if (process.env.EVIO_DEBUG_SIM) console.log("killed: bots", await worker?.evaluate("JSON.stringify(globalThis.__botDebug ?? null)")); const l = (await page.evaluate(async () => (globalThis as any).__evioClient.players())) as any[]; const m = l.find((p) => p.local); console.log("killed: health", m?.health?.toFixed?.(2), "bots", JSON.stringify(l.filter((p) => !p.local).map((p) => [+Math.hypot(p.x - m.x, p.z - m.z).toFixed(1), +(+p.health).toFixed(2)]))); }
      }
      if ((await me())?.health > 0) { console.log("killed: no bot killed us in 60 s"); return; }
      const start = Date.now();
      for (const ms of [300, 1500, 3000]) {
        while (Date.now() - start < ms) await page.waitForTimeout(50);
        const probe = (await page.evaluate(() => (globalThis as any).__evioClient.probe())) as any;
        if (firstLap) { await shot("killed-" + ms + "ms"); console.log(`killed ${ms}ms: cam ${probe?.camBranch} ${JSON.stringify([probe?.camera?.position, probe?.camera?.rotation, probe?.deathTarget?.map((v: number) => +v.toFixed(2))])}`); }
      }
    }],
    ["packets", async () => {
      // M4 step 4.3: our input packets against ev.io's own, as sent. The live worker sees both: ev.io's
      // (a "sent" tap event: its client still sends while asleep, held back by the gate) and ours ("out").
      const { decode } = await import("@msgpack/msgpack");
      let live: import("playwright").Worker | null = null;
      for (const w of page.workers()) if ((await w.evaluate(() => (self as any).name).catch(() => "")).startsWith("live")) live = w;
      if (!live) throw new Error("no live worker");
      await live.evaluate(() => {
        const g = self as any; g.__cap = { evio: [], ours: [] };
        const on = g.onmessage; g.onmessage = (ev: any) => { const m = ev.data; if (m?.type === "tap" && m.event?.kind === "sent" && g.__cap.evio.length < 40) g.__cap.evio.push([...new Uint8Array(m.event.data.slice(0))]); return on(ev); };
        const post = g.postMessage.bind(g); g.postMessage = (m: any, t?: any) => { if (m?.type === "out" && g.__cap.ours.length < 40) g.__cap.ours.push([...m.packet]); return post(m, t); };
      });
      await hold(["KeyW"], 1500, 200);
      await page.mouse.down(); await page.waitForTimeout(400); await page.mouse.up();
      await page.waitForTimeout(1500);
      const cap = await live.evaluate(() => (self as any).__cap) as { evio: number[][]; ours: number[][] };
      const shape = (v: unknown): string => Array.isArray(v) ? "[" + v.map(shape).join(",") + "]" : v === null ? "null" : typeof v === "object" ? "{" + Object.keys(v as object).map((k) => k + ":" + shape((v as any)[k])).join(",") + "}" : typeof v === "number" ? (Number.isInteger(v) ? "int" : "float") : typeof v;
      const shapes = (list: number[][]) => { const out: Record<string, number> = {}; for (const b of list) { const p = decode(new Uint8Array(b)) as unknown[]; const frames = (p[5] as unknown[][]) ?? []; for (const f of frames) { const k = shape([p.slice(0, 5).map(() => 0), f]).replace(/\[(int,){4}int\]/, "hdr"); out[k] = (out[k] ?? 0) + 1; } out["packet " + shape(p.slice(0, 5))] = (out["packet " + shape(p.slice(0, 5))] ?? 0) + 1; } return out; };
      console.log("packets ev.io:", cap.evio.length, JSON.stringify(shapes(cap.evio)));
      console.log("packets ours:", cap.ours.length, JSON.stringify(shapes(cap.ours)));
      const sample = (list: number[][]) => list.length ? JSON.stringify(decode(new Uint8Array(list.at(-1)!))).slice(0, 400) : "-";
      console.log("packets ev.io last:", sample(cap.evio)); console.log("packets ours last:", sample(cap.ours));
      console.log("packets bytes: ev.io", cap.evio.slice(-1)[0]?.slice(0, 60).join(" "), "| ours", cap.ours.slice(-1)[0]?.slice(0, 60).join(" "));
    }],
    ["fault", async () => {
      // M4 step 4.1: a game packet our schema does not know (opcode 9999), given to our live worker as
      // if it came from the socket: we must give the game back at once, with the reason, and ev.io plays
      // on (the give-back walk at the end). ev.io's own client never sees it.
      const { encode } = await import("@msgpack/msgpack");
      const bad = [...encode([0, 1, [9999, 1]])];
      let injected = false;
      for (const w of page.workers()) {
        if (!(await w.evaluate(() => (self as any).name).catch(() => "")).startsWith("live")) continue;
        await w.evaluate((b) => { const data = new Uint8Array(b).buffer; (self as any).onmessage({ data: { type: "tap", event: { kind: "binary", data } } }); }, bad);
        injected = true;
      }
      await page.waitForTimeout(1500);
      const s = await state(page), rec = await page.evaluate(() => (globalThis as any).__evioClient.record);
      console.log(`fault: injected ${injected}, still playing ${s.on}, note "${s.note}", build ${rec.build}, record: ${rec.takeovers} takeover(s), give-backs ${JSON.stringify(rec.givebacks.map((g: any) => g.why))}`);
      if (s.on) throw new Error("the injected fault did not give the game back");
      // play on: take over again for the rest of the run
      await page.evaluate(() => (globalThis as any).__evioClient.takeover(true));
      for (let i = 0; i < 10 && !(await state(page)).on; i++) await page.waitForTimeout(500);
      for (let i = 0; i < 10 && (await state(page)).lock !== "evio-client-canvas"; i++) { await page.mouse.click(640, 360); await page.waitForTimeout(300); }
      console.log("fault: taken over again:", (await state(page)).on);
    }],
    ["restart", async () => {
      // the server's "start over" (!0): it sends it to a client that stops for a while, so the page is frozen
      // for 2 s, up to four times. ev.io answers !3. Own private rooms (EVIO_OFFICIAL=1): the sim has no !0
      const at = () => page.evaluate(() => { const c = (globalThis as any).__evioClient, t = c.stats.takeover ?? {}, l = c.stats.live ?? {}; return { on: c.gate?.on, restarts: t.restarts, corrections: t.corrections, checked: t.checked, maxError: t.maxError, tick: t.localTick, packets: l.packets, joinState: l.joinState, fault: l.lastFault, note: c.stats.note, signals: (globalThis as any).__signals }; });
      console.log("restart before:", JSON.stringify(await at()));
      const before = (await at()).restarts ?? 0;
      for (let i = 0; i < 4 && ((await at()).restarts ?? 0) === before; i++) {
        await page.evaluate(() => { const t = performance.now(); while (performance.now() - t < 2000); });
        await page.waitForTimeout(1200);
        console.log(`restart, froze ${i + 1}:`, JSON.stringify(await at()));
      }
      await page.keyboard.down("KeyW"); await page.waitForTimeout(2500); await page.keyboard.up("KeyW");
      console.log("restart after a walk:", JSON.stringify(await at()));
      await shot("restart");
    }],
    ["workerdies", async () => {
      // a worker that throws: once is a lost frame and we play on; three times in a row gives the game back (run it last, once per EVIO_DIES)
      if (!(await state(page)).on) return; // (a second lap)
      const kind = process.env.EVIO_DIES ?? "render";
      let w: import("playwright").Worker | null = null;
      for (const x of page.workers()) if ((await x.evaluate(() => (self as any).name).catch(() => "")).startsWith(kind)) w = x;
      if (!w) throw new Error("no worker " + kind);
      const broken = () => w!.evaluate(() => { setTimeout(() => { throw new Error("made by the check"); }); });
      await broken(); await page.waitForTimeout(1000);
      const once = await state(page);
      if (!once.on) throw new Error("one fault gave the game back: " + once.note);
      await broken(); await broken(); await page.waitForTimeout(700);
      const s = await state(page);
      console.log("workerdies:", kind, "| after one:", once.on, once.error, "| after three:", s.on, s.note);
      if (s.on || !/made by the check/.test(s.note)) throw new Error("a dying worker did not give the game back: " + s.note);
    }],
    ["lost", async () => {
      // with EVIO_LOSE: the failed files were asked for again, and what they hold is drawn
      for (let i = 0; i < 9; i++) { await page.waitForTimeout(2000); const r = await page.evaluate(() => { const c = (globalThis as any).__evioClient.stats; return { status: c.render?.status, gun: c.render?.gun, held: c.render?.held }; }); console.log("lost", i * 2 + 2, "s:", JSON.stringify(r)); if (i === 0 || i === 8) await shot("lost-" + i); }
      for (const x of page.workers()) console.log("lost files:", await x.evaluate(() => [(self as any).name, JSON.stringify((self as any).__lost ?? [])]).catch(() => ""));
    }],
    ["cardlost", async () => {
      // the graphics process dies in play (a driver reset): ev.io must have the game back, with the reason (run it alone: we cannot play on)
      const at = () => page.evaluate(() => { const c = (globalThis as any).__evioClient; return { on: c.gate?.on, fps: c.stats.render?.fps, note: c.stats.note, error: String((globalThis as any).__evioClientError ?? "").slice(0, 200) }; }).catch((e) => "no answer: " + String(e).slice(0, 100));
      console.log("cardlost before:", JSON.stringify(await at()), (await state(page)).on);
      const b = (await ctx.browser()?.newBrowserCDPSession()) ?? (await ctx.newCDPSession(page));
      await b.send("Browser.crashGpuProcess" as any).catch((e: unknown) => console.log("cardlost crash call:", String(e).slice(0, 150)));
      for (const ms of [1000, 3000, 5000]) {
        await page.waitForTimeout(ms);
        console.log(`cardlost +${ms} ms:`, JSON.stringify(await at()), "playing", (await state(page).catch(() => null))?.on);
        await page.screenshot({ path: path.join(outDir, `takeover-cardlost-${ms}.png`), timeout: 5000 }).catch((e) => console.log("no picture:", String(e).slice(0, 80)));
      }
      const s = await state(page);
      if (s.on || !/graphics card/.test(s.note)) throw new Error("the lost card did not give the game back: " + s.note);
    }],
    ["ship", async () => {
      // step 3.7b / M3 close-out: battle royale (EVIO_START_MODE=last_man_standing). We stay on the ship
      // through the start countdown and after, until the ship's damage kills us; the clock's text and our
      // state every few seconds, pictures along the way (EVIO_SHIP_SECONDS, default 90)
      const t0 = Date.now(), until = t0 + 1000 * Number(process.env.EVIO_SHIP_SECONDS ?? 90);
      let n = 0, deadAt = 0;
      while (Date.now() < until && (!deadAt || Date.now() - deadAt < 6000)) {
        const v = await page.evaluate(async () => { const g = globalThis as any, l = g.__evioClient.stats.live, me = (await g.__evioClient.players()).find((q: any) => q.local), pr = await g.__evioClient.probe(); return { ms: l?.matchState, join: l?.joinState, health: me?.health, y: me ? +(+me.y).toFixed(2) : null, cam: pr.camBranch, on: !!g.__evioClient.takeoverState?.on, inMenu: document.documentElement.classList.contains("in_menu") }; });
        console.log(`ship ${((Date.now() - t0) / 1000).toFixed(0)} s: ${JSON.stringify(v)}`);
        if (n++ % 3 === 0 || (v.health <= 0 && !deadAt)) await shot(`ship-${n}`);
        if (v.health <= 0 && !deadAt) deadAt = Date.now();
        await page.waitForTimeout(5000);
      }
      if (deadAt) await shot("ship-dead");
    }],
    ["spectate", async () => {
      // step 3.7b: a second human (ev.io's own client in another tab, the same lobby), then our death in
      // survival: we follow them (left / right click), P frees the camera. Run with EVIO_START_MODE=survival
      const second = await joinCustomLobby(ctx, "evio-client-takeover");
      for (let i = 0; i < 10 && !(await second.evaluate(() => !!document.pointerLockElement)); i++) { await second.bringToFront(); await second.mouse.click(640, 360); await second.waitForTimeout(800); }
      console.log("spectate: second player in the game:", await second.evaluate(() => !!document.pointerLockElement));
      await page.bringToFront();
      for (let i = 0; i < 10 && (await state(page)).lock !== "evio-client-canvas"; i++) { await page.mouse.click(640, 360); await page.waitForTimeout(300); }
      await page.waitForTimeout(2000);
      const look = async (tag: string) => {
        const pr = await page.evaluate(async () => { const g = globalThis as any; const p = await g.__evioClient.probe(); return { cam: p.camBranch, spec: p.spec, camera: p.camera.position.map((v: number) => +v.toFixed(2)), players: (await g.__evioClient.players()).map((q: any) => [q.id, q.name, q.local ? "me" : "", q.health, [q.x, q.y, q.z].map((v: number) => +(+v).toFixed(2))]), join: g.__evioClient.stats.live?.joinState, lock: document.pointerLockElement?.id ?? null, sent: g.__evioClient.stats.takeover?.packetsSent }; });
        await page.screenshot({ path: path.join(outDir, `takeover-${baseline ? "evio-" : ""}spectate-${tag}.png`) });
        console.log(`spectate ${tag}: ${JSON.stringify(pr)}`);
      };
      await look("before");
      // die to our own grenades, as "die" does
      const myHealth = async () => (await page.evaluate(async () => (await (globalThis as any).__evioClient.players()).find((p: any) => p.local)?.health)) as number;
      await page.mouse.move(640, 360); for (const y of [700, 1040, 1380, 1720]) await page.mouse.move(640, y, { steps: 6 });
      await page.waitForTimeout(200);
      const t0 = Date.now(); let k = 0;
      while (Date.now() - t0 < 15000 && ((await myHealth()) ?? 0) > 0) { const key = k++ % 2 ? "v" : "g"; await page.keyboard.down(key); await page.waitForTimeout(150); await page.keyboard.up(key); await page.waitForTimeout(700); }
      for (const ms of [1500, 4000]) { await page.waitForTimeout(ms === 1500 ? 1500 : 2500); await look("dead-" + ms + "ms"); }
      // the mouse turns the follow camera; then the next player (left click), the previous (right: no move while held)
      // small steps: ev.io's input drops a move over 100 px against the last one's direction (a spike)
      await page.mouse.move(640, 1720); for (let i = 1; i <= 20; i++) await page.mouse.move(640 + 15 * i, 1720 - 40 * i);
      await page.waitForTimeout(500); await look("turned");
      // the wheel up to the end: through their eyes; then down again
      for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, -100); await page.waitForTimeout(60); }
      await page.waitForTimeout(500); await look("first-person");
      for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, 100); await page.waitForTimeout(60); }
      await page.waitForTimeout(500); await look("wheel-back");
      await page.mouse.down(); await page.waitForTimeout(100); await page.mouse.up(); await page.waitForTimeout(800); await look("next");
      await page.mouse.down({ button: "right" }); await page.waitForTimeout(100); await page.mouse.up({ button: "right" }); await page.waitForTimeout(800); await look("previous");
      // P: the free camera, flown forward for a second
      await page.keyboard.press("KeyP"); await page.waitForTimeout(500); await look("free");
      await page.keyboard.down("KeyW"); await page.waitForTimeout(1000); await page.keyboard.up("KeyW"); await page.waitForTimeout(300); await look("free-flown");
      await page.keyboard.press("KeyP"); await page.waitForTimeout(800); await look("follow-again");
      await second.close();
    }],
    // the sniper's scope: sniper_shotgun mode (EVIO_START_MODE); aims with it held
    // a gun with a skin in hand, held, aimed and carried in a sprint (EVIO_SKIN, EVIO_GUN)
    ["skin", async () => {
      const gun = Number(process.env.EVIO_GUN ?? 9), weapon = async () => page.evaluate(async () => (await (globalThis as any).__evioClient.players()).find((p: any) => p.local)?.weapon);
      for (let i = 1; i <= 9 && (await weapon()) !== gun; i++) { await page.keyboard.press("Digit" + i); await page.waitForTimeout(900); }
      console.log("skin: weapon", await weapon());
      await page.waitForTimeout(4000); await shot("skin");
      await page.mouse.down({ button: "right" }); await page.waitForTimeout(1500); await shot("skin-aim"); await page.mouse.up({ button: "right" }); await page.waitForTimeout(800);
      await page.keyboard.down("Shift"); await page.keyboard.down("KeyW"); await page.waitForTimeout(1200); await shot("skin-sprint"); await page.keyboard.up("KeyW"); await page.keyboard.up("Shift");
    }],
    ["scope", async () => {
      const weapon = async () => page.evaluate(async () => (await (globalThis as any).__evioClient.players()).find((p: any) => p.local)?.weapon);
      for (let i = 1; i <= 9 && (await weapon()) !== 6; i++) { await page.keyboard.press("Digit" + i); await page.waitForTimeout(900); }
      console.log("scope: weapon", await weapon());
      await page.mouse.down({ button: "right" }); await page.waitForTimeout(2000); await shot("scope"); await page.mouse.up({ button: "right" }); await page.waitForTimeout(500);
    }],
    // ev.io's chat commands: the own character from outside, dancing or looked at
    ...(["dance", "examine"] as const).map((c): [string, () => Promise<void>] => [c, async () => {
      await page.keyboard.press("Enter"); await page.waitForTimeout(400);
      await page.keyboard.type("/" + c); await page.keyboard.press("Enter"); await page.waitForTimeout(400);
      if (!(await page.evaluate(() => !!document.pointerLockElement))) await page.mouse.click(640, 360);
      await page.waitForTimeout(2200); await shot(c);
      await turn(300); await page.waitForTimeout(700); await shot(c + "-turned");
      console.log(c + ":", JSON.stringify(await page.evaluate(async () => (await (globalThis as any).__evioClient.players()).find((p: any) => p.local))));
    }]),
    ["portal", async () => {
      // a map portal walked through: predicted, so no correction in it (the placing itself is one)
      const at = async () => { const p = (await page.evaluate(async () => (await (globalThis as any).__evioClient.players()).find((q: any) => q.local))) as any; return [p.x, p.y, p.z].map((v: number) => v.toFixed(1)).join(" "); };
      await worker?.evaluate("globalThis.__place = true"); await page.waitForTimeout(1500);
      const from = await at(), c0 = (await counts()).corrections;
      await page.keyboard.down("KeyW"); await page.waitForTimeout(900); await page.keyboard.up("KeyW"); await page.waitForTimeout(800);
      const s = await state(page);
      console.log(`portal: ${from} -> ${await at()}, corrections in it: ${(await counts()).corrections - c0}`, baseline ? "" : JSON.stringify((s.stats.diffs ?? []).slice(-3)));
      await shot("portal");
    }],
    ["bomb", async () => { for (let i = 0; i < 40 && (await page.evaluate(() => (globalThis as any).__evioClient.stats.live?.matchState)) !== 0; i++) await page.waitForTimeout(1000); await worker?.evaluate("globalThis.__layBomb = true"); await page.waitForTimeout(1500); await shot("bomb"); }],
    // search and destroy (EVIO_START_MODE=search_and_destroy): plant at a site, then (as the defenders) defuse; the sounds, prompts and bars
    ["plant", async () => {
      await running();
      console.log("plant:", await hook(`({ me, match, world, giveBomb, move }) => { me.teamId = 2; const s = world.bombSites[0]; match.bomb = { plantedAt: null, defused: false, pos: null, carrier: me.playerId }; giveBomb(me.playerState); move(me, s.x, s.y + 1, s.z); return JSON.stringify(s); }`));
      await page.waitForTimeout(1200); await shot("plant-ready");
      const c0 = await counts();
      await page.mouse.down(); await page.waitForTimeout(2000); await shot("planting"); await page.waitForTimeout(2600); await page.mouse.up(); await page.waitForTimeout(300);
      const c1 = await counts();
      console.log(`plant: ${c1.corrections - c0.corrections} corrections in ${c1.checked - c0.checked} ticks`, JSON.stringify(baseline ? "" : ((await state(page)).stats.diffs ?? []).slice(-3)));
      await page.keyboard.press("Digit1"); await page.waitForTimeout(200); await page.keyboard.down("KeyX"); await page.waitForTimeout(400); await shot("planted-fullmap"); await page.keyboard.up("KeyX"); await shot("planted");
    }],
    ["defuse", async () => {
      await running();
      console.log("defuse:", await hook(`({ me, match, tick }) => { me.teamId = 1; const p = me.playerState.position; match.bomb = { plantedAt: tick, defused: false, age: 0, carrier: null, pos: { x: p.x - Math.sin(me.playerState.yaw) * 2, y: p.y + 1, z: p.z - Math.cos(me.playerState.yaw) * 2 } }; }`));
      await page.waitForTimeout(1100); await shot("defuse-ready");
      const c0 = await counts();
      await page.keyboard.down("KeyH"); await page.waitForTimeout(3000); await shot("defusing"); await page.keyboard.up("KeyH"); await page.waitForTimeout(300);
      const c1 = await counts();
      console.log(`defuse: ${c1.corrections - c0.corrections} corrections in ${c1.checked - c0.checked} ticks`);
    }],
    ["explode", async () => {
      await running();
      // the planted bomb 25 m ahead, one second before it goes off
      console.log("explode:", await hook(`({ me, match, tick }) => { const p = me.playerState.position, y = me.playerState.yaw; match.bomb = { plantedAt: tick - 57 * 20, defused: false, age: 0, carrier: null, pos: { x: p.x - Math.sin(y) * 25, y: p.y + 1, z: p.z - Math.cos(y) * 25 } }; }`));
      for (let i = 0; i < 16; i++) { await page.waitForTimeout(130); await shot("explode-" + i); }
    }],
    ["revive", async () => {
      await running(); await page.waitForTimeout(2500); // (the round's spawn)
      console.log("revive:", await hook(`({ me, bots, move }) => { const b = globalThis.__downed = bots.find((q) => q.teamId === me.teamId), p = b.playerState; b.playerState.healthPoints = 0; b.playerState.deathStateTimer = 1; const at = { ...p.position }; globalThis.__pin = setInterval(() => { if (p.healthPoints > 0) clearInterval(globalThis.__pin); else move(b, at.x, at.y, at.z); }, 5); return me.teamId + " " + b.playerId + " " + p.healthPoints; }`));
      await page.waitForTimeout(700);
      console.log("beside:", await hook(`({ me, move }) => { const p = globalThis.__downed.playerState.position; move(me, p.x + Math.sin(me.playerState.yaw) * 1.5, p.y + 0.1, p.z + Math.cos(me.playerState.yaw) * 1.5); }`));
      await page.waitForTimeout(900); await shot("revive-ready"); console.log("players:", JSON.stringify(await page.evaluate(async () => (await (globalThis as any).__evioClient.players()).map((p: any) => [p.name, p.team, p.health, p.x, p.y, p.z, p.local]))));
      const where = `({ me, match }) => { const d = globalThis.__downed, f = (s) => { const p = s.playerState, q = p._ps?.Qdsukt4; return [p.position.x, p.position.y, p.position.z, q?.x, q?.y, q?.z].map((v) => v?.toFixed(1)).join(" ") + " hp " + p.healthPoints + " dead " + p.deathStateTimer; }; return "me " + f(me) + " | it " + f(d) + " | mode " + match.gameMode + " held " + [...(me.playerState.heldActions ?? [])] + " ticks " + me.playerState.reviveHoldTicks; }`;
      console.log("revive before:", await hook(where));
      const c0 = await counts();
      await page.keyboard.down("KeyT"); await page.waitForTimeout(1500); console.log("revive holding:", await hook(where)); await shot("reviving"); await page.waitForTimeout(2300); await page.keyboard.up("KeyT");
      const c1 = await counts();
      console.log(`revive: ${c1.corrections - c0.corrections} corrections in ${c1.checked - c0.checked} ticks; the teammate's health`, await hook(`() => String(globalThis.__downed.playerState.healthPoints)`));
    }],
    // the next round on another map (EVIO_NEXT_MAP), while we play
    ["map", async () => {
      console.log("map:", await hook(`({ switchMap, sessions }) => { switchMap(sessions, ${JSON.stringify(process.env.EVIO_NEXT_MAP ?? "Bishop")}).catch((e) => console.log("switch failed " + e)); }`));
      for (let i = 0; i < 12; i++) { await page.waitForTimeout(1000); const s = await state(page); console.log(`map ${i + 1}s: on ${s.on}, ${baseline ? "" : `sent ${s.stats.packetsSent}, predicted ${s.stats.predicted}, corrections ${s.stats.corrections}, maps ${s.stats.maps}, ready ${s.stats.ready}, joinState ${s.stats.joinState}`}`); if (i === 5) { await shot("map-new"); await page.keyboard.down("KeyW"); } }
      await page.keyboard.up("KeyW"); await shot("map-walked");
    }],
    ["fullmap", async () => { await page.keyboard.down("KeyX"); await page.waitForTimeout(500); await shot("fullmap"); await page.keyboard.up("KeyX"); await page.waitForTimeout(300); await shot("fullmap-off"); }],
    // battle royale: the ship's doors go when the match runs, the ship once everybody is down
    ["shipgone", async () => {
      const scene = async (at: string) => console.log("ship", at, JSON.stringify(await page.evaluate(async () => (await (globalThis as any).__evioClient.probe()).brScene)), await hook(`({ match, me, bots }) => "mode " + match.gameMode + " heights " + [me, ...bots].map((s) => s.playerState.position.y.toFixed(0))`));
      await scene("at first"); await shot("ship-first");
      await hook(`({ match }) => { match.timer = Math.min(match.timer, 999999 - 800); }`); // (its 40 s countdown, cut short; it counts down from 999999, and below 0 both clients and the server take the round as over)
      await running(); await page.waitForTimeout(1500); await scene("running"); await shot("ship-running");
      await hook(`({ me, bots, move }) => { for (const s of [me, ...bots]) { const p = s.playerState.position; move(s, p.x + 100, p.y - 300, p.z); } }`);
      await page.waitForTimeout(1500); await scene("all down"); await shot("ship-gone");
      await hook(`({ brAgain }) => { brAgain(); }`); await page.waitForTimeout(1500); await scene("next countdown");
    }],
    // slide jumping, as a player keeps their speed: sprint, slide (C stays down), jump at each landing, Shift tapped
    // at some of them. EVIO_JUMP_LATE=ms after the landing seen
    ["slidejump", async () => {
      await running();
      const me = () => page.evaluate(async () => { const p = (await (globalThis as any).__evioClient.players()).find((q: any) => q.local); return { g: p?.grounded as boolean, x: p?.x as number, z: p?.z as number }; });
      const c0 = await counts(), late = Number(process.env.EVIO_JUMP_LATE ?? 0); let jumps = 0, way = 0, last = await me();
      await page.keyboard.down("ShiftLeft"); await page.keyboard.down("KeyW"); await page.waitForTimeout(900);
      await page.keyboard.down("KeyC"); await page.waitForTimeout(150);
      const end = Date.now() + 1000 * seconds; let was = true, turn = 0;
      while (Date.now() < end) {
        const m = await me(), d = Math.hypot(m.x - last.x, m.z - last.z); if (d < 10) way += d; last = m;
        if (m.g && (!was || jumps === 0 || Math.random() < 0.15)) {
          if (late) await page.waitForTimeout(late);
          if (jumps % 3 === 2) { await page.keyboard.up("ShiftLeft"); await page.keyboard.down("ShiftLeft"); }
          await page.keyboard.press("Space", { delay: 40 }); jumps++;
          if (++turn % 4 === 0) { await page.mouse.move(640 + (turn % 8 ? 260 : 0), 360, { steps: 6 }); }
        }
        was = m.g; await page.waitForTimeout(12);
      }
      await page.keyboard.up("KeyC"); await page.keyboard.up("KeyW"); await page.keyboard.up("ShiftLeft");
      const c1 = await counts(); console.log(`slidejump: ${jumps} jumps, ${way.toFixed(0)} m, corrections ${c1.corrections - c0.corrections} of ${c1.checked - c0.checked}`);
      for (const x of (await state(page)).stats.diffs ?? []) console.log("  slidejump correction", x);
    }],
    // a slide the moment of landing: sprint, jump, C pressed in the air, about every 3.5 s (the boost's cooldown is
    // 2.5 s), turned round each time to stay where there is room
    ["slideland", async () => {
      await running(); const c0 = await counts(); let x = 640;
      for (let i = 0; i < seconds / 3.5; i++) {
        await page.keyboard.down("ShiftLeft"); await page.keyboard.down("KeyW"); await page.waitForTimeout(1300);
        await page.keyboard.press("Space", { delay: 40 }); await page.waitForTimeout(250); await page.keyboard.up("ShiftLeft"); await page.keyboard.down("KeyC"); await page.waitForTimeout(1300);
        await page.keyboard.up("KeyC"); await page.keyboard.up("KeyW"); x += 2270; await page.mouse.move(x, 360, { steps: 8 }); await page.waitForTimeout(400);
      }
      const c1 = await counts(); console.log(`slideland: corrections ${c1.corrections - c0.corrections} of ${c1.checked - c0.checked}`);
      for (const d of (await state(page)).stats.diffs ?? []) console.log("  slideland correction", d);
    }],
    // EVIO_SETTINGS='{"showFPS":true,"showPing":true}' (or enableCinematicMode, thirdPersonCam, disableBulletGlow): where
    // ev.io's page elements for them are and what is on the screen; ours beside it (M5 5.2, battle royale's counter 5.3)
    ["watch", async () => {
      // our player once every half second for 12 s: health, team, join state, whether the menu is up (both clients)
      await page.evaluate(() => {
        const w = globalThis as any, seen: string[] = w.__menuTrace = [], note = (what: string) => seen.push(what + " " + (new Error().stack ?? "").split("\n").slice(2, 12).map((l) => l.trim().replace(/https?:[^ )]*[/]/g, "")).join(" < "));
        const ex = document.exitPointerLock.bind(document); document.exitPointerLock = () => { note("exitPointerLock"); ex(); };
        const set = Element.prototype.setAttribute; Element.prototype.setAttribute = function (k, v) { if (this === document.documentElement && k === "class" && String(v).includes("in_menu")) note("in_menu"); set.call(this, k, v); };
        document.addEventListener("pointerlockchange", () => seen.push("lock now " + (document.pointerLockElement?.id ?? "none")), true);
      });
      for (let i = 0; i < 24; i++) {
        console.log("watch:", JSON.stringify(await page.evaluate(async () => { const c = (globalThis as any).__evioClient, l = c.stats.live, p = (await c.players()).find((q: any) => q.local) ?? {}; return [l?.tick, "on", !!c.takeoverState?.on, "menu", document.documentElement.classList.contains("in_menu"), "join", l?.joinState, "match", l?.matchState, "hp", p.health, "team", p.team, "resets", c.takeoverState?.stats?.resets, "predicted", c.takeoverState?.stats?.predicted]; })));
        await page.waitForTimeout(500);
      }
      console.log("menu trace:\n  " + (await page.evaluate(() => (globalThis as any).__menuTrace as string[])).slice(0, 8).join("\n  "));
    }],
    ["ammo", async () => {
      await running(); await worker?.evaluate("globalThis.__empty = true"); await page.waitForTimeout(1500);
      const line = () => page.evaluate(() => { const e = document.getElementById("error_message")!, s = getComputedStyle(e), r = e.getBoundingClientRect(); return [s.display, Number(s.opacity).toFixed(2), e.textContent, s.color, s.fontSize, [r.x, r.y, r.width, r.height].map(Math.round).join(",")].join(" "); });
      const plays = () => page.evaluate(() => (globalThis as any).__evioClient.stats.sounds?.emptyClip ?? 0);
      const p0 = await plays(); await page.mouse.down(); await page.waitForTimeout(120); await shot("ammo");
      const seen: string[] = []; for (let i = 0; i < 14; i++) { seen.push(await line()); await page.waitForTimeout(100); }
      await page.mouse.up(); await page.waitForTimeout(900);
      console.log("ammo line:", seen.join(" | "), "| after:", await line(), "| our empty clicks:", (await plays()) - p0);
      await worker?.evaluate("globalThis.__empty = false"); await page.waitForTimeout(500);
    }],
    ["results", async () => {
      // a table as ev.io writes it (updateEarnPanel: only when the server sends its reward values, which the sim does not)
      const table = (rows: string) => page.evaluate((r) => { document.getElementById("performanceDiv")!.innerHTML = "<table>" + r + "</table>"; }, rows);
      const cells = () => page.evaluate(() => [...document.querySelectorAll("#performanceDiv tr")].map((r) => [...r.children].map((d) => d.textContent!.trim()).join("=")));
      // shots, then the match's end (EVIO_ROUND_TICKS=160): ev.io's results stay up, its table has our shots
      for (let i = 0; i < 4; i++) { await page.mouse.down(); await page.waitForTimeout(350); await page.mouse.up(); await page.waitForTimeout(150); }
      for (let i = 0; i < 60 && (await page.evaluate(() => (globalThis as any).__evioClient.stats.live?.matchState)) !== 1; i++) await page.waitForTimeout(250);
      await page.waitForTimeout(4000); await shot("results");
      console.log("results:", JSON.stringify(await page.evaluate(() => { const c = (globalThis as any).__evioClient; return { on: !!c.takeoverState?.on, menu: document.documentElement.classList.contains("in_menu"), over: getComputedStyle(document.getElementById("roundOverMessage")!).display, ourShots: c.stats.takeover?.shots, table: [...document.querySelectorAll("#performanceDiv tr")].map((r) => [...r.children].map((d) => d.textContent!.trim()).join("=")) }; })));
      const row = (l: string, v: string) => `<tr><td>${l}</td><td><div id="currency_image_rewards"> </div>${v}</td></tr>`;
      await table(row("K/D this match", "2") + row("Shots Fired", "10") + row("Shots Missed", "6") + row("Shots Hit", "4") + row("Percent of shots landed", "40%") + row("Total damage done", "50") + row("Assists", "1"));
      await page.waitForTimeout(500); console.log("table with 10 of ev.io's shots:", JSON.stringify(await cells()));
      await table(""); await page.waitForTimeout(500); console.log("next table, no new shots:", JSON.stringify(await cells()));
      // the next match goes on, and Esc still opens the menu
      for (let i = 0; i < 160 && (await page.evaluate(() => (globalThis as any).__evioClient.stats.live?.matchState)) !== 0; i++) await page.waitForTimeout(250);
      await page.mouse.click(640, 360); await page.waitForTimeout(1500); await shot("next-match");
      const now = () => page.evaluate(() => ({ on: !!(globalThis as any).__evioClient.takeoverState?.on, menu: document.documentElement.classList.contains("in_menu"), lock: document.pointerLockElement?.id ?? null }));
      console.log("next match:", JSON.stringify(await now()));
      if (!baseline) { await page.evaluate(() => document.exitPointerLock()); await page.waitForTimeout(600); console.log("lock lost in play:", JSON.stringify(await now())); await page.mouse.click(640, 360); await page.waitForTimeout(2500); console.log("back:", JSON.stringify(await now())); }
    }],
    ["swordhit", async () => {
      // the sword on a bot held in front of us (EVIO_SWORD_M: its distance, 2 m): each server hit should be predicted
      await running(); await page.keyboard.press("KeyZ"); await page.waitForTimeout(900);
      console.log("bot:", await hook(`({ me, bots, move }) => { const b = bots[0]; if (!b) return "none"; const d = ${Number(process.env.EVIO_SWORD_M ?? 2)}; globalThis.__pin = setInterval(() => { const p = me.playerState.position, y = me.playerState._ps.Qqg4go0; b.playerState.healthPoints = 100; move(b, p.x - Math.sin(y) * d, p.y, p.z - Math.cos(y) * d); }, 10); return "held at " + d + " m"; }`));
      await page.waitForTimeout(600);
      const h0 = await counts(); await page.mouse.down(); await page.waitForTimeout(400); await shot("swordhit"); await page.waitForTimeout(3600); await page.mouse.up(); await page.waitForTimeout(1800);
      const h1 = await counts(); console.log("sword hits:", JSON.stringify(h0.hits), "->", JSON.stringify(h1.hits), "shots", h0.shots, "->", h1.shots);
      await hook(`() => { clearInterval(globalThis.__pin); }`);
    }],
    ["pickup", async () => {
      // the shotgun picked up with 3 rounds: the wheel reaches it at once, and it goes when they are spent
      await running(); await page.waitForTimeout(800);
      const hud = async () => (await page.evaluate(async () => { const c = (globalThis as any).__evioClient, me = (await c.players()).find((p: any) => p.local); return { server: me.weapon, ours: (await c.probe()).camera.weapon, corrections: c.stats.takeover?.corrections, last: c.stats.takeover?.diffs?.at(-1)?.slice(0, 60) }; }));
      console.log("pickup: before", JSON.stringify(await hud()), await hook("(h) => { const p = h.me.playerState; if (!p.weaponList.includes(7)) p.weaponList.push(7); (p.pickupAmmo ??= {})[7] = 3; return 'given'; }"));
      await page.waitForTimeout(500);
      for (let i = 0; i < 4 && (await hud()).ours !== 7; i++) { await page.mouse.wheel(0, 100); await page.waitForTimeout(700); console.log("  wheel:", JSON.stringify(await hud())); }
      await shot("pickup");
      for (let i = 0; i < 5; i++) { await page.mouse.down(); await page.waitForTimeout(120); await page.mouse.up(); await page.waitForTimeout(1000); console.log("  shot:", JSON.stringify(await hud())); }
      await shot("pickup-spent");
    }],
    ["turnaround", async () => {
      await running(); await page.waitForTimeout(1500);
      console.log("flags:", JSON.stringify(await page.evaluate(async () => ({ us: (await (globalThis as any).__evioClient.players()).filter((p: any) => p.local).map((p: any) => [p.team, p.x, p.y, p.z]), flags: (await (globalThis as any).__evioClient.probe?.())?.flags, slider: !!document.getElementById("ui_scale_slider"), scalable: [...document.querySelectorAll(".ui-scalable")].map((e) => e.id || e.className) }))));
      for (let k = 0; k < 4; k++) { await shot("turn" + k); await page.mouse.move(640, 360); for (let i = 1; i <= 12; i++) await page.mouse.move(640 + 50 * i, 360); await page.waitForTimeout(400); }
    }],
    ["covered", async () => {
      // what ev.io's page shows (text or a picture) under ours: each must be drawn by us or raised
      await running(); await page.waitForTimeout(2500); await shot("covered");
      // EVIO_POPUPS=1: ev.io's rare notices, put in or shown as its code does
      if (process.env.EVIO_POPUPS === "1") console.log("popups:", JSON.stringify(await page.evaluate(() => {
        document.getElementById("game_hud_inner")?.insertAdjacentHTML("beforeend", '<div id="clan_notify">+5 CP</div>');
        const a = document.createElement("div"); a.id = "achievement-completed-popup"; a.innerHTML = "<h1>ACHIEVEMENT COMPLETED</h1>"; document.body.append(a); a.style.transform = "scale(1)"; a.style.opacity = "1";
        const er = document.getElementById("error_message"); if (er) { er.style.display = "block"; er.textContent = "error text"; }
        const em = document.getElementById("emoji-popup"); if (em) em.style.display = "block";
        return ["clan_notify", "achievement-completed-popup", "error_message", "emoji-popup", "spectatorsLabel", "team_chat_toggle", "quest_progress_cont", "local_game_warning"].map((id) => { if (id === "local_game_warning") return ["scalable:", ...[...document.querySelectorAll(".ui-scalable")].map((x) => (x.id || x.className) + " " + getComputedStyle(x).transform + " " + getComputedStyle(x).transformOrigin)]; const e = document.getElementById(id); if (!e) return [id, "not in the page"]; const s = getComputedStyle(e), r = e.getBoundingClientRect(); return [id, s.display, s.position, s.zIndex, [r.x, r.y, r.width, r.height].map(Math.round).join(","), e.parentElement?.id || e.parentElement?.tagName]; });
      })));
      console.log("covered:", (await page.evaluate(() => {
        const out: string[] = [];
        for (const e of document.querySelectorAll<HTMLElement>("body *")) {
          const s = getComputedStyle(e), r = e.getBoundingClientRect();
          const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim()) || s.backgroundImage !== "none" || e.tagName === "IMG" || e.tagName === "CANVAS";
          if (!own || !e.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || r.width < 2 || r.height < 2 || r.right <= 0 || r.bottom <= 0 || r.x >= innerWidth || r.y >= innerHeight || /^evio-client/.test(e.id)) continue;
          let up = false, name = "";
          for (let p: HTMLElement | null = e; p && p !== document.body; p = p.parentElement) { if (Number(getComputedStyle(p).zIndex) >= 2147483646) up = true; if (!name && p.id) name = p.id; }
          if (!up) out.push(name + (e.id === name ? "" : ">" + (e.className || e.tagName)) + ' "' + (e.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30) + '" ' + [r.x, r.y, r.width, r.height].map(Math.round).join(","));
        }
        return out;
      })).join("\n  "));
      await shot("popups");
      await page.evaluate(() => { document.getElementById("clan_notify")?.remove(); document.getElementById("achievement-completed-popup")?.remove(); for (const id of ["error_message", "emoji-popup"]) { const e = document.getElementById(id); if (e) e.style.display = "none"; } });
    }],
    ["specnext", async () => {
      // search and destroy (EVIO_BOTS=7): a dead team mate's skull and the pictures on the minimap (dead ourselves,
      // ev.io spectates). Survival: left click goes to the next living player, right click back; its bots are
      // never followed, so a run that tests with them needs EVIO_PATCH to let them count
      const order = async () => (await page.evaluate(async () => (await (globalThis as any).__evioClient.players()).filter((p: any) => !p.local && p.health > 0).map((p: any) => p.id))) as string[];
      const name = () => page.evaluate(async () => { const s = (globalThis as any).__evioClient?.probe ? await Promise.race([(globalThis as any).__evioClient.probe(), new Promise((r) => setTimeout(() => r(null), 1000))]) as any : null; return { ours: s ? [s.camBranch, s.spec?.follow] : null, evio: document.getElementById("spec_target_div")?.innerText ?? null }; });
      await running(); await page.waitForTimeout(2500); // (the round's spawn)
      // one of three team mates dead: a skull on the minimap, and passed over below
      await hook(`({ me, bots }) => { const p = bots.filter((b) => b.teamId === me.teamId)[1].playerState; p.healthPoints = 0; p.deathStateTimer = 1; }`); await page.waitForTimeout(900); await shot("mate-dead");
      console.log("pictures from:", JSON.stringify(await page.evaluate(() => [...new Set([...document.querySelectorAll("#teamAlivePlayersDiv .teamAlivePlayer")].map((d) => getComputedStyle(d).backgroundImage))])), "page", page.url().split("?")[0]);
      console.log("team:", await hook(`({ me, bots }) => { me.playerState.healthPoints = 0; me.playerState.deathStateTimer = 1; return bots.filter((b) => b.teamId === me.teamId).map((b) => b.playerId + " hp " + b.playerState.healthPoints).join(", "); }`));
      await page.waitForTimeout(4500); await shot("spec-first");
      const seen = [await name()];
      for (const b of ["left", "left", "left", "left", "right", "right", "right"] as const) { await page.mouse.down({ button: b }); await page.waitForTimeout(120); await page.mouse.up({ button: b }); await page.waitForTimeout(500); seen.push(await name()); }
      if (!baseline) console.log("living, in ev.io's order:", JSON.stringify(await order()));
      console.log("specnext (first, 4 next, 3 back):", JSON.stringify(seen.map((s) => baseline ? s.evio : s.ours)));
      await shot("spec-last");
    }],
    ["boss", async () => {
      // survival (EVIO_SIM=survivalBossEveryNWaves=1): a boss before us, behind the floor (its skull), killed in view;
      // the best-time line ev.io writes for a logged-in player (we play as a guest: put in as ev.io would)
      await page.evaluate(() => { const d = document.getElementById("roundCountdown")!; const add = () => { if (!d.querySelector(".bestTimeP")) d.insertAdjacentHTML("beforeend", '<p class="bestTimeP">Your Best time: 00:04:10</p>'); }; new MutationObserver(add).observe(d, { childList: true, subtree: true, characterData: true }); add(); });
      let found = "none";
      for (let i = 0; i < 40 && found.startsWith("none"); i++) { found = String(await hook(`({ me, bots, move }) => { const b = globalThis.__boss = bots.find((q) => q.isBoss && q.playerState.healthPoints > 0); if (!b) return "none of " + bots.length; const o = { ...me.playerState.position }, y = me.playerState.yaw; globalThis.__spot = [9, 0, 0]; globalThis.__pin = setInterval(() => { const [f, s, d] = globalThis.__spot; move(me, o.x, o.y, o.z); for (const q of bots) if (q !== b) move(q, o.x + 300, o.y + 300, o.z); if (b.playerState.healthPoints > 0) move(b, o.x - Math.sin(y) * f - Math.cos(y) * s, o.y + 0.1 - d, o.z - Math.cos(y) * f + Math.sin(y) * s); }, 5); return "boss " + b.playerId; }`)); await page.waitForTimeout(250); }
      console.log("boss:", found);
      await page.waitForTimeout(900); await shot("boss-seen");
      for (const [i, s] of [[9, 0, 2], [14, 12, 0], [40, 0, 0]].entries()) { await hook(`() => { globalThis.__spot = ${JSON.stringify(s)}; }`); await page.waitForTimeout(700); await shot("boss-hidden" + (i + 1)); if (!baseline) console.log("boss at", JSON.stringify(s), JSON.stringify(await page.evaluate(async () => (await (globalThis as any).__evioClient.players()).filter((p: any) => p.local || p.health > 0).slice(0, 12).map((p: any) => [p.name, p.x, p.y, p.z].map((v) => typeof v === "number" ? +v.toFixed(1) : v))))); }
      await hook(`() => { globalThis.__spot = [9, 0, 0]; }`); await page.waitForTimeout(700);
      console.log("killed:", await hook(`() => { const p = globalThis.__boss.playerState; p.healthPoints = 0; p.deathStateTimer = 1; return "ok"; }`));
      for (const k of [1, 2, 3, 4]) await shot("boss-death" + k);
      await hook(`() => { clearInterval(globalThis.__pin); }`);
      console.log("clock:", JSON.stringify(await page.evaluate(() => { const d = document.getElementById("roundCountdown")!, p = d.querySelector(".bestTimeP")!, c = getComputedStyle(p); const was = { color: c.color, size: c.fontSize }; p.classList.add("newBest"); const fresh = { color: c.color, size: c.fontSize, weight: c.fontWeight }; return { text: d.innerText, was, fresh, chat: document.getElementById("messages")?.innerText?.slice(-200) }; })));
    }],
    ["display", async () => {
      await page.waitForTimeout(4500); await shot("display");
      await page.mouse.down(); await page.waitForTimeout(250); await shot("display-fire"); await page.mouse.up();
      console.log("display:", JSON.stringify(await page.evaluate(() => ["fps_div", "ping_div", "left_alive", "game_hud_inner", "chat-window", "killMessagesDiv", "canvas_crosshair", "minimap_canvas", "statsTableDivCont", "speedLinesDiv", "vignetteDiv", "evio-client-hud", "evio-client-fps", "ping_span"].map((id) => {
        const e = document.getElementById(id); if (!e) return [id, null];
        const r = e.getBoundingClientRect(), s = getComputedStyle(e), up: string[] = []; for (let p = e.parentElement; p; p = p.parentElement) up.push(p.id || p.tagName);
        if (id === "game_hud_inner") console.log("evio-client tree", [...document.querySelectorAll("#game_hud *[id]")].map((x) => (x.closest("#game_hud_inner") ? "in:" : "OUT:") + x.id).filter((x) => !/weapon_div|abil/.test(x)).join(" "), "| body:", [...document.body.children].map((x) => x.id).filter(Boolean).join(" ").slice(0, 900));
        return [id, e.textContent?.trim().slice(0, 60), [r.x, r.y, r.width, r.height].map(Math.round), s.display, s.position, s.fontSize, s.color, s.zIndex, s.textAlign, up.join("<")];
      }))));
    }],
    // battle royale's countdown (EVIO_START_MODE=last_man_standing): walking into the ship's closed doors, solid only then
    ["shipdoor", async () => {
      const c0 = await counts(), at = async () => page.evaluate(async () => { const c = (globalThis as any).__evioClient, p = (await c.players()).find((q: any) => q.local); return [c.stats.live?.matchState, ...[p.x, p.y, p.z].map((v: number) => +v.toFixed(1))].join(" "); });
      for (const k of ["KeyW", "KeyA", "KeyS", "KeyD"]) {
        await hook(`({ me, move }) => move(me, -8.4, 539.1, -14.6)`); await page.waitForTimeout(500); const a = await counts();
        await page.keyboard.down(k); await page.waitForTimeout(2500); await page.keyboard.up(k); await page.waitForTimeout(300);
        const b = await counts(); console.log(`shipdoor ${k}: state and place`, await at(), "corrections", b.corrections - a.corrections, "of", b.checked - a.checked);
      }
      const c1 = await counts(); console.log("shipdoor total corrections", c1.corrections - c0.corrections, "of", c1.checked - c0.checked);
    }],
    // shadows switched off and on again: drawn anew after their working images were freed
    ["shadows", async () => {
      const mem = () => page.evaluate(() => (globalThis as any).__evioClient.stats.render?.memory);
      await page.waitForTimeout(1500); console.log("shadows on", JSON.stringify(await mem())); await shot("shadows-1-on");
      for (const [k, on] of [[2, false], [3, true]] as const) { await page.evaluate((v) => (globalThis as any).__evioClient.perf({ shadows: v }), on); await page.waitForTimeout(2200); console.log("shadows", on ? "on again" : "off", JSON.stringify(await mem())); await shot(`shadows-${k}-${on ? "on" : "off"}`); }
    }],
    // several maps one after another (EVIO_MAPS): what stays on the graphics card
    ["maps", async () => {
      const mem = async (at: string) => { const r = await page.evaluate(() => { const s = (globalThis as any).__evioClient.stats.render; return { map: s?.map, status: s?.status, ...s?.memory }; });
        const card = await new Promise<string>((ok) => execFile("nvidia-smi", ["--query-gpu=memory.used", "--format=csv,noheader,nounits"], (e, out) => ok(e ? "-" : out.trim())));
        console.log(`maps ${at}: ${JSON.stringify(r)} card ${card} MB on ${(await state(page)).on}`); return r; };
      await page.waitForTimeout(2000); await mem("start");
      for (const [i, name] of (process.env.EVIO_MAPS ?? "Bishop,Vestige,Enclave,Bishop,Vestige,Enclave").split(",").entries()) {
        const before = (await page.evaluate(() => (globalThis as any).__evioClient.stats.render?.map)) as string;
        await hook(`({ switchMap, sessions }) => { switchMap(sessions, ${JSON.stringify(name)}).catch((e) => console.log("switch failed " + e)); }`);
        for (let k = 0; k < 40 && (await page.evaluate((b) => { const r = (globalThis as any).__evioClient.stats.render; return r?.map === b || r?.status !== "map ready"; }, before)); k++) await page.waitForTimeout(250);
        for (let k = 0; k < 16 && !(await state(page)).on; k++) { if (await page.evaluate(() => document.documentElement.classList.contains("in_menu"))) await page.mouse.click(640, 360); await page.waitForTimeout(500); }
        await page.waitForTimeout(2500); await mem(`${i + 1} ${name}`); await shot(`maps-${i + 1}-${name}`);
      }
    }],
    // dead: ev.io's CLICK TO PLAY menu, a click, alive again: our picture stays up all through (EVIO_MENU_F8=1: F8 in the menu gives ev.io back)
    ["respawn", async () => {
      await running();
      await page.evaluate(() => { const w = globalThis as any; w.__view = []; const c = document.getElementById("evio-client-canvas")!, h = document.getElementById("evio-client-hud")!; let was = "";
        const id = setInterval(() => { const s = `on ${w.__evioClient.takeoverState.on} menu ${document.documentElement.classList.contains("in_menu")} picture ${c.style.opacity} hud ${h.style.display}`; if (s !== was) w.__view.push([Math.round(performance.now()), was = s]); }, 10); w.__viewStop = () => clearInterval(id); });
      console.log("respawn:", await hook("({ me }) => { me.playerState.healthPoints = 0; me.playerState.deathStateTimer = 1; }"));
      // (the official servers' ev.io opens it by itself about 4 s after a death; here its menu button does)
      for (let i = 0; i < 60 && (await page.evaluate(() => (globalThis as any).__evioClient.stats.live?.joinState)) !== 4; i++) await page.waitForTimeout(50);
      await page.evaluate(() => document.getElementById("hamburger")?.click());
      await page.waitForTimeout(700); await shot("respawn-menu"); console.log("respawn layers:", JSON.stringify(await page.evaluate(() => ["canvas", "game_hud", "game_menu_overlay", "click_to_play", "spectate_div", "minimap_canvas", "evio-client-canvas"].map((id) => { const out: string[] = []; for (let e = document.getElementById(id) as HTMLElement | null; e && e !== document.documentElement; e = e.parentElement) { const s = getComputedStyle(e); out.push(`${e.tagName}#${e.id}.${String(e.className).slice(0, 20)} z${s.zIndex} ${s.position} ${s.display} o${s.opacity}${s.transform !== "none" ? " T" : ""}${s.filter !== "none" ? " F" : ""}`); } return out; })))); console.log("respawn in the menu:", JSON.stringify(await page.evaluate(() => { const l = (globalThis as any).__evioClient.stats.live; return [l.joinState, l.matchState, document.documentElement.className]; })));
      if (process.env.EVIO_MENU_F8 === "1") { await page.keyboard.press("F8"); await page.waitForTimeout(400); await shot("respawn-f8"); }
      await page.mouse.click(640, 360); await page.waitForTimeout(200); await shot("respawn-clicked"); await page.waitForTimeout(3500); await shot("respawn-after");
      for (const [t, s] of await page.evaluate(() => { const w = globalThis as any; w.__viewStop(); return w.__view; })) console.log("respawn view", t, s);
      console.log("respawn health", await hook("({ me }) => String(me.playerState.healthPoints)"), "lock", await page.evaluate(() => document.pointerLockElement?.id ?? null));
    }],
    // ev.io's menu by M and by Esc (the key, and the lost pointer lock a real Esc brings), and back into the game
    ["menu", async () => {
      await running();
      const now = async (at: string) => console.log("menu", at, JSON.stringify(await page.evaluate(() => ({ on: (globalThis as any).__evioClient.takeoverState.on, menu: document.documentElement.classList.contains("in_menu"), lock: document.pointerLockElement?.id ?? null, join: (globalThis as any).__evioClient.stats.live?.joinState }))), "server", await hook("({ me }) => { const p = me.playerState; return [p.healthPoints, p.joinState, p.deathStateTimer, Math.round(p.position.x), Math.round(p.position.y), Math.round(p.position.z)].join(' '); }"));
      await now("start");
      for (const [how, open] of [["M", () => page.keyboard.press("KeyM")], ["M again", () => page.keyboard.press("KeyM")], ["Esc key", () => page.keyboard.press("Escape")], ["lock lost", () => page.evaluate(() => document.exitPointerLock())]] as [string, () => Promise<unknown>][]) {
        await open(); await page.waitForTimeout(600); await now(how + ": open"); await shot("menu-" + how.replace(" ", "-")); await page.waitForTimeout(1500); await shot("menu-" + how.replace(" ", "-") + "-later");
        if (how.startsWith("M")) await page.keyboard.press("KeyM"); else await page.mouse.click(640, 360);
        for (let k = 0; k < 12 && !(await state(page)).on; k++) await page.waitForTimeout(500);
        await page.waitForTimeout(700); await now(how + ": closed");
      }
    }],
    // in the menu: a setting changed; spectate and play again; the match ends and the next one starts under it (EVIO_ROUND_TICKS)
    ["menuchat", async () => {
      // the chat box under ev.io's menu and its windows: what a click at its middle would reach, and pictures
      if (!baseline) await running();
      await page.evaluate(() => { const w = document.getElementById("chat-messages"); if (w) for (let i = 0; i < 6; i++) { const d = document.createElement("div"); d.className = "chat-message"; d.textContent = "tester: a chat line " + i; w.append(d); } });
      const top = async (what: string) => { console.log(`menuchat ${what}:`, JSON.stringify(await page.evaluate(() => { const c = document.getElementById("chat-window")!, r = c.getBoundingClientRect(), s = getComputedStyle(c), e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2), i = document.getElementById("chat_input"); return { in: c.parentElement?.id, z: s.zIndex, box: [r.x, r.y, r.width, r.height].map(Math.round), top: e ? c.contains(e) ? "the chat" : e.id || e.className || e.tagName : null, input: i && getComputedStyle(i).display + " z" + getComputedStyle(i).zIndex }; }))); await shot("menuchat-" + what.replaceAll(" ", "-")); };
      await top("playing"); await page.keyboard.press("KeyM"); await page.waitForTimeout(700); await top("menu");
      for (const [name, sel] of [["settings", "#settings_button"], ["lobbies", "#lobbies_button, #show_lobbies_button, #find_game_button"]]) { console.log("menuchat", name, "button:", await page.evaluate((q) => { const e = document.querySelector(q) as HTMLElement | null; e?.click(); return e?.id ?? null; }, sel)); await page.waitForTimeout(1200); await top(name); }
    }],
    ["menuedge", async () => {
      await running();
      const at = async (what: string) => console.log(`menuedge ${what}:`, JSON.stringify(await page.evaluate(async () => { const c = (globalThis as any).__evioClient, p = await c.probe(); return { on: c.takeoverState.on, menu: document.documentElement.classList.contains("in_menu"), join: c.stats.live?.joinState, match: c.stats.live?.matchState, fov: +p.fov.toFixed(1), cam: p.camBranch, gun: p.gunShown, takeovers: c.record.takeovers, lock: document.pointerLockElement?.id ?? null, hud: document.getElementById("evio-client-hud")!.style.display, blur: document.getElementById("evio-client-canvas")!.style.filter }; })));
      const click = async (sel: string) => { await page.evaluate((q) => { const e = document.querySelector(q) as HTMLElement; e?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); e?.click(); }, sel); };
      if (!process.env.EVIO_ROUND_TICKS) {
        await at("start"); await page.keyboard.press("KeyM"); await page.waitForTimeout(500);
        console.log("menuedge setting:", await page.evaluate(() => { const k = "ev_settings_k", s = JSON.parse(localStorage.getItem(k) ?? "{}"); s.fov = 70; localStorage.setItem(k, JSON.stringify(s)); return Object.keys(s).filter((x) => /fov/i.test(x)).join(); }));
        await page.mouse.click(640, 360); await page.waitForTimeout(700); await at("setting changed");
        await page.keyboard.press("KeyM"); await page.waitForTimeout(500); await click("#spectate_div"); await page.waitForTimeout(2500); await at("spectating"); await shot("menuedge-spectate");
        await page.keyboard.press("KeyM"); await page.waitForTimeout(700); await at("menu while spectating"); await shot("menuedge-spectate-menu"); await page.mouse.click(640, 360); await page.waitForTimeout(1500); await at("clicked (ev.io: still spectating)");
        await page.keyboard.press("KeyM"); await page.waitForTimeout(700); console.log("menuedge button:", await page.evaluate(() => document.getElementById("join_div")?.textContent ?? null)); await click("#join_div"); await page.waitForTimeout(3000); await at("playing again"); await shot("menuedge-again");
        return;
      }
      await page.keyboard.press("KeyM"); let was = "";
      for (const t0 = Date.now(); Date.now() - t0 < 32000;) { const s = await page.evaluate(() => { const c = (globalThis as any).__evioClient, l = c.stats.live; return `${l?.matchState}/${l?.joinState} ${c.takeoverState.on} ${document.documentElement.classList.contains("in_menu")}`; }); if (s !== was) { was = s; await at("under the menu"); } await page.waitForTimeout(200); }
      if (await page.evaluate(() => document.documentElement.classList.contains("in_menu"))) await page.mouse.click(640, 360);
      await page.waitForTimeout(2500); await at("after the match, clicked"); await shot("menuedge-next");
    }],
    // running, then the menu opened and closed: does the picture jump back, is the gun there, did the takeover start again?
    ["menurun", async () => {
      await running();
      for (const how of ["M", "click"]) {
        await page.evaluate(() => { const w = globalThis as any, c = w.__evioClient, out: any[] = w.__run = []; let on = true; w.__runStop = () => { on = false; };
          (async () => { while (on) { const p = await c.probe(); out.push([Math.round(performance.now()), ...p.camera.position, p.gunShown ? 1 : 0, c.takeoverState.on ? 1 : 0, document.documentElement.classList.contains("in_menu") ? 1 : 0]); await new Promise((r) => setTimeout(r, 15)); } })(); });
        const packets = () => page.evaluate(() => (globalThis as any).__evioClient.record.takeovers);
        const before = await packets();
        const key = how === "M" ? "KeyD" : "KeyA";
        await page.keyboard.down(key); await page.waitForTimeout(700); await page.keyboard.press("KeyM"); await page.waitForTimeout(900); await shot("menurun-" + how); await page.keyboard.up(key);
        if (how === "M") await page.keyboard.press("KeyM"); else await page.mouse.click(640, 360);
        await page.waitForTimeout(250); await page.keyboard.down(key); await page.waitForTimeout(700); await page.keyboard.up(key); await page.waitForTimeout(300); await shot("menurun-" + how + "-after");
        const r = await page.evaluate(() => { const w = globalThis as any; w.__runStop(); return w.__run as number[][]; });
        // a step back: against the way of the last 100 ms
        let back = 0, jump = 0; for (let i = 1; i < r.length; i++) { const d = [1, 2, 3].map((k) => r[i][k] - r[i - 1][k]), m = Math.hypot(...d); jump = Math.max(jump, m); const j = Math.max(0, i - 6), v = [1, 2, 3].map((k) => r[i - 1][k] - r[j][k]); if (d[0] * v[0] + d[2] * v[2] < 0) back = Math.max(back, m); }
        console.log(`menurun ${how}: ${r.length} samples, moved ${Math.hypot(r.at(-1)![1] - r[0][1], r.at(-1)![3] - r[0][3]).toFixed(1)} m, largest step ${jump.toFixed(3)} m, largest step back ${back.toFixed(3)} m, without gun ${r.filter((x) => !x[4]).length}, not ours ${r.filter((x) => !x[5]).length}, in the menu ${r.filter((x) => x[6]).length}, takeovers ${before} -> ${await packets()}, lock ${await page.evaluate(() => document.pointerLockElement?.id ?? null)}`);
      }
    }],
    // F8 off, on and off again, each with ev.io's page as the player sees it (pictures and its HUD's elements)
    // every item (health, armour, the ability upgrades), then the weapon tiers, on one spot, ours and ev.io's: items-<n>-ours / -evio.png,
    // the middle of the picture. EVIO_SPOT: which of the map's spots; run with EVIO_START_MODE=survival
    ["items", async () => {
      await running();
      const spot = Number(process.env.EVIO_SPOT ?? 0), tiers = [1, 2, 3, 4], all = [...Array(11).keys(), ...tiers.map((t) => 100 + t)];
      const view = page.viewportSize()!, clip = { x: view.width / 2 - 200, y: view.height / 2 - 150, width: 400, height: 300 };
      const yaw = async () => page.evaluate(async () => (await (globalThis as any).__evioClient.players()).find((q: any) => q.local)) as Promise<any>;
      console.log("items: me", JSON.stringify(await yaw()).slice(0, 300));
      const show = (n: number) => hook(`({ me, bots, world, pickups, move }) => { const q = world.pickupPoints[${spot}], ps = me.playerState._ps, y = ps.Qqg4go0; pickups.forEach((s) => { s.itemIndex = ${n < 100 ? n : -1}; s.tier = ${n < 100 ? 1 : n - 100}; s.availableAtTick = 0; }); ps.Qq7zdfv = 1; bots.forEach((b) => move(b, q.x, q.y + 200, q.z)); move(me, q.x + Math.sin(y) * 3, q.y + 0.3, q.z + Math.cos(y) * 3); return JSON.stringify([q, y, pickups[${spot}]]); }`);
      for (const who of ["ours", "evio"]) {
        if (who === "evio") { await page.keyboard.press("F8"); await page.waitForTimeout(1500); }
        for (const n of all) { const r = await show(n); if (n === 0) console.log("items:", who, r); await page.waitForTimeout(n ? 700 : 1800); await page.screenshot({ path: path.join(outDir, `items-${n}-${who}.png`), clip }); }
      }
    }],
    // survival's horde in a row before us (EVIO_START_MODE=survival, EVIO_SIM="survivalBossEveryNWaves=1,survivalMeleeBotRatio=0 or 1"), ours and ev.io's; then the first ones dead
    ["horde", async () => {
      if (process.env.EVIO_START_MODE !== "infection") await running(); // (infection waits for a second human: its bots are made zombies as they stand)
      let n = "0"; for (let i = 0; i < 30 && !(Number(n) >= 3); i++) { n = String(await hook("({ bots }) => String(bots.filter((b) => b.playerState.healthPoints > 0).length)")); await page.waitForTimeout(500); }
      const facing = async () => (await page.evaluate(async () => (await (globalThis as any).__evioClient.probe()).camera.rotation[1])) as number, look = process.env.EVIO_START_MODE === "infection" ? await facing() : null;
      const pin = (dead: number) => hook(`(function f(c) { const { me, bots, move, world, infect } = c, m = me.playerState.position, y = ${look} ?? me.playerState._ps.Qqg4go0; if (${process.env.EVIO_START_MODE === "infection"}) { const q = world.pickupPoints[0]; move(me, q.x + Math.sin(y) * 3, q.y + 0.3, q.z + Math.cos(y) * 3); } globalThis.__hook = f; me.playerState._ps.Qq7zdfv = 1;
        [...bots].sort((a, b) => !!b.isBoss - !!a.isBoss).slice(0, 5).forEach((b, i) => { if (${process.env.EVIO_START_MODE === "infection"}) infect(b, i % 2 === 0); if (i > 0 && i <= ${dead} && b.playerState.healthPoints > 0) { b.playerState.healthPoints = 0; b.playerState.deathStateTimer = 1; } if (b.playerState.healthPoints > 0) { const a = y + (i - 2) * 0.28; move(b, m.x - Math.sin(a) * 6, m.y, m.z - Math.cos(a) * 6); } });
        return JSON.stringify(bots.map((b) => [b.playerId, !!b.isBoss, !!b.playerState.isZombie, b.skinUrl])); })`);
      console.log("horde:", await pin(0)); await page.waitForTimeout(2500); await shot("horde-ours"); console.log("horde skins:", JSON.stringify(await page.evaluate(async () => { const g = (globalThis as any).__evioClient, p = await g.probe(); return [p.players, p.billboards, (await g.players()).map((q: any) => [q.id, q.zombie, q.boss, q.health])]; })));
      await pin(2); await page.waitForTimeout(500); await shot("horde-dead-ours");
      await page.keyboard.press("F8"); await page.waitForTimeout(1500); await shot("horde-evio");
      await pin(4); await page.waitForTimeout(500); await shot("horde-dead-evio");
      await worker?.evaluate("globalThis.__hook = null; undefined");
    }],
    // bots seen; we look away, they go 60 m up; we look back: nothing of them may still stand there (they jump and land all the while)
    ["ghost", async () => {
      const place = (up: number) => hook(`(function f(c) { const { me, bots, move, world, tick } = c, q = world.pickupPoints[0], y = globalThis.__ghostYaw ??= me.playerState._ps.Qqg4go0; globalThis.__hook = f;
        if (tick % 10 === 0) { move(me, q.x, q.y + 0.3, q.z); bots.forEach((b, i) => { const a = y + (i - 1) * 0.35; move(b, q.x - Math.sin(a) * 5, q.y + 1.5 + ${up}, q.z - Math.cos(a) * 5); }); }
        return bots.length + " bots"; })`);
      const yaw = async () => (await page.evaluate(async () => (await (globalThis as any).__evioClient.probe()).camera.rotation[1])) as number;
      console.log("ghost:", await place(0)); await page.waitForTimeout(1500); await shot("ghost-before");
      const from = await yaw(); let turned = 0;
      while (turned < 6000 && Math.cos((await yaw()) - from) > -0.7) { await turn(200); turned += 200; }
      await page.waitForTimeout(300); await place(60); await page.waitForTimeout(1500); await shot("ghost-away");
      while (turned > 0) { await turn(-200); turned -= 200; }
      for (const i of [1, 2]) { await page.waitForTimeout(500); await shot("ghost-after-" + i); }
      console.log("ghost: turned from", from.toFixed(2), "back to", (await yaw()).toFixed(2));
      await worker?.evaluate("globalThis.__hook = null; undefined");
    }],
    // the full map (X held), ours and ev.io's: modes with a minimap
    ["mapturn", async () => {
      await running(); await page.waitForTimeout(1500); await shot("mapturn-small"); const pr: any = await page.evaluate(async () => (await (globalThis as any).__evioClient.probe())); console.log("mapturn:", JSON.stringify([pr.camera, pr.minimap]));
      for (const who of ["ours", "evio"]) {
        if (who === "evio") { await page.keyboard.press("F8"); await page.waitForTimeout(1500); }
        await page.keyboard.down("KeyX"); await page.waitForTimeout(500); await shot("mapturn-" + who); await page.keyboard.up("KeyX");
      }
    }],
    ["toggle", async () => {
      // EVIO_LATER=1: battle royale's 40 s countdown cut short (its timer counts down from 999999: never near 0, that reads as the round over)
      if (process.env.EVIO_LATER) console.log("countdown cut:", await hook(`({ match }) => { match.timer = Math.min(match.timer, 999999 - 800); }`));
      await running();
      // EVIO_LATER=1: battle royale's match running, on the ground
      const where = async (what: string) => console.log(`where ${what}:`, JSON.stringify(await page.evaluate(async () => { const c = (globalThis as any).__evioClient, p = (await c.players()).find((q: any) => q.local), s = c.stats.takeover; return { match: c.stats.live?.matchState, join: c.stats.live?.joinState, health: p?.health, at: p && [p.x, p.y, p.z].map((v: number) => +v.toFixed(1)), tick: s?.localTick, evio: s?.evioTick, predicted: s?.predicted, checked: s?.checked, noMatch: s?.noMatch, corrected: s?.corrections, behind: c.stats.evioBehind }; })), "ev.io corrected", evioDiverged);
      // EVIO_LATER=burn / dead: we stay on the ship (the bots leave it) until it burns us / has killed us
      if (/burn|dead/.test(process.env.EVIO_LATER ?? "")) {
        const me = () => page.evaluate(async () => { const c = (globalThis as any).__evioClient, p = (await c.players()).find((q: any) => q.local); return { join: c.stats.live?.joinState as number, health: p ? p.health as number : -1 }; });
        await hook(`({ bots, move }) => { for (const s of bots) { const p = s.playerState.position; move(s, p.x + 100, p.y - 300, p.z); } }`);
        const dead = process.env.EVIO_LATER === "dead"; let m = await me();
        for (let k = 0; k < 160 && !(dead ? m.health <= 0 || m.join !== 1 : m.health < 1); k++) { await page.waitForTimeout(250); m = await me(); if (dead && m.health < 1 && m.health > 0.1) await hook(`({ me }) => { me.playerState._ps.Qq7zdfv = 0.02; }`); } // (the burn takes 40 s from full; lowered before it, health grows back)
        await where(dead ? "dead" : "burning"); await shot("ship-end"); if (!dead) { await page.keyboard.down("KeyX"); await page.waitForTimeout(400); await shot("ship-fullmap"); await page.keyboard.up("KeyX"); } if (dead) await page.waitForTimeout(4000);
      }
      // off the ship at once, as a player does (it burns 15 s after the start), gliding down to the ground
      if (process.env.EVIO_LATER === "1") {
        await where("start"); await page.keyboard.press("Space", { delay: 80 }); await page.waitForTimeout(250);
        await hook(`({ me, bots, move }) => { for (const s of [me, ...bots]) { const p = s.playerState.position; move(s, p.x + 100, p.y - 120, p.z); } }`);
        await page.keyboard.down("KeyW"); for (let k = 0; k < 6; k++) { await page.waitForTimeout(1500); await where("down " + k); } await page.keyboard.up("KeyW");
      }
      const ui = () => page.evaluate(() => JSON.stringify([...document.querySelectorAll<HTMLElement>("body [id], html > [id]")].filter((e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 4 && r.height > 4 && s.display !== "none" && s.visibility !== "hidden" && +s.opacity > 0; }).map((e) => e.id)));
      const was = JSON.parse(await page.evaluate(() => (globalThis as any).__uiBefore ?? "[]")) as string[];
      // EVIO_AT="x,y,z;x,y,z": the pairs taken from there instead, once each
      for (const [i, at] of (process.env.EVIO_AT ?? "").split(";").filter(Boolean).entries()) {
        await hook(`({ me, move }) => move(me, ${at})`); await page.waitForTimeout(1500);
        await shot(`at-${i}-ours`); await page.keyboard.press("F8"); await page.waitForTimeout(1200); await shot(`at-${i}-evio`);
        await page.keyboard.press("F8"); for (let k = 0; k < 16 && !(await state(page)).on; k++) await page.waitForTimeout(250);
        await page.waitForTimeout(400);
      }
      if (process.env.EVIO_AT) return;
      await where("ours 0"); await shot("toggle-0-ours");
      for (let i = 1; i <= 3; i++) {
        await page.keyboard.press("F8"); await page.waitForTimeout(1500); await where("evio " + i); await shot(`toggle-${i}-evio`);
        const now = JSON.parse(await ui()) as string[];
        console.log(`toggle ${i} ev.io:`, JSON.stringify(await page.evaluate(() => ({ cls: document.documentElement.className, lock: document.pointerLockElement?.id ?? null }))), "gone", was.filter((x) => !now.includes(x)).join(","), "| new", now.filter((x) => !was.includes(x)).join(","));
        const [h0, h1] = (await page.evaluate(`[globalThis.__hudBefore, ${HUD}]`) as string[]).map((x) => new Map((JSON.parse(x ?? "[]") as string[][]).map((e) => [e[0], e.slice(1).join(" | ")])));
        for (const [id, v] of h1) if (h0.get(id) !== v) console.log(`   hud ${id}: ${h0.get(id) ?? "(not there)"}  ->  ${v}`);
        await page.keyboard.press("F8"); for (let k = 0; k < 16 && !(await state(page)).on; k++) await page.waitForTimeout(250);
        await page.waitForTimeout(800); await where("ours " + i); await shot(`toggle-${i}-ours`);
      }
    }],
    // how far ev.io's sleeping game is behind the server while we play (EVIO_SECONDS), and after M (EVIO_CATCHUP=0: not kept up)
    ["behind", async () => {
      await running();
      const read = () => page.evaluate(() => (globalThis as any).__evioClient.stats.evioBehind as number), asleep: number[] = [], woken: number[] = [];
      const pair = () => page.evaluate(() => { const s = (globalThis as any).__evioClient.stats; return [Date.now(), s.takeover.evioTick, s.takeover.localTick, s.live.packets] as number[]; }), p0 = await pair();
      await page.keyboard.down("KeyW");
      for (let i = 0; i < seconds; i++) { await page.waitForTimeout(1000); asleep.push(await read()); }
      const p1 = await pair(); console.log(`behind: in ${p1[0] - p0[0]} ms ev.io ran ${p1[1] - p0[1]} ticks, we ${p1[2] - p0[2]}, the server ${p1[3] - p0[3]}`);
      await page.keyboard.up("KeyW"); await page.keyboard.down("KeyS"); await page.waitForTimeout(1200); await page.keyboard.up("KeyS"); await shot("behind-before"); await page.keyboard.press("KeyM"); await page.waitForTimeout(100); await shot("behind-after-M");
      for (let i = 0; i < 24; i++) { await page.waitForTimeout(250); woken.push(await read()); }
      console.log("behind asleep, each second:", asleep.join(" ")); console.log("behind after M, each 1/4 s:", woken.join(" "));
      await page.keyboard.press("KeyM"); for (let k = 0; k < 12 && !(await state(page)).on; k++) await page.waitForTimeout(500);
    }],
    ["glide", async () => {
      // battle royale (EVIO_START_MODE=last_man_standing): off the ship once the match runs, gliding down
      const live = () => page.evaluate(async () => { const c = (globalThis as any).__evioClient, p = (await c.players()).find((q: any) => q.local); return { ms: c.stats.live?.matchState, y: p?.y as number, health: p?.health as number }; });
      for (let i = 0; i < 60 && (await live()).ms !== 0; i++) await page.waitForTimeout(1000);
      const c0 = await counts(), ys: string[] = [], apart: string[] = [];
      // our own place against the last server state's, sideways (EVIO_JITTER: how far apart lag brings them)
      const gap = () => page.evaluate(async () => { const c = (globalThis as any).__evioClient, p = (await c.players()).find((q: any) => q.local), o = (await c.probe()).camera.position; return Math.hypot(o[0] - p.x, o[2] - p.z).toFixed(0); });
      const top = (await live()).y;
      await page.keyboard.press("Space", { delay: 80 }); await page.waitForTimeout(250);
      console.log("glide start:", await hook("({ me, move }) => { const p = me.playerState.position; move(me, p.x + 100, p.y - 120, p.z); }")); // moved off the ship while in the air: one correction, ours to replay
      await page.keyboard.down("KeyW");
      if (process.env.EVIO_GLIDE_WEAPON) console.log("glide weapon:", await hook(`({ me }) => { const p = me.playerState, w = ${Number(process.env.EVIO_GLIDE_WEAPON)}; p.weaponList = [...new Set([...(p.weaponList || []), w])].sort((a, b) => a - b); p.equippedWeaponId = w; p.weaponSendCount = 20; }`));
      for (let i = 0; i < 6; i++) { await page.waitForTimeout(1000); ys.push((await live()).y.toFixed(0)); apart.push(await gap()); if (i === 2) await shot("glide"); if (i === 2 && process.env.EVIO_GLIDE_WEAPON) { await page.mouse.down({ button: "right" }); await page.waitForTimeout(300); await shot("glide-aim"); console.log("aim:", await hook(`({ me }) => JSON.stringify([me.playerState._ps.Qgk2mcg, me.playerState.equippedWeaponId, [...(me.playerState.heldActions ?? [])]])`)); await page.waitForTimeout(1200); await shot("glide-aimed"); await page.mouse.up({ button: "right" }); } }
      await page.keyboard.up("KeyW");
      console.log("glide: from", top.toFixed(0), "state", JSON.stringify(((await state(page)).stats.diffs ?? []).slice(-4)));
      const c1 = await counts();
      console.log(`glide: metres from the server's place each second ${apart.join(" ")}; not matched ${(c1 as any).noMatch - (c0 as any).noMatch}`);
      console.log(`glide: heights each second ${ys.join(" ")}; ${c1.corrections - c0.corrections} corrections in ${c1.checked - c0.checked} ticks`);
    }],
    ["flag", async () => {
      // capture the flag: our camera put 14 m from each flag, looking at it (private rooms and lobbies only)
      const f = await page.evaluate(async () => (await (globalThis as any).__evioClient.probe()).flags) as { at: number[] | null; carrier: number }[] | null;
      console.log("flags:", JSON.stringify(f));
      for (const [i, x] of (f ?? []).entries()) if (x.at) {
        await page.evaluate(([a, b, c]) => (globalThis as any).__evioClient.camera({ mode: "free", pose: { position: [a, b + 3, c + 14], quaternion: [0, 0, 0, 1], fov: 70 } }), x.at);
        await page.waitForTimeout(1500);
        await page.screenshot({ path: path.join(outDir, `takeover-flag-${i + 1}.png`) });
      }
      await page.evaluate(() => (globalThis as any).__evioClient.camera({ mode: "first", pose: null }));
    }],
    ["die", async () => {
      // step 3.7b: our own HE and sticky grenades at our feet until we die (impulse grenades do no
      // damage), then what the screen shows
      const me = async () => (await page.evaluate(async () => (await (globalThis as any).__evioClient.players()).find((p: any) => p.local))) as any;
      const look = async (tag: string) => {
        const v = await page.evaluate(() => { const g = globalThis as any, l = g.__evioClient.stats.live; const cp = document.getElementById("click_to_play"); const vis = (id: string) => { const e = document.getElementById(id); return !!e && getComputedStyle(e).display !== "none" && e.offsetParent !== null; };
          return { lock: document.pointerLockElement?.id ?? null, joinState: l?.joinState, menu: vis("menuContainer") || vis("menu_container") || vis("main_menu"), clickToPlay: cp ? { shown: cp.offsetParent !== null, text: cp.textContent } : null, killedBy: vis("killed_by_div"), spec: vis("spec_target_div") }; });
        const m = await me();
        if (firstLap) { await shot("die-" + tag); console.log(`die ${tag}: health ${m?.health} joinState ${v.joinState} lock ${v.lock} menu ${v.menu} click ${JSON.stringify(v.clickToPlay)} killedBy ${v.killedBy} spec ${v.spec} on ${(await state(page)).on} inMenu ${await page.evaluate(() => document.documentElement.classList.contains("in_menu"))} resets ${(await page.evaluate(() => (globalThis as any).__evioClient.stats.takeover))?.resets} ragdolls ${(await page.evaluate(() => (globalThis as any).__evioClient.stats.render))?.ragdolls} dead ${(await page.evaluate(() => (globalThis as any).__evioClient.stats.render))?.dead} cam ${JSON.stringify(((c: any) => [c.camBranch, c.camera.position, c.camera.rotation])((await page.evaluate(() => (globalThis as any).__evioClient.probe()) as any)))} me ${JSON.stringify([m?.x, m?.y, m?.z].map((x: number) => +(+x).toFixed(2)))}`); }
      };
      // look straight down (only downward moves: a return to the centre would look up again)
      await page.mouse.move(640, 360); for (const y of [700, 1040, 1380, 1720]) await page.mouse.move(640, y, { steps: 6 });
      const t0 = Date.now();
      let k = 0;
      while (Date.now() - t0 < 15000 && ((await me())?.health ?? 0) > 0) { const key = k++ % 2 ? "v" : "g"; await page.keyboard.down(key); await page.waitForTimeout(150); await page.keyboard.up(key); await page.waitForTimeout(700); }
      for (const ms of [300, 1500, 3500, 6000]) { await page.waitForTimeout(ms - (ms > 300 ? [300, 1500, 3500, 6000][[300, 1500, 3500, 6000].indexOf(ms) - 1] : 0)); await look(ms + "ms"); }
      await page.mouse.click(640, 360); await page.waitForTimeout(1500); await look("clicked");
      await page.mouse.move(640, 360); await page.mouse.move(640, 200, { steps: 6 });
    }],
    ["grenades", async () => {
      // the player's ability keys (ev.io's keyCodeToActionMap): HE, smoke, flash, sticky, mine, trip mine (step 3.7a)
      const map = (await page.evaluate(() => (globalThis as any).__evioClient.keys())) as Record<string, number>;
      const keyOf = (action: number) => { const code = Object.keys(map).find((k) => map[k] === action); return code ? String.fromCharCode(Number(code)) : null; };
      await page.mouse.move(640, 360); await page.mouse.move(640, 420, { steps: 4 }); // look a little down
      for (const [action, name] of [[19, "he"], [20, "smoke"], [21, "flash"], [22, "sticky"], [23, "mine"], [24, "tripmine"], [38, "impulse"], [19, "he2"]] as const) {
        const key = keyOf(action);
        if (!key) { if (firstLap) console.log("no key for", name); continue; }
        // ev.io throws on the key's release (held: the aim); a press and release in one frame is one sample
        await page.keyboard.down(key); await page.waitForTimeout(200); await page.keyboard.up(key);
        await page.waitForTimeout(500);
        if (firstLap) { await shot("grenade-" + name); const r = await page.evaluate(() => (globalThis as any).__evioClient.stats.render); const l = await page.evaluate(() => (globalThis as any).__evioClient.stats.live); console.log(`grenade ${name} (${key}): ${r?.projectiles} drawn, most ${r?.projectilesMax}; most in a state ${l?.projectilesMax}`); }
        await page.waitForTimeout(1300);
      }
      if (firstLap) { await page.waitForTimeout(1500); await shot("grenades-after"); console.log("flash layer:", JSON.stringify(await page.evaluate(() => { const d = document.getElementById("flashWhiteDiv"); if (!d) return null; const s = getComputedStyle(d); return { bg: s.backgroundColor, z: s.zIndex, pos: s.position, op: s.opacity, parent: d.parentElement?.id }; }))); }
    }],
    ["chat + scores", async () => {
      await page.keyboard.press("Enter"); await page.waitForTimeout(300);
      await page.keyboard.type("hello from our client"); await shot("chat-typing");
      await page.keyboard.press("Enter"); await page.waitForTimeout(500);
      await page.keyboard.down("Tab"); await page.waitForTimeout(400); await shot("scores"); await page.keyboard.up("Tab");
      if (firstLap) console.log("after chat: pointer lock", await page.evaluate(() => document.pointerLockElement?.id ?? null), "focus", await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName));
      await hold(["KeyW"], 1000);
    }],
    ["aim + walk", async () => { await page.mouse.down({ button: "right" }); await page.waitForTimeout(600); await shot("aim"); if (firstLap) console.log("aiming:", JSON.stringify((await page.evaluate(() => (globalThis as any).__evioClient.probe())).camera)); await hold(["KeyW"], 1500); await hold(["KeyA"], 1000); await page.mouse.up({ button: "right" }); }],
    // (no mouse moves while the right button is held: Opera reads that as a mouse gesture, and its
    // down-then-right gesture closes the tab; the unexplained browser closes in 3.4b and 3.5)
  ];
  if (process.env.EVIO_CORES) {
    // the browser's processes (the one started with our profile, and its children) held to the first n cores
    const mask = (1 << Number(process.env.EVIO_CORES)) - 1;
    const ps = `$all = Get-CimInstance Win32_Process; $root = $all | Where-Object { $_.CommandLine -like '*${path.basename(profile)}*' -and $_.CommandLine -notlike '*--type=*' }; $ids = @($root.ProcessId); do { $n = $ids.Count; $ids = @($ids + @($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId })) } while ($ids.Count -gt $n); foreach ($i in $ids) { try { (Get-Process -Id $i -ErrorAction Stop).ProcessorAffinity = ${mask} } catch {} }; $ids.Count`;
    const n = (await import("node:child_process")).execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8" }).trim();
    console.log(`held to ${process.env.EVIO_CORES} core(s): ${n} processes`);
    await page.waitForTimeout(2000);
  }
  // CPU time per browser process (ours: started with our profile, and its children), by role:
  // gpu, the extension (the sim and its bots), renderers (the ev.io tab and its workers), the browser, others
  const cpuByRole = async (): Promise<Record<string, number>> => {
    const ps = `$all = Get-CimInstance Win32_Process; $root = $all | Where-Object { $_.CommandLine -like '*${path.basename(profile)}*' -and $_.CommandLine -notlike '*--type=*' }; $ids = @($root.ProcessId); do { $n = $ids.Count; $ids = @($ids + @($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId })) } while ($ids.Count -gt $n); $all | Where-Object { $ids -contains $_.ProcessId } | ForEach-Object { $c = $_.CommandLine; $role = if ($c -notlike '*--type=*') { 'browser' } elseif ($c -like '*--type=gpu-process*') { 'gpu' } elseif ($c -like '*--extension-process*') { 'extension' } elseif ($c -like '*--type=renderer*') { 'renderer' } elseif ($c -like '*--utility-sub-type=*') { 'utility:' + ($c -replace '.*--utility-sub-type=([^ ]+).*', '$1') } else { 'other' }; $t = 0; try { $t = (Get-Process -Id $_.ProcessId -ErrorAction Stop).TotalProcessorTime.TotalMilliseconds } catch {}; $role + '=' + [math]::Round($t) }`;
    const out = (await import("node:child_process")).execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8" });
    const by: Record<string, number> = {};
    for (const line of out.trim().split(/\r?\n/)) { const [k, v] = line.split("="); if (k) by[k] = (by[k] ?? 0) + Number(v); }
    return by;
  };
  // the recorder's pulls, as the session tool makes them (heavy: every 2 s, light: every 10 s)
  let pulled = 0;
  if (recorder) setInterval(() => { pullRecorder(page).then((o) => { pulled += o.length; }).catch(() => {}); }, recorder === "heavy" ? 2000 : 10000);
  const report: Record<string, unknown>[] = [];
  const end = Date.now() + seconds * 1000;
  for (let lap = 0; Date.now() < end; lap++) {
    // EVIO_PHASES=grenades,kill: only those phases
    const only = process.env.EVIO_PHASES ? new Set(process.env.EVIO_PHASES.split(",")) : null;
    for (const [name, run] of phases) {
      if (only && !only.has(name)) continue;
      if (Date.now() >= end) break;
      const before = await counts();
      await run();
      const after = await counts();
      if (!after.on && name !== "cardlost" && name !== "workerdies") throw new Error("given back during play: " + after.note + (after.error ? " · " + after.error : ""));
      report.push({ lap, phase: name, from: before.localTick, fps: after.fps, sent: after.packetsSent - before.packetsSent, starved: after.starved - before.starved, corrections: after.corrections - before.corrections, ticks: after.checked - before.checked, shots: (after.shots ?? 0) - (before.shots ?? 0),
        hits: after.hits && before.hits ? `${after.hits.confirmed - before.hits.confirmed}/${after.hits.predicted - before.hits.predicted}` + (after.hits.serverOnly - before.hits.serverOnly ? ` +${after.hits.serverOnly - before.hits.serverOnly} server` : "") + (after.hits.wrong - before.hits.wrong ? ` ${after.hits.wrong - before.hits.wrong} wrong` : "") : "" });
    }
    firstLap = false;
    if (lap === 0) {
      await page.screenshot({ path: path.join(outDir, "takeover.png") });
      const probe = await page.evaluate(async () => { const g = globalThis as any; return { probe: await g.__evioClient.probe(), me: (await g.__evioClient.players()).find((p: any) => p.local) }; });
      console.log("camera:", JSON.stringify(probe.probe.camera), "server player:", JSON.stringify([probe.me?.x, probe.me?.y, probe.me?.z]));
    }
  }
  console.table(report);
  if (!baseline) {
    const snd = await page.evaluate(() => ({ evio: (globalThis as any).__evioSounds ?? {}, ours: (globalThis as any).__evioClient.stats.sounds ?? {}, howler: (globalThis as any).__evioClient.stats.howler, howl: (globalThis as any).__evioClient.stats.howl, err: (globalThis as any).__evioClient.stats.soundError, ctx: (globalThis as any).__evioClient.stats.audioState }));
    console.log("ev.io's sound src:", await page.evaluate(() => (globalThis as any).__evioSoundSrc), "page:", page.url());
    console.log("audio context:", snd.ctx, "last load error:", snd.err);
    console.log("ev.io's Howler on the page:", snd.howler, "Howl:", snd.howl);
    console.log("ev.io's sounds while asleep:", JSON.stringify(snd.evio));
    console.log("our sounds:", JSON.stringify(snd.ours));
  }
  if (baseline) {
    const sum = (k: string) => report.reduce((a, r) => a + (r[k] as number), 0);
    console.log(`baseline total: ev.io's client corrected ${sum("corrections")} times in ${sum("ticks")} ticks (${(100 * sum("corrections") / Math.max(1, sum("ticks"))).toFixed(2)} %)`);
    throw "done";
  }
  const st = (await state(page)).stats;
  console.log("graphics:", JSON.stringify(await page.evaluate(() => { const r = (globalThis as any).__evioClient.stats.render; return { fps: r?.fps, resolution: r?.resolution, gpuFrameMs: r?.gpuFrameMs, draws: r?.drawCalls, mb: r?.memory?.mb }; })));
  { // per map: its loading steps and the late frames from then on, in ms from "asked"
    const r = await page.evaluate(() => { const s = (globalThis as any).__evioClient.stats.render; return { steps: s?.mapSteps ?? [], stalls: s?.stalls ?? [], built: s?.built ?? [], evio: (globalThis as any).__longTasks ?? [] }; }) as { steps: [string, number][]; stalls: { at: number; gap: number; busy: number; gpu: number }[]; built: [number, string][]; evio: [number, number][] };
    const starts = r.steps.filter((x) => x[0].startsWith("asked"));
    starts.forEach(([name, t], i) => { const end = Math.min(starts[i + 1]?.[1] ?? Infinity, t + 9000), of = (at: number) => at >= t && at < end;
      const late = r.stalls.filter((x) => of(x.at));
      console.log(`map load ${name.slice(6)}: ${r.steps.filter((x) => of(x[1]) && x[1] !== t).map((x) => x[0] + " " + (x[1] - t)).join(", ")} | late ${late.map((x) => `${x.at - x.gap - t}..${x.at - t}(busy ${x.busy} gpu ${x.gpu})`).join(" ")} = ${late.reduce((a, x) => a + x.gap, 0)} ms | page tasks ${r.evio.filter((x) => of(x[0])).map((x) => `${x[0] - t}+${x[1]}`).join(" ")}`);
      const warm = r.steps.find((x) => x[0] === "warm" && of(x[1]))?.[1] ?? 0; console.log(`   shaders: ${r.built.filter((x) => of(x[0]) && x[0] < warm).length} before the first frame, after it: ${r.built.filter((x) => of(x[0]) && x[0] >= warm).map((x) => x[0] - t + " " + x[1]).join(", ")}`); });
  }
  console.log("late frames:", JSON.stringify(await page.evaluate(() => (globalThis as any).__evioClient.stats.render?.stalls ?? null)));
  console.log(`total: ${st.corrections} corrections in ${st.checked} checked ticks (${(100 * st.corrections / Math.max(1, st.checked)).toFixed(2)} %), ${st.noMatch} not matched, ${st.predicted} predicted, max error ${st.maxError} m, ${st.packetsSent} packets, ${st.skipped} states skipped, ${st.starved} ticks without a state, ${st.resets} spawns`);
  console.log(`held still (round not running): ${st.held ?? 0} ticks; last: ${st.heldWhy ?? ""}`);
  console.log("room:", JSON.stringify(st.room));
  for (const d of st.diffs) console.log("  correction at", d.slice(0, 300));
  const h = st.hits;
  if (h) console.log(`hits: ${h.predicted} predicted, ${h.confirmed} confirmed by the server (${h.otherVictim} on another player), ${h.serverOnly} server hits not predicted, ${h.wrong} predicted the server never made`);
  for (const d of st.hitDiffs ?? []) console.log("  hit", d);
  if (process.env.EVIO_RAY_DEBUG === "1") for (const l of (await worker?.evaluate("__rayLog")) as string[]) console.log("  sim", l.slice(0, 200));

  if (lite === "1") {
    // (a helper cannot play: F8 is a refresh into ev.io's whole client, see tools/extension-check.ts)
    await page.screenshot({ path: path.join(outDir, "takeover-end.png") });
    await ctx.close().catch(() => {}); fs.rmSync(profile, { recursive: true, force: true }); process.exit(exitCode);
  }
  // give back: ev.io's client must play again (its view moves under its own input)
  if (process.env.EVIO_HIDE_HUD === "1") await page.evaluate(() => { document.getElementById("game_hud")!.style.display = "none"; });
  await page.keyboard.press("F8");
  await page.waitForTimeout(1500);
  const back = await state(page);
  // right after F8, before any click: what the player sees
  const seen = () => page.evaluate(() => ({ html: document.documentElement.className, lock: document.pointerLockElement?.id ?? null, hidden: ["game_hud", "game_hud_inner", "weaponsDiv", "lower_left_container", "canvas_crosshair", "canvas", "game_menu_overlay"].map((id) => { const e = document.getElementById(id); if (!e) return id + ": none"; const c = getComputedStyle(e); return `${id}: ${c.display}/${c.visibility}/${c.opacity}`; }) }));
  console.log("after F8:", JSON.stringify(await seen()));
  await page.screenshot({ path: path.join(outDir, "takeover-evio-f8.png") });
  console.log("given back:", back.on === false, back.note);
  // ev.io's client ticking again: up to 20 s (after a round change it reloads the map)
  const ticks: number[] = [];
  let sent = 0;
  for (let i = 0; i < 20; i++) {
    ticks.push(await evioTick());
    if (i > 0 && ticks[i] - ticks[i - 1] >= 10) { sent = ticks[i] - ticks[i - 1]; break; }
    await page.waitForTimeout(1000);
  }
  console.log(`after the give-back ev.io's ticks, once a second: ${ticks.join(" ")} (our last tick was ${st.localTick})`);
  // in the match with the pointer locked (a reload shows "click to play" again)
  for (let i = 0; i < 15 && !(await page.evaluate(() => !!document.pointerLockElement && (globalThis as any).__evioClient.stats.live?.joinState === 1)); i++) { await page.mouse.click(640, 360); await page.waitForTimeout(1000); }
  // and moves under its own input (each way in turn until one is open: a wall may be ahead)
  const me = () => page.evaluate(async () => (await (globalThis as any).__evioClient.players()).find((p: any) => p.local));
  let moved = 0;
  const tried: string[] = [];
  for (const key of ["KeyW", "KeyS", "KeyA", "KeyD"]) {
    const pos0 = await me();
    await page.keyboard.down(key); await page.waitForTimeout(1500); await page.keyboard.up(key);
    await page.waitForTimeout(300);
    const pos1 = await me();
    moved = Math.hypot(pos1.x - pos0.x, pos1.z - pos0.z);
    tried.push(`${key.slice(3)} ${moved.toFixed(2)} m`);
    if (moved >= 1) break;
  }
  console.log(`ev.io's client walked on the server after the give-back: ${tried.join(", ")}`);
  if (moved < 1) exitCode = 1;
  await page.screenshot({ path: path.join(outDir, "takeover-evio-after.png") });
  if (process.env.EVIO_TWICE === "1") {
    // F8 again: a second takeover, then back
    await page.keyboard.press("F8");
    for (let i = 0; i < 50 && !(await state(page)).on; i++) await page.waitForTimeout(200);
    await page.waitForTimeout(1500);
    const again = await state(page);
    console.log("second takeover:", again.on, again.note, again.error ?? "", "help lines:", await page.evaluate(() => [...document.querySelectorAll(".mini_map_view_full")].filter((e) => getComputedStyle(e).display !== "none").length));
    await page.screenshot({ path: path.join(outDir, "takeover-second.png") });
    if (!again.on) exitCode = 1;
  }
  if (back.on || sent < 10) exitCode = 1;
} catch (e) {
  if (e !== "done") { console.error(e); exitCode = 1; }
} finally {
  await ctx.close();
  fs.rmSync(profile, { recursive: true, force: true }); // ~80 MB a run
}
process.exit(exitCode);

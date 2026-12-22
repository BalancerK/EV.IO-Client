// Takeover check (M3 step 3.2): our client plays a harness custom lobby itself. ev.io's client joins,
// then sleeps; our overlay reads real keys and mouse (Playwright's, trusted events), predicts with
// ev.io's movement code (loaded at runtime from the extension copy's sim/) and sends the input. It
// reports how often the server disagreed with the prediction, then gives the game back (F8) and
// checks that ev.io's client plays again.
//
//   EVIO_BROWSER=".../msedge.exe" node tools/takeover-check.ts
//   EVIO_MAP (Winter-Evasion)  EVIO_BOTS (2)  EVIO_SECONDS (40)
//   EVIO_BOT_DAMAGE (0: harmless bots), EVIO_BOT_LEVEL (1-10), EVIO_ROUND_TICKS (a short match), EVIO_GAME_MODE (from the next game)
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
import fs from "node:fs";
import path from "node:path";
import { pullRecorder, RECORDER_PATCH, recorderScript } from "./recorder.ts";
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
const initScript = `if (window.top === window) {\nglobalThis.__EVIO_CLIENT__ = ${JSON.stringify({ codeBase, physicsBase: codeBase + "sim/", mode: "off", harness: true })};\n${built("overlay.js")}\n}`;

// bots never fire, unless a run lets them (EVIO_BOT_DAMAGE > 0, for deaths: step 3.7b)
// EVIO_DEBUG_SIM: count the bots' fire frames and the hits they land (globalThis.__botDebug in the sim's worker)
const BOT_DEBUG: FilePatch[] = process.env.EVIO_DEBUG_SIM ? [
  { file: "sim/bundle.js", from: "      if (fire) held.push(5);\n      return [dtSeconds, [held, pressed, [], lookDelta]];", to: "      if (fire) held.push(5);\n      if (fire) { const d = (globalThis.__botDebug ??= { fire: 0, hits: 0, targets: {} }); d.fire++; d.targets[ai3.targetId] = (d.targets[ai3.targetId] || 0) + 1; }\n      return [dtSeconds, [held, pressed, [], lookDelta]];" },
  { file: "sim/bundle.js", from: "    if (!victim || victim.deathStateTimer > 0 || victim.healthPoints <= 0) return;\n    const baseDmg = WEAPON_DMG[shooter.equippedWeaponId];", to: "    if (!victim || victim.deathStateTimer > 0 || victim.healthPoints <= 0) return;\n    const baseDmg = WEAPON_DMG[shooter.equippedWeaponId];\n    { const d = (globalThis.__botDebug ??= { fire: 0, hits: 0, targets: {} }); if (sessions.get(shooter._ownerSid)?.isBot) d.hits++; }" },
] : [];
// EVIO_RECORDER=heavy|light: the official session's recorder in ev.io's page (its cost: run with EVIO_BASELINE=1, EVIO_PHASES=fps)
const recorder = process.env.EVIO_RECORDER as "heavy" | "light" | undefined;
// EVIO_JITTER=period,min,max (ms): the sim's packets held back in bursts, as an official server's arrive
const jitter = process.env.EVIO_JITTER ? process.env.EVIO_JITTER.split(",").map(Number) : null;
const ext = makeHarnessExtension("harness-ext-takeover" + (process.env.EVIO_RUN ? "-" + process.env.EVIO_RUN : ""), [...(recorder ? [RECORDER_PATCH] : []), CAMERA_PATCH], [...(Number(process.env.EVIO_BOT_DAMAGE) > 0 ? [] : [HARMLESS_BOTS]), ...BOT_DEBUG, ...(jitter ? [JITTER] : [])]);
const simFiles = new Set(["three.core.min.js", "three.module.min.js", "physics_extracted.js"]);
// EVIO_HEADLESS=1: no window (a Chromium with extensions, e.g. Playwright's own)
const { ctx, profile } = await launchWithExtension(ext, process.env.EVIO_HEADLESS === "1");
await ctx.route(codeBase + "**", (route) => {
  const parts = new URL(route.request().url()).pathname.split("/"), name = parts.pop()!;
  if (parts.at(-1) === "sim" && simFiles.has(name)) return route.fulfill({ status: 200, contentType: "text/javascript", body: fs.readFileSync(path.join(ext, "sim", name), "utf8") });
  if (!/^(live|render|hud)-worker\.js$/.test(name)) return route.fulfill({ status: 404 });
  return route.fulfill({ status: 200, contentType: "text/javascript", body: built(name) });
});

const state = (page: import("playwright").Page) => page.evaluate(() => {
  const g = globalThis as any;
  return { ...g.__evioClient?.takeoverState, render: g.__evioClient?.stats.render?.status, fps: g.__evioClient?.stats.render?.fps, error: g.__evioClientError, lock: document.pointerLockElement?.id ?? null };
});
let exitCode = 0;
try {
  // EVIO_START_MODE: the game mode from the first join (EVIO_GAME_MODE changes it only from the next game,
  // which ev.io's client does not read: it takes the mode at join)
  if (recorder) await ctx.addInitScript({ content: recorderScript(recorder === "heavy") });
  if (jitter) await ctx.addInitScript({ content: `globalThis.__evioJitter = ${JSON.stringify(jitter)};` });
  // EVIO_SETTINGS: ev.io's stored settings (localStorage "ev_settings_k", ev.io's format) before ev.io loads
  if (process.env.EVIO_SETTINGS) await ctx.addInitScript({ content: `if (location.hostname === "ev.io" && window.top === window && !sessionStorage.getItem("evioSettingsSet")) { localStorage.setItem("ev_settings_k", ${JSON.stringify(process.env.EVIO_SETTINGS)}); sessionStorage.setItem("evioSettingsSet", "1"); }` });
  // EVIO_OFFICIAL=1: a private room on ev.io's official servers, made through ev.io's own menu as a guest
  // (only the harness is in it; EVIO_START_MODE picks ev.io's mode id). There is no sim: its settings are skipped
  const official = process.env.EVIO_OFFICIAL === "1";
  const { page, worker } = official
    ? { page: await openOfficialPrivate(ctx, { initScript, bots, mode: process.env.EVIO_START_MODE, map: process.env.EVIO_OFFICIAL_MAP, shots: path.join(root, "work") }), worker: null }
    : await openCustomLobby(ctx, "evio-client-takeover", map, initScript, process.env.EVIO_START_MODE ? { gameMode: process.env.EVIO_START_MODE } : {});
  page.on("console", (m) => { if (/evio-client|error/i.test(m.text())) console.error("[page]", m.text().slice(0, 300)); });
  page.on("pageerror", (e) => console.error("[page error]", String(e.stack ?? e).slice(0, 600)));
  const t0run = Date.now(), since = () => ((Date.now() - t0run) / 1000).toFixed(1) + " s";
  page.on("crash", () => console.error("[page crashed]", since()));
  page.on("close", () => console.error("[page closed]", since()));
  ctx.on("close", () => console.error("[browser context closed]", since()));
  ctx.browser()?.on("disconnected", () => console.error("[browser disconnected]", since()));
  for (const w of page.workers()) w.on("close", () => console.error("[worker closed]", w.url().slice(-40), since()));
  page.on("worker", (w) => w.on("close", () => console.error("[worker closed]", w.url().slice(-40), since())));
  await page.locator("#canvas").click();
  await page.waitForFunction((off) => off ? (globalThis as any).__evioClient?.stats?.live?.packets > 0 : !!(globalThis as any).__EVIO_EXT_GAME_SOCKET__, official, { timeout: 60000 });
  for (let i = 0; i < 20 && !(await page.evaluate(() => !!document.pointerLockElement)); i++) {
    await page.waitForTimeout(1000);
    await page.bringToFront();
    await page.mouse.click(640, 360);
  }
  if (!(await page.evaluate(() => !!document.pointerLockElement))) throw new Error("ev.io did not enter the game (no pointer lock)");
  if (process.env.EVIO_BUFFER) await worker?.evaluate(`sim.gameServer.settings.set("inputBufferDepth", ${Number(process.env.EVIO_BUFFER)}, "evio-client-takeover")`);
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
    await page.keyboard.press("F8"); // the player's way; the API below only if it does not take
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
  const phases: [string, () => Promise<void>][] = [
    ["stand", () => page.waitForTimeout(2000)],
    ["fps", async () => {
      // the same walk and turns for both clients; readings once a second
      // page frames: ev.io's (its requestAnimationFrame, counted alongside; while we play it sleeps)
      await page.evaluate(() => { const w = globalThis as any; if (w.__fpsCount !== undefined) return; w.__fpsCount = 0; w.__fpsLong = [0, 0, 0]; let t = 0; const f = (now: number) => { w.__fpsCount++; const d = t ? now - t : 0; t = now; if (d > 25) w.__fpsLong[0]++; if (d > 50) w.__fpsLong[1]++; if (d > w.__fpsLong[2]) w.__fpsLong[2] = d; requestAnimationFrame(f); }; requestAnimationFrame(f); });
      await page.evaluate(() => { (globalThis as any).__fpsLong = [0, 0, 0]; });
      const frames = () => page.evaluate(() => { const g = globalThis as any, c = g.__evioClient.stats; return { page: g.__fpsCount as number, render: c.render as { fps: number; frameMs: number; drawCalls: number; status: string } | null }; });
      // EVIO_PERF_SET='{"shadows":false}': a part of our drawing switched off for the measurement
      if (process.env.EVIO_PERF_SET && !baseline) { await page.evaluate((m) => (globalThis as any).__evioClient.perf(m), JSON.parse(process.env.EVIO_PERF_SET)); await page.waitForTimeout(500); }
      const cpu0 = process.env.EVIO_CPU === "1" ? await cpuByRole() : null;
      const f0 = await frames(), t0 = Date.now(), fps: number[] = [], ms: number[] = [];
      await page.keyboard.down("KeyW");
      for (let i = 0; i < 8; i++) {
        await turn(i % 2 ? -150 : 150);
        await page.waitForTimeout(800);
        const r = (await frames()).render;
        if (r && i > 0) { fps.push(r.fps); ms.push(r.frameMs); }
      }
      await page.keyboard.up("KeyW");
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
    ["hit bots", async () => { await fireAtBots(1500); await shot("hit"); await fireAtBots(2500); }],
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
      if (!after.on) throw new Error("given back during play: " + after.note + (after.error ? " · " + after.error : ""));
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
  console.log(`total: ${st.corrections} corrections in ${st.checked} checked ticks (${(100 * st.corrections / Math.max(1, st.checked)).toFixed(2)} %), ${st.noMatch} not matched, ${st.predicted} predicted, max error ${st.maxError} m, ${st.packetsSent} packets, ${st.skipped} states skipped, ${st.starved} ticks without a state, ${st.resets} spawns`);
  console.log(`held still (round not running): ${st.held ?? 0} ticks; last: ${st.heldWhy ?? ""}`);
  for (const d of st.diffs) console.log("  correction at", d.slice(0, 220));
  const h = st.hits;
  if (h) console.log(`hits: ${h.predicted} predicted, ${h.confirmed} confirmed by the server (${h.otherVictim} on another player), ${h.serverOnly} server hits not predicted, ${h.wrong} predicted the server never made`);
  for (const d of st.hitDiffs ?? []) console.log("  hit", d);
  if (process.env.EVIO_RAY_DEBUG === "1") for (const l of (await worker?.evaluate("__rayLog")) as string[]) console.log("  sim", l.slice(0, 200));

  // give back: ev.io's client must play again (its view moves under its own input)
  await page.keyboard.press("F8");
  await page.waitForTimeout(1500);
  const back = await state(page);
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

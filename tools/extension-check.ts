// The WebGPU accelerator in the UI Enhancer, used as a player does: off at first, switched on in ev.io's Settings
// menu, the page refreshed, a custom lobby played without F8, F3, the menu, a new visit, switched off again.
//   EVIO_BROWSER=<chromium> EVIO_HEADLESS=1 node tools/extension-check.ts      pictures in work/shots/extension
//   EVIO_PART=lines     (the setting already on) F3 with ev.io's frame rate and ping lines shown
//   EVIO_PART=nogpu     a browser without WebGPU: ev.io's own client plays, and the page says why
//   EVIO_PART=spectate  [ SPECTATE ] in the menu, without having played
//   EVIO_PART=cardlost  the graphics card reset in play: the page again, with ev.io's whole client
//   EVIO_PART=official  a private room of our own on ev.io's official servers, alone in it (EVIO_PAGE_SOCKET=1: its
//                       connection on the page, as before the game worker had it)
import fs from "node:fs";
import path from "node:path";
import { root, makeHarnessExtension, launchWithExtension, openCustomLobby, openOfficialPrivate, PLAY } from "./harness.ts";

const part = process.env.EVIO_PART ?? "";
const shots = path.join(root, "work/shots/extension" + (part && "-" + part));
fs.mkdirSync(shots, { recursive: true });
const { ctx, profile } = await launchWithExtension(makeHarnessExtension("ext-webgpu" + (part && "-" + part), []), process.env.EVIO_HEADLESS === "1");
let failed = 0;
const check = (name: string, ok: unknown, more: unknown = "") => { if (!ok) failed++; console.log(ok ? "ok  " : "FAIL", name, more); };
if (part) {
  try { await parts(); } catch (e) { failed++; console.log("FAIL", String((e as Error).stack).slice(0, 700)); }
  await finish();
}
async function parts() {
  const preset = `if (location.hostname === "ev.io") { try {
    localStorage.setItem("evioWebGPU", "1");
  } catch {} }` + (part === "nogpu" ? `Object.defineProperty(Navigator.prototype, "gpu", { get: () => undefined });` : "")
    + (process.env.EVIO_PAGE_SOCKET === "1" ? `Object.defineProperty(window, "__EVIO_CLIENT__", { configurable: true, get: () => undefined, set(v) { v.workerSocket = false; Object.defineProperty(window, "__EVIO_CLIENT__", { value: v, writable: true, configurable: true }); } });` : "");
  // (the setting has to be there before the extension's own scripts: a first visit writes it)
  const first = await ctx.newPage();
  await first.addInitScript({ content: preset });
  await first.goto("https://ev.io/robots.txt"); await first.close();
  const page = part === "official"
    ? await openOfficialPrivate(ctx, { initScript: preset, bots: 0, shots })
    : (await openCustomLobby(ctx, "evio-webgpu-" + part, "Winter-Evasion", preset)).page;
  page.on("pageerror", (e) => console.log("[page error]", String(e.stack ?? e).slice(0, 300)));
  const snap = (n: string) => page.screenshot({ path: path.join(shots, n + ".png") });
  const c = () => page.evaluate(() => { const k = (globalThis as any).__evioClient; return k && { on: k.takeoverState.on, note: k.takeoverState.note, socket: k.socket, backend: k.stats.render?.backend, ticks: k.stats.takeover?.localTick, corrections: k.stats.takeover?.corrections, checked: k.stats.takeover?.checked, first: k.stats.live?.openLog?.at(-1) }; });
  if (part === "nogpu") {
    await page.locator("#ev-webgpu-notice").waitFor({ timeout: 15000 });
    check("says why", /no WebGPU/.test(await page.locator("#ev-webgpu-notice").innerText()), await page.locator("#ev-webgpu-notice").innerText());
    await page.locator("#canvas").click({ position: { x: 640, y: 400 } }); await page.waitForTimeout(3000);
    check("ev.io's own client plays", await page.evaluate(() => !(globalThis as any).__evioClient && !document.documentElement.classList.contains("in_menu") && !document.getElementById("evio-client-canvas")));
    await snap("1-playing"); return;
  }
  if (part === "lines") {
    await page.locator("#settings_button").click();
    for (const id of ["show_fps", "show_ping"]) { await page.locator("#" + id).waitFor({ state: "attached" }); await page.evaluate((x) => (document.getElementById(x) as HTMLElement).click(), id); }
    await page.locator("#settings_module .close_button").first().click(); await page.waitForTimeout(500);
  }
  if (part === "spectate") {
    await page.bringToFront(); await page.waitForTimeout(3000);
    await page.locator("#spectate_div").click();
    await page.waitForFunction(() => (globalThis as any).__evioClient?.takeoverState.on, null, { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(3000); await snap("1-spectating");
    const at = await page.evaluate(() => { const k = (globalThis as any).__evioClient; return { ...k.takeoverState, stats: undefined, join: k.stats.takeover?.joinState, menu: document.documentElement.classList.contains("in_menu") }; });
    check("spectating is ours", at.on && (at.join === 2 || at.join === 3) && !at.menu, JSON.stringify(at));
    await page.keyboard.press("KeyM"); await page.waitForTimeout(1500);
    await page.locator("#join_div").click({ force: true }); // (it pulses: never "stable") // (a click elsewhere goes on spectating, in ev.io too)
    await page.waitForFunction(() => (globalThis as any).__evioClient.takeoverState.on && (globalThis as any).__evioClient.stats.takeover?.joinState === 1, null, { timeout: 20000 }).then(() => check("and into the match from there", true), () => check("and into the match from there", false));
    await snap("2-playing"); return;
  }
  await page.bringToFront(); await page.locator("#canvas").click({ position: { x: 640, y: 400 } });
  await page.waitForFunction(() => (globalThis as any).__evioClient?.takeoverState.on, null, { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2500);
  await page.keyboard.press("F3"); await page.waitForTimeout(1500);
  const b = await page.evaluate(() => Object.fromEntries(["evio-client-label", "evio-client-fps", "ping_div"].map((id) => { const d = document.getElementById(id), r = d?.getBoundingClientRect(); return [id, r && getComputedStyle(d!).display !== "none" ? [r.left, r.top, r.right, r.bottom].map(Math.round) : null]; })));
  if (part === "lines") check("F3 below both lines", b["evio-client-label"] && b["evio-client-fps"] && b["ping_div"] && [b["evio-client-fps"], b["ping_div"]].every((x) => x![3] <= b["evio-client-label"]![1]), JSON.stringify(b));
  await snap("1-f3");
  await page.keyboard.down("KeyW"); await page.waitForTimeout(3000); await page.keyboard.up("KeyW");
  const s = await c();
  if (part === "lines") {
    await page.keyboard.press("F8"); await page.waitForTimeout(1500);
    await page.waitForFunction(() => !(globalThis as any).__evioClient && /own client is playing/.test(document.getElementById("evio-client-toast")?.textContent ?? ""), null, { timeout: 30000 }).then(() => check("F8: the page again, with ev.io's whole client", true), () => check("F8: the page again, with ev.io's whole client", false));
    await snap("2-f8"); check("plays by itself", s?.on && s.checked > 20, JSON.stringify(s)); return;
  }
  if (part === "cardlost") {
    const b = await ctx.browser()?.newBrowserCDPSession() ?? await ctx.newCDPSession(page);
    await b.send("Browser.crashGpuProcess" as any).catch(() => {});
    await page.waitForFunction(() => !(globalThis as any).__evioClient && /own client is playing \(/.test(document.getElementById("evio-client-toast")?.textContent ?? ""), null, { timeout: 40000 }).catch(() => {});
    const text = await page.evaluate(() => document.getElementById("evio-client-toast")?.textContent ?? "");
    check("a reset card: ev.io's whole client, and why", /graphics card was reset/.test(text), text); await snap("2-after"); return;
  }
  if (part === "official") {
    // the page busy for 400 ms, three times, walking: how long the server's packets and ours were held up
    const live = () => page.evaluate(() => { const k = (globalThis as any).__evioClient, l = k.stats.live, t = k.stats.takeover; return { socket: l.socket, arrivalGapMax: l.arrivalGapMax, packetGapMax: l.packetGapMax, fillers: l.fillers, checked: t.checked, corrections: t.corrections, maxError: t.maxError, starved: t.starved }; });
    const before = await live();
    await page.keyboard.down("KeyW");
    await page.evaluate(async () => { for (let i = 0; i < 3; i++) { const end = performance.now() + 400; while (performance.now() < end); await new Promise((r) => setTimeout(r, 700)); } });
    await page.keyboard.up("KeyW"); await page.waitForTimeout(2200);
    const after = await live();
    console.log("  page busy 3 x 400 ms:", JSON.stringify(before), "->", JSON.stringify(after));
    if (process.env.EVIO_PAGE_SOCKET !== "1") check("the connection is the game worker's, and a busy page holds nothing up", after.socket === "worker" && after.packetGapMax < 250 && after.arrivalGapMax < 300, "");
    // F8 comes back to the same match (looked at only: nothing is clicked after it)
    console.log("  server's sync values:", JSON.stringify(await page.evaluate(() => (globalThis as any).__evioClient.stats.takeover?.syncs)));
    const id = await page.evaluate(() => (globalThis as any).__EVIO_HELPER_LOBBY__);
    await Promise.all([page.waitForEvent("domcontentloaded"), page.keyboard.press("F8")]);
    await page.getByText(PLAY, { exact: true }).waitFor({ timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(3000); await snap("2-f8");
    check("F8: the same match's address, ev.io's whole client", id && page.url().includes("game=" + encodeURIComponent(id)) && await page.evaluate(() => !(globalThis as any).__evioClient), page.url().replace(/game=.*/, "game=(id)"));
    check("and ev.io finds the match", !/Error seeking/.test(await page.evaluate(() => document.body.innerText)));
  }
  
  check("plays by itself", s?.on && s.checked > 20 && (part !== "official" || s.socket === "network"), JSON.stringify(s));
}
async function finish() {
  await ctx.close().catch(() => {});
  fs.rmSync(profile, { recursive: true, force: true });
  console.log(failed ? failed + " failed" : "all passed");
  process.exit(failed ? 1 : 0);
}
try {
  let { page } = await openCustomLobby(ctx, "evio-webgpu-check", process.env.EVIO_MAP ?? "Winter-Evasion");
  const listen = () => { page.on("pageerror", (e) => console.log("[page error]", String(e.stack ?? e).slice(0, 300))); page.on("console", (m) => { if (/evio-client/i.test(m.text())) console.log("[page]", m.text().slice(0, 300)); }); };
  listen();
  const snap = (n: string) => page.screenshot({ path: path.join(shots, n + ".png") });
  const state = () => page.evaluate(() => { const c = (globalThis as any).__evioClient; return c && { ...c.takeoverState, stats: undefined, backend: c.stats.render?.backend, fps: c.stats.render?.fps, ticks: c.stats.takeover?.localTick, corrections: c.stats.takeover?.corrections, checked: c.stats.takeover?.checked }; });
  const playing = () => page.waitForFunction(() => (globalThis as any).__evioClient?.takeoverState.on, null, { timeout: 40000 }).then(() => true, () => false);
  const play = async () => { await page.getByText(PLAY, { exact: true }).waitFor({ timeout: 90000 }); await page.bringToFront(); await page.locator("#canvas").click({ position: { x: 640, y: 400 } }); };
  const settings = async () => { await page.locator("#settings_button").click(); await page.locator("#ev-webgpu-enabled").waitFor({ state: "attached" }); await page.locator("#ev-experimental").scrollIntoViewIfNeeded(); await page.waitForTimeout(400); };
  const toggle = () => page.locator("#ev-experimental .switch").click();

  check("off at first: nothing of ours in the page", await page.evaluate(() => !(globalThis as any).__EVIO_CLIENT__ && !document.getElementById("evio-client-canvas")));
  await settings();
  check("the setting starts off", !(await page.locator("#ev-webgpu-enabled").isChecked()));
  await toggle();
  check("asks for a refresh", await page.locator("#ev-webgpu-notice .ev-webgpu-refresh").isVisible(), await page.locator("#ev-webgpu-notice").innerText());
  await snap("1-setting");
  await toggle();
  check("back to off: no refresh needed", !(await page.locator("#ev-webgpu-notice").count()));
  await toggle();
  await Promise.all([page.waitForEvent("domcontentloaded"), page.locator("#ev-webgpu-notice .ev-webgpu-refresh").click()]);

  await page.getByText(PLAY, { exact: true }).waitFor({ timeout: 90000 });
  await page.waitForFunction(() => (globalThis as any).__evioClient?.stats.render?.status === "map ready", null, { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(1500);
  check("our picture behind the menu, ev.io's client only a helper", await page.evaluate(() => (globalThis as any).__EVIO_LITE__ === true && document.documentElement.classList.contains("evio-client-back") && (globalThis as any).__evioClient.stats.render?.fps > 0), JSON.stringify(await state()));
  // (where the camera is may not be asked online: the picture itself must move with it)
  const small = () => page.evaluate(() => { const o = document.createElement("canvas"); o.width = 160; o.height = 90; const g = o.getContext("2d")!; g.drawImage(document.getElementById("evio-client-canvas") as HTMLCanvasElement, 0, 0, 160, 90); return [...g.getImageData(0, 0, 160, 90).data]; });
  const m0 = await small(); await page.waitForTimeout(2000); const m1 = await small();
  let moved = 0; for (let i = 0; i < m0.length; i += 4) if (Math.abs(m0[i] - m1[i]) + Math.abs(m0[i + 1] - m1[i + 1]) + Math.abs(m0[i + 2] - m1[i + 2]) > 12) moved++;
  check("the menu camera moves along the map's path", moved > 1440, `${moved} of 14400 pixels changed in 2 s`);
  await snap("1b-menu");
  await play();
  const t = Date.now();
  check("plays by itself after the refresh", await playing(), `${Date.now() - t} ms after the click`);
  await page.waitForTimeout(2500);
  check("the mouse is locked to our canvas", await page.evaluate(() => document.pointerLockElement?.id === "evio-client-canvas"));
  await snap("2-playing");
  check("the debug log is hidden", !(await page.locator("#evio-client-label").isVisible()));
  await page.keyboard.press("F3");
  await page.waitForTimeout(1500);
  const boxes = await page.evaluate(() => Object.fromEntries(["evio-client-label", "evio-client-fps", "fps_div", "ping_div"].map((id) => { const d = document.getElementById(id), r = d?.getBoundingClientRect(); return [id, r && getComputedStyle(d!).display !== "none" ? [r.left, r.top, r.right, r.bottom].map(Math.round) : null]; })));
  const own = boxes["evio-client-label"];
  const log = await page.locator("#evio-client-label").innerText();
  check("F3 shows the graphics time, resolution and anti-aliasing", /graphics: (under [\d.]+ ms|time unknown) · \d+x\d+ \(\d+ %\) · anti-aliasing (on|off)/.test(log), log.split("\n")[1]);
  check("F3 shows it, below ev.io's lines", own && [boxes["evio-client-fps"], boxes["fps_div"], boxes["ping_div"]].every((b) => !b || b[3] <= own[1]), JSON.stringify(boxes));
  await snap("3-f3");
  await page.keyboard.down("KeyW"); await page.waitForTimeout(3000); await page.keyboard.up("KeyW");
  const s = await state();
  check("moves, drawn with WebGPU", s?.backend === "WebGPU" && s.checked > 20, JSON.stringify(s));
  check("developer calls are off", await page.evaluate(async () => { try { await (globalThis as any).__evioClient.players(); return false; } catch { return true; } }));
  const starts = () => page.evaluate(() => (globalThis as any).__evioClient.record.takeovers as number), startsBefore = await starts();
  await page.keyboard.press("KeyM");
  await page.waitForTimeout(1200);
  check("M: ev.io's menu, our game goes on under it", !!(await state())?.on && await page.evaluate(() => document.documentElement.classList.contains("in_menu")));
  await snap("4-menu");
  await play();
  check("and back in the match, nothing started again", await playing() && await starts() === startsBefore, `${startsBefore} -> ${await starts()}`);
  // the way back: a refresh into ev.io's whole client, and one more F8 (a refresh too) into ours
  await Promise.all([page.waitForEvent("domcontentloaded"), page.keyboard.press("F8")]);
  await page.getByText(PLAY, { exact: true }).waitFor({ timeout: 90000 });
  check("F8: ev.io's own client, whole", await page.evaluate(() => !(globalThis as any).__evioClient && !(globalThis as any).__EVIO_LITE__ && !document.getElementById("evio-client-canvas")));
  await play(); await page.waitForTimeout(3000);
  await snap("5-f8");
  await Promise.all([page.waitForEvent("domcontentloaded"), page.keyboard.press("F8")]);
  await play();
  check("F8 again: ours", await playing());

  // a new visit (the tab closed, ev.io opened again)
  const url = page.url();
  await page.close();
  page = await ctx.newPage(); listen();
  await page.routeWebSocket(/.*/, (x) => x.close());
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await play();
  check("a new visit: still on, by itself", await playing());
  await page.keyboard.press("KeyM"); await page.waitForTimeout(1200);
  await settings(); await toggle();
  check("off asks for a refresh too", await page.locator("#ev-webgpu-notice").innerText());
  await Promise.all([page.waitForEvent("domcontentloaded"), page.locator("#ev-webgpu-notice .ev-webgpu-refresh").click()]);
  await page.getByText(PLAY, { exact: true }).waitFor({ timeout: 90000 });
  check("off: nothing of ours again", await page.evaluate(() => !(globalThis as any).__EVIO_CLIENT__ && !document.getElementById("evio-client-canvas")));
} catch (e) { failed++; console.log("FAIL", String((e as Error).stack).slice(0, 700)); }
await finish();

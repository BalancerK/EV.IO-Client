// The desktop app, hidden, with a profile of its own: the extension and its worker, hosting a private lobby (the hidden
// WebRTC window), our client playing in it, the dashboard.       pictures in work/shots/desktop
//   node tools/desktop-check.ts
//   EVIO_TARGET=browser EVIO_BROWSER=<chromium>   the same steps in a browser with the extension, to compare
//   EVIO_UNCAPPED=1   no frame limit      EVIO_ARGS="--switch …"   more switches      EVIO_CORES=n   the app's processes on n cores
//   EVIO_SHORT=1      only until our client plays for 5 s      EVIO_ELECTRON=<electron.exe>   another version
//   EVIO_BENCH=12     (seconds) then the frame rate and processor time per frame, walking and turning
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { _electron, type ElectronApplication, type Page, type BrowserContext } from "playwright";
import { root, launchWithExtension, PLAY } from "./harness.ts";

const dir = path.join(root, "apps/desktop"), browser = process.env.EVIO_TARGET === "browser", uncapped = process.env.EVIO_UNCAPPED === "1";
const shots = path.join(root, "work/shots/desktop" + (browser ? "-browser" : "")); fs.mkdirSync(shots, { recursive: true });
let failed = 0;
const check = (name: string, ok: unknown, more: unknown = "") => { if (!ok) failed++; console.log(ok ? "ok  " : "FAIL", name, more); };
const until = async <T>(f: () => Promise<T>, ms = 30000) => { const end = Date.now() + ms; let v: T | undefined; do { v = await f().catch(() => undefined); if (v) return v; await new Promise((r) => setTimeout(r, 200)); } while (Date.now() < end); return v; };
process.on("unhandledRejection", (e) => { if (!/No dialog is showing/.test(String(e))) { console.log("FAIL", e); process.exit(1); } }); // (ev.io's "leave?" question, which the app answers itself)
const t0 = Date.now();
let app: ElectronApplication | null = null, ctx: BrowserContext, profile: string;
if (browser) ({ ctx, profile } = await launchWithExtension(path.join(dir, "build/extension"), true));
else {
  profile = fs.mkdtempSync(path.join(root, "work/profile-desktop-"));
  app = await _electron.launch({ executablePath: process.env.EVIO_ELECTRON ?? path.join(dir, "node_modules/electron/dist/electron.exe"), args: [dir, ...(process.env.EVIO_ARGS ?? "").split(" ").filter(Boolean)], env: { ...process.env, EVIO_DESKTOP_PROFILE: profile, EVIO_DESKTOP_HIDDEN: "1", EVIO_DESKTOP_UNCAPPED: uncapped ? "1" : "" } as Record<string, string> });
  app.process().stderr?.on("data", (d) => { const s = String(d).trim(); if (s && !/Debugger|DevTools|debugging/.test(s)) console.log("  [app]", s.slice(0, 900)); });
  ctx = app.context();
}
setTimeout(() => { console.log("FAIL over 70 s"); app?.process().kill(); setTimeout(() => process.exit(1), 500); }, 70000).unref();
const find = (start: string) => until(async () => ctx.pages().find((p) => p.url().startsWith(start)));
try {
  let page: Page;
  if (browser) { page = await ctx.newPage(); await page.goto("https://ev.io/"); await page.evaluate(() => localStorage.setItem("evioWebGPU", "1")); await page.reload(); }
  else page = (await find("https://ev.io"))!;
  page.on("dialog", (d) => { d.accept().catch(() => {}); }); // ("leave?": the app answers it itself)
  // our client gone back to ev.io's: the reason it leaves for the page after the refresh, and the page's errors
  await page.addInitScript(() => { try { const w = sessionStorage.getItem("evioWebGPUFull"); if (w) console.warn("LEFT: " + w); } catch { /* */ } });
  page.on("console", (m) => { if (/^LEFT|WebGPU|GPU|device/i.test(m.text())) console.log("  [page]", ((Date.now() - t0) / 1000).toFixed(1), page.url().slice(0, 40), m.text().replace(/\s+/g, " ").slice(0, 400)); });
  page.on("framenavigated", (f) => { if (f === page.mainFrame()) console.log("  [page]", ((Date.now() - t0) / 1000).toFixed(1), "navigated", f.url().slice(0, 60)); });
  check("ev.io opens", !!page, `${Date.now() - t0} ms`);
  const gpu = await until(() => page.evaluate(async () => { const a = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" }); return a ? `${a.info.vendor} ${a.info.architecture}` : ""; }));
  console.log("  ", gpu, "|", (await page.evaluate(() => navigator.userAgent)).replace(/.*Gecko\) /, ""));
  const menu = await until(() => page.evaluate(() => { const r = (globalThis as any).__evioClient?.stats?.render; return r?.backend ? r.backend + " " + r.status : ""; }), 40000);
  check("our client is on by itself, its picture behind the menu", /WebGPU/.test(menu ?? ""), menu);

  if (uncapped && !browser) { await page.evaluate(() => localStorage.setItem("evioDesktopUncapped", "1")); await page.reload(); await page.waitForTimeout(1500); }
  if (app && !process.env.EVIO_BENCH && !process.env.EVIO_SHORT) {
    await page.evaluate(() => { (globalThis as any).__old = 1; }); await app.evaluate(({ BrowserWindow }) => { // (Playwright's keys go past the app's own key handling)
      const c = BrowserWindow.getAllWindows().find((w: any) => w.webContents.getURL().startsWith("https://ev.io"))!.webContents; c.sendInputEvent({ type: "keyDown", keyCode: "R", modifiers: ["control"] }); c.sendInputEvent({ type: "keyUp", keyCode: "R", modifiers: ["control"] }); });
    check("Ctrl+R refreshes the page", await until(() => page.evaluate(() => !(globalThis as any).__old && document.readyState !== "loading"), 8000));
  }

  // a private lobby, hosted through the extension's own messages (as its Host panel sends them)
  const id = await (app ? app.evaluate(({ session }) => session.defaultSession.extensions.getAllExtensions()[0].id) : until(async () => ctx.serviceWorkers()[0]?.url().split("/")[2]));
  const ext = `chrome-extension://${id}/`;
  if (app) await app.evaluate(({ BrowserWindow }, url) => { void new BrowserWindow({ show: false }).loadURL(url); }, ext + "admin.html");
  else await (await ctx.newPage()).goto(ext + "admin.html");
  const panel = (await find(ext + "admin.html"))!;
  await panel.waitForTimeout(500);
  const host = await panel.evaluate(async () => { const c = (globalThis as any).chrome; (globalThis as any).__p = c.runtime.connect({ name: "evio-hosting" }); return Promise.race([c.runtime.sendMessage({ type: "startHosting", isPublic: false, region: "" }), new Promise((r) => setTimeout(() => r({ ok: false, error: "no answer in 20 s" }), 20000))]); }) as any;
  check("hosting a private lobby (WebRTC in the hidden window)", host?.ok && host.lobbyCode, host?.ok ? "" : JSON.stringify(host));
  if (app) check("the hidden WebRTC window is there", ctx.pages().some((p) => p.url() === ext + "offscreen.html"));
  // (a real lock would take the user's mouse: the unseen window gets a pretended one)
  if (app) await page.addInitScript(() => {
    let at: Element | null = null; const told = () => document.dispatchEvent(new Event("pointerlockchange"));
    Object.defineProperty(Document.prototype, "pointerLockElement", { configurable: true, get: () => at });
    Element.prototype.requestPointerLock = async function () { at = this; setTimeout(told, 5); };
    Document.prototype.exitPointerLock = () => { at = null; setTimeout(told, 5); };
  });
  if (host?.ok) {
    await page.goto(`https://ev.io/?evioCustom=${encodeURIComponent(host.lobbyCode)}`, { waitUntil: "domcontentloaded" });
    await page.getByText(PLAY, { exact: true }).waitFor({ timeout: 60000 });
    await page.waitForTimeout(1500); const vp = await page.evaluate(() => [innerWidth, innerHeight]); await page.mouse.click(vp[0] / 2, vp[1] * 0.62);
    const on = await until(() => page.evaluate(() => !!(globalThis as any).__evioClient?.takeoverState?.on), 20000);
    console.log("  state:", JSON.stringify(await page.evaluate(() => ({ focus: document.hasFocus(), vis: document.visibilityState, lock: !!document.pointerLockElement, menu: document.documentElement.className, size: [innerWidth, innerHeight], live: (globalThis as any).__evioClient?.stats?.live?.joinState, packets: (globalThis as any).__evioClient?.stats?.live?.packets }))));
    await page.screenshot({ path: path.join(shots, "clicked.png") }).catch(() => {});
    check("we play in it with our client", on, await page.evaluate(() => (globalThis as any).__evioClient?.takeoverState?.note));
    check("the mouse is locked", await page.evaluate(() => !!document.pointerLockElement));
    // (the pretended lock is not seen by the app's own script in the page: its message is sent here)
    if (app) await app.evaluate(({ BrowserWindow, ipcMain }) => { const c = BrowserWindow.getAllWindows().find((w: any) => w.webContents.getURL().startsWith("https://ev.io"))!.webContents; ipcMain.emit("mouse-lock", { sender: c, senderFrame: c.mainFrame } as any, true); });
    if (app) check("the cursor is held at the window's middle", await until(async () => app!.evaluate(({ BrowserWindow, screen }) => {
      const s = (globalThis as any).cursorState, w = BrowserWindow.getAllWindows().find((w: any) => w.webContents.getURL().startsWith("https://ev.io"))!, r = screen.dipToScreenRect(w, w.getContentBounds());
      return s.held && Math.abs(s.rect.left + 1 - (r.x + r.width / 2)) <= 1 && Math.abs(s.rect.top + 1 - (r.y + r.height / 2)) <= 1 ? JSON.stringify(s.rect) : ""; }), 5000));
    if (process.env.EVIO_SHORT) { await page.waitForTimeout(5000); console.log("SHORT", JSON.stringify(await page.evaluate(() => { const r = (globalThis as any).__evioClient?.stats?.render; return { ours: !!r, fps: Math.round(r?.fps ?? 0) }; }))); throw new Error("short"); }
    await page.waitForTimeout(4000); await page.keyboard.down("KeyW");
    if (process.env.EVIO_BENCH && app) {
      const cores = Number(process.env.EVIO_CORES ?? 0), pids = await app.evaluate(({ app }) => app.getAppMetrics().map((m: any) => m.pid));
      if (cores) execFileSync("powershell", ["-NoProfile", "-Command", `foreach($p in ${pids.join(",")}){(Get-Process -Id $p).ProcessorAffinity=${2 ** cores - 1}}`]);
      await page.waitForTimeout(1500);
      const cpu = () => app!.evaluate(({ app }) => app.getAppMetrics().map((m: any) => [m.type + ":" + (m.name ?? ""), m.cpu.cumulativeCPUUsage as number] as [string, number]));
      const c0 = await cpu(), a0 = Date.now(), end = a0 + Number(process.env.EVIO_BENCH) * 1000, seen: number[] = [], ms: number[] = [];
      for (let i = 0; Date.now() < end; i++) { await page.mouse.move(640 + (i % 2 ? -150 : 150), 400, { steps: 8 }); await page.waitForTimeout(500); const r = await page.evaluate(() => (globalThis as any).__evioClient.stats.render); seen.push(r.fps); ms.push(r.frameMs); }
      const c1 = await cpu(), sec = (Date.now() - a0) / 1000, fps = seen.reduce((a, b) => a + b, 0) / seen.length, used: Record<string, number> = {};
      c1.forEach(([n, v]: [string, number], i: number) => { const k = n.split(":")[0]; used[k] = (used[k] ?? 0) + v - (c0[i]?.[1] ?? 0); });
      const all = Object.values(used).reduce((a, b) => a + b, 0);
      console.log(`BENCH ${process.env.EVIO_ARGS ?? "-"} | fps ${fps.toFixed(0)} (lowest ${Math.min(...seen).toFixed(0)}) | our frame ${(ms.reduce((a, b) => a + b, 0) / ms.length).toFixed(2)} ms | processor ${(all / sec * 100).toFixed(0)} % of a core, ${(all / sec / fps * 1000).toFixed(2)} ms a frame |`, Object.entries(used).map(([k, v]) => `${k} ${(v / sec / fps * 1000).toFixed(2)}`).join(" "));
    }
    const fps: number[] = [];
    if (!process.env.EVIO_BENCH) for (let i = 0; i < 10; i++) { await page.mouse.move(640 + (i % 2 ? -150 : 150), 400, { steps: 8 }); await page.waitForTimeout(700); fps.push(await page.evaluate(() => Math.round((globalThis as any).__evioClient.stats.render.fps))); }
    await page.keyboard.up("KeyW"); await page.waitForTimeout(300);
    const s = await page.evaluate(() => { const c = (globalThis as any).__evioClient, t = c.stats.takeover; return { checked: t.checked, corrections: t.corrections, maxError: t.maxError, packets: t.packetsSent }; });
    check("the server agrees with our movement", s.checked > 40 && s.corrections <= 2, JSON.stringify(s));
    if (fps.length) console.log("   fps:", fps.join(" "), "| median", fps.slice().sort((a, b) => a - b)[5]);
    await page.screenshot({ path: path.join(shots, "match.png") });
  }
  if (app && !process.env.EVIO_BENCH) {
    await panel.evaluate(() => (globalThis as any).chrome.runtime.sendMessage({ type: "openAdmin" }));
    check("the dashboard opens in its own window", await until(async () => app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w: any) => w.getTitle() !== "" && w.webContents.getURL().endsWith("admin.html") && w.getMinimumSize()[0] === 0 && w.getBounds().width > 1000)), 8000));
  }
} catch (e) { check("no error", false, String(e).slice(0, 500)); }
// (exit, not close: ev.io's "leave?" question)
if (app) await app.evaluate(({ app }) => { setTimeout(() => app.exit(0), 50); }).catch(() => {}); else await ctx!.close();
await new Promise((r) => setTimeout(r, 1500));
try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { console.log("  profile left:", profile); }
console.log(failed ? `${failed} failed` : "all ok", `${((Date.now() - t0) / 1000).toFixed(0)} s`);
process.exit(failed ? 1 : 0);

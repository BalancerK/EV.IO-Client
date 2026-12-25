// The desktop app: one window that opens ev.io with the UI Enhancer, and so our client, built in.
// Nothing of ev.io's is inside: the page and everything it shows come from ev.io, as in a browser.
import { app, BrowserWindow, dialog, ipcMain, screen, session, shell } from "electron";
import fs from "node:fs";
import path from "node:path";
import { holdCursor } from "./cursor.js";
import { startUpdates } from "./updates.js";

const HOME = "https://ev.io/", HERE = import.meta.dirname;
// checks: their own profile, and a window nobody sees (transparent, off the screen, never focused): one that is not
// shown at all draws nothing
if (process.env.EVIO_DESKTOP_PROFILE) app.setPath("userData", process.env.EVIO_DESKTOP_PROFILE);
const HIDDEN = process.env.EVIO_DESKTOP_HIDDEN === "1";
const EXTENSION = app.isPackaged ? path.join(process.resourcesPath, "extension") : path.join(HERE, "../build/extension");

// ---------------------------------------------------------------- settings (settings.json in the app's own folder)
const DEFAULTS = { uncapped: false, fullscreen: false, bounds: null, /** the address to open once, after an update */ openNext: null };
const settingsFile = path.join(app.getPath("userData"), "settings.json");
const settings = { ...DEFAULTS };
try { Object.assign(settings, JSON.parse(fs.readFileSync(settingsFile, "utf8"))); } catch { /* first start */ }
const save = () => { try { fs.mkdirSync(path.dirname(settingsFile), { recursive: true }); fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2)); } catch (e) { console.error("settings not saved:", e.message); } };

// measuring (tools/desktop-check.ts): no limit from the start, and the page's setting not listened to
const MEASURE = HIDDEN && process.env.EVIO_DESKTOP_UNCAPPED === "1";

// ---------------------------------------------------------------- the browser inside
const has = (s) => app.commandLine.hasSwitch(s);
// laptops: the fast card (Chromium has both names, one for WebGPU, one for the rest)
if (!has("force_low_power_gpu")) { app.commandLine.appendSwitch("force_high_performance_gpu"); app.commandLine.appendSwitch("force-high-performance-gpu"); }
if (settings.uncapped || MEASURE) { app.commandLine.appendSwitch("disable-frame-rate-limit"); app.commandLine.appendSwitch("disable-gpu-vsync"); }

const isEvio = (url) => { try { const u = new URL(url); return u.protocol === "https:" && (u.hostname === "ev.io" || u.hostname.endsWith(".ev.io")); } catch { return false; } };
const isWeb = (url) => /^https?:\/\//i.test(url);
// an address to open: after the app started itself again
const startAt = () => { const a = process.argv.find((v) => v.startsWith("--open="))?.slice(7); const n = settings.openNext; if (n) { settings.openNext = null; save(); } return [a, n].find((v) => v && isEvio(v)) ?? HOME; };
let cursor = null;
let updates = null;
let win = null, admin = null, offscreen = null, extension = null;
const isOurs = (url) => !!extension && url.startsWith(extension.url);

const unseen = (w) => { w.setOpacity(0); w.setIgnoreMouseEvents(true); w.setFocusable(false); w.setSkipTaskbar(true); w.setPosition(-4000, 100); w.showInactive(); };
function createWindow() {
  // the last place, if a screen still shows it
  const b = settings.bounds, on = b && screen.getAllDisplays().some(({ workArea: a }) => b.x < a.x + a.width - 100 && b.x + b.width > a.x + 100 && b.y >= a.y - 10 && b.y < a.y + a.height - 100);
  win = new BrowserWindow({
    ...(on ? b : { width: 1280, height: 760 }), minWidth: 640, minHeight: 400,
    show: false, backgroundColor: "#000", title: "EV.IO Client", autoHideMenuBar: true, fullscreen: settings.fullscreen && !HIDDEN,
    // the game goes on when another window has the focus (a hosted lobby lives in this app)
    webPreferences: { preload: path.join(HERE, "page-preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.removeMenu();
  if (HIDDEN) unseen(win); else win.once("ready-to-show", () => win.show());
  const remember = () => { if (win && !win.isDestroyed()) { settings.fullscreen = win.isFullScreen(); if (!win.isFullScreen() && !win.isMinimized()) settings.bounds = win.getNormalBounds(); } };
  win.on("close", () => { remember(); save(); });
  win.on("closed", () => { win = null; app.quit(); });
  const c = win.webContents;
  // ev.io asks before a page in a match is left; a browser would show a question, here it would silently refuse
  c.on("will-prevent-unload", (e) => e.preventDefault());
  c.on("will-navigate", (e) => { if (!isEvio(e.url)) { e.preventDefault(); if (isWeb(e.url)) shell.openExternal(e.url); } });
  c.setWindowOpenHandler(({ url }) => {
    if (isEvio(url)) return { action: "allow", overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } } };
    if (isWeb(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  // the few browser keys that make sense in a game: no Ctrl+W, Ctrl+T or Ctrl+N to lose a match by
  c.on("before-input-event", (e, k) => {
    if (k.type !== "keyDown" || k.isAutoRepeat) return;
    if (k.key === "F11" || (k.alt && k.key === "Enter")) { e.preventDefault(); win.setFullScreen(!win.isFullScreen()); }
    else if (k.key === "F5" || (k.control && !k.alt && !k.shift && (k.code === "KeyR" || k.key.toLowerCase() === "r"))) { e.preventDefault(); c.reload(); }
    else if (k.key === "F10") { e.preventDefault(); void about(); }
    else if (k.key === "F12" && !app.isPackaged) { e.preventDefault(); c.toggleDevTools(); }
  });
  c.on("dom-ready", () => tellPage());
  let failed = 0;
  c.on("did-fail-load", async (_e, code, text, url, main) => {
    if (!main || code === -3 || HIDDEN) return; // (-3: another page was opened meanwhile)
    const r = await dialog.showMessageBox(win, { type: "warning", title: "EV.IO Client", message: "ev.io could not be opened.", detail: `${text || code}\nCheck the internet connection.`, buttons: ["Try again", "Close"], defaultId: 0, cancelId: 1 });
    if (r.response === 0) win?.loadURL(isEvio(url) ? url : HOME); else win?.close();
  });
  c.on("render-process-gone", (_e, d) => {
    if (d.reason === "clean-exit") return;
    console.error("the page's process ended:", d.reason, d.exitCode, (d.exitCode >>> 0).toString(16));
    if (failed++ < 3) win?.loadURL(HOME);
  });
  cursor = holdCursor(win, HIDDEN);
  if (HIDDEN) globalThis.cursorState = cursor.state; // (checks)
  win.loadURL(startAt());
}
const fromPage = (e) => !!win && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame;
ipcMain.on("mouse-lock", (e, on) => { if (fromPage(e)) cursor.locked(on === true); });
// Chromium takes the frame limit's switches only when it starts: a page opened with the setting changed starts the app
// again, at the same address. (A second time only if the first did not take: never in circles.)
let restarting = false;
/** Install the waiting update now, and come back to the same address. */
function updateNow() {
  if (!updates?.state.ready) return;
  const url = win?.webContents.getURL() ?? ""; settings.openNext = isEvio(url) ? url : null; save();
  updates.install();
}
ipcMain.on("update-now", (e) => { if (fromPage(e)) updateNow(); });
const tellPage = () => { if (updates?.state.ready && win && !win.isDestroyed()) win.webContents.send("update-ready", updates.state.ready); };
ipcMain.on("uncapped", (e, on) => {
  if (MEASURE || !fromPage(e) || restarting || (on === true) === settings.uncapped) return;
  restarting = true; settings.uncapped = on === true; save();
  if (updates?.state.ready) { updateNow(); return; } // (the update installs as the app closes: it starts it again, not we)
  const url = win.webContents.getURL();
  app.relaunch({ args: [...process.argv.slice(1).filter((a) => !a.startsWith("--open=")), `--open=${isEvio(url) ? url : HOME}`] });
  win.close(); // (saves its place, and quits)
});

// ---------------------------------------------------------------- what Electron lacks of the extension's browser
// chrome.offscreen (the lobbies' WebRTC lives in that document) and chrome.tabs.create (the dashboard): worker-preload.cjs
// gives them to the extension's service worker, and they end up here.
function closeOffscreen() { const w = offscreen; offscreen = null; if (w && !w.isDestroyed()) w.destroy(); }
const calls = {
  async "offscreen-open"(url) {
    if (!isOurs(url)) throw new Error("not a page of the extension");
    closeOffscreen();
    offscreen = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    await offscreen.loadURL(url);
  },
  "offscreen-close": () => closeOffscreen(),
  "offscreen-exists": () => !!offscreen && !offscreen.isDestroyed(),
  async "tab-open"(url) {
    if (!isOurs(url)) { if (isWeb(url)) await shell.openExternal(url); return; }
    if (admin && !admin.isDestroyed()) { admin.focus(); return; }
    admin = new BrowserWindow({ width: 1100, height: 800, show: !HIDDEN, autoHideMenuBar: true, title: "Lobby dashboard", webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    admin.removeMenu();
    await admin.loadURL(url);
  },
};
function serveWorker(ses) {
  const known = new Set();
  ses.serviceWorkers.on("running-status-changed", ({ versionId, runningStatus }) => {
    if (runningStatus !== "starting" || known.has(versionId)) return;
    const w = ses.serviceWorkers.getWorkerFromVersionID(versionId);
    if (!w || !w.scope.startsWith("chrome-extension://")) return;
    known.add(versionId);
    for (const [name, f] of Object.entries(calls)) w.ipc.handle(name, (_e, url) => f(String(url ?? "")));
  });
}

// F10: what this is, and its keys
async function about() {
  const ready = !!updates?.state.ready, r = await dialog.showMessageBox(win, {
    type: "none", title: "EV.IO Client", message: `EV.IO Client ${app.getVersion()} (UI Enhancer ${extension.manifest.version})`,
    detail: `Updates: ${updates ? updates.state.status : "off in this copy"}${updates?.state.error ? ` (${updates.state.error})` : ""}\n\n` + "F11: full screen\nF5 or Ctrl+R: refresh the page\nF8 in a match: ev.io's own client and back\nF3 in a match: debug log\n\nUnlimited FPS: ev.io's Settings menu, Experimental Features.\n\nUnofficial. The game and everything in it come from ev.io.",
    buttons: ready ? ["Close", "Update and restart"] : ["Close"], defaultId: 0, cancelId: 0,
  });
  if (r.response === 1) updateNow();
}

// a process of the browser inside that ended (the graphics one: our client says so in the page and ev.io's plays on)
app.on("child-process-gone", (_e, d) => { if (HIDDEN || d.reason !== "clean-exit") console.error("process ended:", d.type, d.name ?? "", d.reason, d.exitCode, (d.exitCode >>> 0).toString(16)); });

// ---------------------------------------------------------------- start
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.on("window-all-closed", () => app.quit());
  app.whenReady().then(async () => {
    const ses = session.defaultSession;
    const ALLOWED = new Set(["pointerLock", "fullscreen", "keyboardLock", "clipboard-sanitized-write"]);
    ses.setPermissionRequestHandler((c, p, done) => done(ALLOWED.has(p) && isEvio(c.getURL())));
    ses.setPermissionCheckHandler((_c, p) => ALLOWED.has(p));
    ses.registerPreloadScript({ type: "service-worker", filePath: path.join(HERE, "worker-preload.cjs") });
    serveWorker(ses);
    extension = await ses.extensions.loadExtension(EXTENSION);
    createWindow();
    // (from the installed app only; a check asks for it: tools/desktop-update-check.ts)
    if (app.isPackaged && (!HIDDEN || process.env.EVIO_DESKTOP_UPDATES === "1")) updates = startUpdates({ playing: () => !!cursor?.state.held, changed: tellPage });
  }).catch((e) => { console.error(e); if (!HIDDEN) dialog.showErrorBox("EV.IO Client", `The app could not start: ${e.message}`); app.exit(1); });
}

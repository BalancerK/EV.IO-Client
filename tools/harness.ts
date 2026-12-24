// Shared by the harness tools: a copy of the UI Enhancer in work/<dir> with extra bundle patches
// (never in the UI Enhancer itself), a browser with it loaded, and a private custom lobby hosted in
// the extension. Official servers are not contacted: game WebSockets are closed by the page route.
import { pickLanguage, readPhrases } from "../packages/client/src/phrases.ts";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { chromium, type BrowserContext, type Page, type Worker } from "playwright";

export const root = path.resolve(import.meta.dirname, "..");
export const enhancer = path.resolve(process.env.EVIO_UI_ENHANCER || path.join(root, "../research-notes/EV.IO UI Enhancer"));

export interface BundlePatch { name: string; from: string; to: string }

/** Harness only: exposes ev.io's game camera and game object (one unique anchor in build 1-7-1). */
export const CAMERA_PATCH: BundlePatch = {
  name: "EV.IO-Client harness: expose the game camera",
  from: "this._camera=i,this._audioPlayer=new Mb.AudioPlayer(i,this._clientId)",
  to: "this._camera=i,globalThis.__evioCam=i,globalThis.__evioGame=this,this._audioPlayer=new Mb.AudioPlayer(i,this._clientId)",
};

/** A text replacement in one of the copied extension's own files (harness copy only). */
export interface FilePatch { file: string; from: string; to: string }

/** Harness only: the sim socket's messages held back in bursts, as an official server's arrive (M4 4.4:
 * gaps up to 500 ms). globalThis.__evioJitter = [period ms, min stall ms, max stall ms]: about every
 * period, delivery stalls for a random time between min and max, then all held messages arrive at once. */
export const JITTER: FilePatch = {
  file: "page-socket-hook.js",
  from: "    LocalSimSocket.prototype._dispatch = function (type, evt) {\n",
  to: `    LocalSimSocket.prototype._dispatch = function (type, evt) {
        const j = globalThis.__evioJitter;
        if (j && type === 'message' && !evt.__evioReleased) {
            const s = this, now = performance.now();
            s.__held = s.__held || [];
            if (!s.__next) s.__next = now + j[0] * (0.5 + Math.random());
            if (now >= s.__next && !s.__stallUntil) {
                s.__stallUntil = now + j[1] + Math.random() * (j[2] - j[1]);
                s.__next = s.__stallUntil + j[0] * (0.5 + Math.random());
                setTimeout(() => { const h = s.__held; s.__held = []; s.__stallUntil = 0; for (const e of h) { e.__evioReleased = true; s._dispatch('message', e); } }, s.__stallUntil - now);
            }
            if (s.__stallUntil) { s.__held.push(evt); return; }
        }
`,
};

/**
 * Harness only: the lobby's bots aim and move but never fire (official lobbies' bots do not attack
 * unless shot at; the sim has no such setting). Keeps ev.io's camera free of hit shake and effects.
 */
export const HARMLESS_BOTS: FilePatch = {
  file: "sim/bundle.js",
  from: "const fire = bearingErr <= Math.max(coneRad * 1.5, 3 * DEG2RAD);",
  to: "const fire = false; // EV.IO-Client harness: bots never fire",
};

/**
 * Harness only: every player of the lobby (bots included) gets this colour shader in their user info
 * ("allColorShaders", e.g. "Shadow_v1" or "skin*gun*sword"). One value for all: in ev.io the last
 * shader loaded for a model shows on everyone using that model.
 */
export const colorShaderPatch = (value: string): FilePatch => ({
  file: "sim/bundle.js",
  from: "roster.push({ user: s2.sessionId, field: PROP_KEY_SKIN_URL, value: s2.skinUrl });",
  to: `roster.push({ user: s2.sessionId, field: PROP_KEY_SKIN_URL, value: s2.skinUrl }); roster.push({ user: s2.sessionId, field: "allColorShaders", value: ${JSON.stringify(value)} }); // EV.IO-Client harness`,
});

export function makeHarnessExtension(dir: string, patches: BundlePatch[], filePatches: FilePatch[] = []): string {
  const ext = path.join(root, "work", dir);
  fs.rmSync(ext, { recursive: true, force: true });
  for (const f of execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: enhancer, encoding: "utf8" }).split("\0").filter(Boolean)) {
    fs.mkdirSync(path.dirname(path.join(ext, f)), { recursive: true });
    fs.copyFileSync(path.join(enhancer, f), path.join(ext, f));
  }
  const hookFile = path.join(ext, "page-socket-hook.js");
  let hook = fs.readFileSync(hookFile, "utf8");
  const anchor = "    const patches = [\n";
  if (hook.split(anchor).length !== 2) throw new Error("UI Enhancer patch list not found");
  hook = hook.replace(anchor, anchor + patches.map((p) => `        ${JSON.stringify(p)},\n`).join(""));
  fs.writeFileSync(hookFile, hook);
  for (const p of filePatches) {
    const f = path.join(ext, p.file), text = fs.readFileSync(f, "utf8");
    if (text.split(p.from).length !== 2) throw new Error(`harness file patch: anchor not found once in ${p.file}`);
    fs.writeFileSync(f, text.replace(p.from, p.to));
  }
  return ext;
}

export async function launchWithExtension(ext: string, headless: boolean): Promise<{ ctx: BrowserContext; profile: string }> {
  if (!process.env.EVIO_BROWSER) throw new Error("EVIO_BROWSER: path to a Chromium browser (e.g. Opera Air)");
  const profile = fs.mkdtempSync(path.join(root, "work/profile-"));
  // EVIO_SIZE=1920x1080: the page (1280x720 if not given)
  const [width, height] = (process.env.EVIO_SIZE ?? "1280x720").split("x").map(Number), size = { width, height };
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.EVIO_BROWSER, headless, viewport: size,
    // EVIO_GPU=low: the integrated graphics card. EVIO_UNCAPPED=1: frames not held to the display, to measure frame rates above it
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--enable-unsafe-webgpu", ...(process.env.EVIO_GPU === "low" ? ["--force_low_power_gpu"] : []), ...(process.env.EVIO_UNCAPPED === "1" ? ["--disable-gpu-vsync", "--disable-frame-rate-limit"] : [])],
  });
  return { ctx, profile };
}

/** Hosts a private lobby on the extension's sim and opens ev.io's own client on it. */
/** settings: the sim's, set before the server starts (gameMode: ev.io's client reads the mode only at join). */
export async function openCustomLobby(ctx: BrowserContext, code: string, map: string, initScript?: (() => void) | string, settings: Record<string, unknown> = {}): Promise<{ page: Page; worker: Worker }> {
  const worker = ctx.serviceWorkers().find((w) => w.url().startsWith("chrome-extension:")) || (await ctx.waitForEvent("serviceworker"));
  for (let i = 0; i < 50 && !(await worker.evaluate("typeof sim !== 'undefined'")); i++) await new Promise((r) => setTimeout(r, 200));
  // sim, hostLobbyCode and ensureGameServerStarted are top-level bindings of the extension's
  // service worker script, reachable by name only.
  await worker.evaluate(`(async () => {
    hostLobbyCode = ${JSON.stringify(code)};
    sim.gameServer.settings.set("startupMap", ${JSON.stringify(map)}, ${JSON.stringify(code)});
    for (const [k, v] of Object.entries(${JSON.stringify(settings)})) sim.gameServer.settings.set(k, v, ${JSON.stringify(code)});
    await ensureGameServerStarted();
  })()`);
  return { page: await joinCustomLobby(ctx, code, initScript), worker };
}

/**
 * M4 4.4: a PRIVATE room on ev.io's official servers, made through ev.io's own "Private Game" menu as a
 * player makes one (a guest of a fresh profile: no account is used). Only the harness is in it: no other
 * human is affected. Official bots fight only when shot at.
 */
export async function openOfficialPrivate(ctx: BrowserContext, o: { mode?: string; map?: string; bots?: number; botStrength?: number; initScript?: string; shots?: string } = {}): Promise<Page> {
  const page = await ctx.newPage();
  if (o.initScript) await page.addInitScript({ content: o.initScript });
  await page.goto("https://ev.io/", { waitUntil: "domcontentloaded", timeout: 90000 });
  const snap = async (name: string) => { if (o.shots) await page.screenshot({ path: path.join(o.shots, `official-private-${name}.png`) }).catch(() => {}); };
  // ev.io's menu shows once its home page has joined a game behind it
  const button = page.locator("#priv_game:visible, #new_game_button:visible").first();
  await button.waitFor({ timeout: 120000 }).catch(async (e) => { await snap("1-no-menu"); throw e; });
  await page.waitForTimeout(1000);
  await snap("1-menu");
  await button.click();
  await page.locator("#start_game_button").waitFor({ timeout: 60000 }).catch(async (e) => { await snap("2-no-form"); throw e; });
  await page.waitForTimeout(2000);
  if (o.mode) { await page.selectOption("#select_game_mode_select", o.mode); await page.waitForTimeout(1500); }
  await page.locator("#new_game_module .official img").first().waitFor({ timeout: 60000 });
  // the map: by its name as the menu shows it (e.g. "WINTER-EVASION"), else the first official one
  await page.evaluate((want) => {
    const imgs = [...document.querySelectorAll<HTMLElement>("#new_game_module img")].filter((i) => i.offsetParent && !i.classList.contains("onlyLocal"));
    const named = want ? imgs.find((i) => (i.dataset.name ?? i.closest("div")?.textContent ?? "").toUpperCase().includes(want.toUpperCase())) : undefined;
    (named ?? imgs[0])?.click();
  }, o.map ?? "");
  if (o.bots !== undefined) await page.fill("#bot_count_input", String(o.bots)).catch(() => {});
  if (o.botStrength !== undefined) await page.fill("#bot_strength_input", String(o.botStrength)).catch(() => {});
  await snap("2-form");
  await page.evaluate(() => (document.querySelector("#start_game_button") as HTMLElement).click()); // (it can be below the menu's fold)
  // Behind ev.io's menu runs a PUBLIC game, and its CLICK TO PLAY looks the same: if no room was made ("You must
  // select a map"), a click would put the check among other players (it did, 2026-12-24). So the page is given out only
  // with proof: a connection whose first state is one of a room's first ticks. Anything else closes the page.
  const stop = async (why: string): Promise<never> => { await snap("3-failed"); await page.close(); throw new Error("no private room of our own, nothing joined: " + why); };
  const proof = await page.waitForFunction(() => {
    const alert = [...document.querySelectorAll<HTMLElement>(".ui-alert, .alert")].find((a) => a.offsetParent && /select a map/i.test(a.textContent ?? ""));
    if (alert) return "ev.io says: " + alert.textContent!.trim();
    const live = (globalThis as any).__evioClient?.stats?.live, first = Number(/tick (\d+)$/.exec(live?.openLog?.[0] ?? "")?.[1] ?? NaN);
    return first <= 100 && live.packets > 0 ? "new" : null;
  }, null, { timeout: 60000 }).then((h) => h.jsonValue(), () => "no new room within 60 s");
  if (proof !== "new") return stop(String(proof));
  await page.getByText(PLAY, { exact: true }).waitFor({ timeout: 60000 }).catch(() => stop("no CLICK TO PLAY"));
  await snap("3-joined");
  return page;
}

// EVIO_LANG: ev.io's own word for its button in that language
const lang = process.env.EVIO_LANG ? pickLanguage(process.env.EVIO_LANG) : null;
export const PLAY = (lang && readPhrases(fs.readFileSync("C:/Users/Balan/OneDrive/Desktop/renderer-tests/snapshot/bundle.js", "utf8"), ["CLICK TO PLAY"], lang)["CLICK TO PLAY"]) || "CLICK TO PLAY";

/** Opens ev.io's own client on a lobby already hosted (a second player: another tab, the same sim). */
export async function joinCustomLobby(ctx: BrowserContext, code: string, initScript?: (() => void) | string): Promise<Page> {
  const page = await ctx.newPage();
  await page.routeWebSocket(/.*/, (s) => s.close());
  if (typeof initScript === "string") await page.addInitScript({ content: initScript });
  else if (initScript) await page.addInitScript(initScript);
  await page.goto(`https://ev.io/?evioCustom=${encodeURIComponent(code)}`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.getByText(PLAY, { exact: true }).waitFor({ timeout: 90000 });
  return page;
}

// ev.io's view, turned by real mouse movement under pointer lock (needs CAMERA_PATCH).
let mouseX = 640;
export async function yawOf(page: import("playwright").Page): Promise<number> {
  return page.evaluate(() => {
    const c = (globalThis as any).__evioCam;
    const q = c.getWorldQuaternion(new c.quaternion.constructor());
    // yaw of the camera's forward (-Z) in the XZ plane, as three's YXZ euler
    const fx = -2 * (q.x * q.z + q.w * q.y), fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    return Math.atan2(-fx, -fz);
  });
}
/** Turns ev.io's view with mouse moves, measuring the pixels-per-radian as it goes. */
/**
 * Aims the camera at a point in one step of relative mouse moves (yaw and pitch), from the current
 * camera direction. pxPerRad: mouse pixels per radian (measured by turnTo; ev.io's default sensitivity).
 */
export async function aimAt(page: import("playwright").Page, x: number, y: number, z: number, pxPerRad = 400) {
  const d = await page.evaluate(([x, y, z]) => {
    const c = (globalThis as any).__evioCam, p = c.getWorldPosition(new c.position.constructor());
    const q = c.getWorldQuaternion(new c.quaternion.constructor());
    const fx = -2 * (q.x * q.z + q.w * q.y), fy = 2 * (q.w * q.x - q.y * q.z), fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    const yaw = Math.atan2(-fx, -fz), pitch = Math.asin(Math.max(-1, Math.min(1, fy)));
    const ty = Math.atan2(-(x - p.x), -(z - p.z)), tp = Math.atan2(y - p.y, Math.hypot(x - p.x, z - p.z));
    return { dy: Math.atan2(Math.sin(ty - yaw), Math.cos(ty - yaw)), dp: tp - pitch };
  }, [x, y, z]);
  mouseX += Math.max(-300, Math.min(300, -d.dy * pxPerRad));
  mouseY += Math.max(-300, Math.min(300, -d.dp * pxPerRad));
  await page.mouse.move(mouseX, mouseY, { steps: 3 });
}
let mouseY = 360;

export async function turnTo(page: import("playwright").Page, target: number) {
  let pxPerRad = 400;
  for (let i = 0; i < 25; i++) {
    const yaw = await yawOf(page);
    let d = target - yaw;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    if (Math.abs(d) < 0.01) return;
    const dx = Math.max(-300, Math.min(300, -d * pxPerRad));
    // pointer lock: only relative movement counts, so the cursor position just keeps going
    mouseX += dx;
    await page.mouse.move(mouseX, 360, { steps: 4 });
    await page.waitForTimeout(150);
    const moved = Math.atan2(Math.sin((await yawOf(page)) - yaw), Math.cos((await yawOf(page)) - yaw));
    if (Math.abs(moved) > 0.005 && Math.abs(dx) > 2) pxPerRad = Math.min(5000, Math.max(20, Math.abs(dx / moved)));
  }
  console.error("turn did not converge to", target);
}

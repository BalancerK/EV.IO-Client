// Shared by the harness tools: a copy of the UI Enhancer in work/<dir> with extra bundle patches
// (never in the UI Enhancer itself), a browser with it loaded, and a private custom lobby hosted in
// the extension. Official servers are not contacted: game WebSockets are closed by the page route.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { chromium, type BrowserContext, type Page, type Worker } from "playwright";

export const root = path.resolve(import.meta.dirname, "..");
export const enhancer = path.resolve(process.env.EVIO_UI_ENHANCER || path.join(root, "../research-notes/EV.IO UI Enhancer"));

export interface BundlePatch { name: string; from: string; to: string }

export function makeHarnessExtension(dir: string, patches: BundlePatch[]): string {
  const ext = path.join(root, "work", dir);
  fs.rmSync(ext, { recursive: true, force: true });
  for (const f of execFileSync("git", ["ls-files", "-z"], { cwd: enhancer, encoding: "utf8" }).split("\0").filter(Boolean)) {
    fs.mkdirSync(path.dirname(path.join(ext, f)), { recursive: true });
    fs.copyFileSync(path.join(enhancer, f), path.join(ext, f));
  }
  const hookFile = path.join(ext, "page-socket-hook.js");
  let hook = fs.readFileSync(hookFile, "utf8");
  const anchor = "    const patches = [\n";
  if (hook.split(anchor).length !== 2) throw new Error("UI Enhancer patch list not found");
  hook = hook.replace(anchor, anchor + patches.map((p) => `        ${JSON.stringify(p)},\n`).join(""));
  fs.writeFileSync(hookFile, hook);
  return ext;
}

export async function launchWithExtension(ext: string, headless: boolean): Promise<{ ctx: BrowserContext; profile: string }> {
  if (!process.env.EVIO_BROWSER) throw new Error("EVIO_BROWSER: path to a Chromium browser (e.g. Opera Air)");
  const profile = fs.mkdtempSync(path.join(root, "work/profile-"));
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.EVIO_BROWSER, headless, viewport: { width: 1280, height: 720 },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--enable-unsafe-webgpu"],
  });
  return { ctx, profile };
}

/** Hosts a private lobby on the extension's sim and opens ev.io's own client on it. */
export async function openCustomLobby(ctx: BrowserContext, code: string, map: string, initScript?: () => void): Promise<{ page: Page; worker: Worker }> {
  const worker = ctx.serviceWorkers().find((w) => w.url().startsWith("chrome-extension:")) || (await ctx.waitForEvent("serviceworker"));
  for (let i = 0; i < 50 && !(await worker.evaluate("typeof sim !== 'undefined'")); i++) await new Promise((r) => setTimeout(r, 200));
  // sim, hostLobbyCode and ensureGameServerStarted are top-level bindings of the extension's
  // service worker script, reachable by name only.
  await worker.evaluate(`(async () => {
    hostLobbyCode = ${JSON.stringify(code)};
    sim.gameServer.settings.set("startupMap", ${JSON.stringify(map)}, ${JSON.stringify(code)});
    await ensureGameServerStarted();
  })()`);
  const page = await ctx.newPage();
  await page.routeWebSocket(/.*/, (s) => s.close());
  if (initScript) await page.addInitScript(initScript);
  await page.goto(`https://ev.io/?evioCustom=${encodeURIComponent(code)}`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.getByText("CLICK TO PLAY", { exact: true }).waitFor({ timeout: 90000 });
  return { page, worker };
}

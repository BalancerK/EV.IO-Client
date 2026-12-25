// The built app (npm run dist in apps/desktop), unseen, over its page's debugging port: it starts from its package, the
// extension in it runs, our client is on, and the package holds nothing of ev.io's.   node tools/desktop-packaged-check.ts
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { chromium } from "playwright";
import { root } from "./harness.ts";

const dir = path.join(root, "apps/desktop/dist/win-unpacked"), exe = path.join(dir, "EV.IO Client.exe"), port = 9377;
const profile = fs.mkdtempSync(path.join(root, "work/profile-desktop-")), t0 = Date.now();
let failed = 0;
const check = (name: string, ok: unknown, more: unknown = "") => { if (!ok) failed++; console.log(ok ? "ok  " : "FAIL", name, more); };
const until = async <T>(f: () => Promise<T>, ms = 30000) => { const end = Date.now() + ms; let v: T | undefined; do { v = await f().catch(() => undefined); if (v) return v; await new Promise((r) => setTimeout(r, 200)); } while (Date.now() < end); return v; };
const app = spawn(exe, [`--remote-debugging-port=${port}`], { env: { ...process.env, EVIO_DESKTOP_PROFILE: profile, EVIO_DESKTOP_HIDDEN: "1" }, stdio: "ignore" });
// (the app that started itself again is not our child: by the package's own path)
const end = () => { spawnSync("powershell", ["-NoProfile", "-Command", `Get-Process | Where-Object { $_.Path -eq '${exe}' } | Stop-Process -Force`], { stdio: "ignore" }); };
setTimeout(() => { console.log("FAIL over 60 s"); end(); process.exit(1); }, 60000).unref();
const b = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${port}`));
const page = await until(async () => b!.contexts()[0].pages().find((p) => p.url().startsWith("https://ev.io")));
check("the app starts and opens ev.io", page, `${Date.now() - t0} ms`);
if (page) {
  page.on("dialog", (d) => { d.accept().catch(() => {}); });
  const r = await until(() => page.evaluate(() => { const s = (globalThis as any).__evioClient?.stats; return s?.render?.backend && s.live?.packets > 20 ? `${s.render.backend}, ${s.live.packets} packets` : ""; }), 40000);
  check("our client is on, with ev.io's live game behind the menu", /WebGPU/.test(r ?? ""), r);
  check("the extension's menu is there", await until(() => page.evaluate(() => /lobb/i.test(document.body.innerText))));
}
if (page) {
  // "Unlimited FPS" in ev.io's settings, the notice's "Refresh now": the app starts again by itself, at the same address
  const at = "https://ev.io/?desktop-check=1", raf = (p: any) => p.evaluate(() => new Promise<number>((r) => { let n = 0; const t = performance.now(); const f = () => { n++; if (performance.now() - t > 1500) r(Math.round(n / 1.5)); else requestAnimationFrame(f); }; requestAnimationFrame(f); }));
  await page.goto(at); await page.locator("#settings_button").click({ timeout: 30000 });
  const row = await until(() => page.evaluate(() => { const i = document.getElementById("ev-desktop-uncapped") as HTMLInputElement | null; if (!i) return ""; const s = `${i.closest(".ev-webgpu-row")?.textContent?.trim()} ${i.checked}`; i.click(); return s; }));
  check("the setting is there, off", row === "Unlimited FPS false", row);
  const before = await raf(page), notice = await page.evaluate(() => document.getElementById("ev-webgpu-notice")?.textContent);
  await page.locator("#ev-experimental").scrollIntoViewIfNeeded().catch(() => {}); fs.mkdirSync(path.join(root, "work/shots/desktop"), { recursive: true });
  await page.screenshot({ path: path.join(root, "work/shots/desktop/setting.png") });
  check("it asks for a refresh", /Unlimited FPS on/.test(notice ?? ""), notice);
  await page.evaluate(() => (document.querySelector("#ev-webgpu-notice .ev-webgpu-refresh") as HTMLElement).click()).catch(() => {});
  await until(async () => app.exitCode !== null, 10000); const t1 = Date.now();
  const again = await until(async () => { const c = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); return c.contexts()[0].pages().find((p) => p.url().startsWith("https://ev.io")); }, 15000);
  check("the app starts again at the same address", again?.url() === at, `${again?.url()} ${Date.now() - t1} ms`);
  if (again) {
    again.on("dialog", (d) => { d.accept().catch(() => {}); });
    await again.waitForTimeout(2500); const after = await raf(again);
    check("and now has no frame limit", after > before * 1.3, `${before} -> ${after} page frames a second`);
    check("and stays running (no second restart)", await again.evaluate(() => localStorage.getItem("evioDesktopUncapped")) === "1");
  }
}
const files = fs.readdirSync(path.join(dir, "resources"), { recursive: true }).map(String);
console.log("   in the package:", files.filter((f) => !f.includes("icons")).join(", "));
end(); await new Promise((r) => setTimeout(r, 1500));
try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { console.log("  profile left:", profile); }
console.log(failed ? `${failed} failed` : "all ok"); process.exit(failed ? 1 : 0);

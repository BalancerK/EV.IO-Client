// The app's own updates, for real, but under another name, in work/, from a server on this PC: an installed 9.0.0 finds
// 9.0.1, refuses it tampered with, installs it when closed, and with the page's "Restart now" (and is then running again,
// at the same address, its storage kept). Installs and removes "EV.IO Update Test"; the real app is not touched.
//   node tools/desktop-update-check.ts     (EVIO_KEEP=1: builds of the last run used again; EVIO_PART=restart: only "Restart now")
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { chromium } from "playwright";
import { root } from "./harness.ts";

const NAME = "EV.IO Update Test", ID = "evio-update-test", WEB = 9378, t0 = Date.now();
const desk = path.join(root, "apps/desktop"), dir = path.join(root, "work/update-test"), installed = path.join(dir, "installed"), exe = path.join(installed, `${NAME}.exe`), profile = path.join(dir, "profile");
let failed = 0;
const check = (name: string, ok: unknown, more: unknown = "") => { if (!ok) failed++; console.log(ok ? "ok  " : "FAIL", ((Date.now() - t0) / 1000).toFixed(0) + " s", name, more); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async <T>(f: () => Promise<T> | T, ms = 30000) => { const end = Date.now() + ms; let v: T | undefined; do { try { v = await f(); } catch { v = undefined; } if (v) return v; await sleep(250); } while (Date.now() < end); return v; };
const ps = (c: string) => String(spawnSync("powershell", ["-NoProfile", "-Command", c], { encoding: "utf8" }).stdout ?? "").trim();
const version = () => ps(`(Get-Item '${exe}').VersionInfo.ProductVersion`).replace(/^(\d+\.\d+\.\d+)\.0$/, "$1");
const running = () => Number(ps(`@(Get-Process | Where-Object { $_.Path -eq '${exe}' }).Count`));
const stop = () => ps(`Get-Process | Where-Object { $_.Path -eq '${exe}' } | Stop-Process -Force`);

// ---- two versions: the app as it is, but always unseen (the installer starts it without our environment)
const src = path.join(dir, "src");
if (!process.env.EVIO_KEEP) {
  fs.rmSync(src, { recursive: true, force: true }); fs.cpSync(path.join(desk, "src"), src, { recursive: true });
  const m = path.join(src, "main.js"), code = fs.readFileSync(m, "utf8"), line = 'const HIDDEN = process.env.EVIO_DESKTOP_HIDDEN === "1";';
  if (!code.includes(line)) throw new Error("main.js: the HIDDEN line was not found");
  fs.writeFileSync(m, code.replace(line, `process.env.EVIO_DESKTOP_UPDATES = "1"; app.setPath("userData", ${JSON.stringify(profile)}); app.commandLine.appendSwitch("remote-debugging-port", "0"); const HIDDEN = true;`));
  const pkg = JSON.parse(fs.readFileSync(path.join(desk, "package.json"), "utf8"));
  await Promise.all(["9.0.0", "9.0.1"].map((v) => new Promise<void>((done, no) => {
    const conf = path.join(dir, `${v}.json`), b = pkg.build;
    fs.writeFileSync(conf, JSON.stringify({ ...b, appId: `${b.appId}.updatetest`, productName: NAME, compression: "store", directories: { ...b.directories, output: path.join(dir, v) }, files: [{ from: src, to: "src" }, "package.json"],
      extraMetadata: { name: ID, version: v }, nsis: { ...b.nsis, artifactName: "setup-${version}.${ext}", createDesktopShortcut: false, createStartMenuShortcut: false },
      publish: [{ provider: "generic", url: `http://127.0.0.1:${WEB}/`, useMultipleRangeRequest: false }] }));
    const p = spawn(process.execPath, [path.join(desk, "node_modules/electron-builder/cli.js"), "--win", "--x64", "--publish", "never", "--config", conf], { cwd: desk, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
    p.on("exit", (c) => { fs.writeFileSync(path.join(dir, `${v}.log`), out); if (c) no(new Error(`build ${v}: ${out.slice(-1500)}`)); else done(); });
  })));
  console.log("   two versions built,", ((Date.now() - t0) / 1000).toFixed(0), "s");
}

// ---- where updates come from; `tampered`: one byte of the installer changed
let tampered = false, sent = 0;
const server = http.createServer((q, a) => {
  const name = path.basename(decodeURIComponent(new URL(q.url!, "http://x").pathname)), f = [path.join(dir, "9.0.1", name), path.join(dir, "9.0.0", name)].find((x) => fs.existsSync(x));
  if (!f) { a.writeHead(404).end(); return; }
  const size = fs.statSync(f).size, r = /bytes=(\d+)-(\d*)/.exec(q.headers.range ?? ""), from = r ? Number(r[1]) : 0, to = r?.[2] ? Number(r[2]) : size - 1;
  const body = Buffer.alloc(to - from + 1), h = fs.openSync(f, "r"); fs.readSync(h, body, 0, body.length, from); fs.closeSync(h);
  if (tampered && name.endsWith(".exe")) body[body.length >> 1] ^= 1;
  if (name.endsWith(".exe")) sent += body.length;
  a.writeHead(r ? 206 : 200, { "content-length": body.length, "accept-ranges": "bytes", ...(r ? { "content-range": `bytes ${from}-${to}/${size}` } : {}) }).end(body);
}).listen(WEB, "127.0.0.1");

const setup = () => { spawnSync(path.join(dir, "9.0.0/setup-9.0.0.exe"), [`/S`, `/D=${installed}`], { windowsVerbatimArguments: true }); };
// (a free port each time, written in the profile: a fixed one did not open again after the restart)
const portFile = path.join(profile, "DevToolsActivePort");
const start = () => { fs.rmSync(portFile, { force: true }); spawn(exe, [], { stdio: "ignore", detached: true }).unref(); };
const open = async () => { const b = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${fs.readFileSync(portFile, "utf8").split("\n")[0]}`, { timeout: 5000 }), 25000); const p = await until(() => b?.contexts()[0].pages().find((x) => x.url().startsWith("https://ev.io"))); p?.on("dialog", (d) => { d.accept().catch(() => {}); }); return p!; };
const notice = (p: any, ms: number) => until(() => p.evaluate(() => !!document.getElementById("evio-client-update")), ms);
const cache = path.join(process.env.LOCALAPPDATA!, `${ID}-updater`), forget = () => { fs.rmSync(path.join(cache, "pending"), { recursive: true, force: true }); };
const guard = setTimeout(() => { console.log("FAIL over 5 minutes"); stop(); process.exit(1); }, 300000);
try {
  fs.rmSync(profile, { recursive: true, force: true }); forget();
  setup(); check("9.0.0 installs", version() === "9.0.0", version());

  let page: any;
  if (process.env.EVIO_PART !== "restart") {
  tampered = true; start(); page = await open();
  check("a tampered update: no notice", !(await notice(page, 22000)) && sent > 1e6, `${(sent / 1e6).toFixed(0)} MB sent`);
  await page.close().catch(() => {}); await until(() => !running(), 10000); await sleep(4000);
  check("and nothing installed on closing", version() === "9.0.0" && !running(), version());

  tampered = false; forget(); start(); page = await open();
  check("the update is found and downloaded: the notice", await notice(page, 40000));
  await page.evaluate(() => localStorage.setItem("updateTest", "kept"));
  const ours = await until(() => page.evaluate(() => /own client is playing[^.]*/.exec(document.body.innerText)?.[0] ?? ((globalThis as any).__evioClient?.stats?.render?.backend ? "on" : "")));
  check("our client is on meanwhile", ours === "on", ours); // (once, on 2026-12-25: "the graphics card was reset")
  await sleep(1500); await page.screenshot({ path: path.join(root, "work/shots/desktop/update.png") });
  await page.close().catch(() => {});
  check("closing the app installs it", await until(() => version() === "9.0.1", 40000), version());
  await sleep(3000); check("and the app stays closed", !running());
  start(); page = await open(); const ua = await page.evaluate(() => navigator.userAgent);
  check("9.0.1 starts, its storage kept", /\/9\.0\.1/.test(ua) && (await page.evaluate(() => localStorage.getItem("updateTest"))) === "kept", ua.match(/\S*\/9\.0\.\d/)?.[0]);
  check("and has nothing to update", !(await notice(page, 9000))); await page.close().catch(() => {}); await until(() => !running(), 10000);
  }

  // "Restart now", by a real click on the notice
  setup(); check("9.0.0 again", version() === "9.0.0", version()); forget(); start(); page = await open();
  const at = "https://ev.io/?update-check=1"; await page.goto(at); check("the notice again", await notice(page, 40000));
  const s = await page.evaluate(() => innerHeight); fs.rmSync(portFile, { force: true }); await page.mouse.click(60, s - 45); const t1 = Date.now();
  check("Restart now installs it", await until(() => version() === "9.0.1", 40000), version());
  const again = await until(async () => { const p = await open(); return p && /\/9\.0\.1/.test(await p.evaluate(() => navigator.userAgent)) ? p : undefined; }, 40000);
  check("and the app is back at the same address", again?.url() === at, `${again?.url()} after ${((Date.now() - t1) / 1000).toFixed(1)} s`);
  await again?.close().catch(() => {}); await until(() => !running(), 10000);

  // "Unlimited FPS" changed with an update waiting: one restart, the installer's, and the setting is on after it
  setup(); check("9.0.0 a third time", version() === "9.0.0", version()); forget(); start(); page = await open(); check("the notice a third time", await notice(page, 40000));
  fs.rmSync(portFile, { force: true }); await page.evaluate(() => { localStorage.setItem("evioDesktopUncapped", "1"); location.reload(); }).catch(() => {});
  check("a changed frame limit installs it too", await until(() => version() === "9.0.1", 40000), version());
  const third = await until(async () => { const p = await open(); return p && /\/9\.0\.1/.test(await p.evaluate(() => navigator.userAgent)) ? p : undefined; }, 40000);
  check("the app is back, without the limit", !!third && JSON.parse(fs.readFileSync(path.join(profile, "settings.json"), "utf8")).uncapped === true, third?.url());
} catch (e) { check("no error", false, (e as Error).stack); } finally {
  clearTimeout(guard); stop(); server.close(); await sleep(1000);
  const un = path.join(installed, `Uninstall ${NAME}.exe`); if (fs.existsSync(un)) spawnSync(un, ["/S"]);
  await until(() => !fs.existsSync(exe), 20000);
  for (const d of [cache, profile]) try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }); } catch { console.log("   left:", d); }
  check("removed again", !fs.existsSync(exe));
}
console.log(failed ? `${failed} failed` : "all ok"); process.exit(failed ? 1 : 0);

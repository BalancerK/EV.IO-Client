// hidden Chromium: does our overlay start on ev.io's page? No game is joined.
import fs from "node:fs"; import { chromium } from "playwright";
const b = await chromium.launch({ executablePath: "C:/Users/Balan/AppData/Local/ms-playwright/chromium-1217/chrome-win64/chrome.exe", headless: true, args: ["--enable-unsafe-webgpu"] });
const ctx = await b.newContext(); const base = "https://ev.io/__evio_client/";
await ctx.route(base + "**", (r) => { const n = new URL(r.request().url()).pathname.split("/").pop()!; const f = "dist/viewer/" + n; return fs.existsSync(f) ? r.fulfill({ status: 200, contentType: "text/javascript", body: fs.readFileSync(f, "utf8") }) : r.fulfill({ status: 404 }); });
await ctx.addInitScript({ content: `if (window.top === window) {\nglobalThis.__EVIO_CLIENT__ = ${JSON.stringify({ codeBase: base, mode: "off" })};\n${fs.readFileSync("dist/viewer/overlay.js", "utf8")}\n}` });
const p = await ctx.newPage();
p.on("pageerror", (e) => console.log("PAGEERROR", String(e.stack ?? e).slice(0, 500)));
p.on("console", (m) => { if (/evio-client/.test(m.text())) console.log("CONSOLE", m.text().slice(0, 500)); });
await p.goto("https://ev.io/", { waitUntil: "domcontentloaded", timeout: 60000 }); await p.waitForTimeout(12000);
console.log(await p.evaluate(() => ({ client: !!(globalThis as any).__evioClient, error: (globalThis as any).__evioClientError, stats: (globalThis as any).__evioClient?.stats?.render?.status })));
await b.close();

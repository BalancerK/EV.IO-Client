// Opens the dev viewer (node tools/viewer.ts) in a real browser, waits for the map and players, and
// saves screenshots + stats to work/shots. EVIO_BROWSER: a Chromium-based browser with WebGPU.
//   node tools/viewer-shot.ts [query]       e.g. "webgl" to force the WebGL 2 backend
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "work/shots");
fs.mkdirSync(outDir, { recursive: true });
const query = process.argv[2] ?? "";
// A persistent profile: Opera does not start with Playwright's default temporary context.
const browser = await chromium.launchPersistentContext(path.join(root, process.env.EVIO_PROFILE ?? "work/viewer-profile"), {
  executablePath: process.env.EVIO_BROWSER || undefined,
  headless: process.env.HEADLESS === "1",
  viewport: { width: 1280, height: 720 },
  args: ["--enable-unsafe-webgpu"],
});
const page = browser.pages()[0] ?? (await browser.newPage());
const logs: string[] = [];
page.on("console", (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
page.on("worker", (w) => w.on("console" as any, (m: any) => logs.push(`[worker ${m.type()}] ${m.text()}`)));
await page.goto(`http://127.0.0.1:5178/?${query}`);

const stats = async () => page.evaluate(() => ({ s: (window as any).__viewerStats, err: (window as any).__viewerError }));
const deadline = Date.now() + 180_000;
let st: any;
while (Date.now() < deadline) {
  st = await stats();
  if (st.err) break;
  if (st.s?.status === "map ready" && st.s.players > 0) break;
  await page.waitForTimeout(1000);
}
console.log("ready:", JSON.stringify(st));
const tag = query || "default";
const cam = (m: object) => page.evaluate((x) => (window as any).__viewer.camera(x), m);
await page.waitForTimeout(2500);
await page.screenshot({ path: path.join(outDir, `${tag}-follow.png`) });
await cam({ next: 2 }); await page.waitForTimeout(1500);
await page.screenshot({ path: path.join(outDir, `${tag}-follow2.png`) });
await cam({ mode: "first" }); await page.waitForTimeout(1500);
await page.screenshot({ path: path.join(outDir, `${tag}-first.png`) });
await cam({ mode: "free" }); await page.waitForTimeout(1500);
await page.screenshot({ path: path.join(outDir, `${tag}-free.png`) });
console.log("stats:", JSON.stringify((await stats()).s));
console.log(logs.filter((l) => !/DevTools|Download the React/.test(l)).slice(0, 40).join("\n"));
await browser.close();

// Screenshot of the model bench (apps/viewer/models.ts), served by the dev viewer (node tools/viewer.ts).
//   EVIO_BROWSER=... node tools/model-shot.ts "w=4,5,6&lod=1" [name]   -> work/shots/models-<name>.png
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "work/shots");
fs.mkdirSync(outDir, { recursive: true });
const query = process.argv[2] ?? "", name = process.argv[3] ?? "bench";
const browser = await chromium.launchPersistentContext(path.join(root, "work/bench-profile"), {
  executablePath: process.env.EVIO_BROWSER || undefined,
  headless: process.env.HEADLESS !== "0",
  viewport: { width: 1600, height: 800 },
  args: ["--enable-unsafe-webgpu"],
});
const page = browser.pages()[0] ?? (await browser.newPage());
const logs: string[] = [];
page.on("console", (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
await page.goto(`http://127.0.0.1:${process.env.VIEWER_PORT ?? 5178}/models.html?${query}`);
await page.waitForFunction(() => (window as any).__ready === true, null, { timeout: Number(process.env.WAIT_MS ?? 120_000) }).catch(() => {});
await page.waitForTimeout(1500);
const file = path.join(outDir, `models-${name}.png`);
await page.screenshot({ path: file });
console.log(file, "\n" + (await page.textContent("#stats")), "\n" + logs.slice(-10).join("\n"));
await browser.close();

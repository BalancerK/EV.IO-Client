// Close-ups of the players in the dev viewer's recorded match, one per player, with the weapon models
// they hold (render stats "held"): checks how weapons in hand are drawn in a real map scene.
//   EVIO_BROWSER=... node tools/held-shot.ts   -> work/shots/held-<n>.png
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "work/shots");
fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.launchPersistentContext(path.join(root, "work/bench-profile"), {
  executablePath: process.env.EVIO_BROWSER || undefined, headless: process.env.HEADLESS !== "0",
  viewport: { width: 1280, height: 720 }, args: ["--enable-unsafe-webgpu"],
});
const page = browser.pages()[0] ?? (await browser.newPage());
await page.goto(`http://127.0.0.1:${process.env.VIEWER_PORT ?? 5178}/?speed=${process.env.SPEED ?? 1}`);
const stats = () => page.evaluate(() => (window as any).__viewerStats);
for (let i = 0; i < 180; i++) { const s = await stats(); if (s?.status === "map ready" && s.players > 0) break; await page.waitForTimeout(1000); }
const cam = (m: object) => page.evaluate((x) => (window as any).__viewer.camera(x), m);
await page.waitForTimeout(3000);
if (process.env.WEAPON) await page.evaluate((w) => (window as any).__viewer.perf({ heldWeapon: w }), Number(process.env.WEAPON));
for (let z = 0; z < 12; z++) await cam({ zoom: -1 }); // closer: 1/1.1 per step
for (let n = 0; n < Number(process.env.SHOTS ?? 9); n++) {
  await page.waitForTimeout(1200);
  const s = await stats();
  await page.screenshot({ path: path.join(outDir, `held-${n}.png`) });
  console.log(n, s?.following, JSON.stringify(s?.held));
  await cam({ next: 1 });
}
await browser.close();

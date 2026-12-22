// HUD survey (step 3.5): ev.io's own client plays a harness custom lobby (no overlay of ours); the
// HUD's visible page elements are listed (position, text, style, image) with a screenshot, while
// playing, after shooting, and with the scoreboard (Tab) held. Output stays in work/ref (gitignored:
// it describes ev.io's page) and work/shots.
//
//   EVIO_BROWSER=".../opera.exe" node tools/hud-survey.ts      EVIO_MAP (Winter-Evasion)  EVIO_BOTS (3)
import fs from "node:fs";
import path from "node:path";
import { HARMLESS_BOTS, launchWithExtension, makeHarnessExtension, openCustomLobby, root } from "./harness.ts";

const map = process.env.EVIO_MAP || "Winter-Evasion";
const bots = Number(process.env.EVIO_BOTS ?? 3);
const refDir = path.join(root, "work/ref"), shotDir = path.join(root, "work/shots");
fs.mkdirSync(refDir, { recursive: true });
fs.mkdirSync(shotDir, { recursive: true });

const ext = makeHarnessExtension("harness-ext-hud", [], [HARMLESS_BOTS]);
const { ctx, profile } = await launchWithExtension(ext, false);

/** Every visible element over the game canvas: where, what it says, how it looks. */
const survey = (page: import("playwright").Page) => page.evaluate(() => {
  const out: Record<string, unknown>[] = [];
  const keep = ["color", "backgroundColor", "backgroundImage", "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "textShadow", "opacity", "border", "borderRadius", "boxShadow", "transform", "zIndex", "position", "textAlign", "lineHeight", "filter"];
  for (const el of Array.from(document.body.querySelectorAll("*")) as HTMLElement[]) {
    if (el.id === "canvas" || el.tagName === "SCRIPT" || el.tagName === "STYLE") continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || st.display === "none" || Number(st.opacity) === 0) continue;
    let hidden = false;
    for (let p: HTMLElement | null = el.parentElement; p; p = p.parentElement) { const s = getComputedStyle(p); if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) { hidden = true; break; } }
    if (hidden) continue;
    const text = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent!.trim()).join(" ").trim().slice(0, 60);
    const styles: Record<string, string> = {};
    for (const k of keep) { const v = (st as any)[k]; if (v && v !== "none" && v !== "normal" && v !== "auto" && v !== "rgba(0, 0, 0, 0)" && v !== "0px none rgb(0, 0, 0)") styles[k] = v; }
    out.push({ tag: el.tagName.toLowerCase(), id: el.id || undefined, cls: el.className && typeof el.className === "string" ? el.className : undefined, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], text: text || undefined, src: (el as HTMLImageElement).src || undefined, styles });
  }
  return { size: [innerWidth, innerHeight], dpr: devicePixelRatio, elements: out };
});

let exitCode = 0;
try {
  const { page, worker } = await openCustomLobby(ctx, "evio-client-hud", map);
  await page.locator("#canvas").click();
  for (let i = 0; i < 20 && !(await page.evaluate(() => !!document.pointerLockElement)); i++) { await page.waitForTimeout(1000); await page.bringToFront(); await page.mouse.click(640, 360); }
  await worker.evaluate(`sim.gameServer.settings.set("botDamageMult", 0, "evio-client-hud"); for (let i = 0; i < ${bots}; i++) sim.gameServer.spawnBot({});`);
  await page.waitForTimeout(6000);
  const snaps: Record<string, unknown> = {};
  const take = async (name: string) => { snaps[name] = await survey(page); await page.screenshot({ path: path.join(shotDir, `hud-evio-${name}.png`) }); };
  await take("play");
  // shooting: ammo goes down, hit markers if something is in the way
  await page.mouse.down(); await page.waitForTimeout(1200); await take("firing"); await page.mouse.up();
  await page.waitForTimeout(500);
  // the scoreboard while Tab is held
  await page.keyboard.down("Tab"); await page.waitForTimeout(600); await take("scoreboard"); await page.keyboard.up("Tab");
  // reloading
  await page.keyboard.press("KeyR"); await page.waitForTimeout(300); await take("reload");
  // the style rules behind it (and the fonts), for the HUD worker's look
  snaps.css = await page.evaluate(() => {
    const want = /ab_|abilit|icons_container|health|mana|armor|weapon|ammo|hotkey|roundCountdown|time_icon|reloadingBar|crosshair|hit_?marker|kill|lower_left|missionInfo|@font-face|offsettozero|tier_/i;
    const out: string[] = [];
    const walk = (rules: CSSRuleList) => { for (const r of Array.from(rules)) { if ((r as CSSMediaRule).cssRules && !(r as CSSStyleRule).selectorText) walk((r as CSSMediaRule).cssRules); else if (want.test(r.cssText.slice(0, 200))) out.push(r.cssText); } };
    for (const sh of Array.from(document.styleSheets)) { try { walk(sh.cssRules); } catch { out.push("/* unreadable: " + sh.href + " */"); } }
    return out;
  });
  snaps.extra = await page.evaluate(() => ({
    reload: document.getElementById("reloadingBar")?.outerHTML,
    fonts: performance.getEntriesByType("resource").map((e) => e.name).filter((n) => /\.(woff2?|ttf|otf)(\?|$)|fonts\.googleapis/i.test(n)),
    faces: Array.from(document.fonts).map((f) => f.family + " " + f.weight + " " + f.style + " " + f.status),
    weaponsBefore: getComputedStyle(document.getElementById("weaponsDiv")!, "::before").content,
  }));
  fs.writeFileSync(path.join(refDir, "hud-171.json"), JSON.stringify(snaps, null, 1));
  for (const [name, s] of Object.entries(snaps) as [string, any][]) if (s.elements) console.log(name, s.elements.length, "elements");
} catch (e) {
  console.error(e);
  exitCode = 1;
} finally {
  await ctx.close().catch(() => {});
  fs.rmSync(profile, { recursive: true, force: true }); // ~80 MB a run
}
process.exit(exitCode);

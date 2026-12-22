// HUD survey (step 3.5): ev.io's own client plays a harness custom lobby (no overlay of ours); the
// HUD's visible page elements are listed (position, text, style, image) with a screenshot, while
// playing, after shooting, and with the scoreboard (Tab) held. Output stays in work/ref (gitignored:
// it describes ev.io's page) and work/shots.
//
//   EVIO_BROWSER=".../opera.exe" node tools/hud-survey.ts      EVIO_MAP (Winter-Evasion)  EVIO_BOTS (3)
import fs from "node:fs";
import path from "node:path";
import { CAMERA_PATCH, HARMLESS_BOTS, aimAt, launchWithExtension, makeHarnessExtension, openCustomLobby, root } from "./harness.ts";

const map = process.env.EVIO_MAP || "Winter-Evasion";
const bots = Number(process.env.EVIO_BOTS ?? 3);
const refDir = path.join(root, "work/ref"), shotDir = path.join(root, "work/shots");
fs.mkdirSync(refDir, { recursive: true });
fs.mkdirSync(shotDir, { recursive: true });

// our overlay, switched off: it only tells where the bots are (for the kill), ev.io's client plays
const dist = path.join(root, "dist/viewer"), codeBase = "https://ev.io/__evio_client/";
const initScript = `if (window.top === window) {\nglobalThis.__EVIO_CLIENT__ = ${JSON.stringify({ codeBase, mode: "off" })};\n${fs.readFileSync(path.join(dist, "overlay.js"), "utf8")}\n}`;
const ext = makeHarnessExtension("harness-ext-hud", [CAMERA_PATCH], [HARMLESS_BOTS]);
const { ctx, profile } = await launchWithExtension(ext, false);
await ctx.route(codeBase + "**", (route) => {
  const name = new URL(route.request().url()).pathname.split("/").pop()!;
  if (!/^(live|render|hud)-worker\.js$/.test(name)) return route.fulfill({ status: 404 });
  return route.fulfill({ status: 200, contentType: "text/javascript", body: fs.readFileSync(path.join(dist, name), "utf8") });
});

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
  const { page, worker } = await openCustomLobby(ctx, "evio-client-hud", map, initScript);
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
  // a kill: ev.io's own client shoots the nearest bot until the kill line shows (the kill feed and
  // the score event under the crosshair), pictures as it shows and a moment later
  const killed = () => page.evaluate(() => (document.getElementById("killMessagesDiv")?.children.length ?? 0) > 0);
  for (let t = Date.now(), firing = false; Date.now() - t < 20000 && !(await killed());) {
    const list = (await page.evaluate(() => (globalThis as any).__evioClient?.players?.())) as any[] | undefined;
    const me = list?.find((p) => p.local), bots = (list ?? []).filter((p) => !p.local && p.health > 0 && Number.isFinite(p.x));
    if (!me || !bots.length) { await page.waitForTimeout(200); continue; }
    const b = bots.sort((a, c) => Math.hypot(a.x - me.x, a.z - me.z) - Math.hypot(c.x - me.x, c.z - me.z))[0];
    await aimAt(page, b.x, b.y + 1.2, b.z, 600);
    if (!firing) { await page.mouse.down(); firing = true; }
    await page.waitForTimeout(60);
  }
  await page.mouse.up();
  console.log("kill line:", await killed());
  await page.waitForTimeout(250); await take("kill");
  await page.waitForTimeout(1500); await take("kill-late");
  // a chat line
  await page.keyboard.press("Enter"); await page.waitForTimeout(300);
  await page.keyboard.type("hello from the survey"); await take("chat-typing");
  await page.keyboard.press("Enter"); await page.waitForTimeout(600); await take("chat");
  // the scoreboard while Tab is held
  await page.keyboard.down("Tab"); await page.waitForTimeout(600); await take("scoreboard"); await page.keyboard.up("Tab");
  // reloading
  await page.keyboard.press("KeyR"); await page.waitForTimeout(300); await take("reload");
  // the style rules behind it (and the fonts), for the HUD worker's look
  snaps.css = await page.evaluate(() => {
    const want = /killMessages|sys_message|msg_|killMessageGun|my_kill|killed_by|you_v_them|chat|scoreEvent|statsTable|stats_|#score|allyTeamKill|enemyTeamKill|common|rare|epic|legendary|ab_|abilit|icons_container|health|mana|armor|weapon|ammo|hotkey|roundCountdown|time_icon|reloadingBar|crosshair|hit_?marker|kill|lower_left|missionInfo|@font-face|offsettozero|tier_/i;
    const out: string[] = [];
    const walk = (rules: CSSRuleList) => { for (const r of Array.from(rules)) { if ((r as CSSMediaRule).cssRules && !(r as CSSStyleRule).selectorText) walk((r as CSSMediaRule).cssRules); else if (want.test(r.cssText.slice(0, 200))) out.push(r.cssText); } };
    for (const sh of Array.from(document.styleSheets)) { try { walk(sh.cssRules); } catch { out.push("/* unreadable: " + sh.href + " */"); } }
    return out;
  });
  snaps.extra = await page.evaluate(() => ({
    reload: document.getElementById("reloadingBar")?.outerHTML,
    fonts: performance.getEntriesByType("resource").map((e) => e.name).filter((n) => /\.(woff2?|ttf|otf)(\?|$)|fonts\.googleapis/i.test(n)),
    faces: Array.from(document.fonts).map((f) => f.family + " " + f.weight + " " + f.style + " " + f.status),
    // what layers the chat box, chat input and scoreboard: their ancestors' stacking
    stacking: Object.fromEntries(["chat-window", "chat_input", "statsTableDivCont", "killMessagesDiv"].map((id) => {
      const chain: string[] = [];
      for (let e: HTMLElement | null = document.getElementById(id); e && e !== document.documentElement; e = e.parentElement) {
        const st = getComputedStyle(e);
        chain.push(`${e.tagName.toLowerCase()}#${e.id}.${typeof e.className === "string" ? e.className.split(" ")[0] : ""} pos=${st.position} z=${st.zIndex} op=${st.opacity} tf=${st.transform !== "none" ? "y" : "n"}`);
      }
      return [id, chain];
    })),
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

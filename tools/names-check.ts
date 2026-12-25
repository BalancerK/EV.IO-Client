// Names, pictures and links that other players and hosts choose must stay text on ev.io's page: ev.io writes them into it as HTML.
// A private custom lobby with a player and a bot whose names are HTML; each piece, if it ran, would only set a mark on the page.
//   EVIO_BROWSER=<chromium> EVIO_HEADLESS=1 node tools/names-check.ts      EVIO_WEBGPU=1: with the WebGPU accelerator on
import { launchWithExtension, makeHarnessExtension, openCustomLobby, PLAY } from "./harness.ts";

const gpu = process.env.EVIO_WEBGPU === "1";
const ext = makeHarnessExtension("ext-names" + (gpu ? "-webgpu" : "") + (process.env.EVIO_RUN ?? ""), [], [{ file: "sim/bundle.js", from: '      "Ash",', to: '      "<img src=x onerror=markBot=1>",' }]);
const { ctx } = await launchWithExtension(ext, process.env.EVIO_HEADLESS === "1");
let failed = 0;
ctx.on("page", (p) => p.on("console", (m) => { if (/read safely|threw|TypeError/.test(m.text())) console.log("[page]", m.text().slice(0, 300)); }));
const check = (name: string, ok: unknown, more: unknown = "") => { if (!ok) failed++; console.log(ok ? "ok  " : "FAIL", name, more); };
try {
  const me = process.env.EVIO_PLAIN ? {} : { name: "<img src=x onerror=markMe=1>", uid: 5, thumbUrl: 'https://ev.io/x.png"onerror="markPic=1', clanImgUrl: 'https://ev.io/y.png"onerror="markClan=1', clanLink: "javascript:markLink=1" };
  const init = `if (location.hostname === "ev.io") { Object.defineProperty(window, "__EVIO_EXT_PROFILE__", { get: () => (${JSON.stringify(me)}), set() {} }); ${gpu ? 'try { localStorage.setItem("evioWebGPU", "1"); } catch {}' : ""} }`;
  const { page } = await openCustomLobby(ctx, "evio-client-names", "Winter-Evasion", init, { botCount: 2 });
  await page.getByText(PLAY, { exact: true }).waitFor({ timeout: 40000 }); await page.bringToFront(); await page.locator("#canvas").click({ position: { x: 640, y: 400 } });
  // (ev.io lists the player once they play)
  await page.waitForFunction(() => document.querySelector("#statsTable tr._current"), null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `work/shots/names${process.env.EVIO_RUN ?? ""}${gpu ? "-webgpu" : ""}.png` });
  const r = await page.evaluate(() => {
    const w = globalThis as any, rows = [...document.querySelectorAll("#statsTable tr")];
    return { marks: ["markBot", "markMe", "markPic", "markClan", "markLink"].filter((k) => w[k] !== undefined), rows: rows.map((x) => (x.textContent ?? "").trim().slice(0, 60)),
      links: rows.flatMap((x) => [...x.querySelectorAll("a")].map((a) => a.getAttribute("href"))), client: !!w.__evioClient?.stats?.live };
  });
  check("the lobby plays, both are on the scoreboard", r.rows.length >= 4, JSON.stringify(r.rows));
  if (gpu) check("the accelerator plays", r.client);
  check("nothing in a name or a picture ran", r.marks.length === 0, r.marks.join(", "));
  check("no javascript: link", !r.links.some((h) => /^\s*javascript:/i.test(h ?? "")), JSON.stringify(r.links));
} catch (e) { check("ran to the end", false, String((e as Error).message).slice(0, 400)); }
await ctx.close();
process.exit(failed ? 1 : 0);

// The HUD worker (M3 step 3.5): ev.io's in-play HUD drawn on a canvas of its own over our drawing,
// on its own thread. ev.io's HUD is page elements restyled every tick; here the net worker sends the
// HUD's state only when it changes (packages/hud/src/state.ts) and this worker draws then. The HUD is several small canvases (PARTS), each painted only
// when what it shows changes: one canvas over the whole screen was painted whole for every bullet and
// every step of the health bar, and mixed over the picture in full every frame. Sizes, places and colours are ev.io's stylesheet's at its
// default UI scale (the weapons panel at 0.9), measured on ev.io's page (tools/hud-survey.ts):
//   bottom left: the ability cards (grey icon, the coloured one over it as far as charged, the count
//   and the hotkey), the health bar (armor over it) and the stamina bar;
//   bottom right: a card per weapon (icon, hotkey, rounds; the held one larger with a white edge),
//   the held weapon's rounds large beside them with the bullets icon;
//   top: the round's time left.
// (The damage numbers and the reload ring are the render worker's: screen-marks.ts; the ring's times go
// there from here.)
// Icons are ev.io's own, from its server: the page decodes the SVGs (a worker cannot), the weapon
// icons are fetched here. The font is the page's (Rajdhani 500, from Google Fonts as ev.io loads it).

import { ABILITIES, keyLabel, weaponAction, type HudPart, type HudState } from "./state.ts";
import type { ReloadMessage } from "../../render/src/screen-marks.ts";
import { flashAlpha } from "../../world/src/projectiles.ts";

export type HudIn =
  /** port: from the net worker; render: from the render worker (the spectator caption) */
  | { type: "init"; canvases: Record<HudPart, OffscreenCanvas>; w: number; h: number; dpr: number; port: MessagePort; render: MessagePort }
  | { type: "size"; w: number; h: number; dpr: number }
  | { type: "show"; on: boolean }
  /** ev.io's cinematic mode: its #game_hud_inner hidden, so all of ours but the flash */
  | { type: "cinematic"; on: boolean }
  /** survival: ev.io's own best-time line, as its page shows it (null: none, a guest or another mode) */
  | { type: "bestTime"; text: string | null; isNew: boolean }
  | { type: "keys"; map: Record<string, number> }
  /** the abilities' icons (by icon name: grey and coloured) and the bullets icon, decoded by the page */
  | { type: "images"; abilities: Record<string, { l0: ImageBitmap; l1: ImageBitmap }>; bullets: ImageBitmap | null };
/** To the page: where each part's canvas goes (CSS px: left, top, width, height); null: nothing on it. */
export interface HudOut { type: "place"; parts: Partial<Record<HudPart, [number, number, number, number] | null>> }
/** From the net worker, on the port. */
export type HudPortIn = { type: "state"; s: HudState | null } | { type: "weapons"; list: { id: number; icon: string; thumb?: string }[] };

const FONT = `Rajdhani, "Arial Narrow", sans-serif`;
const FONT_CSS = "https://fonts.googleapis.com/css2?family=Rajdhani:wght@500&display=swap";
const HOTKEY = "rgb(242, 205, 135)";
/** ev.io's health and stamina bars: 340 px wide; gradients bottom to top (CSS 0deg) */
const BAR_W = 340;
const HEALTH_STOPS: [number, string][] = [[0, "rgb(94, 255, 34)"], [0.75, "rgb(62, 168, 21)"], [1, "rgb(47, 130, 15)"]];
const MANA_STOPS: [number, string][] = [[0, "rgb(234, 37, 200)"], [0.75, "rgb(182, 15, 154)"], [1, "rgb(146, 3, 121)"]];
/** the weapons panel at ev.io's UI scale (0.9): a card 180 × 75.6, 9 px from the right, 10 from the bottom */
const UI = 0.9, CARD_W = 200 * UI, CARD_H = 84 * UI;

/** the context of the part being painted */
let g: OffscreenCanvasRenderingContext2D | null = null;
let w = 0, h = 0, dpr = 1, shown = false, cinematic = false, frameAsked = false;
/** counts what changes the look of every part: the font, the pictures, the keys, the size */
let look = 0;
let state: HudState | null = null, stateAt = 0;
let bestTime: { text: string; isNew: boolean } | null = null;
/** ev.io's spec_target_div while spectating (step 3.7b) */
let caption: { name: string; freeKey: boolean; health: number | null } | null = null;
let keys: Record<string, number> = {};
let abilityImgs: Record<string, { l0: ImageBitmap | OffscreenCanvas; l1: ImageBitmap }> = {};
let bulletsImg: ImageBitmap | null = null;
const weaponImgs = new Map<number, ImageBitmap | null>();
/** by weapon; by minus the weapon: its picture for the modes with weapon tiers */
let weaponIconUrls = new Map<number, string>();

const ask = () => {
  if (frameAsked || !parts.length) return;
  frameAsked = true;
  const run = () => { frameAsked = false; draw(); };
  if (typeof (self as any).requestAnimationFrame === "function") (self as any).requestAnimationFrame(run); else setTimeout(run, 16);
};
const changed = () => ask();
const newLook = () => { look++; ask(); };

async function loadFont() {
  try {
    const css = await (await fetch(FONT_CSS)).text();
    // the last block is the latin one
    const urls = [...css.matchAll(/url\((https:[^)]+)\)/g)].map((m) => m[1]);
    if (!urls.length) return;
    const face = new FontFace("Rajdhani", `url(${urls[urls.length - 1]})`, { weight: "500" });
    (self as any).fonts.add(face);
    await face.load();
    newLook();
  } catch { /* the fallback font */ }
}

async function loadWeaponIcon(id: number) {
  if (weaponImgs.has(id)) return;
  weaponImgs.set(id, null);
  const url = weaponIconUrls.get(id);
  if (!url) return;
  try { weaponImgs.set(id, await createImageBitmap(await (await fetch(url)).blob())); newLook(); } catch { /* no icon */ }
}

/** ev.io's ability card base: the grey icon (CSS filter: grayscale(100%)), baked once. */
function grey(img: ImageBitmap): OffscreenCanvas | ImageBitmap {
  const c = new OffscreenCanvas(img.width, img.height), x = c.getContext("2d");
  if (!x) return img;
  x.filter = "grayscale(100%)";
  x.drawImage(img, 0, 0);
  return c;
}

/** Text with ev.io's HUD shadow (0 0 2px black). */
function text(s: string, x: number, y: number, size: number, color: string, align: CanvasTextAlign = "left", spacing = 0, shadow = true) {
  const c = g!;
  c.font = `500 ${size}px ${FONT}`;
  c.textAlign = align; c.textBaseline = "alphabetic"; c.fillStyle = color;
  (c as any).letterSpacing = `${spacing}px`;
  c.shadowColor = shadow ? "#000" : "transparent"; c.shadowBlur = shadow ? 2 * dpr : 0;
  c.fillText(s, x, y);
  c.shadowColor = "transparent"; c.shadowBlur = 0; (c as any).letterSpacing = "0px";
}

function bar(x: number, y: number, bw: number, bh: number, fill: number, stops: [number, string][] | string, border: string | null) {
  const c = g!;
  c.fillStyle = "#fff"; c.fillRect(x, y, bw, bh);
  const fw = Math.min(bw, BAR_W * fill);
  if (fw <= 0) return;
  if (typeof stops === "string") c.fillStyle = stops;
  else {
    const grad = c.createLinearGradient(0, y + bh, 0, y);
    for (const [o, col] of stops) grad.addColorStop(o, col);
    c.fillStyle = grad;
  }
  c.fillRect(x, y, fw, bh);
  if (border) { c.strokeStyle = border; c.lineWidth = 1; c.strokeRect(x + 0.5, y + 0.5, Math.max(0, fw - 1), bh - 1); }
}

function drawAbilities(s: HudState) {
  const c = g!;
  // ability cards: 50 × 55, 7 px apart, from (20, h - 106)
  const cardTop = h - 106;
  s.cards.forEach((card, i) => {
    const a = ABILITIES.find((d) => d.id === card.id);
    if (!a) return;
    const x = 20 + i * 57, img = abilityImgs[a.icon];
    if (img) {
      c.drawImage(img.l0, x, cardTop, 50, 55);
      const fw = Math.round(50 * card.fill);
      if (fw > 0) c.drawImage(img.l1, 0, 0, (img.l1.width * fw) / 50, img.l1.height, x, cardTop, fw, 55);
    }
    if (card.count > 0) text(String(card.count), x + 3, cardTop + 14, 15, "#fff");
    const key = keyLabel(a.action, keys);
    if (key) text(key, x + 3, cardTop + 46, 14, a.color || "#fff", "left", 0, false);
  });
}

/** health (armor over it) and stamina */
function drawBars(s: HudState) {
  bar(20, h - 38, BAR_W, 10, s.health, HEALTH_STOPS, "rgb(80, 217, 29)");
  if (s.armor > 0) bar2(20, h - 38, 10, s.armor, "rgb(83, 83, 250)");
  bar(20, h - 23, BAR_W, 6, s.stamina, MANA_STOPS, "rgb(209, 51, 209)");

}

/** the weapons' cards, bottom up */
function drawWeapons(s: HudState) {
  const c = g!, right = w - 9, bottom = h - 10;
  const list = s.weapons;
  if (list.some((wp) => wp.tier !== undefined)) { drawTierCards(list); return; }
  list.forEach((wp, i) => {
    const top = bottom - (list.length - i) * CARD_H;
    const img = weaponImgs.get(wp.id);
    if (img === undefined) void loadWeaponIcon(wp.id);
    if (img) {
      // 80 % (held) or 60 % of the card wide, 15 px (13.5 scaled) below its top (the img's padding)
      const iw = wp.active ? 141 : 105, ih = (iw * img.height) / img.width;
      c.globalAlpha = wp.active ? 1 : 0.3;
      c.drawImage(img, right - 15 - iw, top + (wp.active ? 0 : 1) + 15 * UI, iw, ih);
      c.globalAlpha = 1;
    }
    const key = keyLabel(weaponAction(wp.id), keys);
    if (key) text(key, right - 19, top + 23, 25 * UI, HOTKEY, "right");
    if (wp.active) {
      c.fillStyle = "#fff"; c.fillRect(right - 5 * UI, top, 5 * UI, CARD_H);
    } else text(wp.ammo, right - 22, top + 57, 21 * UI, "#fff", "right");
  });
}

/** the held weapon's rounds, with the bullets icon (not with weapon tiers: there they are on its card) */
const heldAmmo = (s: HudState) => (s.weapons.some((wp) => wp.tier !== undefined) ? undefined : s.weapons.find((wp) => wp.active)?.ammo);
function drawAmmo(ammo: string) {
  const c = g!;
  text(ammo, w - 9 - 279, h - 10 - 10, 40 * UI, "#fff");
  if (bulletsImg) {
    const bh = 45, bw = (bh * bulletsImg.width) / bulletsImg.height;
    c.globalAlpha = 0.3; c.drawImage(bulletsImg, w - 305 - bw, h - 60, bw, bh); c.globalAlpha = 1;
  }
}

// ev.io's cards in modes with weapon tiers: the panel at 0.7, a card 140 × 58.8, 3.5 apart
const TIER = 0.7, TIER_W = 200 * TIER, TIER_H = 84 * TIER, TIER_COLORS = ["", "rgba(176,176,176,.3)", "rgba(87,87,240,.3)", "rgba(175,50,206,.3)", "rgba(247,213,109,.3)"];
function drawTierCards(list: HudState["weapons"]) {
  const c = g!, right = w - 10;
  list.forEach((wp, i) => {
    const top = h - 10 - (list.length - i) * (TIER_H + 5 * TIER) + 5 * TIER, img = weaponImgs.get(-wp.id);
    c.fillStyle = TIER_COLORS[wp.tier ?? 1]; c.fillRect(right - TIER_W, top, TIER_W, TIER_H);
    if (img === undefined) void loadWeaponIcon(-wp.id);
    if (img) { const iw = (wp.active ? 156 : 117) * TIER, ih = (iw * img.height) / img.width; c.drawImage(img, right - 17 * TIER - iw, top + 15 * TIER, iw, ih); }
    if (wp.active) { c.fillStyle = "#fff"; c.fillRect(right - 5 * TIER, top, 5 * TIER, TIER_H); }
    const key = keyLabel(weaponAction(wp.id), keys);
    if (key) text(key, right - 22 * TIER, top + 24 * TIER, 25 * TIER, HOTKEY, "right");
    text(wp.ammo, right - 25 * TIER, top + TIER_H - 18 * TIER, 21 * TIER, "#fff", "right");
  });
}

/** ev.io's prompt for planting, defusing and reviving, and its bar (400 × 30, white, over the middle). */
function drawPrompt(p: NonNullable<HudState["prompt"]>, now: number): boolean {
  const c = g!;
  text(p.text.replace("{0}", p.key === undefined ? "" : keyLabel(p.key, keys)), w / 2, h * 0.4 + 25, 24, "rgba(162,255,167,.87)", "center");
  if (!p.bar) return false;
  const done = Math.min((p.bar.done + Math.min((now - stateAt) / p.bar.tickMs, 1)) / p.bar.total, 1), x = w / 2 - 200, y = h / 2;
  c.strokeStyle = c.fillStyle = "rgba(255,255,255,.9)"; c.lineWidth = 2;
  c.strokeRect(x + 1, y + 1, 398, 28);
  c.fillRect(x + 4, y + 4, 392 * done, 22);
  return true;
}

/** armor: a plain bar over health (no white back, ev.io's #armorDiv) */
function bar2(x: number, y: number, bh: number, fill: number, color: string) {
  const fw = Math.min(BAR_W, BAR_W * fill);
  if (fw <= 0) return;
  g!.fillStyle = color; g!.fillRect(x, y, fw, bh);
}

/** ev.io's spectator caption: "Following player <name>" (the name yellow) or "Free camera mode", and "[P] for free camera mode". */
// ev.io's #spec_target_div: centred at the bottom on a dark box; the free camera hint above it
function drawCaption(c: { name: string; freeKey: boolean; health: number | null }) {
  const ctx = g!, y = h - 35;
  ctx.font = `500 20px ${FONT}`;
  const label = c.name ? "Following player " + c.name : "Free camera mode", bw = ctx.measureText(label).width + 20;
  ctx.fillStyle = "rgba(0, 0, 0, 0.6)"; ctx.fillRect(w / 2 - bw / 2, y - 14, bw, 28);
  if (c.name) {
    const a = "Following player ";
    ctx.font = `500 20px ${FONT}`;
    const wa = ctx.measureText(a).width, wb = ctx.measureText(c.name).width, x0 = w / 2 - (wa + wb) / 2;
    text(a, x0, y + 7, 20, "#fff");
    text(c.name, x0 + wa, y + 7, 20, "yellow");
  } else text("Free camera mode", w / 2, y + 7, 20, "#fff", "center");
  if (c.freeKey) text(`[${keyLabel(39, keys)}] for free camera mode`, w / 2, y - 29, 13, "#fff", "center");
}

/** the clock's smaller lines (survival's next wave, bots alive; the round counter) */
function drawTimerLines(lines: string[], top: number) {
  lines.forEach((l, i) => text(l, w / 2, top + 27 * i, 15, "#fff", "center", 2));
}

/** ev.io's team scores: 200 × 31 px each side of the clock, fading outwards, ours green and theirs red. */
function drawTeams(t: NonNullable<HudState["teams"]>) {
  const c = g!;
  c.font = `500 24px ${FONT}`; (c as any).letterSpacing = "3px";
  const clock = state!.timer ? c.measureText(state!.timer).width + (state!.timerIcon ? 25 : 0) : 0;
  (c as any).letterSpacing = "0px";
  const half = Math.max(80, clock + 20) / 2 + 5;
  for (const side of [1, 2] as const) {
    const x = side === 1 ? w / 2 - half - 200 : w / 2 + half, rgb = side === t.ours ? "103, 199, 9" : "190, 29, 34";
    const grad = c.createLinearGradient(x, 0, x + 200, 0);
    grad.addColorStop(side === 1 ? 0 : 1, `rgba(${rgb}, 0)`); grad.addColorStop(side === 1 ? 1 : 0, `rgba(${rgb}, 0.5)`);
    c.fillStyle = grad;
    c.beginPath(); c.roundRect(x, 10, 200, 31, side === 1 ? [0, 9, 9, 0] : [9, 0, 0, 9]); c.fill();
    text(side === 1 ? t.left : t.right, side === 1 ? x + 190 : x + 10, 32, 22, "#fff", side === 1 ? "right" : "left", 0, false);
  }
}

function drawTimer(t: string, withIcon: boolean) {
  const c = g!;
  c.font = `500 24px ${FONT}`; (c as any).letterSpacing = "3px";
  const icon = withIcon;
  const tw = c.measureText(t).width, iconW = icon ? 25 : 0, total = iconW + tw;
  (c as any).letterSpacing = "0px";
  const x0 = w / 2 - total / 2, cy = 25;
  // the clock (ev.io: glyphicon-time, 22 px)
  if (icon) {
    c.shadowColor = "#000"; c.shadowBlur = 2 * dpr;
    c.strokeStyle = "#fff"; c.lineWidth = 2.2;
    c.beginPath(); c.arc(x0 + 10, cy, 9.5, 0, Math.PI * 2); c.stroke();
    c.beginPath(); c.moveTo(x0 + 10, cy - 6); c.lineTo(x0 + 10, cy); c.lineTo(x0 + 14, cy + 2.5); c.stroke();
    c.shadowColor = "transparent"; c.shadowBlur = 0;
  }
  text(t, x0 + iconW, 33, 24, "#fff", "left", 3);
}

type Box = [number, number, number, number];
interface Part {
  name: HudPart;
  /** where it is (CSS px), or null: nothing to show */
  box(s: HudState): Box | null;
  /** what it shows: painted again when this changes; null: every frame (it moves) */
  key(s: HudState): string | null;
  draw(s: HudState, now: number): void;
  /** a canvas of this many pixels whatever its place's size (one flat colour) */
  flat?: number;
}
const px = (v: number) => Math.round(BAR_W * dpr * Math.min(v, 1));
/** something of ev.io's own panels shows: we play, not watch */
const panelsOn = (s: HudState) => !cinematic && !caption && s.panels;
const topLines = (s: HudState) => (s.goal ? 92 : 55);
const underLines = (s: HudState) => topLines(s) + 27 * s.timerLines.length;
const PARTS: Part[] = [
  { name: "abilities", box: (s) => (panelsOn(s) && s.cards.length ? [16, h - 110, 57 * s.cards.length + 8, 64] : null), key: (s) => JSON.stringify(s.cards), draw: drawAbilities },
  { name: "bars", box: (s) => (panelsOn(s) || (!cinematic && caption && caption.health !== null) ? [18, h - 40, BAR_W + 4, 26] : null),
    key: (s) => (caption ? `${px(caption.health ?? 0)}` : `${px(s.health)} ${px(s.armor)} ${px(s.stamina)}`),
    // spectating: ev.io shows the followed player's health bar, not our own panels
    draw: (s) => { if (caption) bar(20, h - 38, BAR_W, 10, caption.health ?? 0, HEALTH_STOPS, "rgb(80, 217, 29)"); else drawBars(s); } },
  { name: "weapons", box: (s) => (panelsOn(s) && s.weapons.length ? [w - 200, h - 16 - s.weapons.length * CARD_H, 200, 16 + s.weapons.length * CARD_H] : null),
    key: (s) => JSON.stringify(s.weapons.map((wp) => (wp.active && wp.tier === undefined ? { ...wp, ammo: "" } : wp))), draw: drawWeapons },
  { name: "ammo", box: (s) => (panelsOn(s) && heldAmmo(s) !== undefined ? [w - 380, h - 66, 270, 66] : null), key: (s) => heldAmmo(s) ?? "", draw: (s) => drawAmmo(heldAmmo(s) ?? "") },
  { name: "top", box: (s) => {
      if (cinematic || !(s.timer || s.teams || s.goal || s.timerLines.length || bestTime || s.alive?.top)) return null;
      const tall = s.goal || s.timerLines.length || bestTime || s.alive?.top ? underLines(s) + (s.alive?.top ? 60 : 12) : 48;
      return [w / 2 - 450, 0, 900, tall];
    }, key: (s) => JSON.stringify([s.timer, s.timerIcon, s.teams, s.goal, s.timerLines, bestTime, s.alive?.top ? s.alive : 0]), draw: drawTop },
  // ev.io's #left_alive: 25 px from the right, 166 down
  { name: "alive", box: (s) => (!cinematic && s.alive && !s.alive.top ? [w - 425, 160, 410, 52] : null), key: (s) => JSON.stringify(s.alive), draw: (s) => drawAlive(s.alive!, w - 25, 180, 14, "right") },
  { name: "caption", box: () => (!cinematic && caption ? [w / 2 - 350, h - 84, 700, 76] : null), key: () => JSON.stringify(caption), draw: () => drawCaption(caption!) },
  { name: "prompt", box: (s) => (!cinematic && s.prompt && !caption ? [w / 2 - 450, h * 0.4 - 10, 900, h * 0.1 + 50] : null), key: (s) => (s.prompt!.bar ? null : JSON.stringify(s.prompt)), draw: (s, now) => { drawPrompt(s.prompt!, now); } },
  { name: "flash", box: (s) => (s.flash ? [0, 0, w, h] : null), key: () => null, draw: (s, now) => { drawFlash(s.flash!, now); }, flat: 4 },
];
interface Painted { part: Part; cv: OffscreenCanvas; g: OffscreenCanvasRenderingContext2D; key: string | null; box: string }
let parts: Painted[] = [];
/** the reload ring's times, for the render worker, when they change */
let toRender: MessagePort | null = null, reloadSent = "";
function sendReload(s: HudState | null) {
  const r = !cinematic && s?.reload ? s.reload : null, key = r ? `${stateAt} ${r.left} ${r.total}` : "";
  if (key === reloadSent) return;
  reloadSent = key;
  const end = performance.timeOrigin + stateAt + (r?.left ?? 0) * (r?.tickMs ?? 0);
  toRender?.postMessage({ type: "reload", ring: r && r.total > 0 ? { start: end - r.total * r.tickMs, end } : null } satisfies ReloadMessage);
}

function draw() {
  const now = performance.now(), s = shown ? state : null, moved: HudOut["parts"] = {};
  let moving = false, any = false;
  for (const p of parts) {
    let box = s && p.part.box(s);
    // a flash that has faded (the next state takes it away)
    if (box && s && p.part.name === "flash" && flashNow(s.flash!, now) <= 0) box = null;
    if (!box || !s) { if (p.box) { p.box = ""; p.key = null; moved[p.part.name] = null; any = true; } continue; }
    // on whole pixels of the screen, so its text stays sharp
    const x = Math.floor(box[0] * dpr), y = Math.floor(box[1] * dpr), pw = Math.ceil((box[0] + box[2]) * dpr) - x, ph = Math.ceil((box[1] + box[3]) * dpr) - y;
    const at = `${x} ${y} ${pw} ${ph} ${dpr}`, own = p.part.key(s), key = own === null ? null : `${look} ${own}`;
    if (own === null) moving = true;
    if (at !== p.box) { p.box = at; p.key = null; moved[p.part.name] = [x / dpr, y / dpr, pw / dpr, ph / dpr]; any = true; }
    else if (key !== null && key === p.key) continue;
    p.key = key;
    const flat = p.part.flat, cw = flat ?? pw, ch = flat ?? ph;
    if (p.cv.width !== cw || p.cv.height !== ch) { p.cv.width = cw; p.cv.height = ch; }
    g = p.g;
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, cw, ch);
    if (!flat) g.setTransform(dpr, 0, 0, dpr, -x, -y);
    p.part.draw(s, now);
  }
  sendReload(s);
  if (any) (self as unknown as Worker).postMessage({ type: "place", parts: moved } satisfies HudOut);
  if (moving) ask();
}

/** the clock, the teams beside it, and the lines under them */
function drawTop(state: HudState) {
  if (state.timer) drawTimer(state.timer, state.timerIcon);
  if (state.teams) drawTeams(state.teams);
  if (state.goal) text(state.goal.text, w / 2, state.goal.big ? 72 : 66, state.goal.big ? 26 : 18, state.goal.big ? "#60e2ff" : "#fff", "center");
  drawTimerLines(state.timerLines, topLines(state));
  if (bestTime) text(bestTime.text, w / 2, underLines(state) - 1, 12, bestTime.isNew ? "rgb(255, 237, 137)" : "rgb(158, 158, 158)", "center", 2);
  // (out of the match: ev.io's .top_position: 40 down, centred, 22 px)
  if (state.alive?.top) drawAlive(state.alive, w / 2, Math.max(62, underLines(state)), 22, "center");
}
function drawAlive(a: NonNullable<HudState["alive"]>, x: number, y: number, size: number, align: CanvasTextAlign) {
  text(a.text, x, y, size, "#fff", align);
  if (a.placed) text(a.placed, x, y + size * 1.4, size, "#fbdf50", align);
}

/** ev.io's flash: the page's white layer at getFlashAlpha, fading as the ticks pass. */
const flashNow = (f: NonNullable<HudState["flash"]>, now: number) => flashAlpha(f.timeScale, f.strength, f.since + (now - stateAt) / f.tickMs, 0);
function drawFlash(f: NonNullable<HudState["flash"]>, now: number) {
  const c = g!;
  c.globalAlpha = Math.max(0, Math.min(1, flashNow(f, now))); c.fillStyle = "#fff"; c.fillRect(0, 0, 4, 4); c.globalAlpha = 1;
}

function onPort(m: HudPortIn) {
  if (m.type === "weapons") { weaponIconUrls = new Map(m.list.flatMap((x): [number, string][] => [[x.id, x.icon], [-x.id, x.thumb ?? x.icon]])); weaponImgs.clear(); newLook(); }
  else if (m.type === "state") { state = m.s; stateAt = performance.now(); changed(); }
}

self.onmessage = (ev: MessageEvent<HudIn>) => {
  const m = ev.data;
  if (m.type === "init") {
    w = m.w; h = m.h; dpr = m.dpr;
    parts = PARTS.flatMap((part) => { const cv = m.canvases[part.name], g = cv?.getContext("2d"); return g ? [{ part, cv, g, key: null, box: "" }] : []; });
    m.port.onmessage = (e) => onPort(e.data);
    toRender = m.render;
    m.render.onmessage = (e) => {
      if (e.data?.type === "spectating") { caption = e.data.caption; changed(); }
    };
    changed(); void loadFont();
  } else if (m.type === "size") { w = m.w; h = m.h; dpr = m.dpr; newLook(); }
  else if (m.type === "show") { shown = m.on; changed(); }
  else if (m.type === "cinematic") { cinematic = m.on; changed(); }
  else if (m.type === "bestTime") { bestTime = m.text ? { text: m.text, isNew: m.isNew } : null; changed(); }
  else if (m.type === "keys") { keys = m.map; newLook(); }
  else if (m.type === "images") {
    abilityImgs = {};
    for (const [k, v] of Object.entries(m.abilities)) abilityImgs[k] = { l0: grey(v.l0), l1: v.l1 };
    bulletsImg = m.bullets; newLook();
  }
};

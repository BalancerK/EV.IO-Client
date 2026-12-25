// In-page client (ev.io's page, main world). Runs before ev.io's code: installs the socket tap at
// once, then starts the net and render workers and shows our drawing of the live game beside ev.io's.
//   F9: picture-in-picture -> full (over ev.io's canvas, input still goes to ev.io) -> hidden
//   F8: takeover (M3): our client plays (full screen, first person, our input and prediction) while
//       ev.io's game sleeps; F8 or F9 again, or any error, gives the game back to ev.io
//
// Configuration (set before this script): globalThis.__EVIO_CLIENT__ = {
//   workers:      { "live-worker.js": source, "render-worker.js": source, "hud-worker.js": source }: the workers' code itself
//                 (preferred: the page then loads nothing from anywhere else)
//   codeBase:     otherwise, where those files are served (dev server; the browser may ask for
//                 permission to reach the local network)
//   mirrorCamera: draw from ev.io's camera (needs a harness that exposes it as __evioCam)
//   debugBodies:  keep every decoded state body in __evioClientBodies (decoder checks)
//   mode:         "pip" | "full" | "off"
//   physicsBase:  where the movement code is (the UI Enhancer's sim/: physics_extracted.js and the
//                 three.js build it imports); without it there is no takeover
//   takeover:     take over as soon as it can (harness)
//   player:       in the UI Enhancer (apps/extension): we play whenever ev.io's menu is closed, F3 shows our
//                 numbers, F8 is only a way back to ev.io; F7, F9 and the developer calls are off
//   ready:        promise of { codeBase, physicsBase }, waited for before anything starts
//   failed:       told why the client could not start }
import { InputFeed } from "../../packages/client/src/input-feed.ts";
import { installSocketTap, type TapEvent } from "../../packages/client/src/socket-tap.ts";
import { pageSockets } from "../../packages/client/src/page-socket.ts";
import type { SocketAsk } from "../../packages/client/src/worker-socket.ts";
import { InputReader, readInputConfig, readViewSettings } from "../../packages/client/src/input.ts";
import { CrosshairView } from "../../packages/client/src/crosshair.ts";
import { installFrameThrottle } from "../../packages/client/src/frame-throttle.ts";
import { GameAudio, silenceEvioDoubles, soundsBase } from "../../packages/client/src/audio.ts";
import { ScreenEffects } from "./screen-effects.ts";
import type { RenderIn, RenderStats } from "../../packages/render/src/worker.ts";
import type { HudIn, HudOut } from "../../packages/hud/src/worker.ts";
import { HUD_PARTS, type HudPart } from "../../packages/hud/src/state.ts";
import { ABILITIES } from "../../packages/hud/src/state.ts";
import { addToResults, type Tally } from "../../packages/client/src/match-stats.ts";
import { pickLanguage, readPhrases } from "../../packages/client/src/phrases.ts";
import { HUD_TEXTS } from "../../packages/hud/src/texts.ts";
import { buildProblem, evioBuild } from "../../packages/client/src/guards.ts";

type Mode = "pip" | "full" | "off";
const g = globalThis as any;
const config = { codeBase: "http://127.0.0.1:5178/", mirrorCamera: false, debugBodies: false, mode: "pip" as Mode, physicsBase: "", takeover: false, player: false, harness: false, diagnose: false, catchUp: true, ...(g.__EVIO_CLIENT__ ?? {}) };

let net: Worker | null = null;
// the UI Enhancer's asset cache setting (its Lobbies panel toggle)
const rawCacheOn = () => { try { return localStorage.getItem("evioAssetCache") !== "0"; } catch { return true; } };
const early: TapEvent[] = [];
const forward = (e: TapEvent) => net!.postMessage({ type: "tap", event: e }, e.kind === "binary" || e.kind === "sent" ? [e.data] : []);
let dead = false; // could not start: nothing is kept for workers that will never come
const gate = installSocketTap((e) => { if (dead) return; if (e.kind === "open" || e.kind === "close") queueMicrotask(() => onSocket()); return net ? forward(e) : early.push(e); },
  // a network server's connection runs in our game worker, where a busy page does not delay it (only beside the
  // helper: ev.io's whole client may get the game back, and needs its own)
  () => helper() && !dead && config.workerSocket !== false ? remote : null, () => queueMicrotask(() => onSocket()));
const askSocket = (m: SocketAsk) => net!.postMessage({ type: "socket", ask: m }, m.op === "send" && typeof m.data !== "string" ? [m.data] : []);
const earlySockets: SocketAsk[] = [];
const remote = pageSockets((m) => { if (net) askSocket(m); else earlySockets.push(m); }, WebSocket);
let onSocket = () => {};
const frames = installFrameThrottle();
/**
 * ev.io's own client is only a helper here (the UI Enhancer's "helper" patches, applied once WebGPU is known to
 * work): login, menus, matchmaking, the socket and its HUD elements. It draws nothing and has no map, so our picture
 * is there from the start, behind its menu too, and the way back to it is a refresh (leave).
 */
const helper = () => !!g.__EVIO_LITE__;
const raf = frames.native;

const bodies: unknown[] = (g.__evioClientBodies = []);
let onWant: (() => void) | null = null, onDrawn: ((fps: number) => void) | null = null;
let renderStats: RenderStats | null = null, liveStats: any = null;
// our sounds while we play (step 3.6), at ev.io's master volume (its default 0.5 if Howler is hidden)
// the desktop app's "Unlimited FPS" (UI Enhancer settings; the app lifts the browser's own limit): read once, a change needs a refresh
const unlimited = (() => { try { return /\bEV\.IOClient\//.test(navigator.userAgent) && localStorage.getItem("evioDesktopUncapped") === "1"; } catch { return false; } })();
let viewSettings = readViewSettings(null, unlimited);
const screenFx = new ScreenEffects(document);
/** we were hit, from these angles: the render worker draws the arcs */
let hitFrom: (angles: number[]) => void = () => { /* no render worker yet */ };
// ev.io's line under its minimap (its own style, mini_map_view_full); hidden on the full map
// (ev.io's own line, there when its minimap was, is hidden while we play: see raise)
let helpSpan: HTMLSpanElement | null = null;
const minimapHelp = (shown: boolean, full: boolean) => {
  if (shown && !helpSpan) { helpSpan = document.createElement("span"); helpSpan.innerText = "Press [X] to view full map"; helpSpan.classList.add("mini_map_view_full", "evio-client-help"); document.body.appendChild(helpSpan); }
  if (!shown && helpSpan) { helpSpan.remove(); helpSpan = null; }
  if (helpSpan) helpSpan.style.visibility = full ? "hidden" : "visible";
};
// ev.io's frame rate line (its setting showFPS), with ours: its own, which counts its few frames asleep, is
// hidden while we play (see raise). Its ping line is raised as it is: ev.io keeps asking the server
let fpsLine: HTMLDivElement | null = null;
const showFps = (on: boolean) => {
  if (!on) { fpsLine?.remove(); fpsLine = null; return; }
  const evio = document.getElementById("fps_div");
  if (fpsLine || !evio) return;
  const s = getComputedStyle(evio);
  fpsLine = document.createElement("div");
  fpsLine.id = "evio-client-fps";
  Object.assign(fpsLine.style, { position: "absolute", left: s.left, top: s.top, font: s.font, color: s.color, textTransform: s.textTransform, textShadow: s.textShadow, letterSpacing: s.letterSpacing, zIndex: "2147483647", pointerEvents: "none" });
  document.body.appendChild(fpsLine);
};
const audio = new GameAudio(() => soundsBase(document, location.href), () => { const v = g.Howler?.volume?.(); return typeof v === "number" ? (g.Howler._muted ? 0 : v) : 0.5; });

async function workerFrom(name: string): Promise<Worker> {
  const code: string = config.workers?.[name] ?? (await (await fetch(config.codeBase + name)).text());
  return new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), { type: "module", name });
}

async function start() {
  if (config.ready) Object.assign(config, await config.ready);
  // a worker that throws where nothing catches it: told to workerFailed once the page side is set up
  let workerFailed: ((name: string, message: string) => void) | null = null;
  const failures: [string, string][] = [], heard = new Set<string>();
  const watchWorker = (name: string) => (w: Worker) => { w.addEventListener("error", (e) => { const m = e.message || "did not start"; if (workerFailed) workerFailed(name, m); else failures.push([name, m]); }); return w; };
  const [netWorker, render, hud] = await Promise.all([workerFrom("live-worker.js").then(watchWorker("game")), workerFrom("render-worker.js").then(watchWorker("drawing")), workerFrom("hud-worker.js").then(watchWorker("HUD")).catch(() => null)]); // no HUD: the client still runs
  net = netWorker;
  const channel = new MessageChannel();
  net.postMessage({ type: "start", port: channel.port2 }, [channel.port2]);
  if (config.debugBodies) net.postMessage({ type: "debug", bodies: true });
  for (const e of early.splice(0)) forward(e);
  for (const m of earlySockets.splice(0)) askSocket(m);
  let playersReply: ((list: unknown[]) => void) | null = null;
  // ev.io's speed lines (its page's #speedLinesDiv: a 4-wide sheet of 22 frames) while we play: shown when
  // our predicted player is faster than its sprint speed (a slide) or glides, as ev.io's
  // PersonalEffectsRenderer does it (ev.io sleeps meanwhile); its frame moves at 0.75 a tick
  let speedLines = 0, speedLinesShown = false;
  const drawSpeedLines = () => {
    const d = document.getElementById("speedLinesDiv");
    if (!d) return;
    const t = gate.on ? speedLines : 0;
    if (t > 0) {
      if (!speedLinesShown) { d.style.display = ""; speedLinesShown = true; }
      d.style.opacity = String(Math.min(t, 0.3));
      const n = Math.floor((0.75 * performance.now()) / 50) % 22;
      d.style.backgroundPosition = -100 * (n % 4) + "% " + -100 * Math.floor(n / 4) + "%";
    } else if (speedLinesShown) { speedLinesShown = false; d.style.display = "none"; }
  };
  let evioBehind = 0;
  let phrases: Record<string, string> = {}, onTally: ((t: Tally) => void) | null = null, ammoLine: Animation | null = null, ammoFree = 0;
  function outOfAmmo(): boolean {
    const d = document.getElementById("error_message");
    if (!d || ammoLine?.playState === "running") return false;
    d.textContent = phrases["Out of ammo"] ?? "Out of ammo"; d.style.display = "block";
    // ev.io's fadeOut(500).delay(2e3): the pause holds back the next one's fade
    const now = performance.now(), wait = Math.max(0, ammoFree - now);
    ammoFree = now + wait + 2500;
    ammoLine = d.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 500, delay: wait });
    ammoLine.onfinish = ammoLine.oncancel = () => { d.style.display = "none"; };
    return true;
  }
  // (posted after the frame's packets, on the same way: the worker has seen them all)
  frames.onBeat = () => net!.postMessage({ type: "beat" });
  let probeReply: ((v: unknown) => void) | null = null, traceReply: ((v: unknown) => void) | null = null;
  net.onmessage = (ev) => {
    heard.add("game");
    if (ev.data.type === "socket") remote.hear(ev.data.tell);
    else if (ev.data.type === "body") bodies.push(ev.data.body);
    else if (ev.data.type === "players") { playersReply?.(ev.data.list); playersReply = null; }
      else if (ev.data.type === "live") liveStats = ev.data;
    else if (ev.data.type === "sounds") {
      // ev.io's "Out of ammo": its line and the empty click once, while the line fades
      if (gate.on) audio.play(ev.data.list.filter((s: { name: string }) => s.name !== "emptyClip" || outOfAmmo()));
    }
    else if (ev.data.type === "tally") onTally?.(ev.data.tally);
    else if (ev.data.type === "behind") {
      evioBehind = ev.data.ticks;
      // asleep, ev.io keeps up with the server (1-3 ticks behind is its usual), so the give-back does not replay
      if (gate.on && evioBehind > 3 && config.catchUp !== false) frames.skip((evioBehind - 2) * ev.data.tickMs);
    }
    else if (ev.data.type === "nextMap") nextMap(ev.data.url);
    else if (ev.data.type === "speedLines") speedLines = ev.data.t;
    else if (ev.data.type === "weapon") reader.weaponId = ev.data.id;
    else if (ev.data.type === "usable") reader.usable = new Set(ev.data.list);
    else if (ev.data.type === "screen") {
      if (ev.data.shots?.length) hitFrom(ev.data.shots);
      if (ev.data.outside !== undefined) screenFx.setOutsideZone(ev.data.outside);
      if (ev.data.zombie !== undefined) screenFx.setZombie(ev.data.zombie);
    }
    else if (ev.data.type === "out") { if (gate.on && !gate.sendOwn(ev.data.packet)) giveBack("the game socket is closed"); }
    else if (ev.data.type === "takeover") onTakeover(ev.data);
    else if (ev.data.type === "error") { g.__evioClientError = ev.data.message; if (ev.data.fatal) fail(ev.data.message); else if (gate.on) giveBack(ev.data.message); }
  };

  const canvas = document.createElement("canvas");
  canvas.id = "evio-client-canvas";
  const label = document.createElement("div");
  label.id = "evio-client-label";
  Object.assign(label.style, { position: "fixed", zIndex: "2147483647", font: "11px/1.4 ui-monospace, Consolas, monospace", color: "#fff", background: "rgba(0,0,0,.55)", padding: "2px 6px", pointerEvents: "none", whiteSpace: "pre" });
  // started at document start: the workers can be ready before the page has its document
  while (!document.documentElement) await new Promise((r) => setTimeout(r, 10));
  // the HUD (M3 step 3.5): its own canvas and worker over our drawing, shown while we play
  // the HUD: a small canvas for each part of it, placed by the HUD worker (packages/hud/src/worker.ts)
  const hudCanvas = document.createElement("div");
  hudCanvas.id = "evio-client-hud";
  Object.assign(hudCanvas.style, { position: "fixed", left: "0", top: "0", width: "100vw", height: "100vh", zIndex: "2147483646", pointerEvents: "none", display: "none" });
  // ev.io's own page HUD that changes only on events, raised over our drawing while we play (step
  // 3.5b): the chat (box, input, channel hint), the scoreboard, the kill feed, the kill banner and
  // "Killed by", and the teams' portraits (modes that show who is alive). ev.io keeps them up to date as it sleeps; none has a stacking parent, so z-index lifts them.
  const raise = document.createElement("style");
  raise.id = "evio-client-raise";
  // (not in ev.io's menu: ours is behind the page there, and the chat belongs under the menu's windows)
  raise.textContent = "html:not(.in_menu) :is(#chat-window,#chat_input,.chat-input-sending-to,#statsTableDivCont,#killMessagesDiv,#my_kill_div,#killed_by_div,#speedLinesDiv,#vignetteDiv,#ping_div,#teamAlivePlayersDiv,.team_tags,#achievement-completed-popup,#clan_notify,#error_message,#emoji-popup,#hamburger,#menu_hotkey_top,.evio-client-help),html.in_menu #game_menu_overlay{z-index:2147483647!important}.mini_map_view_full:not(.evio-client-help),#fps_div{display:none!important}";
  // while we play, ev.io's own canvas under ours is hidden: the page then has one layer less to
  // combine into every frame (on a busy CPU that frame hand-off is what misses the display's deadline)
  const hideEvio = document.createElement("style");
  hideEvio.id = "evio-client-hide-evio";
  // (our picture kept under ev.io's respawn menu, see viewKept: below everything of the page, whose own
  // canvas is then only invisible, since the click that respawns lands on it)
  hideEvio.textContent = "html:not(.in_menu) #canvas{visibility:hidden!important}" +
    "html.evio-client-kept.in_menu #canvas{opacity:0!important}html.evio-client-kept.in_menu :is(#evio-client-canvas,#evio-client-hud,#evio-client-label){z-index:-1!important}";
  document.documentElement.append(canvas, hudCanvas, label);
  let mode: Mode = config.mode;
  // F3 in the extension: our numbers, under ev.io's frame rate and ping lines (whichever are shown)
  let debugOn = false;
  const placeLabel = () => {
    const shown = debugOn && !inMenu();
    label.style.display = shown ? "block" : "none";
    if (!shown) return;
    // (not playing, our worker draws nothing and sends no numbers)
    if (!gate.on && !viewKept) label.textContent = (helper() ? "EV.IO Client · not in the match" : "EV.IO Client · ev.io's own client is playing") + (takeoverNote ? "\n" + takeoverNote : "") + (auto ? "\nstarting" : "\nF8: play with ours   [F3]");
    const lines = [fpsLine, document.getElementById("fps_div"), document.getElementById("ping_div")]
      .filter((d): d is HTMLDivElement => !!d && getComputedStyle(d).display !== "none").map((d) => d.getBoundingClientRect()).filter((r) => r.height > 0);
    const bottom = Math.max(64, ...lines.map((r) => r.bottom + 6)), left = Math.min(...lines.map((r) => r.left));
    const right = lines.length > 0 && left > innerWidth / 2;
    Object.assign(label.style, { top: bottom + "px", bottom: "auto", left: right ? "auto" : (lines.length ? Math.max(4, left) : 8) + "px", right: right ? "8px" : "auto" });
  };
  // the extension plays by itself, until the player presses F8 or something went wrong
  let auto = config.player;
  const layout = () => {
    // (hidden: at full size already, so a takeover neither resizes nor shows a small frame stretched)
    const full = mode !== "pip";
    Object.assign(canvas.style, {
      position: "fixed", zIndex: "2147483646", pointerEvents: "none", opacity: mode === "off" ? "0" : "1",
      left: full ? "0" : "auto", top: full ? "0" : "auto", right: full ? "auto" : "12px", bottom: full ? "auto" : "12px",
      width: full ? "100vw" : "36vw", height: full ? "100vh" : "calc(36vw * 9 / 16)", border: full ? "none" : "1px solid rgba(255,255,255,.4)",
    });
    render.postMessage({ type: "draw", on: mode !== "off" } satisfies RenderIn); // hidden: no drawing at all
    if (config.player) { placeLabel(); return; }
    Object.assign(label.style, { display: mode === "off" ? "none" : "block", right: full ? "auto" : "12px", left: full ? "8px" : "auto", top: full ? "64px" : "auto", bottom: full ? "auto" : `calc(36vw * 9 / 16 + 16px)` });
  };
  layout();
  addEventListener("keydown", (e) => {
    if (config.player && e.code === "F3") { e.preventDefault(); if (!e.repeat) { debugOn = !debugOn; placeLabel(); } return; }
    if (helper() && e.code === "F8") { e.preventDefault(); e.stopImmediatePropagation(); if (!e.repeat) leave(""); return; }
    if (config.player && e.code === "F8" && !e.repeat) { auto = !auto; if (auto) say("WebGPU accelerator: on"); else say("WebGPU accelerator: off until F8 or a refresh"); }
    if (config.player && e.code === "F9") return;
    if (config.player && e.code === "F8" && auto) { e.preventDefault(); if (!e.repeat) watchMenu(); return; }
    if (e.code === "F9") { resumeAfterMenu = false; if (viewKept) dropView(); else if (gate.on) giveBack("F9"); else { mode = mode === "pip" ? "full" : mode === "full" ? "off" : "pip"; layout(); } }
    if (e.code === "F8" && !e.repeat) { resumeAfterMenu = false; if (viewKept) { wantTakeover = false; dropView(); } else if (gate.on) giveBack("F8"); else if (config.player && !wantTakeover) { /* ev.io plays already */ } else if (wantTakeover) { wantTakeover = false; takeoverNote = ""; say("EV.IO Client: takeover cancelled"); } else { askTakeover(); if (!wantTakeover) say("EV.IO Client: " + takeoverNote); } }
  }, true);

  // The next map: ev.io's loading picture over everything until BOTH clients have the map. ev.io's own goes when its small helper
  // is done, and showed our old map again; the give-back, the cameras without players and the changing HUDs are behind it too.
  let cover: { url: string; at: number; el: HTMLElement | null } | null = null, mapDrawn = "";
  const evioLoading = () => { const e = document.getElementById("load_div_cont"); return e && e.style.display !== "none" && document.getElementById("map_image_cont") ? e : null; };
  const coverStep = () => {
    if (!cover) return;
    const waited = performance.now() - cover.at, from = evioLoading();
    if (!cover.el && (from || waited > 400)) {
      const el = cover.el = document.createElement("div");
      el.id = "evio-client-cover";
      el.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:#000;overflow:hidden";
      const copy = from ? document.getElementById("map_image_cont")!.cloneNode(true) as HTMLElement : null;
      if (copy) el.append(copy);
      document.documentElement.append(el);
    }
    // (20 s: whatever went wrong, the player sees the game again)
    if (cover.el && (mapDrawn === cover.url && !from || waited > 20000)) { cover.el.remove(); cover = null; return; }
    raf(coverStep);
  };
  const nextMap = (url: string) => {
    if (cover) { cover.url = url; cover.at = performance.now(); return; }
    if (!(gate.on || helper()) || inMenu() || mode === "off") return;
    cover = { url, at: performance.now(), el: null }; raf(coverStep);
  };
  const scoreboard = (on: boolean) => document.getElementById("statsTableDivCont")?.classList.toggle("isVisibleByTab", on);
  // ---- takeover (M3) ----
  let takeoverStats: any = null, takeoverNote = "", wantTakeover = false, modeBefore: Mode = mode;
  // the render worker's minimap state (it reports only changes: kept for the next takeover)
  let minimapShown = false, minimapFull = false;
  // a line on the screen when F8 cannot take over (yet): our label is hidden while ev.io plays (mode "off")
  const toast = document.createElement("div");
  toast.id = "evio-client-toast";
  toast.style.cssText = "position:fixed;left:50%;top:18%;transform:translateX(-50%);z-index:2147483647;font:14px/1.5 system-ui,sans-serif;color:#fff;background:rgba(0,0,0,.75);padding:6px 14px;border-radius:6px;pointer-events:none;display:none";
  document.documentElement.append(toast);
  let toastUntil = 0;
  const say = (text: string, ms = 3000) => { toast.textContent = text; toast.style.display = "block"; toastUntil = performance.now() + ms; };
  // Our picture behind ev.io's page: its menu, its loading screen and its lobby are over it; its own canvas, on top
  // and see-through, still takes the clicks (CLICK TO PLAY)
  const back = document.createElement("style");
  back.id = "evio-client-back-style";
  back.textContent = "html.evio-client-back #canvas{opacity:0!important}html.evio-client-back :is(#evio-client-canvas,#evio-client-hud,#evio-client-label){z-index:-1!important}";
  const behind = (on: boolean) => {
    if (on === document.documentElement.classList.contains("evio-client-back")) return;
    document.documentElement.classList.toggle("evio-client-back", on);
    if (!on) return;
    document.head?.append(back); mode = "full"; layout(); passiveCamera();
  };
  /** The whole original client instead: the page again without ours, in the same match if ev.io still has it. */
  let leaving = false;
  const leave = (why: string) => {
    if (leaving) return;
    leaving = true;
    try { sessionStorage.setItem("evioWebGPUFull", why || "F8"); } catch { /* storage blocked: ours starts again */ }
    say("Refreshing the page into ev.io's own client" + (why ? ": " + why : "") + " ...", 10000);
    const id = g.__EVIO_HELPER_LOBBY__, custom = new URLSearchParams(location.search).has("evioCustom");
    setTimeout(() => { if (gate.network && id && !custom) location.href = location.origin + "/?game=" + encodeURIComponent(id); else location.reload(); }, why ? 1500 : 100);
  };
  // ev.io's menu during a takeover (a new map in battle royale, CLICK TO PLAY): ev.io plays its menu and
  // restarts its tick count, so we give the game back and take over again once it is back in the match,
  // which starts our ticks from its new count (step 3.7b)
  let resumeAfterMenu = false;
  // Dead: ev.io opens that menu too, and its click asks for the respawn. The game is ev.io's meanwhile, but
  // our picture and HUD stay under the menu (viewKept), so a respawn is not a jump to ev.io's drawing and back
  let viewKept = false, menuClosedAt = 0;
  // (a spectator who clicks to play still spectates for a moment: ev.io must send its "play" before we take the spectating over)
  let lastMenuAt = 0;
  let menuOver = false, crosshairNow: any = null;
  const overMenu = (open: boolean) => {
    if (open === menuOver) return;
    menuOver = open;
    document.documentElement.classList.toggle("evio-client-kept", open);
    canvas.style.pointerEvents = open ? "none" : "auto";
    reader.releaseAll();
    // (the menu's own animations at full speed; ev.io's packets are held back all the same)
    frames.asleep = !open;
    // ev.io hides its HUD under the menu; dead, ours stays up through the respawn
    const hud = !open || liveStats?.joinState === 4;
    hudCanvas.style.display = hud ? "block" : "none"; sendHud({ type: "show", on: hud });
    // (blurred as ev.io blurs its own; not dead, when the picture goes straight on)
    canvas.style.filter = open && !hud ? "blur(3px)" : ""; crosshairView.update(open ? null : crosshairNow);
    render.postMessage({ type: "fullMap", down: false } satisfies RenderIn);
    if (open) { scoreboard(false); minimapHelp(false, false); showFps(false); return; }
    // what the player changed in the menu
    readSettings();
    minimapHelp(minimapShown, minimapFull); showFps(viewSettings.showFPS && !viewSettings.enableCinematicMode);
    if (document.pointerLockElement) document.exitPointerLock();
    lockPointer();
  };
  const watchMenu = () => {
    const menu = document.documentElement.classList.contains("in_menu");
    if (menu) lastMenuAt = performance.now();
    if (toastUntil && performance.now() > toastUntil) { toastUntil = 0; toast.style.display = "none"; }
    // F8 before the game was ready (the map or movement code loading, still in the menu): asked again until it is
    if (wantTakeover && !gate.on && !(auto && menu) && performance.now() > askedAt + (viewKept || helper() ? 200 : 1000)) askTakeover();
    // The menu over our game (helper): we play on without input, as ev.io does, so nothing starts over. Its clicks (play, respawn,
    // spectate) reach the server in our packets. Not joined (a new map): ev.io starts its count again, so it has the game.
    if (gate.on && helper() && (liveStats?.joinState > 0 || menuOver && !menu)) overMenu(menu);
    else if (gate.on && menu) { giveBack("ev.io's menu", liveStats?.joinState === 4 && liveStats?.matchState === 0); resumeAfterMenu = true; }
    else if ((resumeAfterMenu || auto && !wantTakeover) && !gate.on && !menu && liveStats?.localId) askTakeover();
    if (helper() && !gate.on && !viewKept) behind(true);
    if (config.player) placeLabel();
    // the picture kept: not into another round or map, nor long after the menu if we do not get the game back
    if (menu || !viewKept) menuClosedAt = performance.now();
    if (viewKept && (liveStats?.matchState !== 0 || !resumeAfterMenu && !wantTakeover || performance.now() - menuClosedAt > 3000)) dropView();
  };
  setInterval(watchMenu, 250);
  // (the menu closing is seen at once, so ev.io's own drawing is not on the screen for a moment first)
  if (config.player) new MutationObserver(watchMenu).observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  // survival: ev.io writes "Your Best time" / "New best time!" under its (hidden) clock for logged-in players
  let bestShown = "";
  setInterval(() => {
    const p = gate.on ? document.querySelector("#roundCountdown .bestTimeP") : null, line = p?.textContent?.trim() || null;
    const isNew = !!p?.classList.contains("newBest"), key = isNew + "|" + (line ?? "");
    if (key !== bestShown) { bestShown = key; sendHud({ type: "bestTime", text: line, isNew }); }
  }, 500);
  // search and destroy: the team's pictures ev.io puts in its page, for our minimap
  const avatarUrls = new Map<string, string>();
  let avatarsBusy = false;
  const avatars = async () => {
    const now = new Map<string, string>();
    for (const d of document.querySelectorAll<HTMLElement>("#teamAlivePlayersDiv .teamAlivePlayer")) {
      const id = d.dataset.playerId, url = /^url\(["']?(.*?)["']?\)$/.exec(getComputedStyle(d).backgroundImage)?.[1];
      if (id && url) now.set(id, url);
    }
    const fresh = [...now].filter(([id, url]) => avatarUrls.get(id) !== url);
    if (!fresh.length && now.size === avatarUrls.size) return;
    avatarUrls.clear(); for (const [id, url] of now) avatarUrls.set(id, url);
    const added: { id: string; picture: ImageBitmap }[] = [];
    await Promise.all(fresh.map(async ([id, url]) => {
      try {
        const img = await createImageBitmap(await (await fetch(url)).blob()), c = new OffscreenCanvas(64, 64), g = c.getContext("2d")!;
        // upside down (textures start at the bottom), with ev.io's thin black edge
        g.translate(0, 64); g.scale(1, -1); g.drawImage(img, 0, 0, 64, 64); g.strokeRect(1, 1, 62, 62); img.close();
        added.push({ id, picture: c.transferToImageBitmap() });
      } catch { /* the arrow stays */ }
    }));
    send({ type: "avatars", present: [...now.keys()], added }, added.map((a) => a.picture));
  };
  setInterval(() => { if (gate.on && !avatarsBusy) { avatarsBusy = true; avatars().finally(() => { avatarsBusy = false; }); } }, 1000);
  const reader = new InputReader(readInputConfig(null));
  // ev.io's pressButton: a refused ability key's sound (centred)
  reader.onRefused = () => audio.play([{ name: "negative", volume: 1, pan: 0 }]);
  const physics = config.physicsBase
    ? Promise.all(["three.core.min.js", "three.module.min.js", "physics_extracted.js"].map(async (f) => [f, await (await fetch(config.physicsBase + f)).text()] as const))
      .then((files) => net!.postMessage({ type: "physics", sources: Object.fromEntries(files) }))
      .catch((err) => fail("no movement code: " + err))
    : null;
  if (!physics) takeoverNote = "no movement code (physicsBase)";
  // M4 step 4.1: ev.io's build, from its game file's address (a script tag, or the page's loads when
  // the UI Enhancer fetched it); the takeover only for the build our schema and names come from
  const build = () => evioBuild([...[...document.scripts].map((x) => x.src), ...performance.getEntriesByType("resource").map((x) => x.name)]);
  // the session record (M4): give-backs and why, with the takeover's numbers then; F7 saves it as JSON
  const record = { client: "evio-client", page: location.href.split("?")[0], started: new Date().toISOString(), build: null as string | null, takeovers: 0, givebacks: [] as { at: string; why: string; stats: unknown; live: unknown; held?: unknown; gun?: string }[] };
  addEventListener("keydown", (e) => {
    if (e.code !== "F7" || e.repeat || config.player) return;
    record.build = build();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(record, null, 1)], { type: "application/json" }));
    a.download = `evio-client-session-${record.started.replace(/[:.]/g, "-")}.json`;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }, true);
  // ev.io's results: our shots added to its table each time it makes one
  let counted: Tally = { shots: 0, hits: 0, damage: 0 }, watched: HTMLElement | null = null;
  function watchResults() {
    const div = document.getElementById("performanceDiv");
    if (!div || div === watched) return;
    watched = div;
    const look = new MutationObserver(() => {
      onTally = (t) => {
        onTally = null;
        const ours = { shots: t.shots - counted.shots, hits: t.hits - counted.hits, damage: t.damage - counted.damage };
        counted = t; addToResults(div, ours); look.takeRecords();
      };
      net!.postMessage({ type: "tally" });
    });
    look.observe(div, { childList: true });
  }
  // the HUD's texts in the browser's language, from ev.io's own file
  const language = pickLanguage(navigator.language);
  let phrasesAsked = false;
  async function askPhrases() {
    if (phrasesAsked || !language) return;
    phrasesAsked = true;
    const url = [...[...document.scripts].map((x) => x.src), ...performance.getEntriesByType("resource").map((x) => x.name)].find((u) => evioBuild([u]) !== null);
    if (!url) return;
    try { phrases = readPhrases(await (await fetch(url)).text(), HUD_TEXTS, language); net!.postMessage({ type: "phrases", phrases }); } catch { /* English */ }
  }
  let askedAt = 0;
  function askTakeover() {
    askedAt = performance.now();
    if (!physics) return;
    const problem = buildProblem(build()) ?? (broken ? broken + "; refresh the page" : null) ?? (config.player && renderStats?.backend === "WebGL 2" ? "no WebGPU" : null);
    if (problem && helper()) { leave(problem); return; }
    if (problem) { if (auto) { auto = false; say("WebGPU accelerator: ev.io's own client plays (" + problem + ")", 8000); } takeoverNote = "no takeover: " + problem; wantTakeover = false; resumeAfterMenu = false; return; }
    wantTakeover = true;
    readSettings(); watchResults(); askPhrases();
    net!.postMessage({ type: "takeover", on: true, settings: { disableFairy: viewSettings.disableFairy, whole: helper() && performance.now() - lastMenuAt > 700 } });
  }
  function readSettings() {
    let stored: string | null = null;
    try { stored = localStorage.getItem("ev_settings_k"); } catch { /* storage blocked: defaults */ }
    reader.config = readInputConfig(stored);
    sendHud({ type: "keys", map: reader.config.keyCodeToActionMap });
    viewSettings = readViewSettings(stored, unlimited);
    send({ type: "view", settings: viewSettings });
    reader.oneClickTP = viewSettings.oneClickTP;
    sendHud({ type: "cinematic", on: viewSettings.enableCinematicMode });
    crosshairView.copyFromPage();
  }
  function onTakeover(m: { started: boolean; stats: any }) {
    takeoverStats = m.stats;
    // wantTakeover: a "started" of the takeover just given back can still be on its way
    if (m.started && !gate.on && wantTakeover) {
      // asleep from here: ev.io's input is not sent, and it draws a few frames a second
      gate.on = true; frames.gentle = helper(); frames.asleep = true; behind(false); wantTakeover = false; takeoverNote = ""; resumeAfterMenu = false; record.takeovers++;
      toastUntil = 0; toast.style.display = "none"; minimapHelp(minimapShown, minimapFull); showFps(viewSettings.showFPS && !viewSettings.enableCinematicMode);
      if (!viewKept) modeBefore = mode;
      viewKept = false; document.documentElement.classList.remove("evio-client-kept"); mode = "full"; layout();
      hudCanvas.style.display = "block"; sendHud({ type: "show", on: true });
      document.head?.append(raise, hideEvio);
      // ev.io's pickups play "cock" (its item and weapon pickup notifications): our white flash with it
      audio.start(); silenceEvioDoubles(g, () => gate.on, (f) => { if (f === "cock.mp3") screenFx.pickedUp(); });
      canvas.style.pointerEvents = "auto";
      send({ type: "camera", mode: "first", pose: null });
      if (document.pointerLockElement) document.exitPointerLock();
      lockPointer();
      raf(sample);
    } else if (m.started && !gate.on) net!.postMessage({ type: "takeover", on: false }); // called off meanwhile: ev.io's packets are not held for nobody
    else if (!m.started && gate.on) giveBack("the game socket closed");
    else if (!m.started && wantTakeover && m.stats?.ready !== "ready") { takeoverNote = "takeover waits: " + m.stats?.ready; if (!viewKept && !config.player) say(`EV.IO Client: waiting (${m.stats?.ready}); F8 cancels`); }
  }
  /** ev.io's drawing and HUD again, ours as before the takeover. */
  function dropView() {
    viewKept = false; document.documentElement.classList.remove("evio-client-kept");
    mode = modeBefore; layout();
    hudCanvas.style.display = "none"; sendHud({ type: "show", on: false });
    raise.remove(); hideEvio.remove(); passiveCamera();
    if (helper()) behind(true);
  }
  // our drawing cannot go on after a reset of the graphics card; ev.io's own client makes itself a new picture
  const CARD_LOST = "the graphics card was reset";
  /** our client cannot play any more in this page, and why: ev.io's plays until a refresh */
  let broken = "";
  function fail(why: string) {
    if (broken) return;
    broken = why; g.__evioClientError ??= why;
    if (helper()) { leave(why); return; }
    if (viewKept) dropView();
    if (gate.on) { giveBack(why); return; }
    takeoverNote = "no takeover: " + why; wantTakeover = resumeAfterMenu = false;
    if (auto) { auto = false; say("WebGPU accelerator: ev.io's own client plays (" + why + "). Refresh the page to use it again", 8000); }
  }
  // one fault may be a single lost frame; one before the worker's first word, or three in 10 s, is a worker that does not work
  const faults: number[] = [];
  workerFailed = (name, message) => {
    g.__evioClientError = `${name} worker: ${message}`; console.error("[evio-client]", g.__evioClientError);
    const now = performance.now();
    faults.push(now);
    while (faults[0] < now - 10000) faults.shift();
    if (faults.length >= 3 || (name !== "HUD" && !heard.has(name))) fail(g.__evioClientError);
  };
  for (const [name, message] of failures.splice(0)) workerFailed(name, message);
  const stops: number[] = [];
  function giveBack(why: string, keepView = false) {
    if (!gate.on) return;
    // (a helper cannot play on: ours takes over again at once, and a fault that comes back ends in the original client)
    if (helper() && !keepView && !/^ev\.io's menu$|^the game socket/.test(why)) {
      const now = performance.now(); stops.push(now); while (stops[0] < now - 10000) stops.shift();
      if (stops.length >= 3) leave(why); else resumeAfterMenu = true;
    } else
    // an error: ev.io's client for the rest of this visit, rather than failing again and again
    if (auto && !keepView && !/^F8$|^ev\.io's menu$|^the game socket/.test(why)) { auto = false; say("WebGPU accelerator stopped, ev.io's own client plays on: " + why + (broken ? ". Refresh the page to use it again" : ". F8 tries again"), 8000); }
    gate.on = false; menuOver = false; canvas.style.filter = ""; frames.asleep = false; reader.usable = null;
    net!.postMessage({ type: "takeover", on: false });
    reader.releaseAll();
    takeoverNote = "given back to ev.io (" + why + ")";
    record.givebacks.push({ at: new Date().toISOString(), why, stats: takeoverStats, live: liveStats, held: renderStats?.held, gun: renderStats?.gun });
    canvas.style.pointerEvents = "none";
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    scoreboard(false); audio.stop();
    if (keepView) { viewKept = true; document.documentElement.classList.add("evio-client-kept"); } else dropView();
    speedLines = 0; drawSpeedLines(); screenFx.off(); minimapHelp(false, false); showFps(false);
    render.postMessage({ type: "fullMap", down: false } satisfies RenderIn); // X still held: its release is ev.io's
    if (!keepView) passiveCamera();
    // ev.io's own HUD: its menu hides it, and only a pointer lock on ITS canvas shows it again. If that menu came
    // and went while we held the lock, it stayed hidden after the give-back
    const showHud = () => { const h = document.getElementById("game_hud"); if (h && !gate.on && !inMenu() && h.style.display === "none") h.style.display = "block"; };
    showHud(); setTimeout(showHud, 500);
  }
  // M4 4.3: watching while ev.io plays, our view is ev.io's own (first person) in an online game: the
  // third-person camera, behind and above the player, sees over cover. Custom lobbies keep it
  function passiveCamera() { if (!gate.on) send({ type: "camera", mode: gate.network || helper() ? "first" : "follow" }); }
  // the pointer lock as ev.io's InputReader asks for it (1-7-1): on Windows in Chrome (Opera too: its
  // user agent says Chrome) raw movement, unadjustedMovement, without Windows' pointer acceleration;
  // elsewhere a plain lock. A plain lock in Windows Chrome let "Enhance pointer precision" bend every
  // move: the same hand turned the view a different amount than in ev.io (M4 4.4). If the browser
  // refuses raw movement, the plain lock.
  function lockPointer() {
    const ua = navigator.userAgent, raw = ua.includes("Windows") && (ua.includes("Chrome") || ua.includes("Chromium"));
    const plain = () => canvas.requestPointerLock?.()?.catch?.(() => {});
    if (!raw) { plain(); return; }
    const p = (canvas.requestPointerLock as (o?: { unadjustedMovement?: boolean }) => Promise<void> | undefined)?.call(canvas, { unadjustedMovement: true });
    p?.catch?.((e: { name?: string }) => { if (e?.name === "NotSupportedError") plain(); });
  }
  // one input sample per drawn frame, as ev.io samples
  let pageFrames = 0;
  // a page slower than our drawing (a browser without a frame cap: 60 against 300): each drawn frame asks for input instead
  const feed = new InputFeed();
  const sendInput = () => net!.postMessage({ type: "input", sample: reader.sample(), armed: [...reader.armed], at: performance.timeOrigin + performance.now() });
  onWant = () => { if (gate.on && feed.wanted(performance.now())) sendInput(); };
  const sample = () => {
    if (!gate.on) return;
    if (feed.pageFrame(performance.now())) sendInput();
    drawSpeedLines();
    screenFx.frame();
    pageFrames++;
    raf(sample);
  };
  // our input: ev.io hears none of it while it sleeps (these run first: installed before ev.io's)
  // ev.io's menu (html.in_menu: a new map, CLICK TO PLAY): shown over our canvas, and its clicks and keys
  // are ev.io's, so it can take the pointer lock and tell the server we play (step 3.7b)
  const inMenu = () => document.documentElement.classList.contains("in_menu");
  // a press or release is sent at once, a sample of its own: between two samples a short click began and ended
  // unseen (15 ms clicks at 60 a second; any click while the page is busy), and the others waited for the next
  const now = () => { if (gate.on) sendInput(); };
  const own = (e: Event) => { if (!gate.on) return false; if (inMenu()) { reader.releaseAll(); return false; } if (e.isTrusted) e.stopImmediatePropagation(); return true; };
  // the pointer lock: ours, or ev.io's canvas's after its menu took it
  const locked = () => !!document.pointerLockElement;
  // ev.io's chat: Enter goes to ev.io (it opens its chat input); while a text field has the focus
  // every key is ev.io's (typing), and ours are let go. Tab: ev.io's scoreboard, while held.
  const typing = () => { const a = document.activeElement as HTMLElement | null; return !!a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable); };
  // Esc: the browser ends the pointer lock with it and may keep the key to itself, so a lock we lose while
  // the window keeps the focus (not Alt+Tab) opens the menu. (ev.io only says "Hit M to enter the menu".)
  const openMenu = () => { if (gate.on && !inMenu()) { reader.releaseAll(); document.getElementById("hamburger")?.click(); watchMenu(); } };
  let hadLock = false;
  document.addEventListener("pointerlockchange", () => {
    const lost = hadLock && !document.pointerLockElement && !typing();
    hadLock = document.pointerLockElement === canvas;
    // (not when a match or round is over: ev.io frees the mouse itself then, for its results)
    const results = document.getElementById("roundOverMessage"), over = liveStats?.matchState === 1 || liveStats?.matchState === 2 || (!!results && getComputedStyle(results).display !== "none");
    if (lost && gate.on && !over) setTimeout(() => { if (!locked() && document.hasFocus() && !document.hidden) openMenu(); }, 60);
  });
  addEventListener("keydown", (e) => {
    if (e.code === "F8" || e.code === "F9" || !gate.on) return;
    if (typing() || e.keyCode === 13) { reader.releaseAll(); return; }
    // M is ev.io's own menu key: it hears it, and the open menu gives the game back at once
    if (e.keyCode === 77 && !inMenu()) { reader.releaseAll(); setTimeout(watchMenu); return; }
    if (e.keyCode === 27 && !inMenu()) { own(e); openMenu(); return; }
    if (!own(e)) return;
    if (e.keyCode === 9) { scoreboard(true); e.preventDefault(); return; }
    if (e.keyCode === 88 && !e.repeat) render.postMessage({ type: "fullMap", down: true } satisfies RenderIn); // ev.io's full map
    if (e.keyCode !== 27 && reader.down(e.keyCode)) { e.preventDefault(); if (!e.repeat) now(); }
  }, true);
  addEventListener("keyup", (e) => {
    if (!gate.on || typing() || e.keyCode === 13) return;
    if (!own(e)) return;
    if (e.keyCode === 9) { scoreboard(false); return; }
    if (e.keyCode === 88) render.postMessage({ type: "fullMap", down: false } satisfies RenderIn);
    if (reader.up(e.keyCode)) now();
  }, true);
  addEventListener("mousedown", (e) => {
    if (!own(e)) return;
    if (!locked()) { lockPointer(); return; }
    if (reader.down(-1 - e.button)) now();
  }, true);
  addEventListener("mouseup", (e) => { if (own(e) && reader.up(-1 - e.button)) now(); }, true);
  // as ev.io's InputReader: with "High Precision Mouse Input" on, moves come from pointerrawupdate (every
  // raw mouse report), else from mousemove; never both
  // (mousemove comes once a page frame: while the page is the slower one, the raw moves too, which add up to the same)
  let rawSeen = false;
  onDrawn = (fps) => { if (feed.drawn(fps, gate.on ? pageFrames : null, performance.now())) send({ type: "feed", on: feed.on }); };
  const look = (e: MouseEvent, raw: boolean) => { if (raw && e.isTrusted) rawSeen = true; const ours = own(e); if (ours && e.isTrusted && reader.buttons(e.buttons)) now(); if (ours && locked() && raw === (reader.config.highPrecision || feed.on && rawSeen)) reader.move(e.movementX, e.movementY); };
  addEventListener("mousemove", (e) => look(e, false), true);
  addEventListener("pointerrawupdate" as "mousemove", (e) => look(e, true), true);
  addEventListener("wheel", (e) => { if (own(e)) reader.wheel(e.deltaY); }, { capture: true, passive: true });
  addEventListener("blur", () => { reader.releaseAll(); now(); render.postMessage({ type: "fullMap", down: false } satisfies RenderIn); });
  if (config.takeover) {
    const auto = setInterval(() => { if (gate.on) clearInterval(auto); else if (liveStats?.localId) askTakeover(); }, 1000);
  }

  const send = (m: RenderIn, t: Transferable[] = []) => render.postMessage(m, t);
  hitFrom = (angles) => send({ type: "hitFrom", angles });
  const sendHud = (m: HudIn, t: Transferable[] = []) => hud?.postMessage(m, t);
  onSocket = passiveCamera; passiveCamera();
  // the spectator caption: from the render worker
  const numbersChannel = hud ? new MessageChannel() : null;
  if (hud) {
    const hudChannel = new MessageChannel(), hudSize = () => ({ w: Math.max(1, innerWidth), h: Math.max(1, innerHeight), dpr: Math.min(devicePixelRatio, 2) });
    const made = new Map(HUD_PARTS.map((name) => {
      const c = document.createElement("canvas");
      Object.assign(c.style, { position: "absolute", display: "none" }); hudCanvas.append(c);
      return [name, c] as const;
    }));
    const offs = Object.fromEntries([...made].map(([name, c]) => [name, c.transferControlToOffscreen()])) as Record<HudPart, OffscreenCanvas>;
    hud.addEventListener("message", (ev: MessageEvent<HudOut>) => {
      if (ev.data?.type !== "place") return;
      for (const [name, b] of Object.entries(ev.data.parts)) Object.assign(made.get(name as HudPart)!.style, b ? { display: "block", left: b[0] + "px", top: b[1] + "px", width: b[2] + "px", height: b[3] + "px" } : { display: "none" });
    });
    sendHud({ type: "init", canvases: offs, ...hudSize(), port: hudChannel.port1, render: numbersChannel!.port2 }, [...Object.values(offs), hudChannel.port1, numbersChannel!.port2]);
    net.postMessage({ type: "hud", port: hudChannel.port2 }, [hudChannel.port2]);
    addEventListener("resize", () => sendHud({ type: "size", ...hudSize() }));
    void hudImages().then((m) => sendHud(m, [...Object.values(m.abilities).flatMap((a) => [a.l0, a.l1]), ...(m.bullets ? [m.bullets] : [])])).catch(() => {});
  }
  // over our canvas (same layer, added later), under the label: ev.io's scope image, from its own
  // files (GAME.PUBLIC_DIR, written out here: look.ts would bring three into the page script)
  let traceAll = false;
  const crosshairView = new CrosshairView("/dist/1-7-1/public/img/sniper-zoom.png", "2147483646");
  const size = () => ({ width: Math.max(1, canvas.clientWidth), height: Math.max(1, canvas.clientHeight), dpr: Math.min(devicePixelRatio, 2) });
  const offscreen = canvas.transferControlToOffscreen();
  let startStored: string | null = null;
  try { startStored = localStorage.getItem("ev_settings_k"); } catch { /* storage blocked: defaults */ }
  const startSettings = readViewSettings(startStored, unlimited);
  send({ type: "init", canvas: offscreen, ...size(), assetBase: location.origin, world: channel.port1, forceWebGL: false, shadows: !startSettings.disableShadows, antialias: startSettings.enableAA, diagnose: config.diagnose, rawCache: rawCacheOn(), ...(numbersChannel ? { hud: numbersChannel.port1 } : {}) }, [offscreen, channel.port1, ...(numbersChannel ? [numbersChannel.port1] : [])]);
  send({ type: "view", settings: startSettings });
  new ResizeObserver(() => send({ type: "resize", ...size() })).observe(canvas);
  render.onmessage = (ev) => {
    if (ev.data.type === "want") { onWant?.(); return; }
    if (ev.data.type === "stats") { renderStats = ev.data; onDrawn?.(ev.data.fps); if (fpsLine) fpsLine.textContent = `FPS: ${Math.round(ev.data.fps)}`; }
    heard.add("drawing");
    if (ev.data.type === "ready") return;
    if (ev.data.type === "mapReady") { mapDrawn = ev.data.url; return; }
    if (ev.data.type === "error") { g.__evioClientError = ev.data.message; fail(ev.data.message); return; }
    if (ev.data.type === "cardLost") { fail(CARD_LOST); return; }
    if (ev.data.type === "probe") { probeReply?.(ev.data); probeReply = null; return; }
    if (ev.data.type === "trace") { traceReply?.(traceAll ? ev.data : ev.data.rows); traceReply = null; return; }
    if (ev.data.type === "crosshair") { crosshairNow = ev.data.hide ? null : ev.data; if (!menuOver) crosshairView.update(crosshairNow); return; }
    if (ev.data.type === "minimap") { minimapShown = ev.data.shown; minimapFull = ev.data.full; screenFx.setMinimap(minimapShown, minimapFull); if (gate.on) minimapHelp(minimapShown, minimapFull); return; }
    const s = renderStats, l = liveStats;
    if (config.player) placeLabel();
    if (config.player && (!debugOn || !gate.on)) return;
    label.textContent = `EV.IO Client · ${s ? `${s.backend} ${s.fps} fps ${s.frameMs} ms · ${s.map || "no map"} · ${s.players} players · ${s.status}` : "starting"}` +
      // (the card's time is read about 3 ms too high, see GpuTimer: an upper limit)
      (s?.resolution ? `\ngraphics: ${s.gpuFrameMs === undefined ? "time unknown" : `under ${s.gpuFrameMs} ms`} · ${s.resolution[1]}x${s.resolution[2]} (${Math.round(s.resolution[0] * 100)} %) · anti-aliasing ${s.antialias ? "on" : "off"}` : "") +
      (l ? `\nlive: ${l.packets} packets · scans stopped ${l.scansStopped} · you ${l.localId ?? "?"}` : "\nlive: waiting for the game socket") + (config.player ? "   [F3]" : "   [F9]") +
      (gate.on && takeoverStats ? `\nplaying: tick ${takeoverStats.localTick} · ${takeoverStats.predicted} predicted · ${takeoverStats.corrections}/${takeoverStats.checked} corrected · max ${takeoverStats.maxError} m   [F8 give back]` : `\n${takeoverNote || (auto ? "ev.io plays: starting" : "F8: play with this client")}`);
  };

  if (config.mirrorCamera) {
    // harness only: draw from ev.io's own camera, so both drawings can be compared
    const tick = () => {
      const c = g.__evioCam;
      if (c && !g.__evioNoMirror) { // harness: __evioNoMirror lets it place our camera itself
        c.updateMatrixWorld(true);
        const p = c.getWorldPosition(new c.position.constructor()), q = c.getWorldQuaternion(new c.quaternion.constructor());
        send({ type: "camera", pose: { position: [p.x, p.y, p.z], quaternion: [q.x, q.y, q.z, q.w], fov: c.fov } });
      }
      raf(tick);
    };
    raf(tick);
  }
  // M4 4.3: what could show more than ev.io does (other players' positions, a camera off our own
  // player) is refused while the game is on a network socket (an official server); custom lobbies and
  // the harness keep it
  // (harness: set only by an init script before ev.io loads, i.e. a modified extension: the takeover check
  // in the user's own private official rooms, where no other human plays)
  function devOnly<T>(f: () => T): T { if ((gate.network || config.player) && !config.harness) throw new Error("not in an online game"); return f(); }
  g.__evioClient = {
    /** the browser's own frames (checks) */ raf,
    get feedOn() { return feed.on; },
    /** checks: map changes as official servers send them; again: joined */ pretend: () => net!.postMessage({ type: "pretend" }),
    get record() { return { ...record, build: build() }; },
    get stats() { return { evioBehind, render: renderStats, live: liveStats, takeover: takeoverStats, pageFrames, sounds: audio.stats, soundError: audio.lastError, audioState: (audio as any).ctx?.state ?? "none", howler: !!g.Howler, howl: !!g.Howl }; },
    setMode(m: Mode) { mode = m; layout(); },
    players: () => devOnly(() => new Promise((r) => { playersReply = r; net!.postMessage({ type: "players" }); })),
    camera(m: Omit<Extract<RenderIn, { type: "camera" }>, "type">) { devOnly(() => send({ type: "camera", ...m })); },
    probe: () => devOnly(() => new Promise((r) => { probeReply = r; send({ type: "probe" }); })),
    trace: (frames: number, all = false) => devOnly(() => new Promise((r) => { traceReply = r; traceAll = all; send({ type: "trace", frames }); })),
    // online only shadows (ev.io's own settings turn those off): hiding the map, effects (smoke), pickups,
    // name tags or skins' colours could show more than ev.io does
    perf(m: Omit<Extract<RenderIn, { type: "perf" }>, "type">) { if ((gate.network || config.player) && Object.keys(m).some((k) => k !== "shadows")) throw new Error("online only shadows can be set"); send({ type: "perf", ...m }); },
    keys: () => ({ ...reader.config.keyCodeToActionMap }),
    takeover(on: boolean) { if (on) askTakeover(); else giveBack("asked"); },
    get socket() { return gate.network ? "network" : gate.local ? "local" : "none"; },
    get takeoverState() { return { on: gate.on, note: takeoverNote, stats: takeoverStats }; },
  };
}

/** ev.io's HUD icons (SVG, which only the page can decode), at the display's resolution. */
async function hudImages(): Promise<Extract<HudIn, { type: "images" }>> {
  const base = location.origin + "/dist/1-7-1/public/icons/new_abilities_square/", scale = Math.min(devicePixelRatio, 2);
  const bitmap = async (url: string, width: number) => {
    // onload: img.decode() refuses these SVGs on ev.io's page ("cannot be decoded"), loading them works
    const img = new Image();
    await new Promise((ok, fail) => { img.onload = ok; img.onerror = fail; img.src = url; });
    const ratio = img.naturalWidth > 0 ? img.naturalHeight / img.naturalWidth : 1;
    return createImageBitmap(img, { resizeWidth: Math.round(width * scale), resizeHeight: Math.round(width * ratio * scale), resizeQuality: "high" });
  };
  const abilities: Record<string, { l0: ImageBitmap; l1: ImageBitmap }> = {};
  await Promise.all(ABILITIES.map(async (a) => {
    try { abilities[a.icon] = { l0: await bitmap(base + a.icon + "_l0.svg", 50), l1: await bitmap(base + a.icon + "_l1.svg", 50) }; } catch { /* no icon */ }
  }));
  const bullets = await bitmap(base + "bullets.svg", 30).catch(() => null);
  return { type: "images", abilities, bullets };
}

start().catch((e) => { dead = true; early.length = earlySockets.length = 0; remote.lost(); config.failed?.(String(e?.message ?? e)); g.__evioClientError = String(e?.stack ?? e); console.error("[evio-client]", e); });

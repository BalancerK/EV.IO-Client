// In-page client (ev.io's page, main world). Runs before ev.io's code: installs the socket tap at
// once, then starts the net and render workers and shows our drawing of the live game beside ev.io's.
//   F9: picture-in-picture -> full (over ev.io's canvas, input still goes to ev.io) -> hidden
//
// Configuration (set before this script): globalThis.__EVIO_CLIENT__ = {
//   workers:      { "live-worker.js": source, "render-worker.js": source }: the workers' code itself
//                 (preferred: the page then loads nothing from anywhere else)
//   codeBase:     otherwise, where those files are served (dev server; the browser may ask for
//                 permission to reach the local network)
//   mirrorCamera: draw from ev.io's camera (needs a harness that exposes it as __evioCam)
//   debugBodies:  keep every decoded state body in __evioClientBodies (decoder checks)
//   mode:         "pip" | "full" | "off" }
// Later the UI Enhancer 4.0 loads this from its own files instead of codeBase.
import { installSocketTap, type TapEvent } from "../../packages/client/src/socket-tap.ts";
import type { RenderIn, RenderStats } from "../../packages/render/src/worker.ts";

type Mode = "pip" | "full" | "off";
const g = globalThis as any;
const config = { codeBase: "http://127.0.0.1:5178/", mirrorCamera: false, debugBodies: false, mode: "pip" as Mode, ...(g.__EVIO_CLIENT__ ?? {}) };

let net: Worker | null = null;
// the UI Enhancer's asset cache setting (its Lobbies panel toggle)
const rawCacheOn = () => { try { return localStorage.getItem("evioAssetCache") !== "0"; } catch { return true; } };
const early: TapEvent[] = [];
const forward = (e: TapEvent) => net!.postMessage({ type: "tap", event: e }, e.kind === "binary" ? [e.data] : []);
installSocketTap((e) => (net ? forward(e) : early.push(e)));

const bodies: unknown[] = (g.__evioClientBodies = []);
let renderStats: RenderStats | null = null, liveStats: any = null;

async function workerFrom(name: string): Promise<Worker> {
  const code: string = config.workers?.[name] ?? (await (await fetch(config.codeBase + name)).text());
  return new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), { type: "module", name });
}

async function start() {
  const [netWorker, render] = await Promise.all([workerFrom("live-worker.js"), workerFrom("render-worker.js")]);
  net = netWorker;
  const channel = new MessageChannel();
  net.postMessage({ type: "start", port: channel.port2 }, [channel.port2]);
  if (config.debugBodies) net.postMessage({ type: "debug", bodies: true });
  for (const e of early.splice(0)) forward(e);
  let playersReply: ((list: unknown[]) => void) | null = null;
  let probeReply: ((v: unknown) => void) | null = null;
  net.onmessage = (ev) => {
    if (ev.data.type === "body") bodies.push(ev.data.body);
    else if (ev.data.type === "players") { playersReply?.(ev.data.list); playersReply = null; }
    else if (ev.data.type === "live") liveStats = ev.data;
  };

  const canvas = document.createElement("canvas");
  canvas.id = "evio-client-canvas";
  const label = document.createElement("div");
  label.id = "evio-client-label";
  Object.assign(label.style, { position: "fixed", zIndex: "2147483647", font: "11px/1.4 ui-monospace, Consolas, monospace", color: "#fff", background: "rgba(0,0,0,.55)", padding: "2px 6px", pointerEvents: "none", whiteSpace: "pre" });
  // started at document start: the workers can be ready before the page has its document
  while (!document.documentElement) await new Promise((r) => setTimeout(r, 10));
  document.documentElement.append(canvas, label);
  let mode: Mode = config.mode;
  const layout = () => {
    const full = mode === "full";
    Object.assign(canvas.style, {
      position: "fixed", zIndex: "2147483646", pointerEvents: "none", opacity: mode === "off" ? "0" : "1",
      left: full ? "0" : "auto", top: full ? "0" : "auto", right: full ? "auto" : "12px", bottom: full ? "auto" : "12px",
      width: full ? "100vw" : "36vw", height: full ? "100vh" : "calc(36vw * 9 / 16)", border: full ? "none" : "1px solid rgba(255,255,255,.4)",
    });
    Object.assign(label.style, { display: mode === "off" ? "none" : "block", right: full ? "auto" : "12px", left: full ? "8px" : "auto", top: full ? "8px" : "auto", bottom: full ? "auto" : `calc(36vw * 9 / 16 + 16px)` });
  };
  layout();
  addEventListener("keydown", (e) => { if (e.code === "F9") { mode = mode === "pip" ? "full" : mode === "full" ? "off" : "pip"; layout(); } }, true);

  const send = (m: RenderIn, t: Transferable[] = []) => render.postMessage(m, t);
  const size = () => ({ width: Math.max(1, canvas.clientWidth), height: Math.max(1, canvas.clientHeight), dpr: Math.min(devicePixelRatio, 2) });
  const offscreen = canvas.transferControlToOffscreen();
  send({ type: "init", canvas: offscreen, ...size(), assetBase: location.origin, world: channel.port1, forceWebGL: false, shadows: true, rawCache: rawCacheOn() }, [offscreen, channel.port1]);
  new ResizeObserver(() => send({ type: "resize", ...size() })).observe(canvas);
  render.onmessage = (ev) => {
    if (ev.data.type === "stats") renderStats = ev.data;
    if (ev.data.type === "error") g.__evioClientError = ev.data.message;
    if (ev.data.type === "probe") { probeReply?.(ev.data); probeReply = null; return; }
    const s = renderStats, l = liveStats;
    label.textContent = `EV.IO Client · ${s ? `${s.backend} ${s.fps} fps ${s.frameMs} ms · ${s.map || "no map"} · ${s.players} players · ${s.status}` : "starting"}` +
      (l ? `\nlive: ${l.packets} packets · scans stopped ${l.scansStopped} · you ${l.localId ?? "?"}` : "\nlive: waiting for the game socket") + "   [F9]";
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
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  g.__evioClient = {
    get stats() { return { render: renderStats, live: liveStats }; },
    setMode(m: Mode) { mode = m; layout(); },
    players: () => new Promise((r) => { playersReply = r; net!.postMessage({ type: "players" }); }),
    camera(m: Omit<Extract<RenderIn, { type: "camera" }>, "type">) { send({ type: "camera", ...m }); },
    probe: () => new Promise((r) => { probeReply = r; send({ type: "probe" }); }),
  };
}

start().catch((e) => { g.__evioClientError = String(e?.stack ?? e); console.error("[evio-client]", e); });

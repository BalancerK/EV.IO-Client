// Viewer page: the main thread only wires the workers together and forwards input.
//   net worker (replay)  --MessagePort, transferred snapshots-->  render worker (OffscreenCanvas)
import type { RenderIn, RenderStats } from "../../packages/render/src/worker.ts";

const params = new URLSearchParams(location.search);
const canvas = document.getElementById("view") as HTMLCanvasElement;
const overlay = document.getElementById("stats")!;
const render = new Worker("./render-worker.js", { type: "module" });
const net = new Worker("./replay-worker.js", { type: "module" });
const channel = new MessageChannel();

const sendRender = (m: RenderIn, transfer: Transferable[] = []) => render.postMessage(m, transfer);
const size = () => ({ width: canvas.clientWidth, height: canvas.clientHeight, dpr: Math.min(devicePixelRatio, 2) });

const offscreen = canvas.transferControlToOffscreen();
sendRender({ type: "init", canvas: offscreen, ...size(), assetBase: "/ev", world: channel.port1, forceWebGL: params.has("webgl"), antialias: !params.has("noaa"), shadows: !params.has("noshadows"), mapOverride: params.get("map") ?? undefined, gpuTiming: params.has("perf") }, [offscreen, channel.port1]);
net.postMessage({ type: "start", fixtureUrl: "/fixture.json", weaponsUrl: "/weapons.json", port: channel.port2, speed: Number(params.get("speed") ?? 1), testZone: params.has("zone") }, [channel.port2]);

let last: RenderStats | null = null, replay = "";
const show = () => {
  const s = last;
  overlay.textContent = s
    ? `${s.backend} · ${s.fps} fps · render ${s.frameMs} ms · ${s.drawCalls} draws · ${(s.triangles / 1000).toFixed(0)}k tris\n` +
      `${s.map} · ${s.players} players · ${s.status} · camera ${s.mode}${s.following ? " → " + s.following : ""}\n${replay}\n` +
      `[V] camera  [ / ] player  drag: look  wheel: zoom  WASD (free)`
    : "starting…";
  (window as any).__viewerStats = s;
};
const probes: ((d: unknown) => void)[] = [];
render.onmessage = (e) => {
  if (e.data.type === "stats") { last = e.data; show(); }
  if (e.data.type === "probe") { for (const f of probes) f(e.data); probes.length = 0; }
  if (e.data.type === "error") { overlay.textContent = "render worker: " + e.data.message; (window as any).__viewerError = e.data.message; }
};
net.onmessage = (e) => {
  if (e.data.type === "replay") replay = `replay packet ${e.data.packet}/${e.data.of} · scans stopped ${e.data.scansStopped}`;
  if (e.data.type === "error") { overlay.textContent = "net worker: " + e.data.message; (window as any).__viewerError = e.data.message; }
};

new ResizeObserver(() => sendRender({ type: "resize", ...size() })).observe(canvas);
const modes = ["follow", "first", "free"] as const;
let mode = 0;
addEventListener("keydown", (e) => {
  if (e.key === "v" || e.key === "V") { mode = (mode + 1) % modes.length; sendRender({ type: "camera", mode: modes[mode] }); }
  if (e.key === "]") sendRender({ type: "camera", next: 1 });
  if (e.key === "[") sendRender({ type: "camera", next: -1 });
  const k: Record<string, [number, number, number]> = { w: [0, 0, -2], s: [0, 0, 2], a: [-2, 0, 0], d: [2, 0, 0], q: [0, -2, 0], e: [0, 2, 0] };
  if (k[e.key]) sendRender({ type: "camera", move: k[e.key] });
});
let drag = false;
canvas.addEventListener("pointerdown", () => (drag = true));
addEventListener("pointerup", () => (drag = false));
addEventListener("pointermove", (e) => { if (drag) sendRender({ type: "camera", dx: e.movementX, dy: e.movementY }); });
canvas.addEventListener("wheel", (e) => { e.preventDefault(); sendRender({ type: "camera", zoom: e.deltaY }); }, { passive: false });
(window as any).__viewer = {
  camera: (m: Omit<Extract<RenderIn, { type: "camera" }>, "type">) => sendRender({ type: "camera", ...m }),
  view: (settings: Extract<RenderIn, { type: "view" }>["settings"]) => sendRender({ type: "view", settings }),
  perf: (m: Omit<Extract<RenderIn, { type: "perf" }>, "type">) => sendRender({ type: "perf", ...m }),
  /** what is drawn right now (checks) */
  probe: () => new Promise((resolve) => { probes.push(resolve); sendRender({ type: "probe" }); }),
};

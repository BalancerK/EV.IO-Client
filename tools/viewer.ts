// Development viewer: builds apps/viewer and serves it on http://127.0.0.1:5178
//
//   node tools/viewer.ts            build, watch and serve
//   node tools/viewer.ts --build    build once (dist/viewer)
//
// /fixture.json   the recorded match (packages/protocol/test/fixtures)
// /weapons.json   the weapon list the recording was played with (the UI Enhancer sim's own copy of
//                 ev.io's list; read from EVIO_UI_ENHANCER, kept in work/weapons.json, never committed)
// /ev/<path>      ev.io model and map files, fetched once from ev.io into work/assets (local cache,
//                 gitignored, never committed or shipped). Only ev.io's model formats are passed.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import * as esbuild from "esbuild";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, "dist/viewer");
const cacheDir = path.join(root, "work/assets");
const fixture = path.join(root, "packages/protocol/test/fixtures/custom-lobby-1-7-1.json.gz");
const weaponsCache = path.join(root, "work/weapons.json");
const uiEnhancer = process.env.EVIO_UI_ENHANCER ?? path.join(root, "../research-notes/EV.IO UI Enhancer");
function weaponList(): Buffer | null {
  if (!fs.existsSync(weaponsCache)) {
    const src = path.join(uiEnhancer, "sim/weapons.json");
    if (!fs.existsSync(src)) return null;
    fs.mkdirSync(path.dirname(weaponsCache), { recursive: true });
    fs.copyFileSync(src, weaponsCache);
  }
  return fs.readFileSync(weaponsCache);
}
const port = Number(process.env.VIEWER_PORT ?? 5178);

// three/addons import "three"; point it at the WebGPU build so there is one copy of three.
const threeWebGPU: esbuild.Plugin = {
  name: "three-webgpu",
  setup(b) {
    b.onResolve({ filter: /^three$/ }, () => ({ path: path.join(root, "node_modules/three/build/three.webgpu.js") }));
  },
};
const options: esbuild.BuildOptions = {
  entryPoints: {
    "main": path.join(root, "apps/viewer/main.ts"),
    "models": path.join(root, "apps/viewer/models.ts"),
    "render-worker": path.join(root, "packages/render/src/worker.ts"),
    "replay-worker": path.join(root, "packages/client/src/replay-worker.ts"),
    "live-worker": path.join(root, "packages/client/src/live-worker.ts"),
    "hud-worker": path.join(root, "packages/hud/src/worker.ts"),
  },
  outdir: out, bundle: true, format: "esm", target: "es2022", sourcemap: true, minify: false,
  plugins: [threeWebGPU], logLevel: "info",
};

// The in-page client (apps/overlay): one classic script, injected into ev.io's page before ev.io runs.
const overlay: esbuild.BuildOptions = {
  entryPoints: { "overlay": path.join(root, "apps/overlay/main.ts") },
  outdir: out, bundle: true, format: "iife", target: "es2022", sourcemap: false, minify: false, logLevel: "info",
};

fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(path.join(root, "apps/viewer/index.html"), path.join(out, "index.html"));
fs.copyFileSync(path.join(root, "apps/viewer/models.html"), path.join(out, "models.html"));

if (process.argv.includes("--build")) {
  await Promise.all([esbuild.build(options), esbuild.build(overlay)]);
  process.exit(0);
}
const ctx = await esbuild.context(options);
await ctx.watch();
const overlayCtx = await esbuild.context(overlay);
await overlayCtx.watch();

const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".map": "application/json", ".json": "application/json" };
// ev.io's public skin and billboard lists, and the billboard images, too
const MODEL = /^\/(all-skins|billboards|sites\/default\/files\/billboards\/[^?#\/]+\.(jpe?g|png)|(sites\/default\/files|dist\/[\w.-]+\/public\/data)\/[^?#]+\.(evmap|evskin|evanim|evobj)|dist\/[\w.-]+\/public\/img\/[\w.-]+\.png)$/;
const inflight = new Map<string, Promise<Buffer>>();

async function evAsset(p: string): Promise<Buffer> {
  const file = path.join(cacheDir, decodeURIComponent(p).replace(/[^\w.-]+/g, "_"));
  if (fs.existsSync(file)) return fs.readFileSync(file);
  let job = inflight.get(file);
  if (!job) {
    job = (async () => {
      const res = await fetch("https://ev.io" + p, { headers: { "user-agent": "Mozilla/5.0 (EV.IO Client dev viewer)" } });
      if (!res.ok) throw Object.assign(new Error(`ev.io ${res.status}`), { status: res.status });
      const buf = Buffer.from(await res.arrayBuffer());
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(file, buf);
      return buf;
    })().finally(() => inflight.delete(file));
    inflight.set(file, job);
  }
  return job;
}

http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  // ev.io's page loads the overlay's workers from here (dev only)
  if (req.headers.origin === "https://ev.io") {
    res.setHeader("access-control-allow-origin", "https://ev.io");
    res.setHeader("access-control-allow-private-network", "true");
  }
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
  try {
    if (url.pathname === "/fixture.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(zlib.gunzipSync(fs.readFileSync(fixture)));
    } else if (url.pathname === "/weapons.json") {
      const b = weaponList();
      if (!b) { res.writeHead(404); res.end("no weapon list (set EVIO_UI_ENHANCER)"); return; }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(b);
    } else if (url.pathname.startsWith("/ev/")) {
      const p = url.pathname.slice(3);
      if (!MODEL.test(p)) { res.writeHead(403); res.end("only ev.io model files, lists and billboard images"); return; }
      const body = await evAsset(p);
      res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
      res.end(body);
    } else {
      const f = path.join(out, url.pathname === "/" ? "index.html" : path.normalize(url.pathname));
      if (!f.startsWith(out) || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "content-type": types[path.extname(f)] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(fs.readFileSync(f));
    }
  } catch (e) {
    res.writeHead((e as { status?: number }).status ?? 500);
    res.end(String(e));
  }
}).listen(port, "127.0.0.1", () => console.log(`viewer: http://127.0.0.1:${port}/`));

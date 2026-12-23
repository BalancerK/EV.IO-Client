// Builds the client into the UI Enhancer's webgpu/ folder (minified, licences kept).
//   node tools/build-extension.ts        EVIO_UI_ENHANCER: the extension's folder
import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { root, enhancer } from "./harness.ts";

const out = path.join(enhancer, "webgpu");
const common: esbuild.BuildOptions = { outdir: out, bundle: true, target: "es2022", minify: true, sourcemap: false, legalComments: "eof", logLevel: "warning" };
await Promise.all([
  esbuild.build({ ...common, entryPoints: { "client": path.join(root, "apps/extension/main.ts") }, format: "iife" }),
  esbuild.build({
    ...common, format: "esm",
    entryPoints: {
      "render-worker": path.join(root, "packages/render/src/worker.ts"),
      "live-worker": path.join(root, "packages/client/src/live-worker.ts"),
      "hud-worker": path.join(root, "packages/hud/src/worker.ts"),
    },
    // three/addons import "three": the WebGPU build, so there is one copy of three
    plugins: [{ name: "three-webgpu", setup(b) { b.onResolve({ filter: /^three$/ }, () => ({ path: path.join(root, "node_modules/three/build/three.webgpu.js") })); } }],
  }),
]);
for (const f of fs.readdirSync(out)) console.log(`webgpu/${f}: ${(fs.statSync(path.join(out, f)).size / 1024).toFixed(0)} KB`);

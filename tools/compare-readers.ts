// Checks packages/assets/src/evformat.ts against ev.io's own readers on real files.
//
//   node tools/compare-readers.ts [bundle.js]      (default: ../renderer-tests/snapshot/bundle.js)
//
// ev.io's BinaryBufferReader and readEV*File module are taken from the bundle at run time and run
// here with three.js; nothing of them is stored. Asset files are fetched from ev.io once, like the
// game fetches them, into work/assets (gitignored; local only, never committed).
import fs from "node:fs";
import path from "node:path";
import * as acorn from "acorn";
import * as THREE from "three";
import { readMapFile, readObjectModel, readSkinnedModel, readAnimationFile, BinaryReader } from "../packages/assets/src/evformat.ts";

const root = path.resolve(import.meta.dirname, "..");
const bundlePath = process.argv[2] || path.resolve(root, "../renderer-tests/snapshot/bundle.js");
const enhancerMaps = path.resolve(root, "../research-notes/EV.IO UI Enhancer/sim/maps.json");

// 1) ev.io's reader modules, evaluated with three.js as `wd`
const source = fs.readFileSync(bundlePath, "utf8");
const moduleFn = (marker: string) => {
  const at = source.indexOf(marker);
  if (at < 0) throw new Error("module not found: " + marker);
  const start = source.lastIndexOf("(function(e,t){", at) + 1;
  const node = acorn.parseExpressionAt(source, start, { ecmaVersion: "latest" });
  const exports: any = {};
  new Function("wd", "return (" + source.slice(node.start, node.end) + ")")(THREE)({ exports }, exports);
  return exports;
};
const evioBinary = moduleFn("t.BinaryBufferReader=void 0");
const evioReaders = moduleFn("t.readEVMapFile=t.readEVAiNavNode");

// 2) files
const files: string[] = [
  "/sites/default/files/skins/default_2.evskin", "/sites/default/files/skins/drifter.evskin", "/sites/default/files/skins/zombiebot_0.evskin",
  "/sites/default/files/animations/male_2.evanim",
  "/sites/default/files/weapon_models/_Auto_Rifle_Original_1.evobj", "/sites/default/files/weapon_models/Shotgun_new_default.evobj",
  "/sites/default/files/weapon_models/_Sniper_Rifle_ORIGINAL_0.evobj", "/sites/default/files/weapon_models/laserrifle-default11_1.evobj",
  "/sites/default/files/weapon_models/_Rocket_Launcher_Original.evobj", "/sites/default/files/weapon_skin_models/RocketLR.evobj",
  "/dist/1-7-1/public/data/leftarm.evobj", "/dist/1-7-1/public/data/rightarm.evobj", "/dist/1-7-1/public/data/flag.evobj", "/dist/1-7-1/public/data/ammobox.evobj",
];
if (fs.existsSync(enhancerMaps)) {
  const maps = [...new Set(fs.readFileSync(enhancerMaps, "utf8").match(/\/sites\/default\/files\/maps\/[^"\\]*\.evmap/g) || [])];
  files.push(...maps.filter((_, i) => i % 4 === 0)); // a spread of old and new maps
}
const cacheDir = path.join(root, "work/assets");
fs.mkdirSync(cacheDir, { recursive: true });
async function load(url: string): Promise<Uint8Array> {
  const file = path.join(cacheDir, decodeURIComponent(url).replace(/[^\w.-]+/g, "_"));
  if (fs.existsSync(file)) return new Uint8Array(fs.readFileSync(file));
  const res = await fetch("https://ev.io" + url, { headers: { "user-agent": "Mozilla/5.0 (asset reader check)" } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  fs.writeFileSync(file, bytes);
  return bytes;
}

// 3) compare
const norm = (v: any): any => {
  if (v === null || typeof v !== "object") return v;
  if (ArrayBuffer.isView(v)) return v;
  if (v.isVector3) return { x: v.x, y: v.y, z: v.z };
  if (v.isVector4 || v.isQuaternion) return { x: v.x, y: v.y, z: v.z, w: v.w };
  if (v.isColor) return { r: v.r, g: v.g, b: v.b };
  if (v.isMatrix4) return [...v.elements];
  if (v.isSphericalHarmonics3) return { coefficients: v.coefficients.map(norm) };
  if (Array.isArray(v)) return v.map(norm);
  const o: any = {};
  for (const k of Object.keys(v)) o[k] = norm(v[k]);
  return o;
};
// Our textures are bytes; ev.io's are data URLs.
const ours = (v: any): any => {
  if (v && typeof v === "object" && !ArrayBuffer.isView(v)) {
    if ((v.format === "png" || v.format === "jpeg") && v.bytes instanceof Uint8Array) return `data:image/${v.format};base64,` + Buffer.from(v.bytes).toString("base64");
    if (Array.isArray(v)) return v.map(ours);
    const o: any = {}; for (const k of Object.keys(v)) o[k] = ours(v[k]); return o;
  }
  return v;
};
const same = (a: number, b: number) => a === b || (Number.isNaN(a) && Number.isNaN(b));
function diff(a: any, b: any, at: string, out: string[]) {
  if (out.length >= 10) return;
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    const x = a as any, y = b as any;
    if (!x || !y || x.constructor !== y.constructor || x.length !== y.length) { out.push(`${at}: ${x?.constructor?.name}[${x?.length}] vs ${y?.constructor?.name}[${y?.length}]`); return; }
    for (let i = 0; i < x.length; i++) if (!same(x[i], y[i])) { out.push(`${at}[${i}]: ${x[i]} vs ${y[i]}`); return; }
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[k], b[k], `${at}.${k}`, out);
    return;
  }
  if (typeof a === "number" && typeof b === "number" ? !same(a, b) : a !== b) out.push(`${at}: ${String(a).slice(0, 60)} vs ${String(b).slice(0, 60)}`);
}

const kinds: Record<string, [(b: Uint8Array) => any, (r: any, url: string) => any]> = {
  evmap: [readMapFile, (r) => evioReaders.readEVMapFile(r)],
  evobj: [readObjectModel, (r) => evioReaders.readEVObjectModelFile(r)],
  evskin: [readSkinnedModel, (r, url) => evioReaders.readEVSkinnedModelFile(r, url)],
  evanim: [readAnimationFile, (r) => evioReaders.readEVSkinnedAnimationFile(r)],
};
let pass = 0, fail = 0;
for (const url of files) {
  const ext = url.split(".").pop()!;
  let bytes: Uint8Array;
  try { bytes = await load(url); } catch (e) { console.log("SKIP", url, String(e)); continue; }
  const [mine, theirs] = kinds[ext];
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const ref = new evioBinary.BinaryBufferReader(buffer);
  const attempt = (f: () => any) => { try { return { value: f() }; } catch (e) { return { error: String((e as Error).message).slice(0, 80) }; } };
  const theirResult = attempt(() => norm(theirs(ref, url))), ourResult = attempt(() => ours(mine(bytes)));
  if ("error" in theirResult || "error" in ourResult) {
    const agree = "error" in theirResult && "error" in ourResult;
    agree ? pass++ : fail++;
    console.log(agree ? "same" : "DIFF", url, "rejected by", "error" in theirResult ? "ev.io" : "-", "/", "error" in ourResult ? "ours" : "-", "|", (theirResult as any).error ?? (ourResult as any).error, "| first bytes", Buffer.from(bytes.subarray(0, 8)).toString("hex"));
    continue;
  }
  const expected = theirResult.value, got = ourResult.value;
  const out: string[] = [];
  diff(got, expected, ext, out);
  const tail = bytes.length - ref._index;
  if (out.length) { fail++; console.log("DIFF", url, (bytes.length / 1024).toFixed(0) + " KB"); for (const d of out) console.log("   ", d); }
  else { pass++; console.log("same", url, (bytes.length / 1024).toFixed(0) + " KB", tail ? `(${tail} trailing bytes ev.io leaves unread)` : ""); }
}
console.log(`\n${pass} identical, ${fail} different`);
void BinaryReader;

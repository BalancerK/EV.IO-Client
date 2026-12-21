// Compares two screenshots: sample points and whole-image mean colour / mean absolute difference.
//   node tools/image-diff.ts a.png b.png [x,y ...]
import fs from "node:fs";
import { PNG } from "pngjs";

export function load(file: string): PNG { return PNG.sync.read(fs.readFileSync(file)); }
export function px(img: PNG, x: number, y: number): [number, number, number] { const i = (img.width * y + x) * 4; return [img.data[i], img.data[i + 1], img.data[i + 2]]; }

/** Mean colour of each image and mean absolute per-channel difference (0..255), skipping a mask. */
export function compare(a: PNG, b: PNG, skip?: (x: number, y: number) => boolean) {
  let n = 0; const ma = [0, 0, 0], mb = [0, 0, 0]; let mad = 0;
  for (let y = 0; y < Math.min(a.height, b.height); y += 2) for (let x = 0; x < Math.min(a.width, b.width); x += 2) {
    if (skip?.(x, y)) continue;
    const p = px(a, x, y), q = px(b, x, y);
    for (let c = 0; c < 3; c++) { ma[c] += p[c]; mb[c] += q[c]; mad += Math.abs(p[c] - q[c]); }
    n++;
  }
  return { meanA: ma.map((v) => +(v / n).toFixed(1)), meanB: mb.map((v) => +(v / n).toFixed(1)), meanAbsDiff: +(mad / n / 3).toFixed(2) };
}

if (import.meta.main) {
  const [fa, fb, ...pts] = process.argv.slice(2);
  const a = load(fa), b = load(fb);
  for (const p of pts) { const [x, y] = p.split(",").map(Number); const pa = px(a, x, y), pb = px(b, x, y); console.log(p.padEnd(9), "a", pa, "b", pb, "ratio", pb.map((v, i) => +(v / Math.max(pa[i], 1)).toFixed(2))); }
  console.log(compare(a, b));
}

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

/** Pixels that differ between two drawings of the same view (e.g. with and without players). */
export function changed(a: PNG, b: PNG, skip?: (x: number, y: number) => boolean, threshold = 24): Uint8Array {
  const m = new Uint8Array(a.width * a.height);
  for (let y = 0; y < a.height; y++) for (let x = 0; x < a.width; x++) {
    if (skip?.(x, y)) continue;
    const p = px(a, x, y), q = px(b, x, y);
    if (Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2])) > threshold) m[y * a.width + x] = 1;
  }
  return m;
}

/** Overlap of two masks: intersection over union, pixel counts and centroids. */
export function overlap(a: Uint8Array, b: Uint8Array, width: number) {
  let i = 0, u = 0, na = 0, nb = 0, ax = 0, ay = 0, bx = 0, by = 0;
  for (let k = 0; k < a.length; k++) {
    const x = k % width, y = (k / width) | 0;
    if (a[k]) { na++; ax += x; ay += y; }
    if (b[k]) { nb++; bx += x; by += y; }
    if (a[k] && b[k]) i++;
    if (a[k] || b[k]) u++;
  }
  const c = (sx: number, sy: number, n: number) => (n ? [Math.round(sx / n), Math.round(sy / n)] : null);
  return { iou: u ? +(i / u).toFixed(3) : 1, pixelsA: na, pixelsB: nb, centroidA: c(ax, ay, na), centroidB: c(bx, by, nb) };
}

/** Connected blobs (8-neighbour) of a mask: a label per pixel (0 = none) and the blob count. */
function blobs(m: Uint8Array, width: number): { label: Int32Array; count: number } {
  const label = new Int32Array(m.length), stack: number[] = [];
  let count = 0;
  for (let k = 0; k < m.length; k++) {
    if (!m[k] || label[k]) continue;
    label[k] = ++count; stack.push(k);
    while (stack.length) {
      const q = stack.pop()!, x = q % width, y = (q / width) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy, n = ny * width + nx;
        if (nx < 0 || nx >= width || ny < 0 || n >= m.length || !m[n] || label[n]) continue;
        label[n] = count; stack.push(n);
      }
    }
  }
  return { label, count };
}

/**
 * Overlap of the blobs that touch the other mask (within `reach` pixels): the same objects drawn on
 * both sides. Blobs that touch nothing on the other side are counted apart, as unmatched pixels.
 */
export function matchedOverlap(a: Uint8Array, b: Uint8Array, width: number, reach = 6) {
  const near = (m: Uint8Array) => {
    // dilate by reach (two separable passes)
    const h = new Uint8Array(m.length), out = new Uint8Array(m.length);
    for (let k = 0; k < m.length; k++) if (m[k]) { const x = k % width; for (let d = -reach; d <= reach; d++) if (x + d >= 0 && x + d < width) h[k + d] = 1; }
    for (let k = 0; k < m.length; k++) if (h[k]) for (let d = -reach; d <= reach; d++) { const n = k + d * width; if (n >= 0 && n < m.length) out[n] = 1; }
    return out;
  };
  const keep = (m: Uint8Array, other: Uint8Array) => {
    const { label, count } = blobs(m, width), touches = new Uint8Array(count + 1), on = near(other);
    for (let k = 0; k < m.length; k++) if (label[k] && on[k]) touches[label[k]] = 1;
    const kept = new Uint8Array(m.length);
    let unmatched = 0;
    for (let k = 0; k < m.length; k++) if (label[k]) { if (touches[label[k]]) kept[k] = 1; else unmatched++; }
    return { kept, unmatched };
  };
  const ka = keep(a, b), kb = keep(b, a);
  return { ...overlap(ka.kept, kb.kept, width), unmatchedA: ka.unmatched, unmatchedB: kb.unmatched };
}

/** Writes a mask comparison: red = only a, blue = only b, white = both. */
export function writeMasks(file: string, a: Uint8Array, b: Uint8Array, width: number, height: number) {
  const img = new PNG({ width, height });
  for (let k = 0; k < a.length; k++) {
    img.data[k * 4] = a[k] ? 255 : 0; img.data[k * 4 + 1] = a[k] && b[k] ? 255 : 0; img.data[k * 4 + 2] = b[k] ? 255 : 0; img.data[k * 4 + 3] = 255;
  }
  fs.writeFileSync(file, PNG.sync.write(img));
}

if (import.meta.main) {
  const [fa, fb, ...pts] = process.argv.slice(2);
  const a = load(fa), b = load(fb);
  for (const p of pts) { const [x, y] = p.split(",").map(Number); const pa = px(a, x, y), pb = px(b, x, y); console.log(p.padEnd(9), "a", pa, "b", pb, "ratio", pb.map((v, i) => +(v / Math.max(pa[i], 1)).toFixed(2))); }
  console.log(compare(a, b));
}

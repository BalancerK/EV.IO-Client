// Wrapped around WebGPU inside our render worker by gpu-traffic.ts and takeover-check.ts (EVIO_TRAFFIC=1); never shipped.
export const HOOK = `(() => {
  if (typeof GPUDevice === "undefined") return;
  const BPP = { "depth24plus": 4, "depth32float": 4, "depth16unorm": 2, "depth24plus-stencil8": 4, "rgba16float": 8, "rgba32float": 16, "rg16float": 4, "r32float": 4, "rg32float": 8, "r16float": 2, "r8unorm": 1, "rg8unorm": 2, "bc1-rgba-unorm": .5, "bc7-rgba-unorm": 1, "bc3-rgba-unorm": 1, "bc7-rgba-unorm-srgb": 1 };
  const bpp = (f) => BPP[f] ?? 4, T = new WeakMap(), V = new WeakMap(), P = new WeakMap(), held = new Map(), bufs = new Map();
  let id = 0, on = false, frames = 0, qs = null, rb = null, map = null, busy = false, n = 0, slots = [];
  const passes = new Map(), up = new Map(), add = (m, k, v) => { const e = m.get(k) ?? { n: 0 }; e.n++; for (const q in v) e[q] = (e[q] ?? 0) + v[q]; m.set(k, e); };
  const wrap = (o, k, f) => { const was = o[k]; o[k] = function (...a) { return f.call(this, (...b) => was.apply(this, b), ...a); }; };
  const dim = (s) => Array.isArray(s) ? [s[0], s[1] ?? 1, s[2] ?? 1] : [s.width, s.height ?? 1, s.depthOrArrayLayers ?? 1];
  wrap(GPUDevice.prototype, "createTexture", function (was, d) {
    const t = was(d), [w, h, z] = dim(d.size), s = d.sampleCount ?? 1, mips = d.mipLevelCount ?? 1;
    const bytes = w * h * z * bpp(d.format) * s * (mips > 1 ? 4 / 3 : 1), i = { id: ++id, w, h, z, s, mips, format: d.format, label: d.label || "", bytes, target: !!(d.usage & 16) };
    T.set(t, i); held.set(i.id, i); return t; });
  wrap(GPUTexture.prototype, "destroy", function (was) { const i = T.get(this); if (i) held.delete(i.id); return was(); });
  wrap(GPUTexture.prototype, "createView", function (was, d) { const v = was(d); V.set(v, [T.get(this) ?? { w: this.width, h: this.height, s: this.sampleCount, format: this.format, label: "canvas", canvas: 1 }, d?.baseMipLevel ?? 0]); return v; });
  wrap(GPUDevice.prototype, "createBuffer", function (was, d) { const b = was(d); bufs.set(b, d.size); return b; });
  wrap(GPUBuffer.prototype, "destroy", function (was) { bufs.delete(this); return was(); });
  wrap(GPUQueue.prototype, "writeBuffer", function (was, b, o, data, s, size) { if (on) { const el = data.BYTES_PER_ELEMENT ?? 1; add(up, "buffer " + (b.label || "?") + " of " + b.size, { bytes: size === undefined ? data.byteLength - (s ?? 0) * el : size * el }); } return was(b, o, data, s, size); });
  wrap(GPUQueue.prototype, "writeTexture", function (was, d, data, l, s) { if (on) add(up, "texture " + (d.texture.label || "?") + " " + dim(s).join("x"), { bytes: data.byteLength }); return was(d, data, l, s); });
  wrap(GPUQueue.prototype, "copyExternalImageToTexture", function (was, a, d, s) { if (on) add(up, "image " + (d.texture.label || "?") + " " + dim(s).join("x"), { bytes: dim(s)[0] * dim(s)[1] * bpp(d.texture.format) }); return was(a, d, s); });
  const key = (v, a) => { const [t, m] = V.get(v) ?? [T.get(v) ?? { w: v.width ?? 0, h: v.height ?? 0, s: v.sampleCount ?? 1, format: v.format ?? "?", label: "?" }, 0]; return { px: Math.max(1, t.w >> m) * Math.max(1, t.h >> m), t }; };
  wrap(GPUCommandEncoder.prototype, "beginRenderPass", function (was, d) {
    if (!on) return was(d);
    let bytes = 0; const say = [];
    for (const c of d.colorAttachments ?? []) { if (!c) continue; const { px, t } = key(c.view), b = px * bpp(t.format) * t.s; let x = c.loadOp + "/" + c.storeOp;
      if (c.loadOp === "load") bytes += b; if (c.storeOp === "store") bytes += b; if (c.resolveTarget) { bytes += px * bpp(t.format); x += "/resolve"; }
      say.push(t.w + "x" + t.h + (t.s > 1 ? " x" + t.s : "") + " " + t.format + " " + x); }
    const z = d.depthStencilAttachment; if (z) { const { px, t } = key(z.view), b = px * bpp(t.format) * t.s; if (z.depthLoadOp === "load") bytes += b; if (z.depthStoreOp === "store") bytes += b; say.push(t.w + "x" + t.h + (t.s > 1 ? " x" + t.s : "") + " " + t.format + " " + z.depthLoadOp + "/" + z.depthStoreOp); }
    const k = (d.label || "") + " | " + say.join(" + ");
    add(passes, k, { bytes, draws: 0, tris: 0, ms: 0, timed: 0, bundles: 0 });
    if (qs && !busy && n < 60) { d = { ...d, timestampWrites: { querySet: qs, beginningOfPassWriteIndex: n * 2, endOfPassWriteIndex: n * 2 + 1 } }; slots.push(k); n++; }
    const p = was(d); P.set(p, passes.get(k)); return p; });
  for (const m of ["draw", "drawIndexed"]) wrap(GPURenderPassEncoder.prototype, m, function (was, c, i = 1, ...r) { const e = P.get(this); if (e) { e.draws++; e.tris += c * i / 3; } return was(c, i, ...r); });
  wrap(GPURenderPassEncoder.prototype, "executeBundles", function (was, b) { const e = P.get(this); if (e) e.bundles++; return was(b); });
  let dev = null; wrap(GPUAdapter.prototype, "requestDevice", async function (was, d) { const f = [...(d?.requiredFeatures ?? [])]; if (this.features.has("timestamp-query") && !f.includes("timestamp-query")) f.push("timestamp-query"); dev = await was({ ...d, requiredFeatures: f }); return dev; });
  const raf = self.requestAnimationFrame.bind(self);
  const tick = () => { raf(tick); if (!on || !dev) return; frames++;
    if (!qs && dev.features.has("timestamp-query")) { qs = dev.createQuerySet({ type: "timestamp", count: 128 }); rb = dev.createBuffer({ size: 1024, usage: 0x200 | 4 }); map = dev.createBuffer({ size: 1024, usage: 1 | 8 }); return; }
    if (qs && !busy && n) { busy = true; const got = slots, m = n; slots = []; n = 0; const e = dev.createCommandEncoder(); e.resolveQuerySet(qs, 0, m * 2, rb, 0); e.copyBufferToBuffer(rb, 0, map, 0, 1024); dev.queue.submit([e.finish()]);
      map.mapAsync(1).then(() => { const v = new BigUint64Array(map.getMappedRange()); got.forEach((k, i) => { const p = passes.get(k), ms = Number(v[i * 2 + 1] - v[i * 2]) / 1e6; if (p && ms >= 0 && ms < 100) { p.ms += ms; p.timed++; } }); map.unmap(); busy = false; }, () => { busy = false; }); } };
  raf(tick);
  new BroadcastChannel("traffic").onmessage = (e) => { if (e.data === "start") { passes.clear(); up.clear(); frames = 0; on = true; }
    if (e.data === "stop") { on = false; const c = new BroadcastChannel("traffic-out"); c.postMessage({ frames, passes: [...passes], up: [...up], held: [...held.values()], buffers: [...bufs.values()].reduce((a, b) => a + b, 0), nbuf: bufs.size }); } };
})();\n`;

export function printTraffic(title: string, r: any): void {
  const F = r.frames, kb = (v: number) => v > 1e6 ? (v / 1e6).toFixed(2) + " MB" : (v / 1e3).toFixed(1) + " kB";
  console.log(`== ${title}: ${F} frames`);
  let ms = 0, by = 0;
  for (const [k, v] of (r.passes as [string, any][]).sort((a, c) => c[1].ms / (c[1].timed || 1) * c[1].n - a[1].ms / (a[1].timed || 1) * a[1].n)) { const t = v.ms / (v.timed || 1) * v.n / F; ms += t; by += v.bytes / F;
    console.log(`${t.toFixed(3)} ms  ${(v.n / F).toFixed(2)}/frame  ${kb(v.bytes / F)}  ${(v.draws / F).toFixed(0)} draws  ${(v.tris / F / 1000).toFixed(1)}k tris  ${k}`); }
  console.log(`total: ${ms.toFixed(2)} ms, attachments ${kb(by)} a frame = ${(by * 60 / 1e9).toFixed(2)} GB/s at 60 fps`);
  const ups = (r.up as [string, any][]).sort((a, c) => c[1].bytes - a[1].bytes); console.log(`uploads: ${kb(ups.reduce((s, u) => s + u[1].bytes, 0) / F)} in ${(ups.reduce((s, u) => s + u[1].n, 0) / F).toFixed(1)} calls a frame`);
  for (const [k, v] of ups.slice(0, 14)) console.log(`  ${kb(v.bytes / F)}  ${(v.n / F).toFixed(2)}/frame  ${k}`);
  const tx = r.held as any[], sum = (a: any[]) => a.reduce((s, x) => s + x.bytes, 0), tg = tx.filter((x) => x.target && (x.s > 1 || /depth|float/.test(x.format) || x.mips === 1));
  console.log(`held: textures ${kb(sum(tx))} (${tx.length}), of them targets ${kb(sum(tg))}; buffers ${kb(r.buffers)} (${r.nbuf})`);
  for (const x of [...tx].sort((a, c) => c.bytes - a.bytes).slice(0, 16)) console.log(`  ${kb(x.bytes)}  ${x.w}x${x.h}${x.z > 1 ? "x" + x.z : ""}${x.s > 1 ? " x" + x.s : ""} ${x.format} mips ${x.mips} ${x.label}`);
}

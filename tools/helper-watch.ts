/** Before ev.io's code: counts what its WebGL holds and draws. */
export const WATCH = (helper: boolean) => `{ ${helper ? "globalThis.__EVIO_HELPER__ = Promise.resolve(true);" : ""}
  const gl = globalThis.__gl = { tex: 0, buf: 0, draws: 0 }, L = [globalThis.WebGL2RenderingContext, globalThis.WebGLRenderingContext];
  for (const C of L) { const P = C?.prototype; if (!P) continue; const wrap = (n, f) => { const o = P[n]; if (!o) return; P[n] = function (...a) { try { f(...a); } catch {} return o.apply(this, a); }; };
    wrap("texImage2D", (...a) => { if (a.length >= 9) gl.tex += a[3] * a[4] * 4 * (a[1] === 0 ? 1.33 : 0); else if (a[1] === 0) gl.tex += (a[5]?.width ?? 0) * (a[5]?.height ?? 0) * 4 * 1.33; });
    wrap("texStorage2D", (t, l, f, w, h) => { gl.tex += w * h * 4 * (l > 1 ? 1.33 : 1); });
    wrap("bufferData", (t, d) => { gl.buf += typeof d === "number" ? d : d.byteLength; });
    for (const n of ["drawElements", "drawArrays", "drawElementsInstanced", "drawArraysInstanced"]) wrap(n, () => { gl.draws++; }); } }`;

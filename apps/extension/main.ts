// The client inside the UI Enhancer ("WebGPU accelerator" in its settings): the extension's third content
// script (page's main world, document start). Off, it does nothing at all. On, our client plays from the
// start: no key to press. Built by tools/build-extension.ts into the extension's webgpu/ folder.
//
// The setting is in localStorage because it must be known at once, before ev.io's code runs (the extension's
// own storage answers later, and not in this world). The files' address comes from the extension's content.js.
const w = window as any;
const on = () => { try { return localStorage.getItem("evioWebGPU") === "1"; } catch { return false; } };

if (window === window.top && !w.__EVIO_CLIENT__ && on()) {
  const status = (reason: string) => window.postMessage({ source: "evio-ext-page-hook", type: "webgpu-status", ok: false, reason }, location.origin);
  const base = new Promise<string>((done) => {
    addEventListener("message", (e) => {
      if (e.source !== window || e.origin !== location.origin) return;
      if (e.data?.source === "evio-ext-isolated-relay" && e.data.type === "webgpu-base" && /^[a-z-]+-extension:\/\//.test(e.data.base)) done(e.data.base);
    });
    window.postMessage({ source: "evio-ext-page-hook", type: "webgpu-base-request" }, location.origin);
  });
  // ev.io's other pages (accounts, news) have no game: nothing is started there
  const game = new Promise<void>((done) => {
    const look = () => { if (document.getElementById("canvas")) done(); else if (document.readyState === "loading") setTimeout(look, 20); };
    look();
  });
  const webgpu = async () => {
    const gpu = (navigator as any).gpu;
    const adapter = gpu && await Promise.race([gpu.requestAdapter().catch(() => null), new Promise((r) => setTimeout(r, 8000, null))]);
    if (!adapter) throw new Error("this browser or graphics card has no WebGPU");
  };
  const ready = game.then(webgpu).then(() => base).then((b) => ({ codeBase: b + "webgpu/", physicsBase: b + "sim/" }));
  w.__EVIO_CLIENT__ = { mode: "off", player: true, ready, failed: status };
  void import("../overlay/main.ts");
}

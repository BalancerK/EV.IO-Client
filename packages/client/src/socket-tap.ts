// Page side (ev.io's page, main world): sees ev.io's game socket traffic without changing it.
//
// Installed before ev.io's code runs. Whatever window.WebSocket is now, or becomes later (the UI
// Enhancer assigns its router, which hands ev.io a LocalSimSocket for custom lobbies), is wrapped:
// each game socket gets one extra "message" listener and an "open"/"close" listener. The data is
// copied, never consumed or altered; ev.io's own handlers run as before. Sending is not touched.

export type TapEvent =
  | { kind: "open"; url: string }
  | { kind: "close" }
  | { kind: "text"; data: string }
  | { kind: "binary"; data: ArrayBuffer };

const GAME_SOCKET = [/wss?:\/\/evio-[^/]+\.rivet\.game\/?/i, /wss?:\/\/ev-game-[^/]+\.sslip\.io\/?/i, /wss?:\/\/evio-[^/]+/i];
export const isGameSocketUrl = (url: string) => !url.includes("social.ev.io") && GAME_SOCKET.some((r) => r.test(url));

export function installSocketTap(emit: (e: TapEvent) => void): void {
  const w = window as any;
  const wrapped = new WeakSet<Function>();
  // A router that captured our wrapper as its "native" WebSocket calls it again inside our wrapper
  // of the router: tap each socket once.
  const tapped = new WeakSet<object>();
  const wrap = (Ctor: any): any => {
    if (typeof Ctor !== "function" || wrapped.has(Ctor)) return Ctor;
    const Tapped = function (this: unknown, url: string, protocols?: string | string[]) {
      const sock = protocols !== undefined ? new Ctor(url, protocols) : new Ctor(url);
      if (isGameSocketUrl(String(url))) attach(sock, String(url));
      return sock;
    } as any;
    Tapped.prototype = Ctor.prototype;
    for (const k of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) Tapped[k] = Ctor[k];
    wrapped.add(Tapped);
    return Tapped;
  };
  const attach = (sock: any, url: string) => {
    if (tapped.has(sock)) return;
    tapped.add(sock);
    sock.addEventListener("open", () => emit({ kind: "open", url }));
    sock.addEventListener("close", () => emit({ kind: "close" }));
    sock.addEventListener("message", (ev: { data: unknown }) => {
      const d = ev.data;
      if (typeof d === "string") emit({ kind: "text", data: d });
      else if (d instanceof ArrayBuffer) emit({ kind: "binary", data: d.slice(0) });
      else if (ArrayBuffer.isView(d)) emit({ kind: "binary", data: (d.buffer as ArrayBuffer).slice(d.byteOffset, d.byteOffset + d.byteLength) });
      else if (d instanceof Blob) d.arrayBuffer().then((b) => emit({ kind: "binary", data: b })); // ev.io sets arraybuffer; kept for safety
    });
  };
  let current = wrap(w.WebSocket);
  Object.defineProperty(w, "WebSocket", {
    configurable: true,
    get: () => current,
    set: (v) => { current = wrap(v); },
  });
}

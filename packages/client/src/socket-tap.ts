// Page side (ev.io's page, main world): sees ev.io's game socket traffic, and can take the game over.
//
// Installed before ev.io's code runs. Whatever window.WebSocket is now, or becomes later (the UI
// Enhancer assigns its router, which hands ev.io a LocalSimSocket for custom lobbies), is wrapped:
// each game socket gets one extra "message" listener and an "open"/"close" listener, and its send is
// watched (ev.io's input packets are copied out: our client continues ev.io's tick numbers).
// Received data is copied, never consumed or altered.
//
// Takeover (M3): while `gate.on`, ev.io's own input packets are not sent; our client sends through
// `sendOwn`. ev.io still hears every message: the state packets are deltas, and a client that missed
// some cannot decode the next ones (the protocol has no way to ask for a full state again), so the
// game could not be given back. Text messages ev.io sends (events, chat) still go out, except the
// shot rays the UI Enhancer's patched client sends to custom lobbies ("#SHOT#"): ours replace them.

export type TapEvent =
  | { kind: "open"; url: string }
  | { kind: "close" }
  | { kind: "text"; data: string }
  | { kind: "binary"; data: ArrayBuffer }
  /** ev.io's own outgoing input packet (a copy), sent or held back by the gate */
  | { kind: "sent"; data: ArrayBuffer; held: boolean };

const GAME_SOCKET = [/wss?:\/\/evio-[^/]+\.rivet\.game\/?/i, /wss?:\/\/ev-game-[^/]+\.sslip\.io\/?/i, /wss?:\/\/evio-[^/]+/i];
export const isGameSocketUrl = (url: string) => !url.includes("social.ev.io") && GAME_SOCKET.some((r) => r.test(url));

export interface SocketGate {
  /** ev.io's input packets held back */
  on: boolean;
  /** send on the current game socket (bypasses the gate); false when there is none open */
  sendOwn(data: ArrayBuffer | Uint8Array | string): boolean;
  /** the current game socket is no network socket (the UI Enhancer's in-page sim, a custom lobby). Only
   * there may we send what ev.io's client never sends (the shot ray): never to an official server */
  readonly local: boolean;
  /** the current game socket is a network socket (an official server, or a hosted custom server) */
  readonly network: boolean;
}

const copy = (d: unknown): ArrayBuffer | null =>
  d instanceof ArrayBuffer ? d.slice(0) : ArrayBuffer.isView(d) ? (d.buffer as ArrayBuffer).slice(d.byteOffset, d.byteOffset + d.byteLength) : null;

export function installSocketTap(emit: (e: TapEvent) => void): SocketGate {
  const w = window as any;
  const wrapped = new WeakSet<Function>();
  // A router that captured our wrapper as its "native" WebSocket calls it again inside our wrapper
  // of the router: tap each socket once.
  const tapped = new WeakSet<object>();
  let current: any = null, ownSend: ((d: unknown) => void) | null = null;
  // A network socket: the browser's native WebSocket "url" getter (found up the socket's own prototype
  // chain, as wrappers may replace WebSocket.prototype) reads it. The UI Enhancer's in-page sim socket is
  // a plain object: no such getter, or it throws
  const network = (sock: object) => {
    for (let o = Object.getPrototypeOf(sock); o; o = Object.getPrototypeOf(o)) {
      const get = Object.getOwnPropertyDescriptor(o, "url")?.get;
      if (!get || !/\[native code\]/.test(Function.prototype.toString.call(get))) continue;
      try { get.call(sock); return true; } catch { return false; }
    }
    return false;
  };
  const gate: SocketGate = {
    on: false,
    sendOwn(data) {
      if (!current || !ownSend || current.readyState !== 1) return false;
      ownSend(data);
      return true;
    },
    get local() { return !!current && !network(current); },
    get network() { return !!current && network(current); },
  };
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
    current = sock;
    const send = sock.send.bind(sock);
    ownSend = send;
    // Only the newest game socket is passed on (M4 4.4): ev.io opens a room's socket before the last one
    // (its home page's game behind the menu) has closed, and a late packet of the old one decoded into the
    // new room's fresh state left its tick NaN for good; a late close ended a takeover
    sock.addEventListener("open", () => { if (current === sock) emit({ kind: "open", url }); });
    sock.addEventListener("close", () => { if (current === sock) { emit({ kind: "close" }); current = null; ownSend = null; } });
    sock.addEventListener("message", (ev: { data: unknown }) => {
      if (current !== sock) return;
      const d = ev.data;
      if (typeof d === "string") emit({ kind: "text", data: d });
      else if (d instanceof Blob) d.arrayBuffer().then((b) => emit({ kind: "binary", data: b })); // ev.io sets arraybuffer; kept for safety
      else { const b = copy(d); if (b) emit({ kind: "binary", data: b }); }
    });
    // ev.io's sends: the binary ones are its input packets
    sock.send = (d: unknown) => {
      const b = typeof d === "string" ? null : copy(d);
      if (b) emit({ kind: "sent", data: b, held: gate.on });
      if (b && gate.on) return;
      if (gate.on && typeof d === "string" && d.startsWith("#SHOT#")) return;
      send(d);
    };
  };
  let ctor = wrap(w.WebSocket);
  Object.defineProperty(w, "WebSocket", {
    configurable: true,
    get: () => ctor,
    set: (v) => { ctor = wrap(v); },
  });
  return gate;
}

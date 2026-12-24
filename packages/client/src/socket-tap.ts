// Page side (ev.io's page, main world): sees ev.io's game socket traffic, and can take the game over.
//
// Installed before ev.io's code runs. Whatever window.WebSocket is now, or becomes later (the UI
// Enhancer assigns its router, which hands ev.io a LocalSimSocket for custom lobbies), is wrapped:
// each game socket gets one extra "message" listener and an "open"/"close" listener, and its send is
// watched (ev.io's input packets are copied out: our client continues ev.io's tick numbers).
// Received data is copied, never consumed. After a takeover the tick numbers (only) of ev.io's packets are
// changed in both directions, so the server sees one count (tick-shift.ts).
//
// Takeover (M3): while `gate.on`, ev.io's own input packets are not sent; our client sends through
// `sendOwn`. ev.io still hears every message: the state packets are deltas, and a client that missed
// some cannot decode the next ones (the protocol has no way to ask for a full state again), so the
// game could not be given back. Text messages ev.io sends (events, chat) still go out, except the
// shot rays the UI Enhancer's patched client sends to custom lobbies ("#SHOT#"): ours replace them.

import type { PageSockets } from "./page-socket.ts";
import { TickShift } from "./tick-shift.ts";
import { isPrivateHost } from "./worker-socket.ts";

export type TapEvent =
  | { kind: "open"; url: string; /** a real connection to another machine: ev.io's own server, not the UI Enhancer's */ official: boolean }
  | { kind: "close" }
  | { kind: "text"; data: string }
  | { kind: "binary"; data: ArrayBuffer }
  /** ev.io answered the server's "start over" (!0) with !3: both go on from the empty state */
  | { kind: "restart" }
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

export const copyOf = (d: unknown): ArrayBuffer | null =>
  d instanceof ArrayBuffer ? d.slice(0) : ArrayBuffer.isView(d) ? (d.buffer as ArrayBuffer).slice(d.byteOffset, d.byteOffset + d.byteLength) : null;

/**
 * remote: the connection of a network server runs in our worker instead (page-socket.ts); null: on the page. Asked for
 * each new game socket. What passes through it is the worker's to see: only its "open" and "close" are told, to changed.
 */
export function installSocketTap(emit: (e: TapEvent) => void, remote: () => PageSockets | null = () => null, changed: () => void = () => {}): SocketGate {
  const w = window as any;
  const wrapped = new WeakSet<Function>();
  // A router that captured our wrapper as its "native" WebSocket calls it again inside our wrapper
  // of the router: tap each socket once.
  const tapped = new WeakSet<object>();
  const inWorker = new WeakSet<object>();
  let current: any = null, ownSend: ((d: unknown) => void) | null = null;
  // A network socket: the browser's native WebSocket "url" getter (found up the socket's own prototype
  // chain, as wrappers may replace WebSocket.prototype) reads it. The UI Enhancer's in-page sim socket is
  // a plain object: no such getter, or it throws
  const network = (sock: object) => {
    if (inWorker.has(sock)) return true;
    for (let o = Object.getPrototypeOf(sock); o; o = Object.getPrototypeOf(o)) {
      const get = Object.getOwnPropertyDescriptor(o, "url")?.get;
      if (!get || !/\[native code\]/.test(Function.prototype.toString.call(get))) continue;
      try { get.call(sock); return true; } catch { return false; }
    }
    return false;
  };
  const shift = new TickShift();
  let on = false;
  const gate: SocketGate = {
    get on() { return on; },
    set on(v) { if (on && !v) shift.giveBack(); on = v; },
    sendOwn(data) {
      if (!current || !ownSend || current.readyState !== 1) return false;
      ownSend(data);
      const b = typeof data === "string" ? null : copyOf(data);
      if (b) shift.sentOurs(b);
      return true;
    },
    get local() { return !!current && !network(current); },
    get network() { return !!current && network(current); },
  };
  const wrap = (Ctor: any): any => {
    if (typeof Ctor !== "function" || wrapped.has(Ctor)) return Ctor;
    const Tapped = function (this: unknown, url: string, protocols?: string | string[]) {
      // (only in place of the browser's own socket: a router or a test's stand-in decides for itself)
      const away = isGameSocketUrl(String(url)) && /\[native code\]/.test(Function.prototype.toString.call(Ctor)) ? remote() : null;
      if (away) {
        const sock = away.create(String(url), protocols);
        tapped.add(sock); inWorker.add(sock);
        current = sock; ownSend = null;
        sock.addEventListener("open", () => { if (current === sock) changed(); });
        sock.addEventListener("close", () => { if (current === sock) { current = null; changed(); } });
        return sock;
      }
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
    shift.reset();
    // ev.io's handler (it sets sock.onmessage): hears the echoed ticks in its own numbers. The browser's socket
    // keeps handlers in its prototype's setter; the UI Enhancer's in-page socket reads the property itself.
    let handler: ((ev: unknown) => void) | null = null;
    const relay = (ev: { data: unknown }) => {
      const d = ev.data;
      const own = current === sock && shift.active && d instanceof ArrayBuffer ? shift.incoming(d) : d;
      return handler?.call(sock, own === d ? ev : new MessageEvent("message", { data: own }));
    };
    let native: ((this: unknown, h: unknown) => void) | undefined;
    for (let o = Object.getPrototypeOf(sock); o && !native; o = Object.getPrototypeOf(o)) native = Object.getOwnPropertyDescriptor(o, "onmessage")?.set;
    Object.defineProperty(sock, "onmessage", {
      configurable: true, enumerable: true,
      get: () => (handler ? relay : null),
      set: (h) => { handler = typeof h === "function" ? h : null; try { native?.call(sock, handler ? relay : null); } catch { /* not a browser socket */ } },
    });
    // Only the newest game socket is passed on (M4 4.4): ev.io opens a room's socket before the last one
    // (its home page's game behind the menu) has closed, and a late packet of the old one decoded into the
    // new room's fresh state left its tick NaN for good; a late close ended a takeover
    sock.addEventListener("open", () => { if (current === sock) emit({ kind: "open", url, official: network(sock) && !isPrivateHost(url) }); });
    sock.addEventListener("close", () => { if (current === sock) { emit({ kind: "close" }); current = null; ownSend = null; } });
    sock.addEventListener("message", (ev: { data: unknown }) => {
      if (current !== sock) return;
      const d = ev.data;
      if (typeof d === "string") emit({ kind: "text", data: d });
      else if (d instanceof Blob) d.arrayBuffer().then((b) => emit({ kind: "binary", data: b })); // ev.io sets arraybuffer; kept for safety
      else { const b = copyOf(d); if (b) emit({ kind: "binary", data: b }); }
    });
    // ev.io's sends: the binary ones are its input packets
    sock.send = (d: unknown) => {
      if (current === sock && (d === "!3" || d === "!4")) shift.evioRestarted(gate.on);
      if (current === sock && d === "!3") emit({ kind: "restart" });
      const own = typeof d === "string" ? null : copyOf(d), b = own && current === sock ? shift.outgoing(own, gate.on) : own;
      if (b) emit({ kind: "sent", data: b.slice(0), held: gate.on });
      if (b && gate.on) return;
      if (gate.on && typeof d === "string" && d.startsWith("#SHOT#")) return;
      send(b ?? d);
    };
  };
  let ctor = wrap(w.WebSocket);
  // the UI Enhancer's router took the browser's own socket before us: it asks for this one where it means that
  w.__EVIO_NETWORK_SOCKET__ = wrap(w.WebSocket?.prototype?.constructor);
  Object.defineProperty(w, "WebSocket", {
    configurable: true,
    get: () => ctor,
    set: (v) => { ctor = wrap(v); },
  });
  return gate;
}

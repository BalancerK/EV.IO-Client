// The page's side of a game connection that runs in our worker (worker-socket.ts): what ev.io's helper gets
// from `new WebSocket(...)`. It behaves as the browser's own: states, events, handlers, errors.
//
// ev.io's tick numbers are translated here, not in the worker (tick-shift.ts): packets already on their way to the
// page when ev.io starts its count again must still get the numbers of the new count.
import { copyOf } from "./socket-tap.ts";
import { TickShift } from "./tick-shift.ts";
import type { SocketAsk, SocketTell } from "./worker-socket.ts";

const HANDLERS = ["open", "message", "error", "close"] as const;

export interface PageSockets {
  /** a stand-in socket, connecting */
  create(url: string, protocols?: string | string[]): WebSocket;
  /** what the worker says */
  hear(m: SocketTell): void;
  /** the worker is gone: every connection ends as a lost one */
  lost(): void;
}

export function pageSockets(ask: (m: SocketAsk) => void, Native: typeof WebSocket): PageSockets {
  let nextId = 1;
  const open = new Map<number, (m: SocketTell) => void>();

  const create = (url: string, protocols?: string | string[]): WebSocket => {
    const id = nextId++, sock = new EventTarget() as any, shift = new TickShift();
    let state = 0, binaryType: BinaryType = "blob", protocol = "", extensions = "", playing = false;
    // (instanceof WebSocket, and its constants)
    Object.setPrototypeOf(sock, Native.prototype);
    const get = (name: string, read: () => unknown, write?: (v: any) => void) => Object.defineProperty(sock, name, { configurable: true, enumerable: true, get: read, set: write });
    get("url", () => url); get("readyState", () => state); get("bufferedAmount", () => 0);
    get("protocol", () => protocol); get("extensions", () => extensions);
    get("binaryType", () => binaryType, (v) => { if (v === "blob" || v === "arraybuffer") binaryType = v; });
    for (const name of HANDLERS) {
      let handler: ((ev: Event) => unknown) | null = null;
      get("on" + name, () => handler, (h) => { handler = typeof h === "function" ? h : null; });
      EventTarget.prototype.addEventListener.call(sock, name, (ev) => handler?.call(sock, ev));
    }
    for (const name of ["addEventListener", "removeEventListener", "dispatchEvent"] as const) Object.defineProperty(sock, name, { configurable: true, writable: true, value: (EventTarget.prototype[name] as Function).bind(sock) });
    sock.send = (d: unknown) => {
      if (state === 0) throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", "InvalidStateError");
      if (state !== 1) return;
      if (d instanceof Blob) { void d.arrayBuffer().then((b) => { if (state === 1) ask({ op: "send", id, data: b }); }); return; }
      const own = copyOf(d);
      if (!own) {
        const s = String(d);
        if (s === "!3" || s === "!4") shift.evioRestarted(playing);
        ask({ op: "send", id, data: s });
      } else ask({ op: "send", id, data: shift.outgoing(own, playing), held: playing });
    };
    sock.close = (code?: number, reason?: string) => {
      if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) throw new DOMException("Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999.", "InvalidAccessError");
      if (state > 1) return;
      state = 2;
      ask({ op: "close", id, code, reason });
    };
    open.set(id, (m) => {
      if (m.op === "open") {
        if (state !== 0) return; // closed while it connected
        state = 1; protocol = m.protocol; extensions = m.extensions;
        sock.dispatchEvent(new Event("open"));
      } else if (m.op === "message") {
        if (state !== 1) return;
        const d = typeof m.data === "string" ? m.data : shift.incoming(m.data);
        sock.dispatchEvent(new MessageEvent("message", { data: typeof d !== "string" && binaryType === "blob" ? new Blob([d]) : d, origin: new URL(url).origin }));
      } else if (m.op === "error") sock.dispatchEvent(new Event("error"));
      else if (m.op === "playing") {
        playing = m.on;
        if (!m.on) { shift.ourLast(m.ours); shift.giveBack(); }
      } else {
        state = 3; open.delete(id);
        sock.dispatchEvent(new CloseEvent("close", { code: m.code, reason: m.reason, wasClean: m.wasClean }));
      }
    });
    ask({ op: "open", id, url, protocols });
    return sock;
  };
  const hear = (m: SocketTell) => open.get(m.id)?.(m);
  return { create, hear, lost() { for (const id of [...open.keys()]) { hear({ op: "error", id }); hear({ op: "close", id, code: 1006, reason: "", wasClean: false }); } } };
}

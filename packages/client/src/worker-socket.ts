// The game's connection inside our game worker (live-worker.ts), for network servers.
//
// On the page, every packet waited for whatever the page was doing: ev.io's code, a menu, an advert. Here a state
// packet is decoded as it arrives and our input leaves as it is made. ev.io's helper on the page has a stand-in
// (page-socket.ts): it is told everything the server sends and asks this side to send. While we play, its input
// packets stop here, as the gate of socket-tap.ts does for sockets on the page.
//
// Custom lobbies in the browser keep their socket on the page (their server is reached through the extension).
import type { TapEvent } from "./socket-tap.ts";
import { inputTick } from "./tick-shift.ts";

/** page -> worker */
export type SocketAsk =
  | { op: "open"; id: number; url: string; protocols?: string | string[] }
  /** held: ev.io's input packet while we play (not to be sent, only read) */
  | { op: "send"; id: number; data: string | ArrayBuffer; held?: boolean }
  | { op: "close"; id: number; code?: number; reason?: string };
/** worker -> page */
export type SocketTell =
  | { op: "open"; id: number; protocol: string; extensions: string }
  | { op: "message"; id: number; data: string | ArrayBuffer }
  | { op: "error"; id: number }
  | { op: "close"; id: number; code: number; reason: string; wasClean: boolean }
  /** we play (or stopped), in order with the messages; ours: the last tick we sent, −1 none */
  | { op: "playing"; id: number; on: boolean; ours: number };

/** A server on this machine or in this house is the player's own, not ev.io's. */
export const isPrivateHost = (url: string) => /^wss?:\/\/(localhost|127\.|\[::1\]|10\.|192\.168\.)/i.test(url);

export class WorkerSockets {
  private readonly all = new Map<number, WebSocket>();
  /** the newest game socket: the only one passed on to our client (as in socket-tap.ts) */
  private current: number | null = null;
  private playing = false;
  private ours = -1;
  private readonly emit: (e: TapEvent) => void;
  private readonly tell: (m: SocketTell) => void;
  private readonly Socket: typeof WebSocket;

  constructor(emit: (e: TapEvent) => void, tell: (m: SocketTell) => void, Socket: typeof WebSocket = WebSocket) { this.emit = emit; this.tell = tell; this.Socket = Socket; }

  /** the game runs over a socket of this worker */
  get here(): boolean { return this.current !== null; }

  ask(m: SocketAsk): void {
    if (m.op === "open") { this.open(m.id, m.url, m.protocols); return; }
    const ws = this.all.get(m.id);
    if (!ws) return;
    if (m.op === "close") { ws.close(m.code, m.reason); return; }
    const mine = m.id === this.current;
    if (typeof m.data === "string") {
      if (mine && m.data === "!3") this.emit({ kind: "restart" });
      if (mine && this.playing && m.data.startsWith("#SHOT#")) return;
    } else if (mine) {
      const held = !!m.held || this.playing;
      this.emit({ kind: "sent", data: m.data, held });
      if (held) return;
    }
    if (ws.readyState === 1) ws.send(m.data);
  }

  /** Our own input packet; false: there is no open connection. */
  sendOwn(packet: Uint8Array): boolean {
    const ws = this.current === null ? undefined : this.all.get(this.current);
    if (!this.playing || !ws || ws.readyState !== 1) return false;
    ws.send(packet as Uint8Array<ArrayBuffer>);
    this.ours = inputTick(packet) ?? this.ours;
    return true;
  }

  /** Whether our client plays: from here on ev.io's input packets are held back, or sent again. */
  setPlaying(on: boolean): void {
    if (on === this.playing) return;
    this.playing = on;
    if (this.current !== null) this.tell({ op: "playing", id: this.current, on, ours: this.ours });
  }

  private open(id: number, url: string, protocols?: string | string[]): void {
    this.current = id; this.ours = -1;
    if (this.playing) this.tell({ op: "playing", id, on: true, ours: -1 });
    const closed = (code: number, reason: string, wasClean: boolean) => {
      this.all.delete(id);
      this.tell({ op: "close", id, code, reason, wasClean });
      if (this.current === id) { this.current = null; this.emit({ kind: "close" }); }
    };
    let ws: WebSocket;
    try { ws = protocols === undefined ? new this.Socket(url) : new this.Socket(url, protocols); }
    catch { this.tell({ op: "error", id }); closed(1006, "", false); return; }
    this.all.set(id, ws);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      this.tell({ op: "open", id, protocol: ws.protocol, extensions: ws.extensions });
      if (this.current === id) this.emit({ kind: "open", url, official: !isPrivateHost(url) });
    };
    ws.onmessage = (ev) => {
      const data = ev.data as string | ArrayBuffer;
      this.tell({ op: "message", id, data }); // (copied on its way; first, so a fault of ours cannot keep it from ev.io)
      if (this.current === id) this.emit(typeof data === "string" ? { kind: "text", data } : { kind: "binary", data });
    };
    ws.onerror = () => this.tell({ op: "error", id });
    ws.onclose = (ev) => closed(ev.code, ev.reason, ev.wasClean);
  }
}

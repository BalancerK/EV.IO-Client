// One count of input ticks for the server, whoever plays.
//
// The server drops every input whose tick is not newer than the last one it ran. ev.io and our client each
// count their own ticks: while we play, ev.io sleeps, and its count falls behind ours (its clock follows other
// sync values) or starts again from 0 (a new map, a new round: it sends "!4"). After a give-back the server
// then ignored ev.io's inputs until its count passed ours: nothing moved, fired or answered. So ev.io's
// packets are renumbered to go on from our last tick, and the ticks the server echoes back are turned into
// ev.io's own numbers again, which its prediction looks up.
//
// Only the numbers at the front of a packet are read and rewritten; the rest is copied as it is.

/** A msgpack integer (or whole float) at `at`: its value and its length in bytes; null: something else. */
function readNumber(b: DataView, at: number): [number, number] | null {
  if (at >= b.byteLength) return null;
  const t = b.getUint8(at);
  if (t <= 0x7f) return [t, 1];
  if (t >= 0xe0) return [t - 256, 1];
  const size = ({ 0xcc: 1, 0xcd: 2, 0xce: 4, 0xcf: 8, 0xd0: 1, 0xd1: 2, 0xd2: 4, 0xd3: 8, 0xca: 4, 0xcb: 8 } as Record<number, number>)[t];
  if (!size || at + 1 + size > b.byteLength) return null;
  const p = at + 1;
  const v = t === 0xcc ? b.getUint8(p) : t === 0xcd ? b.getUint16(p) : t === 0xce ? b.getUint32(p) : t === 0xcf ? Number(b.getBigUint64(p))
    : t === 0xd0 ? b.getInt8(p) : t === 0xd1 ? b.getInt16(p) : t === 0xd2 ? b.getInt32(p) : t === 0xd3 ? Number(b.getBigInt64(p)) : t === 0xca ? b.getFloat32(p) : b.getFloat64(p);
  return [v, 1 + size];
}

/** The number at place `index` of the packet's array (all before it numbers too), and where it is. */
function numberAt(d: ArrayBuffer, length: number, index: number): { value: number; at: number; size: number } | null {
  const b = new DataView(d);
  if (d.byteLength < 2 || b.getUint8(0) !== (0x90 | length)) return null;
  let at = 1;
  for (let i = 0; ; i++) {
    const n = readNumber(b, at);
    if (!n) return null;
    if (i === index) return { value: n[0], at, size: n[1] };
    at += n[1];
  }
}

function withNumber(d: ArrayBuffer, spot: { at: number; size: number }, value: number): ArrayBuffer {
  const from = new Uint8Array(d), out = new Uint8Array(d.byteLength - spot.size + 5);
  out.set(from.subarray(0, spot.at));
  out[spot.at] = 0xd2; // int 32
  new DataView(out.buffer).setInt32(spot.at + 1, value);
  out.set(from.subarray(spot.at + spot.size), spot.at + 5);
  return out.buffer;
}

export class TickShift {
  /** added to ev.io's ticks on their way out, taken off the echoes on their way in */
  offset = 0;
  /** the last tick the server was sent by us */
  private ours = -1;
  private rejoin = false;

  /** our packet, sent while we play */
  sentOurs(d: ArrayBuffer): void { const n = numberAt(d, 6, 4); if (n) this.ours = n.value; }
  /** the game goes back to ev.io: its next packet goes on from our last tick */
  giveBack(): void { this.rejoin = this.ours >= 0; }
  /** a new connection */
  reset(): void { this.offset = 0; this.ours = -1; this.rejoin = false; }
  /**
   * ev.io's signal "!3" or "!4": it starts its count again, and the server forgets the old one. While we
   * play our count goes on, so nothing changes until the give-back.
   */
  evioRestarted(playing: boolean): void { if (!playing) this.reset(); }

  /** ev.io's input packet, with the server's numbering. */
  outgoing(d: ArrayBuffer, playing: boolean): ArrayBuffer {
    const n = numberAt(d, 6, 4);
    if (!n) return d;
    if (this.rejoin && !playing) { this.rejoin = false; this.offset = this.ours + 1 - n.value; }
    return this.offset ? withNumber(d, n, n.value + this.offset) : d;
  }

  /** A state packet for ev.io, its echoed tick in ev.io's numbering. */
  incoming(d: ArrayBuffer): ArrayBuffer {
    if (!this.offset) return d;
    const n = numberAt(d, 3, 1);
    // below 0 the server echoes nothing; an echo from before ev.io's count began means nothing to it either
    return n && n.value >= 0 ? withNumber(d, n, Math.max(-1, n.value - this.offset)) : d;
  }
}

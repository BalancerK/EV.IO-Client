// Recording ev.io's own state decoding in its page (M4: official sessions; also the frame-cost check).
// A passive bundle patch routes each call of ev.io's applyGameStateDiff through globalThis.__evioRecDiff.
//
// Light (the default): per packet only the body is kept (a flat array: cheap). ev.io's whole state is
// copied only where a chain of packets starts (the previous view) and every CHECKPOINT packets (ev.io's
// result). Offline, our decoder decodes the chain from its start and is compared at the checkpoints;
// decoding is deterministic, so any difference shows at the next checkpoint at the latest.
// Heavy (the first version): ev.io's state copied before and after every packet. It stuttered ev.io's
// drawing (two full copies 20 times a second on its main thread, moved out of the page every 2 s).
import type { Page } from "playwright";
import { StateDecoder, type StateView } from "../packages/protocol/src/decode.ts";
import type { BundlePatch } from "./harness.ts";

export const RECORDER_PATCH: BundlePatch = {
  name: "EV.IO-Client recorder: route applyGameStateDiff calls (passive)",
  from: "t.applyGameStateDiff=function(e,a){var n=(0,t.cloneGameStateView)(e)",
  to: "t.applyGameStateDiff=function(e,a){return globalThis.__evioRecDiff?globalThis.__evioRecDiff(e,a,t.__evioApplyDiff):t.__evioApplyDiff(e,a)},t.__evioApplyDiff=function(e,a){var n=(0,t.cloneGameStateView)(e)",
};
export const CHECKPOINT = 100;

/** The page side, as an init script; heavy: the old every-packet copies. */
export function recorderScript(heavy: boolean): string {
  return `(${(heavy: boolean, every: number) => {
    const g = globalThis as any;
    const norm = (v: any): any => {
      if (v === null || typeof v !== "object") return v;
      if (v.isVector3) return { x: v.x, y: v.y, z: v.z };
      if (Array.isArray(v)) return v.map(norm);
      const o: any = {};
      for (const k of Object.keys(v)) if (typeof v[k] !== "function") o[k] = norm(v[k]);
      return o;
    };
    // out: { start?: previous view (a new chain), body, next?: ev.io's result (a checkpoint) }
    const rec = (g.__evioRec = { out: [] as any[], last: null as any, n: 0 });
    g.__evioRecDiff = (e: any, a: any[], apply: (e: any, a: any[]) => any) => {
      const chained = e != null && e === rec.last;
      const item: any = { body: a.slice(), at: Math.round(performance.now()) }; // at: arrival, for replaying official timing
      if (!chained || heavy) { item.start = norm(e); rec.n = 0; }
      const check = heavy || ++rec.n % every === 0;
      if (check && !item.start) item.before = norm(e); // ev.io's state as it stood before this packet (it may change it between packets)
      const n = apply(e, a);
      if (check) item.next = norm(n);
      if (rec.out.length < 40000) rec.out.push(item);
      rec.last = n;
      return n;
    };
  }})(${heavy}, ${CHECKPOINT});`;
}

/** Takes what the page recorded since the last pull. */
export interface RecItem { start?: StateView; before?: StateView; body: unknown[]; next?: StateView; at?: number }
export async function pullRecorder(page: Page): Promise<RecItem[]> {
  return (await page.evaluate(() => { const r = (globalThis as any).__evioRec; if (!r) return []; const o = r.out; r.out = []; return o; }).catch(() => [])) as any;
}

/** outside: what ev.io's client changed in its own state between packets (not the decoder's doing),
 * counted apart from the decoder's differences */
export interface CompareReport { packets: number; chains: number; checkpoints: number; equal: number; scanStopped: number; unknownOps: Record<string, number>; mismatchPaths: Record<string, number>; mismatches: unknown[]; outside: number; outsidePaths: Record<string, number>; outsideSamples: unknown[] }

/** Our decoder against ev.io's, fed in order; keeps the chains for replay tests. */
export class Comparer {
  readonly report: CompareReport = { packets: 0, chains: 0, checkpoints: 0, equal: 0, scanStopped: 0, unknownOps: {}, mismatchPaths: {}, mismatches: [], outside: 0, outsidePaths: {}, outsideSamples: [] };
  readonly chains: { initial: StateView; bodies: unknown[][]; at: number[] }[] = [];
  private state: StateView | null = null;
  private readonly decoder: StateDecoder;
  constructor(decoder: StateDecoder) { this.decoder = decoder; }
  add(item: RecItem) {
    const r = this.report;
    if (item.before !== undefined && this.state) {
      const d: string[] = [];
      diff(this.state, item.before, "", d);
      if (d.length) {
        r.outside++;
        for (const x of d) { const k = x.replace(/\.\d+(?=\.|$)/g, ".#").replace(/: .*/, ""); r.outsidePaths[k] = (r.outsidePaths[k] ?? 0) + 1; }
        if (r.outsideSamples.length < 10) r.outsideSamples.push({ packet: r.packets + 1, diffs: d.slice(0, 10) });
      }
      this.state = item.before; // decode this packet from ev.io's own state: what differs after it is the decoder's
    }
    if (item.start !== undefined || !this.state) {
      this.state = item.start ?? { fullGameState: {} };
      this.chains.push({ initial: this.state, bodies: [], at: [] }); r.chains++;
    }
    r.packets++;
    const ours = this.decoder.decode(this.state, item.body);
    if (ours.consumed !== item.body.length) { r.scanStopped++; const op = String(item.body[ours.consumed]); r.unknownOps[op] = (r.unknownOps[op] ?? 0) + 1; }
    this.state = ours.state;
    this.chains.at(-1)!.bodies.push(item.body); this.chains.at(-1)!.at.push(item.at ?? 0);
    if (item.next === undefined) return;
    r.checkpoints++;
    const diffs: string[] = [];
    diff(ours.state, item.next, "", diffs);
    if (!diffs.length) { r.equal++; return; }
    for (const d of diffs) { const k = d.replace(/\.\d+(?=\.|$)/g, ".#").replace(/: .*/, ""); r.mismatchPaths[k] = (r.mismatchPaths[k] ?? 0) + 1; }
    if (r.mismatches.length < 10) r.mismatches.push({ packet: r.packets, diffs: diffs.slice(0, 15) });
    this.state = item.next; // go on from ev.io's state, so one difference is not counted at every checkpoint
  }
}

// Differences between our state and ev.io's, as "path: ours vs evio". NaN equals NaN.
function diff(a: any, b: any, at: string, out: string[]) {
  if (out.length >= 40) return;
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return;
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[k], b[k], at + "." + k, out);
    return;
  }
  out.push(`${at}: ${JSON.stringify(a)?.slice(0, 60)} vs ${JSON.stringify(b)?.slice(0, 60)}`);
}

// What held up a late frame (the session tool's `diagnose`; off for players). The browser asks for a
// frame every few ms; when one comes over 40 ms after the last, the log keeps what is known:
//   work   the last frame's own work
//   busy   the longest this worker was stuck in one task meanwhile (a message, a model, a garbage
//          collection): a 10 ms timer's delay. Near the gap: this worker's fault
//   gpu    the slowest the graphics card finished a frame (or how long one is still pending)
//   shaders  pipelines built since the last frame
// All small: the browser held the frame back (its page, another program, the display).
export interface Stall { at: number; gap: number; work: number; busy: number; gpu: number; shaders: number }
const BEAT = 10, LATE = 40, KEPT = 200;

export class StallLog {
  readonly list: Stall[] = [];
  private beatAt = performance.now();
  private busy = 0;
  private gpu = 0;
  private shaders = 0;
  /** what was built lately (names), for the checks */
  readonly built: [number, string][] = [];
  private readonly pending = new Set<number>();
  private readonly device: any;

  constructor(device: any) {
    this.device = device;
    setInterval(() => { const n = performance.now(); this.busy = Math.max(this.busy, n - this.beatAt - BEAT); this.beatAt = n; }, BEAT);
    for (const k of ["createRenderPipeline", "createRenderPipelineAsync"]) {
      const f = device?.[k]; if (typeof f !== "function") continue;
      device[k] = (...a: unknown[]) => { this.shaders++; this.built.push([Math.round(performance.timeOrigin + performance.now()), (k.endsWith("Async") ? "~" : "") + ((a[0] as any)?.label ?? "?") + "/" + ((a[0] as any)?.fragment?.targets?.[0]?.format ?? "depth") + "x" + ((a[0] as any)?.multisample?.count ?? 1)]); if (this.built.length > 400) this.built.shift(); return f.apply(device, a); };
    }
  }

  /** At a frame's start: gap since the last frame's start (0: none), and that frame's work. */
  frame(now: number, gap: number, work: number) {
    if (gap > LATE) {
      const busy = Math.max(this.busy, now - this.beatAt - BEAT, 0), gpu = Math.max(this.gpu, ...[...this.pending].map((t) => now - t));
      this.list.push({ at: Math.round(performance.timeOrigin + now), gap: Math.round(gap), work: Math.round(work), busy: Math.round(busy), gpu: Math.round(gpu), shaders: this.shaders });
      if (this.list.length > KEPT) this.list.shift();
    }
    this.busy = 0; this.gpu = 0; this.shaders = 0;
  }
  /** After a frame's drawing was handed to the graphics card. */
  submitted() {
    const t = performance.now();
    this.pending.add(t);
    this.device?.queue?.onSubmittedWorkDone?.().then(() => { this.pending.delete(t); this.gpu = Math.max(this.gpu, performance.now() - t); }, () => this.pending.delete(t));
  }
}

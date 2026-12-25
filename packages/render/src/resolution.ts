// The drawing's resolution (pixels per CSS pixel), from ev.io's settings. "Auto Resolution" off: the
// slider's value, as ev.io. On: ev.io keeps 1 (never the display's own ratio) while it draws over 55
// fps, else fps / 80, down to a half. Ours lowers it only while the graphics card is what is slow:
// fewer pixels do not help a busy processor.
// Anti-aliasing is part of it (ev.io's never is): it goes first and comes back last, as it is half of the
// graphics time on an integrated card (Radeon 780M, 1080p: 3.5 ms with it, 1.7 without) for little to see.
export interface ResolutionSettings { resolution: number; autoResolution: boolean }

const LOW_FPS = 55, MIN = 0.5, MAX = 1;
/** graphics time (ms): over SLOW it holds 60 fps back; a raise must stay under ROOM */
const SLOW = 11, ROOM = 9, AIM = 10;
/** anti-aliasing: what it makes of the graphics time, and the share of a frame from which that is worth taking away
 * (a weak PC's processor and graphics share their power and add up: neither alone looks slow) */
const AA_COST = 2.2, AA_SHARE = 0.4;
/** what the time we are given (GpuTimer: until the browser says "done") holds besides the card's work, on any card; and the
 * most it may come to with anti-aliasing back (Radeon 780M, 1080p: 7 ms without; 11.8 foreseen with it, 11.1-11.9 measured) */
const TIMER = 3, AA_ROOM = 13;
/** seconds in a row before lowering, before raising (doubled each time a raise did not last) */
/** and what a good second takes back from the count of slow ones: a PC that swings between 60 and 30 fps has no three slow
 * seconds in a row, and nothing was ever lowered for it */
const GOOD = 0.5;
const LOWER_AFTER = 3, RAISE_AFTER = 10, RAISE_MOST = 160;

export class AutoResolution {
  ratio = MAX;
  /** anti-aliasing now, and the player's setting */
  antialias = true;
  wanted = true;
  private slow = 0;
  private fine = 0;
  private wait = RAISE_AFTER;
  private sinceRaise = Infinity;

  /** Once a second while drawing. gpuMs: the card's time for a frame, null if not known. True: the ratio or the anti-aliasing changed. */
  second(fps: number, gpuMs: number | null): boolean {
    this.sinceRaise++;
    const slow = fps < LOW_FPS && (gpuMs === null || gpuMs > SLOW || gpuMs * fps > AA_SHARE * 1000);
    this.slow = slow ? this.slow + 1 : Math.max(0, this.slow - GOOD);
    if (this.slow >= LOWER_AFTER && this.antialias) {
      if (this.sinceRaise < 30) this.wait = Math.min(RAISE_MOST, this.wait * 2);
      this.antialias = false; this.set(this.ratio);
      return true;
    }
    if (this.slow >= LOWER_AFTER && this.ratio > MIN) {
      // a frame's graphics time goes at most with its pixels: the ratio squared
      const by = gpuMs === null ? 0.85 : Math.min(0.9, Math.max(0.7, Math.sqrt(AIM / gpuMs)));
      if (this.sinceRaise < 30) this.wait = Math.min(RAISE_MOST, this.wait * 2);
      this.set(this.ratio * by);
      return true;
    }
    const next = Math.min(MAX, this.ratio + 0.1);
    const fine = this.ratio < MAX && fps >= LOW_FPS && (gpuMs === null || gpuMs * (next / this.ratio) ** 2 < ROOM);
    const fineAA = this.wanted && !this.antialias && this.ratio >= MAX && fps >= LOW_FPS && gpuMs !== null && TIMER + (gpuMs - TIMER) * AA_COST < AA_ROOM;
    this.fine = fine || fineAA ? this.fine + 1 : 0;
    if (fineAA && this.fine >= this.wait) { this.antialias = true; this.set(this.ratio); this.sinceRaise = 0; return true; }
    if (this.fine >= this.wait) { this.set(next); this.sinceRaise = 0; return true; }
    return false;
  }
  private set(r: number) { this.ratio = Math.round(Math.min(MAX, Math.max(MIN, r)) * 100) / 100; this.slow = 0; this.fine = 0; }
}

/** The slider's value (1 to 100 %), as ev.io uses it. */
export const fixedResolution = (r: number) => Math.min(1, Math.max(0.01, r));

/**
 * ev.io's frame cap: a frame that comes sooner than half the cap's period after the last is skipped, so up to twice the
 * number set. Without a display's rhythm frames come at any time, and one skipped for being a little early cost a whole
 * further wait (378 frames a second of the 480 allowed). So what a frame came too late is taken off the next one's wait, up
 * to CARRY: under a display's own steps (6.9 ms at 144 Hz), whose rhythm stays even.
 */
const CARRY = 1;
export class FramePace {
  private credit = 0;
  tooSoon(sinceLast: number, frameCap: number): boolean {
    const wait = 1000 / (2 * frameCap) - this.credit;
    if (sinceLast < wait) return true;
    this.credit = Math.min(CARRY, sinceLast - wait);
    return false;
  }
}

/**
 * Without a frame cap: at most `most` frames handed over and not yet drawn by the graphics card. A slow card fell ever
 * further behind the frames given to it: later answers to the mouse, and in Chromium 156 the canvas's picture was taken
 * away under it (WebGPU device lost, 2 of 4 starts on a Radeon 780M; ev.io's own client then plays).
 */
export class FramesInFlight {
  private waiting = 0;
  private readonly queue: { onSubmittedWorkDone(): Promise<unknown> } | undefined;
  private readonly most: number;
  constructor(device: any, most = 2) { this.queue = device?.queue; this.most = most; }
  full(): boolean { return this.waiting >= this.most; }
  submitted() { if (!this.queue) return; this.waiting++; const done = () => { this.waiting--; }; this.queue.onSubmittedWorkDone().then(done, done); }
}

/** The graphics card's time for a frame: how long after the hand-over it reports the work done (one frame in eight). */
export class GpuTimer {
  private sum = 0;
  private n = 0;
  private frame = 0;
  private busy = false;
  private readonly queue: { onSubmittedWorkDone(): Promise<unknown> } | undefined;
  constructor(device: any) { this.queue = device?.queue; }
  submitted() {
    if (!this.queue || this.busy || ++this.frame % 8) return;
    this.busy = true;
    const t = performance.now();
    this.queue.onSubmittedWorkDone().then(() => { this.sum += performance.now() - t; this.n++; }, () => {}).finally(() => { this.busy = false; });
  }
  /** The mean since the last call; null: nothing measured. */
  take(): number | null { const v = this.n ? this.sum / this.n : null; this.sum = 0; this.n = 0; return v; }
}

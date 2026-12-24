// Page side: ev.io's frames, slowed while our client plays (M3 takeover). Installed before ev.io's
// code runs. While asleep, each requestAnimationFrame callback waits for the next slow beat (about
// 4 a second), so ev.io still runs its game (decodes every state, keeps its clock and tick numbers)
// but draws and simulates rarely: its GPU and main-thread time go to our client. Our own code takes
// the browser's requestAnimationFrame from `native`.
export interface FrameThrottle {
  asleep: boolean;
  /**
   * ev.io's clock moved on by ms from its next frame (the clock its frames read, for good: going back would
   * hold it still). Asleep it drops behind: a tick takes one server state, but its period follows the server's
   * sync (longer than a state's), and its way to skip states needs six ticks in frames of one tick, while a
   * slow beat's frame runs five. Woken, it played the seconds it missed, faster than real time.
   */
  skip(ms: number): void;
  /**
   * Asleep in small steps (for an ev.io that draws nothing, whose frames cost little): a beat for every tick, and
   * only when the main thread has nothing else to do (at the latest 100 ms on), so our input and packets never wait
   * behind the five ticks of a slow beat.
   */
  gentle: boolean;
  /** after each slow beat's frame, once all its ticks have run */
  onBeat: (() => void) | null;
  /** the browser's requestAnimationFrame (not slowed) */
  readonly native: (cb: FrameRequestCallback) => number;
}

const SLOW_MS = 250, GENTLE_MS = 40, GENTLE_WAIT = 100;

export function installFrameThrottle(): FrameThrottle {
  const w = window as any;
  const raf: (cb: FrameRequestCallback) => number = w.requestAnimationFrame.bind(w);
  const caf: (id: number) => void = w.cancelAnimationFrame.bind(w);
  // slow callbacks by our own ids (negative, apart from the browser's); flushed on one beat
  let nextId = -1, asleep = false;
  const slow = new Map<number, FrameRequestCallback>();
  let beat = 0, ahead = 0, inFrame = false;
  const now = performance.now.bind(performance);
  // only inside ev.io's frames: our code, and the page's other uses, read the real clock
  performance.now = () => (inFrame ? now() + ahead : now());
  const framed = (cb: FrameRequestCallback): FrameRequestCallback => (time) => { inFrame = true; try { cb(time); } finally { inFrame = false; } };
  const t: FrameThrottle = {
    get asleep() { return asleep; },
    // woken: what waits for the slow beat runs in the next frame
    set asleep(v) { asleep = v; if (!v && slow.size) flush(); },
    native: raf,
    skip(ms) { ahead += ms; },
    gentle: false,
    onBeat: null,
  };
  const flush = () => {
    if (beat) clearTimeout(beat);
    beat = 0;
    const due = [...slow.values()];
    slow.clear();
    const run = (time: number) => { for (const cb of due) { try { cb(time); } catch (e) { setTimeout(() => { throw e; }); } } if (asleep) t.onBeat?.(); };
    if (!due.length) return;
    // (not in the browser's frame, where our input sample runs: between frames)
    if (asleep && t.gentle && w.requestIdleCallback) w.requestIdleCallback(() => run(now()), { timeout: GENTLE_WAIT }); else raf(run);
  };
  w.requestAnimationFrame = (given: FrameRequestCallback) => {
    const cb = framed(given);
    if (!asleep) return raf(cb);
    const id = nextId--;
    slow.set(id, cb);
    if (!beat) beat = setTimeout(flush, t.gentle ? GENTLE_MS : SLOW_MS) as unknown as number;
    return id;
  };
  w.cancelAnimationFrame = (id: number) => { if (id < 0) slow.delete(id); else caf(id); };
  return t;
}

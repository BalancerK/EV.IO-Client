// Page side: ev.io's frames, slowed while our client plays (M3 takeover). Installed before ev.io's
// code runs. While asleep, each requestAnimationFrame callback waits for the next slow beat (about
// 4 a second), so ev.io still runs its game (decodes every state, keeps its clock and tick numbers)
// but draws and simulates rarely: its GPU and main-thread time go to our client. Our own code takes
// the browser's requestAnimationFrame from `native`.
export interface FrameThrottle {
  asleep: boolean;
  /** the browser's requestAnimationFrame (not slowed) */
  readonly native: (cb: FrameRequestCallback) => number;
}

const SLOW_MS = 250;

export function installFrameThrottle(): FrameThrottle {
  const w = window as any;
  const raf: (cb: FrameRequestCallback) => number = w.requestAnimationFrame.bind(w);
  const caf: (id: number) => void = w.cancelAnimationFrame.bind(w);
  // slow callbacks by our own ids (negative, apart from the browser's); flushed on one beat
  let nextId = -1, asleep = false;
  const slow = new Map<number, FrameRequestCallback>();
  let beat = 0;
  const t: FrameThrottle = {
    get asleep() { return asleep; },
    // woken: what waits for the slow beat runs in the next frame
    set asleep(v) { asleep = v; if (!v && slow.size) flush(); },
    native: raf,
  };
  const flush = () => {
    if (beat) clearTimeout(beat);
    beat = 0;
    const due = [...slow.values()];
    slow.clear();
    if (due.length) raf((time) => { for (const cb of due) { try { cb(time); } catch (e) { setTimeout(() => { throw e; }); } } });
  };
  w.requestAnimationFrame = (cb: FrameRequestCallback) => {
    if (!asleep) return raf(cb);
    const id = nextId--;
    slow.set(id, cb);
    if (!beat) beat = setTimeout(flush, SLOW_MS) as unknown as number;
    return id;
  };
  w.cancelAnimationFrame = (id: number) => { if (id < 0) slow.delete(id); else caf(id); };
  return t;
}

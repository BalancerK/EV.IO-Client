// Whose frames bring the input: the page's, or our drawing's.
//
// Mouse and keys reach the drawing through the page. It samples them once a page frame, which is as often as we
// draw while both follow the display. In a browser without a frame cap the page stays at about 60 frames a second
// while the drawing worker runs at several hundred: the picture was new 280 times a second and the aim 57 times,
// which feels like a low frame rate. Then every drawn frame asks the page for a sample.

/** samples closer than this (ms) are left out: a page that was busy answers several questions at once */
const APART = 2.5;

export class InputFeed {
  /** the drawing asks (true), or the page's own frames bring the input */
  on = false;
  private last = -1e9;
  private frames: number | null = null;
  private at = 0;

  /** A page frame: sample now? With the drawing asking, only if it has not for a while (hidden, or loading). */
  pageFrame(now: number): boolean { return this.on && now - this.last < 12 ? false : this.take(now); }

  /** A drawn frame asks. */
  wanted(now: number): boolean { return this.on && now - this.last >= APART ? this.take(now) : false; }

  /** About once a second: frames drawn a second, and the page's frames counted so far (null: not playing). True when `on` changed. */
  drawn(fps: number, pageFrames: number | null, now: number): boolean {
    const before = this.frames, dt = (now - this.at) / 1000;
    this.frames = pageFrames; this.at = now;
    if (pageFrames === null || before === null || pageFrames < before || dt < 0.3) return false;
    const page = (pageFrames - before) / dt, on = this.on ? fps > page * 1.1 : fps > page * 1.25;
    if (on === this.on) return false;
    this.on = on;
    return true;
  }

  private take(now: number): true { this.last = now; return true; }
}

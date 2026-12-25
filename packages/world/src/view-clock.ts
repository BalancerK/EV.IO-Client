// ev.io's view clock (NetSyncClientSession, build 1-7-1): which two server states are drawn, and how
// far between them, at any moment. Drawing players from the newest packet as soon as it arrives runs
// up to a tick ahead of ev.io; this reproduces ev.io's own timing.
//
// - Packets arriving are only taken in at the next local tick (ev.io polls its socket in tick()).
// - A local tick lasts TICK + sync * SYNC_STEP ms, sync being the last taken packet's clock channel.
// - Each tick takes ONE queued packet: view0 = view1, view1 = it. None queued: view0 = view1 (players
//   hold still until the next packet).
// - A queue that stays long is cut: after more than SKIP_AFTER steady ticks with more than SKIP_QUEUE
//   packets waiting, the oldest is dropped.
// - Ours only (M4 4.4): more than CATCH_UP packets waiting (half a second) jumps to the newest. ev.io's
//   clock runs every frame, so its queue never grows; ours stops while our canvas is hidden (ev.io's menu,
//   ev.io playing before a takeover), and the rule above then took ~15 s to work through the backlog: the
//   world was drawn 2-3 s late (the user saw an impulse grenade's blast 3 s after throwing it).
// - Between ticks, states are interpolated by subtick = (time into the tick) / (the tick's own length). Ours only:
//   ev.io divides by TICK whatever the tick's length, so with sync other than 0 every player overshoots and
//   steps back (or stops short and jumps) at each tick, which shows most in players and names close by.

export const TICK_MS = 50;
const SYNC_STEP = 2;
/** The takeover (packages/client) runs its queue by the same numbers: shots are tested against the states that are drawn. */
export const SKIP_AFTER = 5, SKIP_QUEUE = 2, CATCH_UP = 10;

export class ViewClock<T> {
  view0: T | null = null;
  view1: T | null = null;
  /** Fraction of the current tick, for lerp(view0, view1, subtick). */
  subtick = 0;
  /** Local ticks run (ev.io's localTick follows the server's; only differences matter here). */
  ticks = 0;
  /** Packets skipped to keep up, and ticks run with no packet (diagnostics). */
  skipped = 0;
  starved = 0;
  private inbox: { state: T; sync: number }[] = [];
  private queue: { state: T; sync: number }[] = [];
  private sync = 0;
  private steady = 0;
  private acc = 0;
  /** the room's tick length (ms; half in a "double ticks" room) */
  tickMs = TICK_MS;
  private last = -1;
  private started = false;

  push(state: T, sync: number): void { this.inbox.push({ state, sync }); }

  /** States waiting to be drawn: how many ticks behind the newest one the drawing is. */
  get backlog(): number { return this.inbox.length + this.queue.length; }

  /** Advances to time now (ms); returns true when the views changed. */
  frame(now: number): boolean {
    if (this.last < 0) this.last = now;
    const dt = now - this.last;
    this.last = now;
    if (!this.started) {
      // ev.io before it is ready: takes packets as they come, sync = backlog
      if (!this.inbox.length) return false;
      this.started = true;
      this.queue.push(...this.inbox.splice(0));
      if (this.queue.length > CATCH_UP) { const cut = this.queue.length - SKIP_QUEUE; this.queue.splice(0, cut); this.skipped += cut; }
      this.sync = this.queue.length - 1;
      this.view0 = this.view1 = this.queue.shift()!.state;
      this.acc = 0;
      return true;
    }
    this.acc += dt;
    const period = this.tickMs + this.sync * SYNC_STEP;
    let changed = false;
    if (this.acc > 1000) this.acc = period; // asleep (hidden tab): do not replay a backlog of ticks
    while (this.acc > period) { this.acc -= period; this.tick(this.acc > period); changed = true; }
    this.subtick = this.acc / (this.tickMs + this.sync * SYNC_STEP);
    return changed;
  }

  private tick(catchingUp: boolean): void {
    this.ticks++;
    this.queue.push(...this.inbox.splice(0));
    if (this.queue.length > CATCH_UP) { const cut = this.queue.length - SKIP_QUEUE; this.queue.splice(0, cut); this.skipped += cut; this.steady = 0; }
    if (catchingUp) this.steady = 0;
    this.steady = this.sync >= 0 ? this.steady + 1 : 0;
    if (this.steady > SKIP_AFTER && this.queue.length > SKIP_QUEUE) { this.queue.shift(); this.skipped++; this.steady = 0; }
    const next = this.queue.shift();
    this.view0 = this.view1;
    if (next) { this.view1 = next.state; this.sync = next.sync; } else this.starved++;
  }
}

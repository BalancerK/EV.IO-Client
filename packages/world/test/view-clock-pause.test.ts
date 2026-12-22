import test from "node:test";
import assert from "node:assert/strict";
import { ViewClock } from "../src/view-clock.ts";

// M4 4.4: while our canvas is hidden (ev.io plays, or its menu is open) the drawing thread does not draw,
// so its clock is not advanced, but the server's states keep arriving. After a takeover the drawing must
// show the newest state, not work through seconds of old ones (the user saw a grenade's blast 3 s late).
test("after a pause in drawing, the clock draws the newest state, not a backlog", () => {
  const clock = new ViewClock<number>();
  let now = 0, tick = 0;
  // drawing: states arrive every 50 ms, frames every 7 ms
  for (; now < 2000; now += 7) { if (now % 50 < 7) clock.push(++tick, 0); clock.frame(now); }
  // hidden for 3 s: states arrive, no frames
  for (; now < 5000; now += 50) clock.push(++tick, 0);
  // drawn again for 2 s
  for (const end = now + 2000; now < end; now += 7) { if (now % 50 < 7) clock.push(++tick, 0); clock.frame(now); }
  assert.ok(clock.backlog <= 3, `backlog ${clock.backlog} states after the pause`);
  assert.ok(tick - (clock.view1 ?? 0) <= 3, `drawing ${tick - (clock.view1 ?? 0)} states behind the newest`);
});

test("a burst of states (an official server's uneven delivery) is played through as ev.io does, not dropped", () => {
  const clock = new ViewClock<number>();
  let now = 0, tick = 0;
  for (; now < 2000; now += 7) { if (now % 50 < 7) clock.push(++tick, 0); clock.frame(now); }
  // 400 ms without a state (frames go on), then the 8 held states at once
  for (const end = now + 400; now < end; now += 7) clock.frame(now);
  for (let i = 0; i < 8; i++) clock.push(++tick, 0);
  const seen: number[] = [];
  for (const end = now + 400; now < end; now += 7) { clock.frame(now); if (seen.at(-1) !== clock.view1) seen.push(clock.view1!); }
  assert.ok(seen.length >= 5, `states drawn one by one: ${seen.join(",")}`);
});

test("a clock that starts on a backlog (drawing first shown after ev.io played) starts near the newest", () => {
  const clock = new ViewClock<number>();
  for (let i = 1; i <= 60; i++) clock.push(i, 0);
  clock.frame(0);
  assert.ok(60 - (clock.view1 ?? 0) <= 2, `started ${60 - (clock.view1 ?? 0)} states behind`);
});

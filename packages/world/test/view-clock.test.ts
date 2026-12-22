import test from "node:test";
import assert from "node:assert/strict";
import { ViewClock } from "../src/view-clock.ts";

test("view clock: one packet per 50 ms tick, taken at the tick, interpolated by subtick", () => {
  const c = new ViewClock<number>();
  c.push(1, 0);
  c.frame(0);
  assert.deepEqual([c.view0, c.view1], [1, 1], "first packet: both views");
  c.push(2, 0);
  c.frame(30); // packet waits for the tick
  assert.deepEqual([c.view0, c.view1], [1, 1]);
  assert.equal(c.subtick, 0.6);
  c.frame(55); // tick at 50: takes 2
  assert.deepEqual([c.view0, c.view1], [1, 2]);
  assert.ok(Math.abs(c.subtick - 0.1) < 1e-9);
  c.frame(105); // no packet: holds still
  assert.deepEqual([c.view0, c.view1], [2, 2]);
  assert.equal(c.starved, 1);
});

test("view clock: positive sync lengthens the tick; a long queue is cut", () => {
  const c = new ViewClock<number>();
  c.push(0, 0);
  c.frame(0);
  c.push(1, 5); // sync 5: next ticks last 60 ms
  c.frame(51);
  assert.equal(c.view1, 1);
  c.frame(51 + 55);
  assert.deepEqual([c.view0, c.view1], [0, 1], "60 ms tick not over yet");
  c.frame(51 + 61);
  assert.deepEqual([c.view0, c.view1], [1, 1], "now it is");
  // backlog: 6 steady ticks with more than 2 queued -> one packet dropped
  const k = new ViewClock<number>();
  k.push(0, 0);
  k.frame(0);
  for (let i = 1; i <= 10; i++) k.push(i, 0); // (more than 10 jump to the newest: view-clock-pause.test)
  for (let t = 1; t <= 8; t++) k.frame(t * 50 + 1);
  assert.equal(k.skipped, 1);
  assert.equal(k.view1, 9, "8 ticks took 8 packets and skipped 1");
});

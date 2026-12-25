import assert from "node:assert/strict";
import { test } from "node:test";
import { AutoResolution, fixedResolution, FramePace, FramesInFlight } from "../src/resolution.ts";

/** A PC: graphics time fullMs at ratio 1 (30 % of it fixed), processor time cpuMs, a 60 Hz display. */
function play(a: AutoResolution, seconds: number, fullMs: number, cpuMs: number, inSeries = false) {
  const seen: number[] = [];
  let fps = 0;
  for (let i = 0; i < seconds; i++) {
    const gpu = fullMs * (a.antialias ? 1 : 1 / 2.1) * (0.3 + 0.7 * a.ratio ** 2);
    fps = Math.min(60, 1000 / (inSeries ? gpu + cpuMs : Math.max(gpu, cpuMs)));
    a.second(fps, gpu);
    seen.push(a.ratio);
  }
  return { fps, seen, changes: seen.filter((r, i) => i && r !== seen[i - 1]).length };
}

test("a strong graphics card keeps full resolution", () => {
  assert.deepEqual([...new Set(play(new AutoResolution(), 120, 3, 5).seen)], [1]);
});
test("a weak graphics card loses anti-aliasing first, and keeps full resolution if that is enough", () => {
  const a = new AutoResolution(), r = play(a, 20, 28, 5);
  assert.ok(r.fps >= 55, `fps ${r.fps}`);
  assert.equal(a.antialias, false);
  assert.equal(a.ratio, 1);
  play(a, 600, 28, 5);
  assert.equal(a.antialias, false, "it stays off while the card has no room for it");
});
test("processor and graphics in series (an Intel N100), neither slow alone: anti-aliasing goes", () => {
  const a = new AutoResolution(), r = play(a, 20, 10.5, 9, true);
  assert.equal(a.antialias, false);
  assert.ok(r.fps >= 55, `fps ${r.fps}`);
});
test("anti-aliasing comes back with room for it, not if the player has it off", () => {
  const a = new AutoResolution();
  play(a, 20, 60, 5); play(a, 300, 5, 5);
  assert.deepEqual([a.antialias, a.ratio], [true, 1]);
  // a Radeon 780M at 1080p as our timer reads it, after a slow start: 11.5 ms with it, 7 without
  const b = new AutoResolution(); b.antialias = false;
  for (let i = 0; i < 60; i++) b.second(140, b.antialias ? 11.5 : 7);
  assert.equal(b.antialias, true);
  const off = new AutoResolution(); off.wanted = off.antialias = false;
  play(off, 300, 3, 5);
  assert.equal(off.antialias, false);
});
test("a weaker card: resolution too, until 55 fps, within seconds, and then it stays put", () => {
  const a = new AutoResolution(), r = play(a, 20, 58, 5);
  assert.ok(r.fps >= 55, `fps ${r.fps}`);
  assert.ok(a.ratio < 1 && a.ratio >= 0.5);
  assert.ok(play(a, 600, 58, 5).changes <= 4, "it must not go up and down all match");
});
test("a slow processor: the resolution is left alone, fewer pixels would not help", () => {
  assert.equal(play(new AutoResolution(), 60, 4, 30).seen.at(-1), 1);
});
test("raised again once the load is gone; never under a half", () => {
  const a = new AutoResolution();
  play(a, 60, 200, 5);
  assert.equal(a.ratio, 0.5);
  play(a, 200, 4, 5);
  assert.equal(a.ratio, 1);
});
test("ev.io's slider and frame cap", () => {
  assert.equal(fixedResolution(0.8), 0.8);
  assert.equal(fixedResolution(3), 1);
  assert.equal(new FramePace().tooSoon(6.9, 144), false); // a 144 Hz display at the default cap: every frame
  assert.equal(new FramePace().tooSoon(6.9, 60), true);
});
test("a PC that swings between 60 and 30 fps is slow too, one slow second now and then is not", () => {
  const a = new AutoResolution();
  for (let i = 0; i < 12; i++) a.second(i % 2 ? 38 : 58, 14);
  assert.equal(a.antialias, false);
  for (let i = 0; i < 12; i++) a.second(i % 2 ? 38 : 58, 12);
  assert.ok(a.ratio < 1);
  const b = new AutoResolution();
  for (let i = 0; i < 300; i++) b.second(i % 5 ? 60 : 38, 14);
  assert.deepEqual([b.antialias, b.ratio], [true, 1]);
});
test("processor and graphics both busy with anti-aliasing gone already: the resolution goes", () => {
  const a = new AutoResolution(); a.wanted = a.antialias = false;
  for (let i = 0; i < 4; i++) a.second(42, 10);
  assert.ok(a.ratio < 1);
});

test("the frame cap without a display's rhythm, and with one", () => {
  // drawn a second when a chance to draw comes every `step` ms
  const rate = (step: number, cap: number) => { const p = new FramePace(); let last = 0, n = 0; for (let t = step; t <= 1000; t += step) if (!p.tooSoon(t - last, cap)) { last = t; n++; } return n; };
  assert.ok(rate(1.5, 240) > 440 && rate(1.5, 240) <= 481, String(rate(1.5, 240))); // (was 333)
  assert.ok(rate(0.3, 144) <= 290); // never over twice the number set
  assert.ok([71, 72].includes(rate(1000 / 144, 60))); // 144 Hz, cap 60: every other frame, evenly, as ev.io
  assert.ok([59, 60].includes(rate(1000 / 60, 30)));
});

test("no frame cap: no third frame while the graphics card still has two", async () => {
  const done: (() => void)[] = [], f = new FramesInFlight({ queue: { onSubmittedWorkDone: () => new Promise<void>((r) => done.push(r)) } });
  f.submitted(); assert.equal(f.full(), false); f.submitted(); assert.equal(f.full(), true);
  done[0](); await new Promise((r) => setTimeout(r)); assert.equal(f.full(), false);
  assert.equal(new FramesInFlight(null).full(), false);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { SoundLoop, isLightningStrikeTick } from "../src/sounds.ts";

test("sound loop: start sound, then the loop again every loopMs; fades out over 500 ms", () => {
  const l = new SoundLoop("res1", "resurrect_start", 4800, "resurrect_loop", 2800, { x: 0, y: 0, z: 0 }, 0.7, 0);
  assert.equal(l.frame(0)[0].name, "resurrect_start");
  assert.deepEqual(l.frame(100), [], "nothing new, nothing changed");
  assert.equal(l.frame(4800)[0].name, "resurrect_loop");
  assert.equal(l.frame(7600)[0].name, "resurrect_loop");
  const a = l.fadeOut(8000);
  assert.ok(a.alive);
  const b = l.fadeOut(8250);
  assert.ok(b.alive && b.cues[0]?.update && Math.abs(b.cues[0].volume - 0.35) < 1e-9, "half way down at 250 ms");
  const c = l.fadeOut(8500);
  assert.ok(!c.alive && c.cues[0].stop);
});

test("sound loop without a start sound fades in over 250 ms", () => {
  const l = new SoundLoop("slide", null, 0, "slide", 1300, null, 0.45, 0);
  assert.equal(l.frame(0)[0].name, "slide");
  const v = l.frame(125)[0];
  assert.ok(v.update && Math.abs(v.volume - 0.225) < 1e-9);
});

test("lightning strikes on 5 ticks in a row every 1400 (700 in the menu)", () => {
  assert.ok(isLightningStrikeTick(1400, 1) && isLightningStrikeTick(1404, 1) && !isLightningStrikeTick(1405 * 3 + 1, 1));
  assert.ok(isLightningStrikeTick(700, 0) && !isLightningStrikeTick(701 * 2 + 1, 0));
});

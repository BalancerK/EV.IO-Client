import { test } from "node:test";
import assert from "node:assert/strict";
import { crosshairState, sameCrosshair } from "../src/crosshair.ts";

const base = { health: 100, examining: false, spread: 0, zoomImg: false, zooming: false, scopeLerp: 0, noDefault: false, fov: 90 };
test("crosshair: ev.io's gap and scope fade; hidden while examining, dead or for weapons without one", () => {
  const c = crosshairState({ ...base, spread: 0.018 })!;
  assert.deepEqual([c.show, c.gap, c.alpha, c.scope], [true, 8.5, 1, 0]); // 3 + 312 × .018 = 8.6, to half a pixel
  assert.equal(crosshairState({ ...base, examining: true }), null);
  assert.equal(crosshairState({ ...base, health: 0 })!.show, false);
  assert.equal(crosshairState({ ...base, noDefault: true })!.show, false);
  assert.equal(crosshairState({ ...base, off: true })!.show, false, "the full map open, or no shooting in this mode");
  // sniper: aimed halfway, scope half in; 2.9 m at 1 m under a 40° field of view = 3.98 screen heights
  const s = crosshairState({ ...base, zoomImg: true, zooming: true, scopeLerp: 0.5, fov: 40 })!;
  assert.deepEqual([s.alpha, s.scope, s.scopeSize], [0.5, 0.5, 3.98]);
  assert.equal(crosshairState({ ...base, zoomImg: true, zooming: false, scopeLerp: 1 })!.scope, 0, "scope gone once out");
  assert.ok(sameCrosshair(crosshairState(base), crosshairState({ ...base, spread: 0.0001 })), "small changes are not resent");
});

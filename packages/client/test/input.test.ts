// Keyboard and mouse -> ev.io's input actions, as ev.io's InputReader samples them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_KEYS, InputReader, readInputConfig, readViewSettings } from "../src/input.ts";

test("ev.io's stored settings are read with its shortened names; lost actions keep their default key", () => {
  assert.deepEqual(readInputConfig(null).keyCodeToActionMap, DEFAULT_KEYS);
  // W rebound to I (73); action 1 (S, 83) missing from the stored map
  const map: Record<string, string> = {};
  for (const [k, a] of Object.entries(DEFAULT_KEYS)) if (a !== 1) map[k === "87" ? "73" : k] = String(a);
  const stored = JSON.stringify({ inputs: { Q103: map, QNR: { x: 0.3, y: 0.2 }, QUZ: { x: 0.04, y: 0.04 }, Q13Q: true, sensitivityByWpnId: {} } });
  const c = readInputConfig(stored);
  assert.equal(c.keyCodeToActionMap["73"], 0);
  assert.equal(c.keyCodeToActionMap["87"], undefined);
  assert.equal(c.keyCodeToActionMap["83"], 1);
  assert.deepEqual(c.sensitivity, { x: 0.3, y: 0.2 });
  assert.equal(c.invertY, true);
  assert.deepEqual(readInputConfig("{not json").sensitivity, { x: 0.1, y: 0.1 });
  // "High Precision Mouse Input" (a top-level setting, not in inputs)
  assert.equal(readInputConfig(null).highPrecision, false);
  assert.equal(readInputConfig('{"enableHighPrecisionMouseInput":true,"inputs":{}}').highPrecision, true);
});

test("a sample: held, presses and releases since the last one, look = -movement / 60 * sensitivity", () => {
  const r = new InputReader(readInputConfig(null));
  assert.equal(r.down(87), true);
  assert.equal(r.down(-1), true); // left mouse: fire (5)
  assert.equal(r.down(999), false);
  r.move(60, -30);
  let s = r.sample();
  assert.deepEqual(s.held.sort(), [0, 5]);
  assert.deepEqual(s.pressed.sort(), [0, 5]);
  assert.ok(Math.abs(s.look[0] - -0.1) < 1e-12 && Math.abs(s.look[1] - 0.05) < 1e-12);
  r.down(87); // key repeat: no second press
  r.up(-1);
  s = r.sample();
  assert.deepEqual(s.pressed, []);
  assert.deepEqual(s.released, [5]);
  assert.deepEqual(s.look, [0, 0]);
});

test("ADS sensitivity while aiming; a jump over 100 px against the last direction is dropped", () => {
  const r = new InputReader(readInputConfig(null));
  r.down(-3); // right mouse: aim (6)
  r.move(60, 0);
  assert.ok(Math.abs(r.sample().look[0] - -0.05) < 1e-12);
  r.move(-150, 0); // the opposite way, too far: ev.io drops it
  assert.deepEqual(r.sample().look, [0, 0]);
  r.wheel(-1);
  const s = r.sample();
  assert.ok(s.held.includes(10), "the wheel is held for one sample (ev.io's next-weapon reads held)");
  assert.ok(!r.sample().held.includes(10), "and let go after it");
});

test("the wheel: one switch a direction per 500 ms, however many events a notch sends (ev.io)", () => {
  const r = new InputReader(readInputConfig(null));
  const count = (a: number) => r.sample().pressed.filter((x) => x === a).length;
  r.wheel(100, 1000); r.wheel(100, 1016); r.wheel(100, 1400);
  assert.equal(count(11), 1, "a notch's burst of events is one press");
  r.wheel(-100, 1450);
  assert.equal(count(10), 1, "the other direction has its own clock");
  r.wheel(100, 1501);
  assert.equal(count(11), 1, "after 500 ms the wheel switches again");
});

test("view settings: field of view, its kind and the zoomed fields of view, ev.io's defaults otherwise", () => {
  assert.deepEqual(readViewSettings(null).zooms.zoomSniper, 40);
  assert.deepEqual([readViewSettings(null).frameCap, readViewSettings('{"frameCap":60}').frameCap, readViewSettings('{"frameCap":60}', true).frameCap], [144, 60, 0]);
  const v = readViewSettings(JSON.stringify({ fov: 105, horizontalFOV: true, zoomAr: 50, zoomSniper: "x", lowDetailWeapons: true, inputs: {} }));
  assert.deepEqual([v.fov, v.horizontalFOV, v.zooms.zoomAr, v.zooms.zoomSniper, v.lowDetailWeapons], [105, true, 50, 40, true]);
});

test("the display settings (M5 5.2): off by default, as stored else", () => {
  const off = readViewSettings(null), on = readViewSettings(JSON.stringify({ showFPS: true, showPing: true, enableCinematicMode: true, noBigAnimatedSprites: true }));
  for (const k of ["showFPS", "showPing", "enableCinematicMode", "noBigAnimatedSprites"] as const) { assert.equal(off[k], false, k); assert.equal(on[k], true, k); }
});

test("a weapon's own sensitivity, while that weapon is in hand and the player turned it on", () => {
  const own = { sensitivity: { x: 0.4, y: 0.2 }, adsSensitivity: { x: 0.02, y: 0.01 }, active: true };
  const r = new InputReader(readInputConfig(JSON.stringify({ inputs: { QNR: { x: 0.1, y: 0.1 }, QUZ: { x: 0.05, y: 0.05 }, sensitivityByWpnId: { 6: own, 7: { ...own, active: false }, 8: { active: true } } } })));
  const turn = (weapon: number, aim = false) => { r.weaponId = weapon; if (aim) r.down(-3); r.move(-60, 0); const x = r.sample().look[0]; if (aim) r.up(-3); return +x.toFixed(6); };
  assert.deepEqual([turn(4), turn(6), turn(6, true), turn(7), turn(8), turn(4, true)], [0.1, 0.4, 0.02, 0.1, 0.1, 0.05]);
});

test("input: a mouse button whose release never came is let go by the next mouse event", () => {
  const r = new InputReader(readInputConfig(null));
  r.down(-1); r.down(-3); r.down(87);
  assert.equal(r.buttons(1 | 2), false);
  assert.equal(r.buttons(2), true);
  const s = r.sample();
  assert.ok(!s.held.includes(5) && s.held.includes(6) && s.held.length === 2, "the right button and the key stay");
  assert.ok(r.down(-1) && r.sample().held.includes(5), "the next click works");
});

test("input: a click between two frames, sampled at its press and release, is seen", () => {
  const r = new InputReader(readInputConfig(null));
  r.down(-1); const a = r.sample(); r.up(-1); const b = r.sample();
  assert.ok(a.held.includes(5) && !b.held.includes(5));
});

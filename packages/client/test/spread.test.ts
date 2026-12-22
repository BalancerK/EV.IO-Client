import { test } from "node:test";
import assert from "node:assert/strict";
import { weaponSpread } from "../src/spread.ts";

const still = { zooming: false, grounded: true, ticksSinceLastMove: 100, ticksSinceLastShot: 100 };
test("spread: as ev.io's getSpread (auto rifle and shotgun numbers)", () => {
  const ar = { spreadMin: 0, spreadMax: 0.02, spreadMinZoom: 0, zoomSpreadMod: 0, primaryWeapon: true };
  assert.equal(weaponSpread(1, ar, still), 0);
  assert.ok(Math.abs(weaponSpread(1, ar, { ...still, ticksSinceLastShot: 0 }) - 0.018) < 1e-12, "just fired");
  assert.ok(Math.abs(weaponSpread(1, ar, { ...still, ticksSinceLastMove: 1 }) - 0.0112) < 1e-12, "just stopped");
  assert.equal(weaponSpread(1, ar, { ...still, grounded: false }), 0.05, "in the air");
  assert.equal(weaponSpread(1, ar, { ...still, zooming: true, ticksSinceLastShot: 0 }), 0, "aimed: zoomSpreadMod 0");
  const shotgun = { spreadMin: 0.08, spreadMax: 0.1, spreadMinZoom: 0.065, zoomSpreadMod: 0.85 };
  assert.equal(weaponSpread(1, shotgun, still), 0.08);
  assert.ok(Math.abs(weaponSpread(1, shotgun, { ...still, zooming: true }) - 0.068) < 1e-12);
  assert.ok(Math.abs(weaponSpread(1, ar, still, 2) - 0) < 1e-12, "tier: only right after a shot");
  assert.ok(Math.abs(weaponSpread(1, ar, { ...still, ticksSinceLastShot: 0 }, 2) - 0.04) < 1e-12);
  assert.equal(weaponSpread(1, {}, still), 0, "no spread data");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { damageNumber, hitDamage, placeNumber } from "../src/damage-numbers.ts";

test("hitDamage: dmg × 0.01, the headshot factor (the Desert Eagle's own), the room's multiplier", () => {
  assert.deepEqual(hitDamage(4, { dmg: 10 }, false, false, 1), { damage: 0.1, mult: 1 });
  const head = hitDamage(4, { dmg: 10 }, false, true, 2);
  assert.equal(head.mult, 1.5); assert.ok(Math.abs(head.damage - 0.3) < 1e-12);
  assert.equal(hitDamage(281, { dmg: 40 }, false, true, 1).mult, 1.55);
  assert.ok(Math.abs(hitDamage(6, { dmg: 75, dmgModifierZooming: 2 }, true, false, 1).damage - 1.5) < 1e-12);
});

test("damageNumber: text, colour (armour over headshot), height and scale as ev.io", () => {
  const n = damageNumber(1, 2, 3, 1, 0.1, 1, 0);
  assert.deepEqual(n, { x: 1, y: 3.25, z: 3, text: "10", color: "white", scale: 0.8 });
  assert.equal(damageNumber(0, 0, 0, 1, 0.15, 1.5, 0).color, "#d82f2f");
  assert.equal(damageNumber(0, 0, 0, 1, 0.15, 1.5, 0.2).color, "#9ed3ff");
  assert.equal(damageNumber(0, 0, 0, 1, 0.75, 1, 0).scale, 2);
});

test("placeNumber: at the point at first, full opacity until ~0.27 s, gone after 0.6 s", () => {
  const n = damageNumber(0, 0, 0, 1, 0.1, 1, 0);
  const a = placeNumber(n, 0, 0, 10, 60, 1280, 720, 0, 0)!;
  assert.deepEqual([a.x, a.y, a.h], [640, 360, 0.8]);
  assert.ok(a.alpha >= 1);
  assert.ok(placeNumber(n, 0, 0, 10, 60, 1280, 720, 500, 0)!.alpha < 0.3);
  assert.equal(placeNumber(n, 0, 0, 10, 60, 1280, 720, 601, 0), null);
});

test("hitDamage: battle royale's base (0.7, or the weapon's own) and tiers", () => {
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} ${b}`);
  near(hitDamage(4, { dmg: 10 }, false, false, 1, {}, { battleRoyale: true, useWeaponTiers: true, tier: 1 }).damage, 0.07);
  near(hitDamage(4, { dmg: 10 }, false, false, 1, {}, { useWeaponTiers: true, tier: 3 }).damage, 0.1 * 1.15 ** 2);
  near(hitDamage(4, { dmg: 10, brDmg: 8, dmgPerTier: 1.2 }, false, false, 1, {}, { battleRoyale: true, useWeaponTiers: true, tier: 2 }).damage, 0.096);
});

// ev.io's weapon rules on a physics player (shortened names): switching, reloading, the fire check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyShot, armRecoil, canFire, handleReloading, switchWeapons, syncWeapons, tickWeaponCounters } from "../src/weapon-rules.ts";

const weapons = { dataById: {
  4: { id: 4, primaryWeapon: true, cooldown: 3, clipSize: 30, cooldown2: 40, knockback: 1, knockbackMax: 2 },
  5: { id: 5, primaryWeapon: true, cooldown: 10, clipSize: 6, cooldown2: 30 },
  7: { id: 7, cooldown: 12, cooldownZoom: 20, clipSize: 2, cooldown2: 50 },
  262: { id: 262, melee: true, cooldown: 8 },
} };
const slot = (ammo: number, clip: number) => ({ Qwhxdz7: ammo, Qwhw4u9: clip, Qwhlcdr: 0 });
const player = (): Record<string, any> => ({
  Qslw9vf: 4, Qq7zdfv: 100, Q3igok2: -1, Qv7w1q0: -1, Qezh4wz: 50, Qwx5aeh: 50, Qql6t28: -1,
  Qz8l93a: { Qhswtsz: 10, Qe2qk8v: 1, Qvven1v: 0 },
  Qwf7j5k: { 4: slot(90, 30), 5: slot(18, 6), 7: slot(0, 0), 262: slot(9999, 9999) } as Record<number, any>,
});
const none = new Set<number>();

test("switching: the wheel steps through weapons with rounds, keys pick one, 12 cycles the primaries", () => {
  const ps = player();
  switchWeapons(ps, new Set([10]), none, weapons, 1); // next: 5 (7 has no rounds)
  assert.deepEqual([ps.Qslw9vf, ps.Qsqzq8e, ps.Q3igok2, ps.Qv7w1q0], [5, 4, 10, -1]);
  switchWeapons(ps, new Set([11]), none, weapons, 1);
  assert.equal(ps.Qslw9vf, 4, "previous");
  switchWeapons(ps, new Set([11]), none, weapons, 1);
  assert.equal(ps.Qslw9vf, 262, "previous wraps round");
  switchWeapons(ps, none, new Set([12]), weapons, 1);
  assert.equal(ps.Qslw9vf, 4, "primary key from the sword: the first primary");
  switchWeapons(ps, none, new Set([12]), weapons, 2);
  assert.deepEqual([ps.Qslw9vf, ps.Q3igok2], [5, 5], "again: the next primary; the countdown scales with time");
  switchWeapons(ps, none, new Set([13]), weapons, 1);
  assert.equal(ps.Qslw9vf, 5, "the shotgun has no rounds: no switch");
  ps.Qkno30b = true;
  switchWeapons(ps, new Set([10]), none, weapons, 1);
  assert.equal(ps.Qslw9vf, 5, "examining: the wheel does nothing");
});

test("fire check, shot and reload as ev.io's canPlayerFire, applyFiredWeaponStateChange, handleReloading", () => {
  const ps = player();
  assert.equal(canFire(ps, weapons, 1), 0);
  applyShot(ps, weapons, 1);
  assert.deepEqual([ps.Qwf7j5k[4].Qwhw4u9, ps.Qezh4wz, ps.Qql6t28], [29, 0, 4]);
  armRecoil(ps, weapons);
  assert.deepEqual([ps.Qq1azjr, ps.Qq1azd5], [0, 1], "knockback 1, max 2: half way");
  assert.equal(canFire(ps, weapons, 1), 1, "cooling down");
  ps.Qezh4wz = 2;
  assert.equal(canFire(ps, weapons, 1), 0, "cooldown 3: the third tick after");
  ps.Q3igok2 = 3;
  assert.equal(canFire(ps, weapons, 1), 4, "switching");
  ps.Q3igok2 = -1;
  // empty clip: no shot (6); the reload starts the same tick and refills when its countdown hits 0
  ps.Qwf7j5k[4].Qwhw4u9 = 0;
  assert.equal(canFire(ps, weapons, 1), 6);
  assert.equal(handleReloading(ps, weapons, 1, false), true);
  assert.deepEqual([ps.Qv7w1q0, ps.Qip7nqm], [40, 40]);
  assert.equal(canFire(ps, weapons, 1), 6, "still empty while reloading");
  for (let i = 0; i < 40; i++) { tickWeaponCounters(ps); handleReloading(ps, weapons, 1, false); }
  assert.deepEqual([ps.Qv7w1q0, ps.Qwf7j5k[4].Qwhw4u9, ps.Qwf7j5k[4].Qwhxdz7], [0, 30, 60]);
  assert.equal(handleReloading(ps, weapons, 1, true), false, "full: reload does nothing");
  ps.Qwf7j5k[4].Qwhw4u9 = 20;
  tickWeaponCounters(ps);
  assert.equal(handleReloading(ps, weapons, 1, true), true, "reload held with rounds spent");
  assert.equal(canFire(ps, weapons, 1), 5);
  ps.Qq7zdfv = 0;
  ps.Qv7w1q0 = -1;
  assert.equal(canFire(ps, weapons, 1), 3, "dead");
});

test("the server's weapons each tick: pickups in, spent ones out, magazines as ev.io takes them", () => {
  const to = (s: Record<string, unknown>) => ({ Qwhxdz7: s.ammo, Qwhw4u9: s.clip, Qwhlcdr: s.tier });
  const server = (w: object, more = {}) => ({ weaponReloadingCooldownCountdown: -1, switchWeaponCountdown: -1, weapons: w, ...more });
  const ps = player();
  syncWeapons(ps, server({ 4: { ammo: 60, clip: 28, tier: 2 }, 523: { ammo: 0, clip: 1, tier: 0 } }), 5, to);
  assert.deepEqual(ps.Qwf7j5k, { 4: { Qwhxdz7: 60, Qwhw4u9: 28, Qwhlcdr: 2 }, 523: { Qwhxdz7: 0, Qwhw4u9: 1, Qwhlcdr: 0 } });
  // the server has more: it may not know our last shots yet
  ps.Qezh4wz = 2; syncWeapons(ps, server({ 4: { ammo: 60, clip: 30, tier: 2 } }), 5, to);
  assert.equal(ps.Qwf7j5k[4].Qwhw4u9, 28);
  ps.Qezh4wz = 5; syncWeapons(ps, server({ 4: { ammo: 60, clip: 30, tier: 2 } }), 5, to);
  assert.equal(ps.Qwf7j5k[4].Qwhw4u9, 30);
  // never while either side reloads or switches; the reserve still is
  ps.Qv7w1q0 = 3; syncWeapons(ps, server({ 4: { ammo: 10, clip: 0, tier: 2 } }), 5, to);
  assert.deepEqual([ps.Qwf7j5k[4].Qwhw4u9, ps.Qwf7j5k[4].Qwhxdz7], [30, 10]);
  ps.Qv7w1q0 = -1; syncWeapons(ps, server({ 4: { ammo: 0, clip: 0, tier: 2 } }, { switchWeaponCountdown: 4 }), 5, to);
  assert.equal(ps.Qwf7j5k[4].Qwhw4u9, 30);
  syncWeapons(ps, server({ 4: { ammo: 0, clip: 0, tier: 2 } }), 5, to);
  assert.equal(canFire(ps, weapons, 1), 2, "out of ammo");
});

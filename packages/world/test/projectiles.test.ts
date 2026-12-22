import { test } from "node:test";
import assert from "node:assert/strict";
import { beepsAndBlinks, flashAlpha, packProjectiles, projectileLook, projectileLooks } from "../src/projectiles.ts";

test("projectile looks from the weapon data; hitscan weapons have none", () => {
  const rocket = projectileLook({ aoe: 10, dieSound: "explosion", flyingSound: "rocketFly", projectileSpeed: 1.4, projectileRadius: 0.25, timeTillLockOn: 18 })!;
  assert.equal(rocket.model, "rpg.evobj");
  assert.equal(rocket.scale, 2.2);
  assert.equal(rocket.gravity, undefined, "a rocket flies");
  const mine = projectileLook({ aoe: 8, isMine: true, gravity: 0.048, projectileModel: "mine.evobj", projectileSpeed: 0.9, projectileModelScale: 0.85 })!;
  assert.deepEqual([mine.model, mine.scale, mine.isMine, mine.gravity], ["mine.evobj", 0.85, true, 0.048]);
  assert.equal(projectileLook({ projectileSpeed: "0", pseudoProjectileSpeed: 16 }), undefined);
  const doc = { data: [{ type: "node--weapon", attributes: { drupal_internal__nid: 46, field_weapon_data: JSON.stringify({ gravity: 0.048, projectileSpeed: 0.9, projectileModel: "grenade_frag.evobj" }) } }] };
  assert.deepEqual(Object.keys(projectileLooks(doc)), ["46"], "grenades count without a hand model");
});

test("projectiles packed from the state", () => {
  const [p] = packProjectiles({ projectiles: { 7: { id: 7, ownerId: "a", weaponId: 8, position: { x: 1, y: 2, z: 3 }, vec: { x: 0, y: 0, z: -1 }, tickStartedEmittingSmoke: null, countdownTimer: null, rayEnd: { x: 0, y: 0, z: 0 }, targetId: null, aoe: 10 } } });
  assert.deepEqual([p.id, p.weaponId, p.x, p.vz, p.smokeSince, p.rayEnd, p.target, p.aoe], ["7", 8, 1, -1, null, null, null, 10]);
});

test("beeps: a mine beeps every 4 ticks and blinks every 8; a sticky every 10 of its countdown", () => {
  const mine = projectileLook({ isMine: true, gravity: 0.048, projectileSpeed: 0.9 })!;
  const [p] = packProjectiles({ projectiles: { 1: { id: 1, weaponId: 173, position: { x: 0, y: 0, z: 0 }, countdownTimer: 50 } } });
  let beeps = 0, blinks = 0;
  const memo = { activeSince: 99999999 };
  for (let t = 1; t <= 16; t++) { const b = beepsAndBlinks(p, mine, memo, t, 1); beeps += b.beep; blinks += b.blink ? 1 : 0; }
  assert.deepEqual([beeps, blinks], [4, 2]);
  const sticky = projectileLook({ beep: true, gravity: 0.048, projectileSpeed: 0.9 })!;
  assert.equal(beepsAndBlinks({ ...p, countdown: 20 }, sticky, { activeSince: 99999999 }, 5, 1).beep, 1);
  assert.equal(beepsAndBlinks({ ...p, countdown: 21 }, sticky, { activeSince: 99999999 }, 5, 1).beep, 0);
});

test("the flash's white fades over the ticks", () => {
  assert.equal(flashAlpha(1, 2.05, 0, 0), 1, "full strength: white (capped at 1)");
  assert.ok(Math.abs(flashAlpha(1, 1, 50, 0) - 0.5 * 0.5 * 0.5) < 1e-9);
  assert.equal(flashAlpha(1, 1, 100, 0), 0);
});

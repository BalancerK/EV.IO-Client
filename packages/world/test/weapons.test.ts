import test from "node:test";
import assert from "node:assert/strict";
import { bulletLook, firstPersonData, heldWeaponModel, parseWeaponList, pickupLook, weaponListOf, type SpawnState } from "../src/weapons.ts";

// shape of ev.io's weapon list (JSON:API), cut down to the fields read
const doc = {
  data: [
    { type: "node--weapon", attributes: { drupal_internal__nid: 4, field_weapon_data: '{"name":"Auto Rifle","primaryWeapon":true,"zoom":"30","customZoomSetting":"zoomAr","positionX":"0","zoomPositionY":"-.05","spawnShells":true}' },
      relationships: { field_model: { data: { id: "f1" } }, field_lod: { data: { id: "f2" } } } },
    { type: "node--weapon", attributes: { drupal_internal__nid: 7, field_weapon_data: '{"invisible":"true"}' },
      relationships: { field_model: { data: { id: "f3" } }, field_lod: { data: null } } },
  ],
  included: [
    { id: "f1", attributes: { uri: { url: "/sites/default/files/ar.evobj" } } },
    { id: "f2", attributes: { uri: { url: "/sites/default/files/ar_lod.evobj" } } },
    { id: "f3", attributes: { uri: { url: "/sites/default/files/fists.evobj" } } },
  ],
};

test("weapon list: found in event replies, models and flags parsed as ev.io does", () => {
  assert.equal(weaponListOf({ rawWeaponsData: doc, minigame: null }), doc);
  assert.equal(weaponListOf(doc), doc);
  assert.equal(weaponListOf(1), null);
  assert.equal(weaponListOf({ data: [{ type: "node--map" }] }), null);
  const t = parseWeaponList(doc);
  assert.deepEqual(t[4], { model: "https://ev.io/sites/default/files/ar.evobj", lod: "https://ev.io/sites/default/files/ar_lod.evobj", invisible: false, melee: false, primary: true, aoe: false, shockDeath: false,
    fp: { zoom: 30, customZoomSetting: "zoomAr", positionX: 0, zoomPositionY: -0.05, spawnShells: true, singleHand: false, zoomImg: false, playReloadAnimation: false, noDefaultCrosshair: false, disableMuzzleFlash: false } });
  // field_weapon_data mixes numbers and number strings; empty and junk values are left out
  assert.deepEqual(firstPersonData({ sprintRotX: 1, sprintPosX: "0.2", recoil: "", fpModelScale: "x", singleHand: "true" }), { sprintRotX: 1, sprintPosX: 0.2, singleHand: true, zoomImg: false, spawnShells: false, playReloadAnimation: false, noDefaultCrosshair: false, disableMuzzleFlash: false });
  assert.equal(t[7].lod, t[7].model, "no LOD: the model");
  assert.equal(t[7].invisible, true);
  assert.equal(heldWeaponModel(4, t, undefined), t[4].lod);
  assert.equal(heldWeaponModel(4, t, { autoRifleSkinUrl: "https://ev.io/x.evobj" }), "https://ev.io/x.evobj");
  assert.equal(heldWeaponModel(7, t, undefined), null);
  assert.equal(heldWeaponModel(99, t, undefined), null);
});

test("pickups: weapon LOD with tier glow, ammo box in no-gun modes, items, empty spawns", () => {
  const weapons = { 4: { model: "m", lod: "https://ev.io/lod.evobj", invisible: false, melee: false, primary: true } };
  const spawn = (o: Partial<SpawnState>): SpawnState => ({ weaponId: -1, itemId: -1, spawnTick: 0, tier: 0, nftNid: null, ...o });
  assert.deepEqual(pickupLook(spawn({ weaponId: 4, tier: 2 }), weapons, "deathmatch", "/pub/"), { model: "https://ev.io/lod.evobj", lift: 0, scale: 1, glow: { color: 0x4141cc, opacity: 0.7 } });
  assert.equal(pickupLook(spawn({ weaponId: 4 }), weapons, "last_man_standing", "/pub/")?.model, "/pub/data/ammobox.evobj");
  assert.deepEqual(pickupLook(spawn({ itemId: 0 }), weapons, "deathmatch", "/pub/"), { model: "/pub/data/HealthBoost.evobj", lift: 0.545, scale: 1, glow: null });
  assert.equal(pickupLook(spawn({}), weapons, "deathmatch", "/pub/"), null);
  assert.equal(pickupLook(spawn({ weaponId: 99 }), weapons, "deathmatch", "/pub/"), null);
});

test("bullet look: hitscan weapons with a pseudo speed; ev.io's colour quirk", () => {
  assert.deepEqual(bulletLook({ pseudoProjectileSpeed: "16", projectileSpeed: "0" }), { speed: 16, color: 0xf8f4d4, alpha: 0.4, laser: false });
  assert.deepEqual(bulletLook({ pseudoProjectileSpeed: "27.0", projectileSpeed: "0", rayColor: "bff100", rayAlpha: "0.5", isLaser: "true" }), { speed: 27, color: 0xffffff, alpha: 0.5, laser: true });
  assert.equal(bulletLook({ projectileSpeed: "1.4" }), undefined);
  assert.equal(bulletLook({ pseudoProjectileSpeed: "5", projectileSpeed: "1" }), undefined);
});

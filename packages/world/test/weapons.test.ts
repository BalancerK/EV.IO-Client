import test from "node:test";
import assert from "node:assert/strict";
import { heldWeaponModel, parseWeaponList, weaponListOf } from "../src/weapons.ts";

// shape of ev.io's weapon list (JSON:API), cut down to the fields read
const doc = {
  data: [
    { type: "node--weapon", attributes: { drupal_internal__nid: 4, field_weapon_data: '{"name":"Auto Rifle"}' },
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
  assert.deepEqual(t[4], { model: "https://ev.io/sites/default/files/ar.evobj", lod: "https://ev.io/sites/default/files/ar_lod.evobj", invisible: false, melee: false });
  assert.equal(t[7].lod, t[7].model, "no LOD: the model");
  assert.equal(t[7].invisible, true);
  assert.equal(heldWeaponModel(4, t, undefined), t[4].lod);
  assert.equal(heldWeaponModel(4, t, { autoRifleSkinUrl: "https://ev.io/x.evobj" }), "https://ev.io/x.evobj");
  assert.equal(heldWeaponModel(7, t, undefined), null);
  assert.equal(heldWeaponModel(99, t, undefined), null);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSkinPoses, parseSkinSounds, skinSoundsFor } from "../src/weapons.ts";
import { SnapshotPacker, zoneAt } from "../src/snapshot.ts";

test("skin sounds: kept by model path, short values dropped, paths become ev.io URLs", () => {
  const m = parseSkinSounds([
    { field_model: "/sites/default/files/skins/ar_gold.evobj", field_fire_sound: "/sites/default/files/sounds/gold_fire.mp3", field_reload_sound: "" },
    { field_model: "/sites/default/files/skins/plain.evobj", field_fire_sound: "abc" },
  ]);
  assert.equal(m.size, 1);
  const info = { autoRifleSkinUrl: "https://ev.io/sites/default/files/skins/ar_gold.evobj" };
  assert.deepEqual(skinSoundsFor(4, info, m), { shoot: "https://ev.io/sites/default/files/sounds/gold_fire.mp3", reload: null });
  assert.equal(skinSoundsFor(9, info, m), null); // the laser rifle: no skin set
  assert.equal(skinSoundsFor(4, undefined, m), null);
});

test("zone: sent when it changes, moved from start to end over the duration", () => {
  const p = new SnapshotPacker();
  const g = { roomParams: { gameModeId: "last_man_standing", ticksPerSec: 20 }, gameStartedAt: 100, zoneStartTime: 200, zoneStartX: 0, zoneStartZ: 0, zoneStartRadius: 300, zoneEndX: 50, zoneEndZ: -50, zoneEndRadius: 100 };
  const z = p.zone(g)!.zone!;
  assert.equal(p.zone(g), null);
  assert.deepEqual(zoneAt(z, 300), [0, 0, 300]);
  assert.deepEqual(zoneAt(z, 300 + 250), [25, -25, 200]); // half of 25 s at 20 ticks a second
  assert.deepEqual(zoneAt(z, 5000), [50, -50, 100]);
  assert.deepEqual(p.zone({ roomParams: { gameModeId: "ffa" } }), { type: "zone", zone: null });
});

test("skin poses: a skin's own places, numbers in strings too; what it does not name is left out", () => {
  const p = parseSkinPoses([
    { field_model: "/m/SoulLR.evobj", field_weapon_data: '{"positionY": 0.2, "zoomPositionY": "-.1", "positionX": null, "dmg": 5}' },
    { field_model: "/m/SoulLR.evobj", field_weapon_data: '{"positionY": 9}' }, // (the first entry counts)
    { field_model: "/m/none.evobj" }, { field_model: "/m/broken.evobj", field_weapon_data: "{" }, { field_model: "/m/other.evobj", field_weapon_data: '{"dmg": 5}' },
  ]);
  assert.deepEqual(p, { "https://ev.io//m/SoulLR.evobj": { positionY: 0.2, zoomPositionY: -0.1 } });
  assert.deepEqual(parseSkinPoses(null), {});
});

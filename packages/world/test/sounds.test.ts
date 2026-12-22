import { test } from "node:test";
import assert from "node:assert/strict";
import { placeSound, playerSounds, weaponSounds, type SoundPlayer } from "../src/sounds.ts";

test("placed sounds fade over 60 m and pan to their side", () => {
  // camera at the origin looking along -z: +x is to the right
  const right = placeSound({ name: "mg", volume: 1, x: 30, y: 0, z: 0 }, 0, 0, 0, 0, -1)!;
  assert.ok(Math.abs(right.volume - 0.5) < 1e-9);
  assert.ok(right.pan > 0.99, "a sound on the right pans right: " + right.pan);
  const left = placeSound({ name: "mg", volume: 1, x: -10, y: 0, z: 0 }, 0, 0, 0, 0, -1)!;
  assert.ok(left.pan < -0.99);
  const ahead = placeSound({ name: "mg", volume: 1, x: 0, y: 0, z: -10 }, 0, 0, 0, 0, -1)!;
  assert.ok(Math.abs(ahead.pan) < 1e-9);
  assert.equal(placeSound({ name: "mg", volume: 1, x: 61, y: 0, z: 0 }, 0, 0, 0, 0, -1), null, "out of hearing: not played");
  assert.ok(placeSound({ name: "mg", volume: 1, x: 61, y: 0, z: 0, falloff: 70 }, 0, 0, 0, 0, -1));
  const centred = placeSound({ name: "get_hit", volume: 3 }, 5, 5, 5, 1, 0)!;
  assert.deepEqual([centred.volume, centred.pan], [1, 0], "no place: centred, at most 1");
});

const base = (o: Partial<SoundPlayer> = {}): SoundPlayer => ({
  id: "p1", health: 1, joinState: 1, position: { x: 0, y: 0, z: 0 }, velocity: { y: 0 }, grounded: true, sprinting: false, crouching: false,
  zooming: false, justTeleported: false, ticksSinceLastJump: 50, ...o,
});

test("jumps, landings and steps as ev.io plays them", () => {
  const names = (a: ReturnType<typeof playerSounds>) => a.map((c) => c.name);
  assert.deepEqual(names(playerSounds(base(), base({ ticksSinceLastJump: 0 }), 10, true, 1, new Map())), ["jump"]);
  const land = playerSounds(base({ grounded: false, velocity: { y: -0.3 } }), base(), 10, false, 1, new Map());
  assert.equal(land[0].name, "step");
  assert.ok(Math.abs(land[0].volume - 0.51) < 1e-9, "louder the faster it fell");
  assert.equal(land[0].x, 0, "another player's sound has its place");
  // one step every 6 ticks while moving on the ground
  let steps = 0;
  for (let t = 0; t < 60; t++) steps += names(playerSounds(base(), base({ position: { x: 0.1, y: 0, z: 0 } }), t, true, 1, new Map())).filter((n) => n === "step").length;
  assert.equal(steps, 10);
  assert.deepEqual(playerSounds(base(), base({ health: 0, ticksSinceLastJump: 0 }), 10, true, 1, new Map()), [], "the dead are silent");
});

test("weapon sound fields", () => {
  assert.deepEqual(weaponSounds({ shootSound: "mg", shootSoundVolume: "0.8", reloadSound: "reload_mg", primaryWeapon: "true" }), { shoot: "mg", shootVolume: 0.8, reload: "reload_mg", primary: true, melee: false, pump: false });
});

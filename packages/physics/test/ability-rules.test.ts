import { test } from "node:test";
import assert from "node:assert/strict";
import { useEvioAbilityRules, type AbilityModule } from "../src/ability-rules.ts";

const names = { abilityBuild: "B", mana5: "M", godMode: "G", weapons: "W", clip: "C", equippedWeaponId: "E", crouching: "K" };
const sim: AbilityModule = { Q94ze8t: (ps: any) => ps.M >= 1, Qai8iwi: () => 1 };
const def = { sessionId: 0 };

test("teleport: ev.io's cost by level, not the stand-in's full charge", () => {
  const ed: AbilityModule = { ...sim };
  useEvioAbilityRules(ed, names);
  const ps = { B: [3], M: 0.4, E: 1 };
  assert.equal(ed.Qai8iwi(ps, def, {}), 0.333);
  assert.equal(ed.Q94ze8t(ps, def, {}, { dataById: {} }), true);
  assert.equal(ed.Q94ze8t({ ...ps, M: 0.3 }, def, {}, { dataById: {} }), false);
  assert.equal(ed.Q94ze8t({ ...ps, K: true }, def, {}, { dataById: {} }), false, "crouching");
  assert.equal(ed.Q94ze8t({ ...ps, B: [0] }, def, {}, { dataById: {} }), false, "not in the build");
  assert.equal(ed.Q94ze8t(ps, def, {}, { dataById: { 1: { noTP: true } } }), false, "a weapon without teleport");
  assert.equal(ed.Q94ze8t({ ...ps, W: { 523: { C: 1 } } }, def, {}, { dataById: {} }), false, "the flag");
  assert.equal(ed.Q94ze8t({ M: 0.5 }, def, {}, {}), false, "no build: the stand-in's rule");
});

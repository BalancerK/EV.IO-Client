import { test } from "node:test";
import assert from "node:assert/strict";
import { RF, spectatorRules } from "../src/snapshot.ts";

test("spectatorRules: ev.io's game modes (step 3.7b)", () => {
  assert.equal(spectatorRules("survival"), RF.SURVIVAL | RF.FREE_SPEC_CAM);
  assert.equal(spectatorRules("last_team_standing"), RF.ONLY_TEAM_SPEC);
  assert.equal(spectatorRules("search_and_destroy"), RF.ONLY_TEAM_SPEC);
  assert.equal(spectatorRules("last_man_standing"), 0);
  assert.equal(spectatorRules("deathmatch"), RF.FREE_SPEC_CAM);
  assert.equal(spectatorRules(undefined), RF.FREE_SPEC_CAM);
});

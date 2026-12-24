import test from "node:test";
import assert from "node:assert/strict";
import { RF } from "../../world/src/snapshot.ts";
import { spectatorView, victoryView } from "../src/camera-choice.ts";

test("the camera before, during and after a match is ev.io's", () => {
  for (const state of [0, 1, 3, 4]) assert.equal(spectatorView(0, state, 0), false, "in the menu: the camera paths");
  assert.equal(spectatorView(2, 0, 0), true); assert.equal(spectatorView(3, 1, 0), true, "a spectator goes on following at the end");
  assert.equal(spectatorView(2, 3, 0), false, "waiting for players: the camera paths");
  assert.equal(spectatorView(0, 0, RF.SOCIAL_CAM), true, "the social mode follows a player at once");
  assert.equal(spectatorView(4, 0, 0), false, "dead: the death camera"); assert.equal(spectatorView(4, 0, RF.SURVIVAL), true);
  assert.equal(victoryView(1, 0), true); assert.equal(victoryView(4, 0), true); assert.equal(victoryView(4, RF.SURVIVAL), false);
  for (const j of [0, 2, 3]) assert.equal(victoryView(j, 0), false, "not in the match: no victory camera");
});

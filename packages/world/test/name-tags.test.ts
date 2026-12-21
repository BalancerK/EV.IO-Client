import { test } from "node:test";
import assert from "node:assert/strict";
import { tagLook, tagScale, wantsTag, type TagRoom } from "../src/name-tags.ts";

const room = (o: Partial<TagRoom> = {}): TagRoom => ({
  teams: false, hideHealthBars: false, hideEnemyNonBossHealthBars: false, showEnemyBarsAfter: -1,
  ticksLeftInRound: 6000, ticksPerSec: 20, localTeam: 0, localJoinState: 1, ...o,
});
const player = { health0: 1, health1: 1, armor0: 0, armor1: 0, maxHealth: 1, team: 0, boss: false };

test("who gets a tag", () => {
  assert.equal(wantsTag({ team: 0, boss: false, joinState: 1 }, room(), false), true);
  assert.equal(wantsTag({ team: 0, boss: false, joinState: 1 }, room(), true), false, "never the local player");
  assert.equal(wantsTag({ team: 0, boss: false, joinState: 2 }, room(), false), false, "only once in game");
  assert.equal(wantsTag({ team: 0, boss: false, joinState: 1 }, room({ hideHealthBars: true }), false), false);
  assert.equal(wantsTag({ team: 2, boss: false, joinState: 1 }, room({ hideEnemyNonBossHealthBars: true, localTeam: 1 }), false), false);
  assert.equal(wantsTag({ team: 2, boss: true, joinState: 1 }, room({ hideEnemyNonBossHealthBars: true, localTeam: 1 }), false), true);
  assert.equal(wantsTag({ team: 1, boss: false, joinState: 1 }, room({ hideEnemyNonBossHealthBars: true, localTeam: 1 }), false), true);
});

test("bar values, colour and depth test", () => {
  assert.equal(tagLook({ ...player, health1: 0 }, room(), 0.5), null, "hidden without health");
  const rise = tagLook({ ...player, health0: 0.2, health1: 0.6, maxHealth: 2 }, room(), 0.5)!;
  assert.equal(rise.health, 0.2, "rises are eased, then divided by maxHealth");
  assert.equal(tagLook({ ...player, health0: 0.8, health1: 0.4 }, room(), 0.5)!.health, 0.4, "drops are immediate");
  assert.equal(tagLook(player, room(), 0)?.friend, false, "free for all: red");
  assert.equal(tagLook({ ...player, team: 1 }, room({ teams: true, localTeam: 1 }), 0)!.friend, true);
  assert.equal(tagLook({ ...player, team: 1 }, room({ teams: true, localTeam: 3 }), 0)!.friend, true, "team above 2 colours as 1");
  assert.equal(tagLook({ ...player, team: 1 }, room({ teams: true, localTeam: 3 }), 0)!.throughWalls, false, "...but is not the same team");
  assert.equal(tagLook({ ...player, team: 2 }, room({ teams: true, localTeam: 2 }), 0)!.throughWalls, true, "teammates through walls");
  assert.equal(tagLook(player, room({ localJoinState: 2 }), 0)!.throughWalls, true, "dead: everyone through walls");
  assert.equal(tagLook(player, room({ localJoinState: 3 }), 0)!.throughWalls, true, "spectating without teams");
  assert.equal(tagLook(player, room({ localJoinState: 3, teams: true }), 0)!.throughWalls, false, "spectating with teams");
  assert.equal(tagLook(player, room({ showEnemyBarsAfter: 30, ticksLeftInRound: 400 }), 0)!.throughWalls, true, "late in the round");
  assert.equal(tagLook(player, room({ showEnemyBarsAfter: 30, ticksLeftInRound: 800 }), 0)!.throughWalls, false);
});

test("size", () => {
  assert.equal(+tagScale(100, 30).toFixed(4), 0.08);
  assert.equal(+tagScale(100, 1).toFixed(4), 0.64, "8x at most");
  assert.equal(+tagScale(100, 100).toFixed(4), 0.072, "0.9x at least");
});

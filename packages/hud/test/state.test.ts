import { test } from "node:test";
import assert from "node:assert/strict";
import { hudState, roundClock, keyLabel, weaponAction } from "../src/state.ts";
import { setModes } from "../../world/src/modes.ts";
import { DEFAULT_KEYS } from "../../client/src/input.ts";

const ORDER = [4, 5, 6, 7, 262, 523];
const game = (me: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  tick: 1000, roundEndAt: null, ticksLeftInRound: 4600, matchState: 0, roomParams: { ticksPerSec: 20 },
  players: { "7": { joinState: 1, health: 0.75, armor: 0.2, mana: 0.5, equippedWeaponId: 4, abilityBuild: [2, 0, 0, 0, 0, 0, 0, 0, 1, 1], mana5: 0.75, mana2: 1.2, mana3: 0.4, weapons: { 4: { clip: 38, ammo: 99999 }, 262: { clip: 99999, ammo: 0 }, 7: { clip: 0, ammo: 0 } }, ...me } },
  ...extra,
});

test("hudState: bars, ability cards by charge, weapons in reverse list order, the timer", () => {
  const s = hudState(game({}), "7", ORDER)!;
  assert.equal(s.panels, true);
  assert.deepEqual([s.health, s.armor, s.stamina], [0.75, 0.2, 0.5]);
  // teleport level 2 costs 0.5: 0.75 → 1 charge, full card; HE 0.5: 1.2 → 2; smoke 1: 0.4
  assert.deepEqual(s.cards, [{ id: 0, fill: 1, count: 1 }, { id: 8, fill: 1, count: 2 }, { id: 9, fill: 0.4, count: 0 }]);
  // the sword (later in the list) above the rifle; the empty shotgun and the flag not carried hidden
  assert.deepEqual(s.weapons, [{ id: 262, ammo: "∞", active: false }, { id: 4, ammo: "38 / ∞", active: true }]);
  assert.equal(s.timer, "3:50");
  assert.equal(s.reload, null);
});

test("hudState: the predicted clip, weapon, reload and energy replace the state's", () => {
  const s = hudState(game({ weaponReloadingCooldownCountdown: 0 }), "7", ORDER, { equippedWeaponId: 262, clip: 99999, reloadCountdown: 0, lastReloadDuration: 0, health: 0.75, energy: { mana: 0.1, mana5: 0.25 } })!;
  assert.deepEqual(s.weapons.map((w) => [w.id, w.active]), [[262, true], [4, false]]);
  assert.equal(s.stamina, 0.1);
  assert.deepEqual(s.cards[0], { id: 0, fill: 0.5, count: 0 });
  const r = hudState(game({}), "7", ORDER, { equippedWeaponId: 4, clip: 0, reloadCountdown: 40, lastReloadDuration: 57, health: 0.75, energy: {} })!;
  assert.deepEqual(r.reload, { left: 40, total: 57, tickMs: 50 });
  assert.equal(r.weapons[1].ammo, "0 / ∞");
});

test("hudState: no panels between rounds or spectating; the flag hides the weapons; roundEndAt; no timer from 999999", () => {
  assert.equal(hudState(game({}, { matchState: 2 }), "7", ORDER)!.panels, false);
  assert.equal(hudState(game({ joinState: 3 }), "7", ORDER)!.panels, false);
  // only the flag's card would show, and it has none (no hotkey): as ev.io, no weapons while carrying it
  assert.deepEqual(hudState(game({ weapons: { 4: { clip: 5, ammo: 5 }, 523: { clip: 1, ammo: 0 } } }), "7", ORDER)!.weapons, []);
  assert.equal(hudState(game({}, { roundEndAt: 1610 }), "7", ORDER)!.timer, "0:30");
  assert.equal(hudState(game({}, { ticksLeftInRound: 999999 }), "7", ORDER)!.timer, "");
  assert.equal(hudState(game({}), "8", ORDER), null);
});

test("keyLabel and weaponAction: ev.io's default keys", () => {
  assert.equal(keyLabel(9, DEFAULT_KEYS), "Q");
  assert.equal(keyLabel(38, DEFAULT_KEYS), "E");
  assert.equal(keyLabel(weaponAction(262), DEFAULT_KEYS), "Z");
  assert.equal(keyLabel(weaponAction(4), DEFAULT_KEYS), "1");
  assert.equal(weaponAction(46), 0);
});

test("hudState: after the round, the wait for the next game or round (step 3.7b)", () => {
  assert.equal(hudState(game({}, { ticksLeftInRound: -180, matchState: 1 }), "7", ORDER)!.timer, "Next game in 0:11");
  assert.equal(hudState(game({}, { ticksLeftInRound: 0, matchState: 2 }), "7", ORDER)!.timer, "Next round in 0:20");
  assert.equal(hudState(game({}, { ticksLeftInRound: -500, matchState: 1 }), "7", ORDER)!.timer, "Next game in 0:00");
  // ev.io: once the time is out, whatever the match state
  assert.equal(hudState(game({}, { ticksLeftInRound: 0, matchState: 0 }), "7", ORDER)!.timer, "Next round in 0:20");
});

test("roundClock: ev.io's per-mode lines", () => {
  const me = { joinState: 1 };
  const room = (id: string) => ({ ticksPerSec: 20, gameModeId: id });
  // waiting (matchState 3): at least 2 players; "Game starts in" only while counting down
  assert.deepEqual(roundClock({ matchState: 3, ticksLeftInRound: 2400, roomParams: room("deathmatch") }, me, 20), { text: "Waiting for 2 players", icon: false, lines: [] });
  roundClock({ matchState: 3, gameStartsIn: 100, ticksLeftInRound: 2400, roomParams: room("deathmatch") }, me, 20);
  assert.equal(roundClock({ matchState: 3, gameStartsIn: 90, ticksLeftInRound: 2400, roomParams: room("deathmatch") }, me, 20).text, "Game starts in 5 sec");
  // battle royale's ship wait (matchState 4): startDelayBR 40 s from 999999
  assert.equal(roundClock({ matchState: 4, ticksLeftInRound: 999999 - 200, roomParams: room("last_man_standing") }, me, 20).text, "Game starts in 0:30");
  assert.equal(roundClock({ matchState: 4, ticksLeftInRound: 999999 - 900, roomParams: room("last_man_standing") }, me, 20).text, "Waiting for a human player to join");
  // battle royale's circle
  const br = { matchState: 0, ticksLeftInRound: 5000, tick: 1000, gameStartedAt: 400, zoneStartTime: 1200, zoneStartRadius: 300, zoneEndRadius: 200, roomParams: room("last_man_standing") };
  assert.equal(roundClock(br, me, 20).text, "CIRCLE MOVES IN 0:30");
  assert.equal(roundClock({ ...br, zoneStartTime: 500 }, me, 20).text, "THE CIRCLE IS MOVING ...");
  assert.equal(roundClock({ ...br, zoneStartTime: 500, zoneEndRadius: 300 }, me, 20).text, "JUMP OFF THE SHIP!");
  // survival: time played, the next wave, bots alive
  const sv = roundClock({ matchState: 0, ticksLeftInRound: 5000, tick: 1450, gameStartedAt: 1000, roomParams: room("survival"), players: { a: { isBot: true, health: 1 }, b: { isBot: true, health: 0 }, c: { health: 1 } } }, me, 20);
  assert.deepEqual(sv, { text: "0:22", icon: false, lines: ["Wave 1 spawns in 0:05", "1 bots alive"] });
  // the round counter
  assert.deepEqual(roundClock({ matchState: 0, ticksLeftInRound: 600, subRoundCounter: 2, roomParams: room("search_and_destroy") }, me, 20), { text: "0:30", icon: true, lines: ["Round 2 / 6"] });
});

test("hudState: dead, the stamina bar is empty as in ev.io (step 3.7b)", () => {
  assert.equal(hudState(game({ joinState: 4, health: 0, mana: 0.6 }), "7", ORDER)!.stamina, 0);
});

test("hudState: team scores, flag, bomb and infection lines", () => {
  const room = (gameModeId: string) => ({ ticksPerSec: 20, timeScale: 1, gameModeId });
  const teamScores = { 1: { kills: 12, flags: 1 }, 2: { kills: 9, flags: 0 } };
  const tdm = hudState(game({ team: 2 }, { roomParams: room("team_deathmatch"), teamScores }), "7", ORDER)!;
  assert.deepEqual(tdm.teams, { left: "12", right: "9", ours: 2 }); assert.equal(tdm.goal, undefined);
  assert.equal(hudState(game({ team: 2 }, { teamScores }), "7", ORDER)!.teams, undefined, "deathmatch has none");
  assert.equal(hudState(game({ team: 1 }, { roomParams: room("team_deathmatch"), teamScores, ticksLeftInRound: -5 }), "7", ORDER)!.teams, undefined, "only while the round runs");
  const ctf = (x: object) => hudState(game({ team: 1 }, { roomParams: room("capture_the_flag"), teamScores, team1FlagPosX: 0, team1FlagIsInDefaultSpot: true, team1FlagCarriedByPlId: null, team2FlagCarriedByPlId: null, ...x }), "7", ORDER)!;
  assert.equal(ctf({}).teams!.left, "1"); assert.equal(ctf({}).goal!.text, "Get the enemy flag!");
  assert.equal(ctf({ team2FlagCarriedByPlId: "7" }).goal!.text, "You have the flag! Return to base!");
  assert.equal(ctf({ team1FlagCarriedByPlId: "9" }).goal!.text, "An enemy player has your flag. Get it back!");
  setModes({ snd: { teams: true, defuseTheBomb: true, bombDetonationSec: 40 } });
  try {
    const snd = (team: number, x: object = {}) => hudState(game({ team }, { roomParams: room("snd"), bombHasBeenPlantedAt: null, ...x }), "7", ORDER)!.goal!.text;
    assert.equal(snd(1), "Prevent the other team from planting the bomb!"); assert.equal(snd(2), "The bomb has been dropped. Pick it up!");
    assert.equal(snd(1, { bombHasBeenPlantedAt: 800 }), "The bomb will detonate in 30 sec"); assert.equal(snd(1, { bombHasBeenDefused: true }), "Your team won");
  } finally { setModes(null); }
  const inf = (tick: number, isZombie: boolean) => hudState(game({ team: 1, isZombie }, { tick, roomParams: room("infection") }), "7", ORDER)!;
  assert.equal(inf(1000, false).goal!.big, true); assert.equal(inf(1000, false).teams!.left, "1 Humans"); assert.equal(inf(1200, false).goal, undefined);
  assert.equal(inf(1300, true).goal!.text, "You are a zombie! Kill all humans!");
});

test("weapon tiers: battle royale's and survival's cards carry the weapon's tier (no tier: 1)", () => {
  const s = hudState(game({ weapons: { 4: { clip: 38, ammo: 1, tier: 3 }, 262: { clip: 99999, ammo: 0 } } }, { roomParams: { ticksPerSec: 20, gameModeId: "survival" } }), "7", ORDER)!;
  assert.deepEqual(s.weapons.map((w) => [w.id, w.tier]), [[262, 1], [4, 3]]);
});

test("survival's impulse grenade has no card, and no-grenade modes only the teleport", () => {
  const cards = (gameModeId: string) => hudState(game({ abilityBuild: [2, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1] }, { roomParams: { ticksPerSec: 20, gameModeId } }), "7", ORDER)!.cards.map((c) => c.id);
  assert.deepEqual(cards("deathmatch"), [0, 8, 16]);
  assert.deepEqual(cards("survival"), [0, 8]);
  assert.deepEqual(cards("social"), [0]);
});

test("a mode table with scrambled wave times still counts survival's waves", () => {
  setModes({ survival: { survival: true, survivalParams: { Qa: 2.5, Qb: 25 } as any } });
  const g = game({}, { tick: 140, gameStartedAt: 0, roomParams: { ticksPerSec: 20, gameModeId: "survival" } });
  assert.equal(roundClock(g, g.players["7"], 20).lines[0], "Wave 1 spawns in 0:20");
  setModes(null);
});

test("prompts: revive, plant, defuse, and their bars from our prediction", () => {
  const lts = { roomParams: { ticksPerSec: 20, gameModeId: "last_team_standing" } }, at = { x: 0, y: 0, z: 0 };
  const g = game({ team: 1, position: at }, lts); (g.players as any)["8"] = { health: 0, team: 1, displayName: "Bo", position: { x: 2, y: 0, z: 0 } };
  assert.deepEqual(hudState(g, "7", ORDER)!.prompt, { text: "Press and hold {0} to resurrect player Bo", key: 37 });
  const now = { equippedWeaponId: 4, clip: 1, reloadCountdown: 0, lastReloadDuration: 0, health: 1, energy: {}, planting: 0, defusing: 0, reviving: 12, revivingId: "8" };
  assert.deepEqual(hudState(g, "7", ORDER, now)!.prompt, { text: "Resurrecting player Bo", bar: { done: 12, total: 60, tickMs: 50 } });
  const snd = { roomParams: { ticksPerSec: 20, gameModeId: "search_and_destroy" }, bombHasBeenPlantedAt: null };
  const b = game({ team: 2, position: at, weapons: { 635: { clip: 1, ammo: 0 } } }, snd);
  assert.match(hudState(b, "7", ORDER, null, [{ x: 10, y: 0, z: 0 }])!.prompt!.text, /^Select the bomb/);
  assert.equal(hudState(b, "7", ORDER, null, [{ x: 17, y: 0, z: 0 }])!.prompt, undefined);
  assert.deepEqual(hudState(b, "7", ORDER, { ...now, reviving: 0, planting: 40 })!.prompt!.bar, { done: 40, total: 80, tickMs: 50 });
  const d = game({ team: 1, position: at }, { ...snd, bombHasBeenPlantedAt: 5, bombPosX: 2, bombPosY: 0, bombPosZ: 0 });
  assert.equal(hudState(d, "7", ORDER)!.prompt!.key, 40);
});

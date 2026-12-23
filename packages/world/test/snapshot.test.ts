import test from "node:test";
import assert from "node:assert/strict";
import { setModes } from "../src/modes.ts";
import { F, HEADER, P, PLAYER_STRIDE, RF, SnapshotPacker } from "../src/snapshot.ts";

const player = (over: Record<string, unknown> = {}) => ({
  joinState: 1, position: { x: 1, y: 2, z: 3 }, velocity: { x: 0.5, y: 0, z: -0.5 }, yaw: 1.5, pitch: -0.2, scale: 1,
  health: 100, crouching: true, grounded: true, name: "a", team: 2, ...over,
});

test("packs players into stable slots with flags; roster only when it changes", () => {
  const p = new SnapshotPacker();
  const a = p.pack({ tick: 7, roomParams: { timeScale: 1 }, players: { x1: player(), b2: player({ isBot: true, joinState: 0 }) } });
  assert.equal(a.buffer[0], 7);
  assert.equal(a.buffer[2], 2);
  assert.deepEqual(a.roster!.map((r) => [r.slot, r.id, r.isBot]), [[0, "x1", false], [1, "b2", true]]);
  const o = HEADER + 0 * PLAYER_STRIDE;
  assert.deepEqual([a.buffer[o + P.X], a.buffer[o + P.Y], a.buffer[o + P.Z], a.buffer[o + P.VZ]], [1, 2, 3, -0.5]);
  assert.equal(a.buffer[o + P.FLAGS], F.PRESENT | F.IN_GAME | F.CROUCHING | F.GROUNDED);
  assert.equal(a.buffer[HEADER + PLAYER_STRIDE + P.FLAGS] & F.IN_GAME, 0, "joinState 0 is not in game");

  const b = p.pack({ tick: 8, players: { x1: player({ position: { x: 9, y: 2, z: 3 } }), b2: player({ isBot: true, joinState: 0 }) } });
  assert.equal(b.roster, null, "same players: no roster");
  assert.equal(b.buffer[o + P.X], 9);

  const c = p.pack({ tick: 9, players: { b2: player({ isBot: true }), n3: player({ name: "n" }) } });
  assert.deepEqual(c.roster!.map((r) => [r.slot, r.id]), [[0, "n3"], [1, "b2"]], "a freed slot is reused; b2 keeps its slot");
});

test("the room's mode decides teams, bars, minimap, third person: from ev.io's table, not the room's fields", () => {
  const flags = (roomParams: object) => new SnapshotPacker().pack({ tick: 1, roomParams, players: {} }).buffer;
  const tdm = flags({ gameModeId: "team_deathmatch", isDoubleTicks: true });
  assert.ok(tdm[3] & RF.TEAMS); assert.ok(tdm[3] & RF.THIRD_PERSON); assert.equal(tdm[9], 25, "double ticks: 25 ms");
  assert.ok(!(flags({ gameModeId: "deathmatch", teams: true })[3] & RF.TEAMS), "roomParams has no teams field");
  const br = flags({ gameModeId: "last_man_standing" });
  assert.ok(br[3] & RF.HIDE_HEALTH_BARS); assert.ok(br[3] & RF.MINIMAP); assert.equal(br[10], 3);
  assert.equal(flags({ gameModeId: "last_team_standing" })[6], 30, "enemy bars after 30 s");
  setModes({ odd: { teams: true, minimapZoom: 7 } });
  try { const odd = flags({ gameModeId: "odd" }); assert.ok(odd[3] & RF.TEAMS); assert.equal(odd[10], 7); } finally { setModes(null); }
});

test("search and destroy: the planted bomb's blink and explosion, its flags, and who carries it", () => {
  const p = new SnapshotPacker(), room = { gameModeId: "search_and_destroy", ticksPerSec: 20, timeScale: 1 };
  const at = (tick: number, over: Record<string, unknown> = {}) => ({ tick, matchState: 0, roomParams: room, bombHasBeenPlantedAt: 105, players: { a: player() }, ...over });
  let end = -1;
  for (let t = 105; t < 105 + 20 * 200; t++) if (p.bombFx(at(t)) === "explode") { end = t; break; }
  assert.ok(end > 105 && (end - 105) % 20 === 0, "it goes off after whole seconds");
  assert.equal(p.bombFx(at(120)), "blink"); assert.equal(p.bombFx(at(121)), undefined);
  assert.equal(p.bombFx(at(120, { matchState: 2 })), undefined, "no beep between rounds");
  assert.equal(p.bombFx(at(120, { bombHasBeenDefused: true })), undefined); assert.equal(p.bombFx(at(end, { bombHasBeenDefused: true })), undefined);
  assert.equal(p.bombFx(at(120, { bombHasBeenPlantedAt: null })), undefined);
  assert.equal(p.bombFx(at(120, { roomParams: { ...room, gameModeId: "deathmatch" } })), undefined);
  assert.ok(p.pack(at(120)).buffer[3] & RF.BOMB_PLANTED);
  assert.ok(!(p.pack(at(121, { bombHasBeenDefused: true })).buffer[3] & RF.BOMB_PLANTED));
  const carrying = p.pack(at(122, { bombHasBeenPlantedAt: null, players: { a: player({ weapons: { 635: { clip: 1 } } }) } })).buffer;
  assert.ok(!(carrying[3] & RF.BOMB_PLANTED)); assert.ok(carrying[HEADER + P.FLAGS] & F.HAS_BOMB);
});

test("dust and no shooting: from the map's effect and the mode", () => {
  const p = new SnapshotPacker(), flags = (roomParams: Record<string, unknown>) => p.pack({ tick: 1, roomParams, players: {} }).buffer[3];
  assert.ok(flags({ gameModeId: "deathmatch", dust: true }) & RF.DUST);
  assert.ok(!(flags({ gameModeId: "deathmatch" }) & (RF.DUST | RF.NO_SHOOTING)));
  setModes({ quiet: { noShooting: true } } as any);
  try { assert.ok(flags({ gameModeId: "quiet" }) & RF.NO_SHOOTING); } finally { setModes(null); }
});

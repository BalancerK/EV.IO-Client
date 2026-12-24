// The predictor's own logic, with a stand-in for ev.io's movement code (nothing of ev.io's here):
// frames merged per tick, look summed and pitch clamped, the 1e-4 comparison, correct-and-replay.
import { test } from "node:test";
import assert from "node:assert/strict";
import names from "../names/1-7-1.json" with { type: "json" };
import { Predictor, type InputFrame, type Physics } from "../src/predictor.ts";

class V { x: number; y: number; z: number; constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; } clone() { return new V(this.x, this.y, this.z); } }
const seen: { held: number[]; pressed: number[] }[] = [];
// stand-in movement: forward (0) moves +1 on x per tick
const fake: Physics = {
  _THREE: { Vector3: V },
  createPlayerState: (id, p, yaw) => ({ Q7q6byi: id, Qdsukt4: new V(p.x, p.y, p.z), Qqg4go0: yaw, Qcrzrpr: 0, Q9t2fit: true }),
  makeRawFrames: (f) => f,
  makeGameSettings: () => ({}),
  classifyGeometry: () => null,
  buildPhysicsWorld: () => null,
  tickRecoilPitch: () => {},
  tickMovement: (_s, ps, frames) => {
    const f = (frames as { held: Set<number>; pressed: Set<number> }[])[0];
    seen.push({ held: [...f.held].sort(), pressed: [...f.pressed].sort() });
    if (f.held.has(0)) ps.Qdsukt4.x += 1;
  },
};
const world = { Qcw4fab() {} };
const frame = (held: number[], pressed: number[] = [], look: [number, number] = [0, 0]): InputFrame => ({ subtick: 1, held, pressed, released: [], look });

test("a tick's frames are merged: held and pressed unioned, look summed, pitch clamped per frame", () => {
  seen.length = 0;
  const p = new Predictor(fake, world, { dataById: {} }, names.names);
  p.reset({ id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true });
  p.step(0, [frame([0], [0], [0.1, 1.0]), frame([7], [7], [0.2, 1.0])], 10);
  assert.deepEqual(seen[0], { held: [0, 7], pressed: [0, 7] });
  assert.ok(Math.abs(p.get("yaw") - 0.3) < 1e-12);
  assert.equal(p.get("pitch"), Math.PI / 2);
  assert.equal(p.get("position").x, 1);
});

test("a matching server state is no correction; a diverging one is taken and the later ticks replayed", () => {
  const p = new Predictor(fake, world, { dataById: {} }, names.names);
  p.reset({ id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true });
  for (let t = 0; t < 5; t++) p.step(t, [frame([0])], 10 + t); // x = 1..5
  const server = (x: number) => ({ id: "a", position: { x, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true });
  assert.equal(p.reconcile(1, server(2 + 5e-5)), ""); // within 1e-4
  assert.match(p.reconcile(2, server(10)), /^position\.x/);
  assert.equal(p.stats.corrections, 1);
  assert.equal(p.stats.replayed, 2); // ticks 3 and 4
  assert.equal(p.get("position").x, 12);
  assert.equal(p.reconcile(99, server(0)), ""); // no such tick in the ring
  assert.equal(p.stats.noMatch, 1);
});

test("zoom: aim held with a weapon that zooms, alive and not reloading; the switch restarts its counter", () => {
  const p = new Predictor(fake, world, { dataById: { 1: { zoom: 30 }, 2: {} } }, names.names);
  const me = (weapon: number, reload = -1) => ({ id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true, health: 100, equippedWeaponId: weapon, weaponReloadingCooldownCountdown: reload, ticksSinceSwitchedZoom: 50, isDancing: true });
  p.reset(me(1));
  p.step(0, [frame([6])], 10);
  assert.equal(p.get("zooming"), true);
  assert.equal(p.get("ticksSinceSwitchedZoom"), 0);
  assert.equal(p.get("isDancing"), false);
  p.step(1, [frame([6])], 11);
  assert.equal(p.get("ticksSinceSwitchedZoom"), 1);
  p.reset(me(2)); // no zoom on this weapon
  p.step(2, [frame([6])], 12);
  assert.equal(p.get("zooming"), false);
  p.reset(me(1, 5)); // reloading
  p.step(3, [frame([6])], 13);
  assert.equal(p.get("zooming"), false);
});

test("the room's gravity, time scale and mode rules, and the match state, reach the movement code", () => {
  const got: any[] = [];
  const phys: Physics = { ...fake, makeGameSettings: () => ({ Qn0kxxb: 0.07, Qq5sl76: 1 }), tickMovement: (s, _ps, _f, _w, gs, cfg) => { got.push([{ ...(s as object) }, gs, cfg]); } };
  const p = new Predictor(phys, world, { dataById: {} }, names.names), mode = { name: "Mayhem" };
  p.reset({ id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true, health: 100 });
  p.setRoom({ gravity: 0.02, timeScale: 0.5, dmgMultiplier: 2, ticksPerSec: 40 }, mode);
  p.server = { player: { health: 100, joinState: 1 }, ticksLeft: 500, tick: 10, matchState: 4 };
  p.step(0, [frame([0])], 11);
  assert.deepEqual(got[0][0], { Qn0kxxb: 0.02, Qq5sl76: 0.5, Qbb5ka8: 2, Qdh8um3: 40 });
  assert.equal(got[0][1].Qbu40n9, 4); assert.equal(got[0][2], mode); assert.equal(p.timeScale, 0.5);
  p.setRoom({ gravity: 0 }, mode); p.step(1, [frame([0])], 12);
  assert.equal(got[1][0].Qn0kxxb, 0, "no gravity is a setting too");
  p.setRoom({}, mode); p.step(2, [frame([0])], 13);
  assert.equal(got[2][0].Qn0kxxb, 0.07, "left out: the default, not the last room's"); assert.equal(p.timeScale, 1);
});

test("examining: the mouse does not turn the player", () => {
  const p = new Predictor(fake, world, { dataById: {} }, names.names);
  p.reset({ id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 1, pitch: 0, grounded: true, health: 100, isExamining: true });
  p.step(0, [frame([], [], [0.5, 0.2])], 10);
  assert.equal(p.get("yaw"), 1); assert.equal(p.get("pitch"), 0);
});

test("gliding: allowed on leaving the ground near the ship and after a portal's throw, not once landed; only in a mode with it", () => {
  let air = true;
  const phys: Physics = { ...fake, tickMovement: (_s, ps) => { ps.Qgxywsl = false; ps.Q9t2fit = !air; } };
  const p = new Predictor(phys, world, { dataById: {} }, names.names), br = { battleRoyale: true, enableGlide: true };
  const start = (x: number, mode: object) => { p.setRoom({}, mode); p.portals = []; p.reset({ id: "a", position: { x, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true, health: 100 }); p.server = { player: { health: 100, joinState: 1 }, ticksLeft: 500, tick: 10, matchState: 0, ship: [0, 0, 0] }; };
  start(50, br); p.step(0, [frame([])], 11); assert.equal(p.get("canUseGlideNow"), true);
  air = false; p.step(1, [frame([])], 12); assert.equal(p.get("canUseGlideNow"), false);
  air = true; start(200, br); p.step(0, [frame([])], 11); assert.ok(!p.get("canUseGlideNow"), "far from the ship");
  p.portals = [{ x: 200, y: 1, z: 0, rotation: 0, radius: 1, to: [1], gameMode: "" }, { x: 0, y: 0, z: 0, rotation: 0, radius: 1, to: [], gameMode: "" }];
  p.step(1, [frame([])], 12); assert.equal(p.get("canUseGlideNow"), true); assert.equal(p.get("position").y, 300);
  start(50, {}); p.step(0, [frame([])], 11); assert.equal(p.get("canUseGlideNow"), false);
});

test("a correction onto a portal's exit does not go straight back through it", () => {
  const p = new Predictor(fake, world, { dataById: {} }, names.names);
  p.portals = [0, 50].map((x, i) => ({ x, y: 1, z: 0, rotation: 0, radius: 1, to: [1 - i], gameMode: "" }));
  const at = (x: number) => ({ id: "a", position: { x, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true, health: 100, lastCollidingTP: -1 });
  p.reset(at(20)); for (let t = 0; t < 3; t++) p.step(t, [frame([])], 10 + t);
  p.reconcile(0, at(50));
  assert.equal(p.get("position").x, 50);
});

test("planting: fire held with the bomb near a site holds us still; the bomb becomes the sword at the end", () => {
  const p = new Predictor(fake, world, { dataById: { 635: { isBomb: true }, 262: {} } }, names.names);
  p.bombSites = [{ x: 100, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }];
  p.reset({ id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, health: 1, deadCounter: 0, team: 2, equippedWeaponId: 635, weapons: { 635: { clip: 1, ammo: 0 }, 262: { clip: 99999, ammo: 0 } } });
  const at = (planted: boolean) => ({ player: { health: 1, team: 2 }, ticksLeft: 1000, tick: 0, matchState: 0, bomb: { planted, at: null } });
  p.server = at(false);
  seen.length = 0;
  p.step(0, [frame([0, 5], [4])], 1);
  assert.deepEqual(seen[0], { held: [5], pressed: [] }); // no step, no jump
  assert.equal(p.get("plantingBombTimer"), 1);
  p.step(1, [frame([0])], 2); // let go: starts over, free to move
  assert.equal(p.get("plantingBombTimer"), 0);
  assert.equal(p.get("position").x, 1);
  for (let t = 2; t < 81; t++) p.step(t, [frame([5])], t);
  assert.equal(p.get("equippedWeaponId"), 635);
  p.step(81, [frame([5])], 81); // the 80th
  assert.equal(p.get("equippedWeaponId"), 262);
  assert.equal(p.get("weapons")[635], undefined);
});

test("defusing starts within 3 m of the planted bomb and goes on within 5; only team 1", () => {
  const p = new Predictor(fake, world, { dataById: {} }, names.names);
  const me = (x: number, team = 1) => p.reset({ id: "a", position: { x, y: 0, z: 0 }, yaw: 0, pitch: 0, health: 1, deadCounter: 0, team });
  const ctx = (team = 1) => ({ player: { health: 1, team }, ticksLeft: 1000, tick: 0, matchState: 0, bomb: { planted: true, at: { x: 0, y: 0, z: 0 } } });
  me(4); p.server = ctx(); p.step(0, [frame([40])], 1);
  assert.equal(p.get("defuseTimer"), 0);
  me(2); p.step(1, [frame([40])], 2); p.step(2, [frame([40])], 3);
  assert.equal(p.get("defuseTimer"), 2);
  me(2, 2); p.server = ctx(2); p.step(3, [frame([40])], 4);
  assert.equal(p.get("defuseTimer"), 0);
});

test("reviving: a dead teammate within 3 m, only in modes with a resurrection time", () => {
  const p = new Predictor(fake, world, { dataById: {} }, names.names);
  p.reset({ id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, health: 1, deadCounter: 0, team: 1 });
  p.server = { player: { health: 1, team: 1 }, ticksLeft: 1000, tick: 0, matchState: 0, downed: [{ id: "9", at: { x: 2.5, y: 0, z: 0 } }] };
  p.step(0, [frame([37])], 1);
  assert.equal(p.get("resurrectingTimer"), 0);
  p.setRoom({}, { resurrectionTime: 3 });
  p.step(1, [frame([0, 37])], 2); p.step(2, [frame([0, 37])], 3);
  assert.equal(p.get("resurrectingTimer"), 2);
  assert.equal(String(p.get("resurrectingPlayerId")), "9");
  assert.equal(p.get("position").x, 0);
});

test("Instagib and Mayhem refill their weapon every tick", () => {
  const p = new Predictor(fake, world, { dataById: {} }, names.names);
  p.reset({ id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, health: 1, deadCounter: 0, equippedWeaponId: 9, weapons: { 9: { clip: 1, ammo: 0 } } });
  p.setRoom({}, { name: "Instagib" });
  p.step(0, [frame([])], 1);
  assert.deepEqual([p.heldSlot("clip"), p.heldSlot("ammo")], [99, 9999]);
});

test("the sprint's stamina is ours, not the server's old one; the server's difference is taken over without a correction", () => {
  // stand-in sprint: like ev.io's (starts above 0.15, 0.006 a tick), its refill after the movement
  const phys: Physics = { ...fake, tickMovement: (_s, ps, frames) => {
    const f = (frames as { held: Set<number> }[])[0];
    if (f.held.has(7) && (ps.Q2xg3ev || ps.Qwhpz0q > 0.15) && ps.Qwhpz0q > 0) { ps.Q2xg3ev = true; ps.Qwhpz0q -= 0.006; } else ps.Q2xg3ev = false;
    if (!ps.Q2xg3ev) ps.Qwhpz0q = Math.min(ps.Qwhpz0q + 0.0045, 1);
  } };
  const at = { id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true, health: 1, deadCounter: 0 };
  const start = (official: boolean, mana: number) => {
    const p = new Predictor(phys, world, { dataById: {} }, names.names); p.official = official;
    p.reset({ ...at, mana }); p.server = { player: { ...at, mana }, ticksLeft: 999, tick: 10, matchState: 0 }; return p;
  };
  const near = (a: unknown, b: number) => assert.ok(Math.abs(Number(a) - b) < 1e-9, `${a} is not ${b}`);
  const p = start(false, 0.5); // the server's view stays at 0.5: older than ours
  for (let t = 0; t < 4; t++) p.step(t, [frame([7])], 10 + t);
  near(p.get("mana"), 0.5 - 4 * 0.006);
  assert.equal(p.reconcile(1, { ...at, sprinting: true, mana: 0.5 - 2 * 0.006 + 0.1 }), "");
  near(p.get("mana"), 0.6 - 4 * 0.006);
  // 0.1495: the UI Enhancer's server waits a tick, ev.io's refills first and starts at once (seen on an official server: 0.148)
  const sim = start(false, 0.1495); sim.step(0, [frame([7])], 10);
  assert.equal(!!sim.get("sprinting"), false); near(sim.get("mana"), 0.154);
  const evio = start(true, 0.1495); evio.step(0, [frame([7])], 10);
  assert.equal(!!evio.get("sprinting"), true); near(evio.get("mana"), 0.148);
  evio.step(1, [frame([])], 11); near(evio.get("mana"), 0.148); // (stopping: no refill in that tick, it was sprinting before)
  evio.step(2, [frame([])], 12); near(evio.get("mana"), 0.1525);
});

test("the slide's boost on ev.io's own servers: only after two ticks on the ground, also when replayed", () => {
  // stand-in slide: C held on the ground starts it; the boost (x 1.5, once in 50 ticks) as ev.io's code has it
  let ground = [true]; // where each tick ends
  const phys: Physics = { ...fake, tickMovement: (_s, ps, frames, _w, gs) => {
    const f = (frames as { held: Set<number> }[])[0], was = ps.Q2r3ysn;
    ps.Q2r3ysn = f.held.has(8) && ps.Q9t2fit;
    if (ps.Q2r3ysn && !was && ps.Qkm4yk4 + 50 <= (gs as { Qwhlcfo: number }).Qwhlcfo) { ps.Qdsukt4.x += 100; ps.Qkm4yk4 = (gs as { Qwhlcfo: number }).Qwhlcfo; }
    ps.Q9t2fit = ground.length > 1 ? ground.shift()! : ground[0];
  } };
  const at = { id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: false, health: 1, tickOfLastSlideSpeedBoost: 0 };
  const run = (official: boolean, ends: boolean[], slideAt: number) => {
    ground = ends.slice(); const p = new Predictor(phys, world, { dataById: {} }, names.names); p.official = official; p.reset(at);
    for (let t = 0; t <= slideAt; t++) p.step(t, [frame(t === slideAt ? [8] : [])], 100 + t);
    return p;
  };
  // in the air, landed at the end of tick 1; slide in tick 2 (one tick on the ground) or 3 (two)
  assert.equal(run(true, [false, true], 2).get("position").x, 0);
  assert.equal(run(true, [false, true], 2).get("tickOfLastSlideSpeedBoost"), 0);
  assert.equal(run(true, [false, true], 3).get("position").x, 100);
  assert.equal(run(false, [false, true], 2).get("position").x, 100); // the UI Enhancer's server: one is enough
  // corrected at the landing's tick, the slide replayed: still no boost
  const p = run(true, [false, true], 2); ground = [true];
  assert.match(p.reconcile(1, { ...at, position: { x: 5, y: 0, z: 0 }, grounded: true }), /^position/);
  assert.equal(p.get("position").x, 5);
});

test("set back to a server state, the capsule gets the slope at that place again, once", () => {
  const normal = new V(0, 1, 0) as V & { set(x: number, y: number, z: number): void }, given: number[][] = [];
  normal.set = (x, y, z) => { given.push([x, y, z]); };
  const hill = { Qcw4fab() {}, Qvq3qq: { a: { Q5qhxmr: normal } } }, asked: number[] = [];
  const phys: Physics = { ...fake, raycastWorld: (_w: unknown, x: number) => { asked.push(x); return { x, y: 0, z: 0, nx: x / 100, ny: 0.8, nz: 0 }; } } as Physics;
  const p = new Predictor(phys, hill, { dataById: {} }, names.names), at = (x: number, grounded = true) => ({ id: "a", position: { x, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded, health: 1 });
  p.reset(at(0));
  for (let t = 0; t < 5; t++) p.step(t, [frame([0])], 10 + t);
  assert.deepEqual(given, [[0, 0.8, 0]]);
  p.reconcile(2, at(10)); // two ticks replayed from there
  assert.deepEqual(given, [[0, 0.8, 0], [0.1, 0.8, 0]]);
  p.reset(at(20, false)); // in the air: nothing to stand on
  p.step(9, [frame([0])], 19);
  assert.deepEqual([given.length, asked], [2, [0, 10]]);
});

test("a grenade let go is predicted: the flag for one tick and its energy; not without energy or in a mode without grenades", () => {
  const Q = names.names as Record<string, string>, phys: Physics = { ...fake, tickMovement: (s, ps, f, w, gs, cfg, wd) => { ps[Q.justUsedActiveAbility] = false; fake.tickMovement(s, ps, f, w, gs, cfg, wd); } };
  const p = new Predictor(phys, world, { dataById: { 1: {}, 46: {} } }, names.names), used = () => p.get("justUsedActiveAbility");
  const me = (mana2: number) => ({ id: "a", position: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, grounded: true, health: 100, equippedWeaponId: 1, mana2, abilityBuild: { 8: 1 }, attributes: { hasHe: 1 } });
  const letGo = (): InputFrame => ({ ...frame([]), released: [19] });
  p.reset(me(0.6));
  p.step(0, [frame([19], [19])], 10); assert.equal(!!used(), false);
  p.step(1, [letGo()], 11); assert.equal(used(), true); assert.ok(Math.abs(p.get("mana2") - 0.1) < 1e-9);
  p.step(2, [frame([])], 12); assert.equal(used(), false);
  p.step(3, [letGo()], 13); assert.equal(used(), false); // 0.1 left
  p.reset(me(1)); p.setRoom({}, { name: "x", noGrenades: true } as never);
  p.step(4, [letGo()], 14); assert.equal(!!used(), false);
});

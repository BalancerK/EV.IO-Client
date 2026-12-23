// The gun in first person across takeovers: a new takeover's ticks can be lower than the last one's
// (ev.io restarts its count after its menu), and the gun must stay in hand (M4 4.4).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three/webgpu";
import { ViewModel, type FpFrame } from "../src/first-person.ts";
import type { FpPlayer } from "../../world/src/snapshot.ts";

const player = (tick: number): FpPlayer => ({
  position: [0, 0, 0], yaw: 0, pitch: 0, crouching: false, sprinting: false, grounded: true, zooming: false, justTeleported: false,
  ticksSinceSwitchedZoom: 99, ticksSinceBounceGround: 99, lastBounceGroundStrength: 0, ticksSinceLastShot: tick, health: 1, equippedWeaponId: 4,
  spread: 0, examining: false, dancing: false, thirdPerson: false, gliding: false, velocity: [0, 0, 0], scale: 1, maxMoveSpeed: 0, switchCountdown: 0, switchDuration: 0, oldEquippedWeaponId: 4, reloadCountdown: 0, lastReloadDuration: 0, clip: 10,
});
const frame = (tick: number): FpFrame => ({ cur: player(99), prev: player(99), tick, lerp: 0, newTick: true, timeScale: 1, yaw: 0, pitch: 0, held: new Set() });
const options = (shot: boolean) => ({ hideWhenAiming: false, sees: null, shot, melee: false, muzzleFlash: false, shells: false });

function gunAfter(restart: boolean): THREE.Vector3 {
  const vm = new ViewModel(), eye = new THREE.PerspectiveCamera();
  vm.setWeapon("gun", new THREE.Group(), undefined, { recoil: 0.3, singleHand: false, zoomImg: false, spawnShells: false, playReloadAnimation: false, noDefaultCrosshair: false, disableMuzzleFlash: true });
  // the last game: a shot at tick 5000, then quiet
  vm.frame(frame(5000), eye, 0, options(true), 16);
  for (let t = 5001; t < 5040; t++) vm.frame(frame(t), eye, 0, options(false), 16);
  // a new game: ev.io's count starts again near 0
  if (restart) vm.restart();
  for (let t = 100; t < 140; t++) vm.frame(frame(t), eye, 0, options(false), 16);
  return (vm as unknown as { group2: THREE.Group }).group2.position.clone();
}

test("after a restart at a lower tick the gun is back in hand", () => {
  const p = gunAfter(true);
  // ev.io's WEAPON_POV_BASE (0.22, -0.3, -0.57) plus small motion
  assert.ok(Math.abs(p.x - 0.22) < 0.1 && Math.abs(p.y + 0.3) < 0.1 && Math.abs(p.z + 0.57) < 0.1, p.toArray().join(","));
});

test("without the restart the old shot throws the gun away (the bug this guards)", () => {
  const p = gunAfter(false);
  assert.ok(!(Math.abs(p.y + 0.3) < 0.1 && Math.abs(p.z + 0.57) < 0.1), p.toArray().join(","));
});

// A body thrown past a wall that holds one of its limbs: the limb comes free, the model does not stay stretched.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three/webgpu";
import type { CollisionWorld } from "../../world/src/collision.ts";
import { Ragdoll } from "../src/ragdoll.ts";

test("a limb held by a wall follows the body", () => {
  const model = new THREE.Group(), root = new THREE.Bone(); root.name = "root"; root.position.y = 1; model.add(root);
  const limbs = [[-0.3, 0.5], [0.3, 0.5], [-0.2, -0.1], [0.2, -0.1]].map(([x, y], i) => {
    let at: THREE.Object3D = root;
    return [0, 1, 2].map((k) => { const b = new THREE.Bone(); b.name = `limb${i}.${k}`; b.position.set(k ? 0 : x, k ? -0.35 : y, 0); at.add(b); at = b; return b.name; });
  });
  const scene = new THREE.Scene(); scene.add(model); scene.updateMatrixWorld(true);
  // the end of the first limb is held near where it is; a hip that got past z = 1.5 lies still there
  const held = model.getObjectByName("limb0.2")!.getWorldPosition(new THREE.Vector3()), hip = model.getObjectByName("limb3.0")!.getWorldPosition(new THREE.Vector3());
  let tip: unknown = null, lying: unknown = null;
  const world = { moveSphere: (p: THREE.Vector3, by: THREE.Vector3) => {
    if (!tip && p.distanceTo(held) < 1e-6) tip = p;
    if (!lying && p.distanceTo(hip) < 1e-6) lying = p;
    if ((p === tip && p.distanceTo(held) < 1) || (p === lying && p.z > 1.5)) return true;
    p.add(by); return false;
  } } as unknown as CollisionWorld;
  const r = new Ragdoll(1, scene, { root: "root", limbs }, model, world, { origin: new THREE.Vector3(0, 1, -5), direction: new THREE.Vector3(0, 0, 1), power: 4, falloff: 0, focus: 0.001, randomize: 0 }, 1);
  const parts = r as unknown as { constraints: { a: { world: THREE.Vector3 }; b: { world: THREE.Vector3 }; distance: number }[] };
  let tooLong = 0, longest = 0;
  for (let i = 0; i < 288; i++) {
    r.frame(1, 1 / 144);
    const worst = Math.max(...parts.constraints.map((c) => c.a.world.distanceTo(c.b.world) - c.distance));
    tooLong = worst > 0.3 ? tooLong + 1 : 0; longest = Math.max(longest, tooLong);
  }
  assert.ok(longest > 0, "the limb was never caught: nothing tested");
  assert.ok(longest < 144 / 2, `stretched for ${longest} frames`);
  assert.ok(tip && (tip as THREE.Vector3).distanceTo(held) > 1, "the held end stayed behind");
});

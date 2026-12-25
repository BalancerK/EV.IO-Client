import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three/webgpu";
import { flatten, PoseMixer } from "../src/poses.ts";

const PARTS = ["position[x]", "position[y]", "position[z]", "quaternion[x]", "quaternion[y]", "quaternion[z]", "quaternion[w]", "scale[x]", "scale[y]", "scale[z]"];
let seed = 5; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

test("poses are those of three's own mixer: any blend, loop, time jump and restart", () => {
  const BONES = 12, model = () => {
    const root = new THREE.Bone(); root.name = "root"; let at: THREE.Object3D = root;
    for (let i = 0; i < BONES; i++) { const b = new THREE.Bone(); b.name = "bone" + i; b.position.set(i, 1, -i / 3); b.quaternion.set(0.1, 0.2, 0.3, 0.9); at.add(b); if (i % 3) at = b; }
    return root;
  };
  const clips = Array.from({ length: 7 }, (_, n) => new THREE.AnimationClip("clip" + n, 1 + n / 5, Array.from({ length: BONES }, (_, b) => PARTS.map((p, k) => {
    if ((b * 10 + k) % 7 === n) return null; // (not every clip moves everything)
    const keys = k % 4 === 0 ? 1 : 2 + Math.floor(rnd() * 6), still = k % 3 === 0;
    const times = Array.from({ length: keys }, (_, i) => (keys === 1 ? 0 : (i / (keys - 1)) * (1 + n / 5))), v = rnd();
    return new THREE.NumberKeyframeTrack(`bone${b}.${p}`, times, times.map(() => (still ? v : rnd() * 2 - 1)));
  })).flat().filter((t) => t !== null)));
  const a = model(), b = model(), three = new THREE.AnimationMixer(a), ours = new PoseMixer(b, flatten(clips));
  const pairs = clips.map((c) => [three.clipAction(c), ours.actions[c.name]] as const);
  pairs.forEach(([x, y], i) => { for (const q of [x, y]) { if (i === 1) q.loop = THREE.LoopPingPong; if (i === 6) { q.loop = THREE.LoopOnce; q.setEffectiveWeight(0); } else { q.play(); q.setEffectiveWeight(0); } } });
  const A: THREE.Object3D[] = [], B: THREE.Object3D[] = []; a.traverse((o) => { A.push(o); }); b.traverse((o) => { B.push(o); });
  let worst = 0, moved = 0;
  for (let f = 0; f < 600; f++) {
    pairs.forEach(([x, y], i) => {
      const w = rnd() < 0.5 ? 0 : rnd(), s = rnd() * 2, jump = rnd() < 0.05 ? rnd() : null;
      for (const q of [x, y]) { if (i < 6) q.setEffectiveWeight(w); if (i < 5) q.setEffectiveTimeScale(s); if (jump !== null) q.time = jump; }
      if (i === 6 && f % 40 === 0) for (const q of [x, y]) { q.time = 0; q.play(); q.setEffectiveWeight(1); }
      if (i === 6 && f % 40 === 25) for (const q of [x, y]) { q.setEffectiveWeight(0); q.stop(); }
    });
    const dt = f % 50 === 0 ? 0 : rnd() * 0.1; three.update(dt); ours.update(dt);
    A.forEach((o, i) => {
      const p = [...o.position.toArray(), ...o.quaternion.toArray(), ...o.scale.toArray()], q = [...B[i].position.toArray(), ...B[i].quaternion.toArray(), ...B[i].scale.toArray()];
      p.forEach((v, k) => { worst = Math.max(worst, Math.abs(v - q[k])); });
    });
    moved += Math.abs(A[3].position.y - 1);
  }
  assert.ok(moved > 10, "the test moves");
  assert.ok(worst < 1e-9, "largest difference " + worst);
});

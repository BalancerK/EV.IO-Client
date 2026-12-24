import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three/webgpu";
import { Flyover } from "../src/flyover.ts";

test("the menu camera goes along each path in turn, x mirrored, looking along the path's own direction", () => {
  const n = (x: number, secs: number, y = 0) => ({ position: { x, y: 5, z: 0 }, rotation: { x: 0, y: Math.sin(y / 2), z: 0, w: Math.cos(y / 2) }, secsToNextNode: secs });
  const f = new Flyover([{ nodes: [n(0, 10, Math.PI / 2), n(10, 0, Math.PI / 2)] }, { nodes: [n(100, 4), n(104, 0)] }]), c = new THREE.PerspectiveCamera();
  f.frame(c, 5); assert.deepEqual(c.position.toArray(), [-5, 5, 0]);
  const d = c.getWorldDirection(new THREE.Vector3()); assert.ok(Math.abs(d.x + 1) < 1e-6 && Math.abs(d.z) < 1e-6); // the file's +x: the game's -x
  f.frame(c, 5); f.frame(c, 1); assert.equal(c.position.x, -101);
  f.frame(c, 3); assert.equal(Math.abs(c.position.x), 0); // round again
});
test("a map without paths, or with a broken one: the map's middle", () => {
  const c = new THREE.PerspectiveCamera(); c.position.set(9, 9, 9);
  new Flyover([{ nodes: [] }]).frame(c, 1); assert.deepEqual(c.position.toArray(), [0, 0, 0]);
});

// Our collision geometry is the sim's, bit for bit: checked against the Node server's own
// physics_world.js on the maps cached in work/assets. Skipped when those are not on this machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { readMapFile } from "../../assets/src/evformat.ts";
import { physicsGeometry } from "../src/geometry.ts";

const root = path.resolve(import.meta.dirname, "../../..");
const server = path.resolve(root, "../EV.IO-Custom-Server/physics_world.js");
const maps = fs.existsSync(path.join(root, "work/assets")) ? fs.readdirSync(path.join(root, "work/assets")).filter((f) => f.endsWith(".evmap") && f.includes("maps_")).slice(0, 4) : [];

test("collision geometry equals the sim's", { skip: !fs.existsSync(server) || maps.length === 0 ? "needs EV.IO-Custom-Server and cached maps" : false }, () => {
  const log = console.log; console.log = () => {};
  const bpw = createRequire(import.meta.url)(server);
  try {
    for (const f of maps) {
      const buf = fs.readFileSync(path.join(root, "work/assets", f));
      const theirs = bpw.parseEvmapBuffer(buf, f), ours = physicsGeometry(readMapFile(new Uint8Array(buf)));
      assert.deepEqual(ours.vertices, theirs.vertices, f);
      assert.deepEqual(ours.indices, theirs.indices, f);
      assert.deepEqual(ours.groupIds, theirs.groupIds, f);
    }
  } finally { console.log = log; }
});

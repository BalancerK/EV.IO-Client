import { test } from "node:test";
import assert from "node:assert/strict";
import { nextFollowId } from "../src/follow.ts";

test("spectating: left and right click go round the living team, over the dead", () => {
  const list = ["1", "2", "3", "4", "5"].map((id) => ({ id })), ok = (p: { id: string }) => p.id !== "3";
  const walk = (back: boolean, from: string | null, n: number) => { const out: (string | null)[] = []; for (let i = 0; i < n; i++) out.push((from = nextFollowId(list, ok, from, back))); return out; };
  assert.deepEqual(walk(false, null, 6), ["1", "2", "4", "5", "1", "2"]);
  assert.deepEqual(walk(true, "2", 5), ["1", "5", "4", "2", "1"]);
  // the followed player just died: on from their place; nobody left: none
  assert.equal(nextFollowId(list, ok, "3", false), "4");
  assert.equal(nextFollowId(list, ok, "3", true), "2");
  assert.equal(nextFollowId(list, () => false, "3", false), null);
});

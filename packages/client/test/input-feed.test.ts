import test from "node:test";
import assert from "node:assert/strict";
import { InputFeed } from "../src/input-feed.ts";

test("input feed: the page's frames bring the input while they keep up with the drawing", () => {
  const f = new InputFeed();
  assert.equal(f.drawn(144, 0, 0), false);
  assert.equal(f.drawn(144, 144, 1000), false);
  assert.ok(!f.on && f.pageFrame(1000) && f.pageFrame(1007) && !f.wanted(1010));
});

test("input feed: a slower page: every drawn frame asks, answers together count once", () => {
  const f = new InputFeed();
  f.drawn(280, 0, 0);
  assert.equal(f.drawn(280, 60, 1000), true);
  assert.ok(f.on && f.wanted(1003) && !f.wanted(1004) && f.wanted(1007));
  assert.ok(!f.pageFrame(1010), "asked for just now");
  assert.ok(f.pageFrame(1030), "nobody asked for a while");
  assert.equal(f.drawn(280, 340, 2000), true, "the page keeps up again");
  assert.ok(!f.on);
});

test("input feed: a pause (menu, death of the takeover) is no measurement", () => {
  const f = new InputFeed();
  f.drawn(280, 500, 0); f.drawn(280, null, 1000);
  assert.equal(f.drawn(280, 501, 2000), false);
  assert.ok(!f.on);
});

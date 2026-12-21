import assert from "node:assert/strict";
import { test } from "node:test";
import { bodyOk, rawKey } from "../src/raw-cache.ts";

test("keys as the UI Enhancer's", () => {
  assert.equal(rawKey("//sites/default/files/maps/A.evmap"), "https://ev.io/sites/default/files/maps/A.evmap");
  assert.equal(rawKey("https://ev.io/dist/1-7-1/public/img/smoke.png"), "https://ev.io/dist/1-7-1/public/img/smoke.png");
  assert.equal(rawKey("/all-skins"), "https://ev.io/all-skins");
  assert.equal(rawKey("/billboards"), "https://ev.io/billboards");
  assert.equal(rawKey("/sites/default/files/maps/test/x.evmap"), null);
  assert.equal(rawKey("/user/login"), null);
  assert.equal(rawKey("https://example.com/sites/default/files/a"), null);
});

test("only whole files are kept", () => {
  const h = (o: Record<string, string>) => (n: string) => o[n] ?? null;
  assert.equal(bodyOk("k.evmap", 10, h({ "content-length": "10" })), true);
  assert.equal(bodyOk("k.evmap", 9, h({ "content-length": "10" })), false, "cut off");
  assert.equal(bodyOk("k.evmap", 9, h({ "content-length": "10", "content-encoding": "gzip" })), true, "compressed: length not comparable");
  assert.equal(bodyOk("k.evmap", 10, h({ "content-type": "text/html" })), false);
  assert.equal(bodyOk("k.mp3", 10, h({ "content-type": "text/plain" })), false);
  assert.equal(bodyOk("k.evmap", 0, h({})), false);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { formatLink, parseLink } from "./link.ts";

test("links round-trip to a tenth of a degree", () => {
  const s = { site: "office", station: 7, yaw: 1.2345, pitch: -0.2, fov: 1.3 };
  const back = parseLink(formatLink(s));
  assert.equal(back.site, "office");
  assert.equal(back.station, 7);
  for (const k of ["yaw", "pitch", "fov"] as const) {
    assert.ok(Math.abs(back[k]! - s[k]) < 0.001, k);
  }
});

test("partial and broken links degrade gracefully", () => {
  assert.deepEqual(parseLink(""), {});
  assert.equal(parseLink("#/office").station, undefined);
  assert.equal(parseLink("#/office/3?yaw=abc").yaw, undefined);
  assert.equal(parseLink("#/office/3?yaw=").yaw, undefined);
});

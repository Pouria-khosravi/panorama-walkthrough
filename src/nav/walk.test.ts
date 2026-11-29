import { test } from "node:test";
import assert from "node:assert/strict";
import { floorHit, pickForward, pickNearPoint } from "./walk.ts";
import { wrap, yawOf } from "../render/camera.ts";
import type { Site, Station } from "../scene/site.ts";

const st = (id: number, x: number, y: number, level = 0): Station => ({
  id, level, position: [x, y, 1.6], yawOffset: 0, image: "", preview: "",
});

// A corridor along +X with a side room to the south (-Y) of the middle station.
const site: Site = {
  id: "t", name: "t", cameraHeight: 1.6, levels: [{ index: 0, name: "L0", elevation: 0 }],
  stations: [st(1, 0, 0), st(2, 4, 0), st(3, 9, 0), st(4, 4, -3), st(5, 0, 0, 1)],
  visibility: { "1": [2, 3], "2": [1, 3, 4], "3": [1, 2], "4": [2] },
};
const S = (id: number) => site.stations.find((s) => s.id === id)!;

test("yaw follows the panorama convention", () => {
  assert.ok(Math.abs(yawOf([1, 0, 0])) < 1e-12);
  // clockwise from above: looking -Y (south) is +90 degrees
  assert.ok(Math.abs(yawOf([0, -1, 0]) - Math.PI / 2) < 1e-9);
  assert.ok(Math.abs(wrap(3 * Math.PI) + Math.PI) < 1e-9);
  assert.ok(Math.abs(wrap(-0.25 - 4 * Math.PI) + 0.25) < 1e-9);
});

test("W picks the closest station ahead, not the farthest", () => {
  assert.equal(pickForward(site, S(1), 0)?.id, 2);
});

test("W respects line of sight and the view cone", () => {
  // station 4 is south of 2, but 1 cannot see it
  assert.equal(pickForward(site, S(1), Math.PI / 2), null);
  assert.equal(pickForward(site, S(2), Math.PI / 2)?.id, 4);
  // looking back west from 3 reaches 2 first
  assert.equal(pickForward(site, S(3), Math.PI)?.id, 2);
});

test("double-click on the floor goes to the nearest visible station", () => {
  const hit = floorHit([4, 0, 1.6], [0, -0.7, -0.4], 0)!;
  assert.ok(hit[1] < -2);
  assert.equal(pickNearPoint(site, S(2), hit)?.id, 4);
  assert.equal(floorHit([0, 0, 1.6], [1, 0, 0.1], 0), null);
});

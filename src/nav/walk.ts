import type { Site, Station, Vec3 } from "../scene/site.ts";
import { visibleFrom } from "../scene/site.ts";
import { wrap, yawOf } from "../render/camera.ts";

/**
 * "Walk to what I am looking at."
 *
 * Candidates are the stations this one can see. Each is scored by how far off the view
 * direction it is and how far away it is, so a close station slightly to the side beats a far
 * one dead ahead, the way people expect when they press W in a corridor.
 */
export function pickForward(site: Site, from: Station, yaw: number, maxAngle = (40 * Math.PI) / 180): Station | null {
  let best: Station | null = null;
  let bestScore = Infinity;
  for (const s of visibleFrom(site, from)) {
    if (s.level !== from.level) continue;
    const d: Vec3 = [s.position[0] - from.position[0], s.position[1] - from.position[1], 0];
    const dist = Math.hypot(d[0], d[1]);
    if (dist < 0.2) continue;
    const off = Math.abs(wrap(yawOf(d) - yaw));
    if (off > maxAngle) continue;
    const score = off / maxAngle + dist / 12;
    if (score < bestScore) {
      bestScore = score;
      best = s;
    }
  }
  return best;
}

/** Where a view ray meets the floor of the current level, if it points down at all. */
export function floorHit(eye: Vec3, dir: Vec3, floorZ: number, maxDist = 25): Vec3 | null {
  if (dir[2] > -1e-3) return null;
  const t = (floorZ - eye[2]) / dir[2];
  if (t <= 0 || t > maxDist) return null;
  return [eye[0] + dir[0] * t, eye[1] + dir[1] * t, floorZ];
}

/** The visible station nearest to a point on the floor (double-click to go there). */
export function pickNearPoint(site: Site, from: Station, p: Vec3, radius = 2.5): Station | null {
  let best: Station | null = null;
  let bestD = radius;
  for (const s of visibleFrom(site, from)) {
    if (s.level !== from.level) continue;
    const d = Math.hypot(s.position[0] - p[0], s.position[1] - p[1]);
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best;
}

import type { Vec3 } from "../scene/site.ts";

/**
 * World frame: X east, Y north, Z up (survey convention).
 * Yaw is the panorama longitude: 0 looks along +X and it grows clockwise seen from above,
 * which is what an equirectangular image does when you pan to the right.
 */
export interface View {
  yaw: number;
  pitch: number;
  /** vertical field of view, radians */
  fov: number;
}

export interface Basis {
  forward: Vec3;
  right: Vec3;
  up: Vec3;
}

export const MIN_FOV = (25 * Math.PI) / 180;
export const MAX_FOV = (110 * Math.PI) / 180;
export const MAX_PITCH = (88 * Math.PI) / 180;

export function basis(view: View): Basis {
  const cp = Math.cos(view.pitch);
  const forward: Vec3 = [cp * Math.cos(view.yaw), -cp * Math.sin(view.yaw), Math.sin(view.pitch)];
  // right = forward x Z, flattened so roll never creeps in
  const right: Vec3 = [-Math.sin(view.yaw), -Math.cos(view.yaw), 0];
  const up: Vec3 = cross(right, forward);
  return { forward, right, up };
}

export function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function lerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** Longitude of a world direction in the panorama convention. */
export function yawOf(dir: Vec3): number {
  return Math.atan2(-dir[1], dir[0]);
}

/** Wrap an angle into [-PI, PI). */
export function wrap(a: number): number {
  a = (a + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

/** World point to CSS pixels, or null when it is behind the camera. */
export function project(
  p: Vec3,
  eye: Vec3,
  view: View,
  width: number,
  height: number,
  b: Basis = basis(view),
): { x: number; y: number; depth: number } | null {
  const rel = sub(p, eye);
  const z = dot(rel, b.forward);
  if (z < 0.05) return null;
  const t = Math.tan(view.fov / 2);
  const aspect = width / height;
  const x = dot(rel, b.right) / (z * t * aspect);
  const y = dot(rel, b.up) / (z * t);
  return { x: ((x + 1) / 2) * width, y: ((1 - y) / 2) * height, depth: z };
}

/** The world ray through a pixel. */
export function rayThrough(px: number, py: number, view: View, width: number, height: number): Vec3 {
  const b = basis(view);
  const t = Math.tan(view.fov / 2);
  const x = ((px / width) * 2 - 1) * t * (width / height);
  const y = (1 - (py / height) * 2) * t;
  const d: Vec3 = [
    b.forward[0] + x * b.right[0] + y * b.up[0],
    b.forward[1] + x * b.right[1] + y * b.up[1],
    b.forward[2] + x * b.right[2] + y * b.up[2],
  ];
  const n = Math.hypot(d[0], d[1], d[2]);
  return [d[0] / n, d[1] / n, d[2] / n];
}

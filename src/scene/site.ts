/**
 * A "site" is everything the viewer needs for one survey: levels with their floor plans,
 * panorama stations and a precomputed line-of-sight graph between them.
 *
 * It is plain JSON next to the images. The viewer never asks a server to compute anything,
 * so a site can be hosted on any static file server or CDN.
 */

export type Vec3 = [number, number, number];

export interface FloorPlan {
  image: string;
  /** pixels per metre of the plan image */
  pxPerM: number;
  /** pixel position of world (0, 0) */
  originPx: [number, number];
  width: number;
  height: number;
}

export interface Level {
  index: number;
  name: string;
  /** world Z of the finished floor */
  elevation: number;
  plan?: FloorPlan;
}

export interface Station {
  id: number;
  level: number;
  position: Vec3;
  /**
   * Extra rotation (radians, clockwise from above) between the image and world +X.
   * Zero for registered scanners; a phone or 360 camera survey usually needs one.
   */
  yawOffset: number;
  room?: string;
  image: string;
  preview: string;
  /** optional log-encoded depth map, enables true parallax while moving */
  depth?: string;
}

export interface Site {
  id: string;
  name: string;
  description?: string;
  /** camera height above the floor, used to put markers on the floor */
  cameraHeight: number;
  /** near/far of the depth maps' log encoding */
  depthRange?: [number, number];
  levels: Level[];
  stations: Station[];
  /** station id -> ids it can see (no wall in between) */
  visibility: Record<string, number[]>;
}

export interface SiteIndexEntry {
  id: string;
  name: string;
  description?: string;
  stations: number;
  levels: number;
}

export async function loadSiteIndex(base = "sites"): Promise<SiteIndexEntry[]> {
  const res = await fetch(`${base}/index.json`);
  if (!res.ok) throw new Error(`Could not load the site list (${res.status})`);
  return res.json();
}

export async function loadSite(id: string, base = "sites"): Promise<Site> {
  const res = await fetch(`${base}/${encodeURIComponent(id)}/site.json`);
  if (!res.ok) throw new Error(`Site "${id}" not found (${res.status})`);
  const site = (await res.json()) as Site;
  const root = `${base}/${encodeURIComponent(id)}/`;
  for (const s of site.stations) {
    s.image = root + s.image;
    s.preview = root + s.preview;
    if (s.depth) s.depth = root + s.depth;
  }
  for (const l of site.levels) if (l.plan) l.plan.image = root + l.plan.image;
  return site;
}

export function stationById(site: Site, id: number): Station | undefined {
  return site.stations.find((s) => s.id === id);
}

export function stationsOnLevel(site: Site, level: number): Station[] {
  return site.stations.filter((s) => s.level === level);
}

export function levelOf(site: Site, index: number): Level | undefined {
  return site.levels.find((l) => l.index === index);
}

/** The station on another level standing closest (in plan) to where we are now. */
export function nearestOnLevel(site: Site, from: Station, level: number): Station | undefined {
  let best: Station | undefined;
  let bestD = Infinity;
  for (const s of stationsOnLevel(site, level)) {
    const d = Math.hypot(s.position[0] - from.position[0], s.position[1] - from.position[1]);
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best;
}

export function visibleFrom(site: Site, station: Station): Station[] {
  const ids = site.visibility[String(station.id)] ?? [];
  return ids.map((id) => stationById(site, id)).filter((s): s is Station => !!s);
}

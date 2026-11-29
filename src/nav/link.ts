/**
 * Shareable links: `#/<site>/<station>?yaw=..&pitch=..&fov=..` (degrees, one decimal).
 * The hash is updated as you look around, so copying the address bar is the share button.
 */
export interface LinkState {
  site?: string;
  station?: number;
  yaw?: number;
  pitch?: number;
  fov?: number;
}

const DEG = 180 / Math.PI;

export function parseLink(hash: string): LinkState {
  const m = hash.replace(/^#\/?/, "").match(/^([^/?]+)(?:\/(\d+))?(?:\?(.*))?$/);
  if (!m) return {};
  const q = new URLSearchParams(m[3] ?? "");
  const num = (k: string) => {
    const v = q.get(k);
    if (v === null || v.trim() === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n / DEG : undefined;
  };
  return {
    site: decodeURIComponent(m[1]),
    station: m[2] ? Number(m[2]) : undefined,
    yaw: num("yaw"),
    pitch: num("pitch"),
    fov: num("fov"),
  };
}

export function formatLink(s: Required<LinkState>): string {
  const f = (r: number) => (Math.round(r * DEG * 10) / 10).toString();
  return `#/${encodeURIComponent(s.site)}/${s.station}?yaw=${f(s.yaw)}&pitch=${f(s.pitch)}&fov=${f(s.fov)}`;
}

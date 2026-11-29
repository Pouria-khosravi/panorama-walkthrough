import type { Station, Vec3 } from "../scene/site.ts";
import { basis, project, type View } from "../render/camera.ts";

/**
 * 2D overlay drawn over the WebGL canvas: rings on the floor where the next stations are,
 * and a cursor ring that follows the floor under the pointer.
 *
 * Rings are real circles on the floor plane projected point by point, so they shrink and
 * flatten with distance like they should; a DOM icon would float in the air.
 */
export class MarkerOverlay {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;

  constructor() {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "overlay";
    this.ctx = this.canvas.getContext("2d")!;
  }

  draw(opts: {
    eye: Vec3;
    view: View;
    floorZ: number;
    markers: Station[];
    hovered: Station | null;
    cursor: Vec3 | null;
    alpha: number;
  }) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (this.canvas.width !== Math.round(w * dpr)) this.canvas.width = Math.round(w * dpr);
    if (this.canvas.height !== Math.round(h * dpr)) this.canvas.height = Math.round(h * dpr);
    const c = this.ctx;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    if (opts.alpha <= 0.01) return;
    const b = basis(opts.view);
    c.globalAlpha = opts.alpha;

    const ring = (center: Vec3, radius: number, fill: string, stroke: string, width: number) => {
      const pts: { x: number; y: number }[] = [];
      for (let i = 0; i <= 40; i++) {
        const a = (i / 40) * Math.PI * 2;
        const p = project(
          [center[0] + Math.cos(a) * radius, center[1] + Math.sin(a) * radius, center[2]],
          opts.eye, opts.view, w, h, b,
        );
        if (!p) return null;
        pts.push(p);
      }
      c.beginPath();
      pts.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)));
      c.closePath();
      c.fillStyle = fill;
      c.fill();
      c.lineWidth = width;
      c.strokeStyle = stroke;
      c.stroke();
      return pts;
    };

    // far markers first so near ones draw on top
    const sorted = [...opts.markers].sort(
      (a, b2) => dist(b2.position, opts.eye) - dist(a.position, opts.eye),
    );
    for (const s of sorted) {
      const center: Vec3 = [s.position[0], s.position[1], opts.floorZ + 0.01];
      const hot = opts.hovered?.id === s.id;
      ring(center, hot ? 0.36 : 0.3, hot ? "rgba(249,115,22,0.35)" : "rgba(255,255,255,0.22)",
        hot ? "rgba(249,115,22,0.95)" : "rgba(255,255,255,0.85)", hot ? 3 : 2);
    }
    if (opts.cursor) {
      ring(opts.cursor, 0.22, "rgba(14,165,233,0.12)", "rgba(14,165,233,0.9)", 2);
    }
    c.globalAlpha = 1;
  }

  /** The marker under a screen point, if any (tested against its projected footprint). */
  hit(px: number, py: number, eye: Vec3, view: View, floorZ: number, markers: Station[]): Station | null {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    let best: Station | null = null;
    let bestD = Infinity;
    for (const s of markers) {
      const p = project([s.position[0], s.position[1], floorZ], eye, view, w, h);
      if (!p) continue;
      const edge = project([s.position[0] + 0.45, s.position[1], floorZ], eye, view, w, h);
      const r = Math.max(14, edge ? Math.hypot(edge.x - p.x, edge.y - p.y) : 14);
      const d = Math.hypot(px - p.x, (py - p.y) * 1.6);
      if (d < r && d < bestD) ((bestD = d), (best = s));
    }
    return best;
  }
}

function dist(a: Vec3, b: Vec3) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

import type { Level, Site, Station } from "../scene/site.ts";
import { stationsOnLevel } from "../scene/site.ts";

/**
 * The floor navigator: the level's plan, every station as a dot, and the current view as a cone.
 * Small in a corner while you look around; grows when the pointer is over it so it can be used
 * to jump across the building without covering the panorama the rest of the time.
 */
export class FloorMap {
  readonly el: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private img: HTMLImageElement | null = null;
  private level: Level | null = null;
  private hover: Station | null = null;
  private state = { current: null as Station | null, yaw: 0, hfov: 1.6 };

  constructor(private site: Site, private onPick: (s: Station) => void) {
    this.el = document.createElement("div");
    this.el.className = "floormap";
    this.el.innerHTML = `<div class="floormap-title"></div>`;
    this.canvas = document.createElement("canvas");
    this.el.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d")!;
    this.canvas.addEventListener("pointermove", (e) => {
      this.hover = this.stationAt(e.offsetX, e.offsetY);
      this.canvas.style.cursor = this.hover ? "pointer" : "default";
      this.canvas.title = this.hover ? `${this.hover.room ?? "Station"} · #${this.hover.id}` : "";
      this.draw();
    });
    this.canvas.addEventListener("pointerleave", () => ((this.hover = null), this.draw()));
    this.canvas.addEventListener("click", (e) => {
      const s = this.stationAt(e.offsetX, e.offsetY);
      if (s) this.onPick(s);
    });
    new ResizeObserver(() => this.draw()).observe(this.el);
  }

  setLevel(level: Level) {
    if (this.level?.index === level.index) return;
    this.level = level;
    (this.el.querySelector(".floormap-title") as HTMLElement).textContent = level.name;
    this.img = null;
    if (level.plan) {
      const img = new Image();
      img.onload = () => {
        this.img = img;
        this.draw();
        document.documentElement.dataset.planReady = "1";
      };
      img.src = level.plan.image;
    }
    this.draw();
  }

  update(current: Station, yaw: number, hfov: number) {
    this.state = { current, yaw, hfov };
    this.draw();
  }

  /** world metres -> canvas CSS pixels */
  private transform() {
    const plan = this.level?.plan;
    const cw = this.canvas.clientWidth;
    const ch = this.canvas.clientHeight;
    if (!plan) return null;
    const scale = Math.min(cw / plan.width, ch / plan.height);
    const ox = (cw - plan.width * scale) / 2;
    const oy = (ch - plan.height * scale) / 2;
    return {
      scale, ox, oy, plan,
      toPx: (x: number, y: number): [number, number] => [
        ox + (plan.originPx[0] + x * plan.pxPerM) * scale,
        oy + (plan.originPx[1] - y * plan.pxPerM) * scale,
      ],
    };
  }

  private stationAt(px: number, py: number): Station | null {
    const t = this.transform();
    if (!t || !this.level) return null;
    let best: Station | null = null;
    let bestD = 12;
    for (const s of stationsOnLevel(this.site, this.level.index)) {
      const [x, y] = t.toPx(s.position[0], s.position[1]);
      const d = Math.hypot(x - px, y - py);
      if (d < bestD) ((bestD = d), (best = s));
    }
    return best;
  }

  private draw() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = this.canvas.clientWidth;
    const ch = this.canvas.clientHeight;
    if (!cw || !ch) return;
    if (this.canvas.width !== Math.round(cw * dpr)) this.canvas.width = Math.round(cw * dpr);
    if (this.canvas.height !== Math.round(ch * dpr)) this.canvas.height = Math.round(ch * dpr);
    const c = this.ctx;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, cw, ch);
    const t = this.transform();
    if (!t || !this.level) return;
    if (this.img) {
      c.globalAlpha = 0.92;
      c.drawImage(this.img, t.ox, t.oy, t.plan.width * t.scale, t.plan.height * t.scale);
      c.globalAlpha = 1;
    }
    const { current, yaw, hfov } = this.state;
    if (current && current.level === this.level.index) {
      const [cx, cy] = t.toPx(current.position[0], current.position[1]);
      const r = Math.max(28, 3.2 * t.plan.pxPerM * t.scale);
      // yaw is clockwise from +X; canvas angles are clockwise from +x as well (y points down)
      const grad = c.createRadialGradient(cx, cy, 0, cx, cy, r);
      grad.addColorStop(0, "rgba(56,189,248,0.55)");
      grad.addColorStop(1, "rgba(56,189,248,0)");
      c.fillStyle = grad;
      c.beginPath();
      c.moveTo(cx, cy);
      c.arc(cx, cy, r, yaw - hfov / 2, yaw + hfov / 2);
      c.closePath();
      c.fill();
    }
    for (const s of stationsOnLevel(this.site, this.level.index)) {
      const [x, y] = t.toPx(s.position[0], s.position[1]);
      const isCur = current?.id === s.id;
      c.beginPath();
      c.arc(x, y, isCur ? 6 : this.hover?.id === s.id ? 6 : 4.5, 0, Math.PI * 2);
      c.fillStyle = isCur ? "#0ea5e9" : this.hover?.id === s.id ? "#f97316" : "#1e293b";
      c.fill();
      c.lineWidth = 2;
      c.strokeStyle = "#fff";
      c.stroke();
    }
  }
}

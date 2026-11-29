import "./style.css";
import { PanoRenderer } from "./render/renderer.ts";
import { TextureCache } from "./render/textures.ts";
import { lerp3, MAX_FOV, MAX_PITCH, MIN_FOV, rayThrough, wrap, yawOf, type View } from "./render/camera.ts";
import {
  levelOf, loadSite, loadSiteIndex, nearestOnLevel, stationById, visibleFrom,
  type Site, type Station, type Vec3,
} from "./scene/site.ts";
import { floorHit, pickForward, pickNearPoint } from "./nav/walk.ts";
import { formatLink, parseLink } from "./nav/link.ts";
import { FloorMap } from "./ui/floormap.ts";
import { MarkerOverlay } from "./ui/overlay.ts";

/**
 * The viewer. One object owns the state (where you stand, where you look, what is moving)
 * and a single requestAnimationFrame loop draws it; input handlers only change state.
 */
class Viewer {
  private renderer: PanoRenderer;
  private textures: TextureCache;
  private overlay = new MarkerOverlay();
  private floormap: FloorMap;
  private station!: Station;
  private tex: WebGLTexture | null = null;
  private view: View = { yaw: 0, pitch: -0.08, fov: (75 * Math.PI) / 180 };
  private velocity = { yaw: 0, pitch: 0 };
  private move: null | {
    from: Station; to: Station; fromTex: WebGLTexture; toTex: WebGLTexture; t0: number; ms: number;
    fromDepth: WebGLTexture | null; toDepth: WebGLTexture | null;
  } = null;
  private pointer = { x: 0, y: 0, inside: false, down: false, dragged: 0, lastX: 0, lastY: 0, lastT: 0 };
  private hovered: Station | null = null;
  private dirty = true;
  private linkTimer = 0;

  constructor(root: HTMLElement, private site: Site) {
    const canvas = document.createElement("canvas");
    canvas.className = "pano";
    root.append(canvas, this.overlay.canvas);
    this.renderer = new PanoRenderer(canvas);
    this.textures = new TextureCache(this.renderer);
    if (site.depthRange) this.renderer.depthRange = site.depthRange;
    this.floormap = new FloorMap(site, (s) => this.goTo(s));
    root.append(this.floormap.el, this.buildHud());
    this.bindInput(canvas);
    requestAnimationFrame(this.frame);
  }

  async start(stationId?: number, view?: Partial<View>) {
    const s = (stationId !== undefined && stationById(this.site, stationId)) || this.site.stations[0];
    Object.assign(this.view, Object.fromEntries(Object.entries(view ?? {}).filter(([, v]) => v !== undefined)));
    this.view.fov = clamp(this.view.fov, MIN_FOV, MAX_FOV);
    this.view.pitch = clamp(this.view.pitch, -MAX_PITCH, MAX_PITCH);
    this.station = s;
    this.tex = await this.textures.load(s, (full) => {
      if (this.station.id !== s.id) return;
      this.tex = full;
      this.dirty = true;
      // lets automated screenshots (and tests) wait for the sharp image
      document.documentElement.dataset.panoReady = "1";
    });
    this.arrived();
  }

  // --------------------------------------------------------------------- navigation

  async goTo(target: Station) {
    if (this.move || target.id === this.station.id) return;
    const from = this.station;
    const fromTex = this.tex!;
    const [toTex, fromDepth, toDepth] = await Promise.all([
      this.textures.load(target, (full) => {
        if (this.station.id === target.id) ((this.tex = full), (this.dirty = true));
      }),
      this.textures.depth(from),
      this.textures.depth(target),
    ]);
    if (target.level !== from.level) {
      // a level change is a cut, not a walk: there is no straight path through the slab
      this.station = target;
      this.tex = toTex;
      this.arrived();
      return;
    }
    const d = Math.hypot(target.position[0] - from.position[0], target.position[1] - from.position[1]);
    // turn towards where we are going while moving, like a person would
    this.turnTarget = yawOf([target.position[0] - from.position[0], target.position[1] - from.position[1], 0]);
    this.move = {
      from, to: target, fromTex, toTex, fromDepth, toDepth,
      t0: performance.now(), ms: clamp(350 + d * 120, 450, 1300),
    };
  }

  private turnTarget: number | null = null;

  private arrived() {
    const next = visibleFrom(this.site, this.station);
    this.textures.prefetch(next);
    void this.textures.depth(this.station);
    const level = levelOf(this.site, this.station.level)!;
    this.floormap.setLevel(level);
    this.updateHud();
    this.scheduleLink();
    this.dirty = true;
  }

  private walkForward() {
    const s = pickForward(this.site, this.station, this.view.yaw);
    if (s) void this.goTo(s);
    else this.flash("Nothing to walk to in this direction");
  }

  private changeLevel(delta: number) {
    const levels = this.site.levels.map((l) => l.index).sort((a, b) => a - b);
    const i = levels.indexOf(this.station.level) + delta;
    if (i < 0 || i >= levels.length) return;
    const target = nearestOnLevel(this.site, this.station, levels[i]);
    if (target) void this.goTo(target);
  }

  // --------------------------------------------------------------------- frame loop

  private frame = (now: number) => {
    requestAnimationFrame(this.frame);
    if (!this.tex) return;
    // inertia after a drag
    if (!this.pointer.down && (Math.abs(this.velocity.yaw) > 1e-5 || Math.abs(this.velocity.pitch) > 1e-5)) {
      this.view.yaw = wrap(this.view.yaw + this.velocity.yaw);
      this.view.pitch = clamp(this.view.pitch + this.velocity.pitch, -MAX_PITCH, MAX_PITCH);
      this.velocity.yaw *= 0.9;
      this.velocity.pitch *= 0.9;
      this.dirty = true;
      this.scheduleLink();
    }
    const { width, height } = this.renderer.resize();
    let eye: Vec3 = this.station.position;
    let markerAlpha = 1;
    if (this.move) {
      const m = this.move;
      const k = clamp((now - m.t0) / m.ms, 0, 1);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2; // ease in-out
      eye = lerp3(m.from.position, m.to.position, e);
      if (this.turnTarget !== null) {
        const diff = wrap(this.turnTarget - this.view.yaw);
        if (Math.abs(diff) < Math.PI * 0.6) this.view.yaw = wrap(this.view.yaw + diff * 0.08);
      }
      this.renderer.draw({
        view: this.view, eye, blend: e,
        a: { tex: m.fromTex, depth: m.fromDepth, center: m.from.position, yawOffset: m.from.yawOffset },
        b: { tex: m.toTex, depth: m.toDepth, center: m.to.position, yawOffset: m.to.yawOffset },
      });
      markerAlpha = 1 - Math.min(1, k * 3);
      if (k >= 1) {
        this.station = m.to;
        this.tex = this.textures.peek(m.to) ?? m.toTex;
        this.move = null;
        this.turnTarget = null;
        this.arrived();
      }
      this.dirty = true;
    } else if (this.dirty) {
      this.renderer.draw({
        view: this.view, eye, blend: 0,
        a: { tex: this.tex, center: this.station.position, yawOffset: this.station.yawOffset },
      });
    } else {
      return;
    }
    const floorZ = this.station.position[2] - this.site.cameraHeight;
    const markers = this.move ? [] : visibleFrom(this.site, this.station);
    let cursor: Vec3 | null = null;
    if (this.pointer.inside && !this.pointer.down && !this.move && !this.hovered) {
      const dir = rayThrough(this.pointer.x, this.pointer.y, this.view, width, height);
      const p = floorHit(eye, dir, floorZ, 12);
      if (p) cursor = [p[0], p[1], floorZ + 0.01];
    }
    this.overlay.draw({ eye, view: this.view, floorZ, markers, hovered: this.hovered, cursor, alpha: markerAlpha });
    const hfov = 2 * Math.atan(Math.tan(this.view.fov / 2) * (width / height));
    this.floormap.update(this.move?.to ?? this.station, this.view.yaw, hfov);
    this.dirty = false;
  };

  // --------------------------------------------------------------------- input

  private bindInput(canvas: HTMLCanvasElement) {
    const target = this.overlay.canvas;
    target.addEventListener("pointerdown", (e) => {
      target.setPointerCapture(e.pointerId);
      Object.assign(this.pointer, { down: true, dragged: 0, lastX: e.clientX, lastY: e.clientY, lastT: performance.now() });
      this.velocity = { yaw: 0, pitch: 0 };
    });
    target.addEventListener("pointermove", (e) => {
      const rect = target.getBoundingClientRect();
      Object.assign(this.pointer, { x: e.clientX - rect.left, y: e.clientY - rect.top, inside: true });
      if (this.pointer.down) {
        const dx = e.clientX - this.pointer.lastX;
        const dy = e.clientY - this.pointer.lastY;
        this.pointer.dragged += Math.abs(dx) + Math.abs(dy);
        // drag the image: one screen width pans one horizontal field of view
        const radPerPx = (2 * Math.tan(this.view.fov / 2)) / canvas.clientHeight;
        this.view.yaw = wrap(this.view.yaw - dx * radPerPx);
        this.view.pitch = clamp(this.view.pitch + dy * radPerPx, -MAX_PITCH, MAX_PITCH);
        this.velocity = { yaw: -dx * radPerPx * 0.6, pitch: dy * radPerPx * 0.6 };
        this.pointer.lastX = e.clientX;
        this.pointer.lastY = e.clientY;
        this.scheduleLink();
      } else if (!this.move) {
        const h = this.overlay.hit(this.pointer.x, this.pointer.y, this.station.position, this.view,
          this.station.position[2] - this.site.cameraHeight, visibleFrom(this.site, this.station));
        this.hovered = h;
        target.style.cursor = h ? "pointer" : "grab";
      }
      this.dirty = true;
    });
    target.addEventListener("pointerup", () => {
      this.pointer.down = false;
      if (this.pointer.dragged < 5 && this.hovered) void this.goTo(this.hovered);
    });
    target.addEventListener("pointerleave", () => ((this.pointer.inside = false), (this.dirty = true)));
    target.addEventListener("dblclick", () => {
      const dir = rayThrough(this.pointer.x, this.pointer.y, this.view, canvas.clientWidth, canvas.clientHeight);
      const floorZ = this.station.position[2] - this.site.cameraHeight;
      const p = floorHit(this.station.position, dir, floorZ);
      const s = p ? pickNearPoint(this.site, this.station, p) : pickForward(this.site, this.station, yawOf(dir));
      if (s) void this.goTo(s);
    });
    target.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.view.fov = clamp(this.view.fov * Math.exp(e.deltaY * 0.0012), MIN_FOV, MAX_FOV);
      this.dirty = true;
      this.scheduleLink();
    }, { passive: false });
    window.addEventListener("keydown", (e) => {
      if ((e.target as HTMLElement)?.tagName === "INPUT") return;
      const step = 0.08;
      switch (e.key) {
        case "w": case "W": case "ArrowUp": this.walkForward(); break;
        case "ArrowLeft": case "a": case "A": this.view.yaw = wrap(this.view.yaw - step * 2); break;
        case "ArrowRight": case "d": case "D": this.view.yaw = wrap(this.view.yaw + step * 2); break;
        case "ArrowDown": case "s": case "S": this.view.yaw = wrap(this.view.yaw + Math.PI); break;
        case "PageUp": this.changeLevel(+1); break;
        case "PageDown": this.changeLevel(-1); break;
        case "+": case "=": this.view.fov = clamp(this.view.fov * 0.9, MIN_FOV, MAX_FOV); break;
        case "-": this.view.fov = clamp(this.view.fov / 0.9, MIN_FOV, MAX_FOV); break;
        default: return;
      }
      e.preventDefault();
      this.dirty = true;
      this.scheduleLink();
    });
    window.addEventListener("resize", () => (this.dirty = true));
  }

  // --------------------------------------------------------------------- HUD

  private hud!: HTMLElement;

  private buildHud(): HTMLElement {
    const hud = document.createElement("div");
    hud.className = "hud";
    hud.innerHTML = `
      <div class="card place">
        <div class="site"></div>
        <div class="room"></div>
      </div>
      <div class="levels"></div>
      <div class="card help">
        <span><kbd>drag</kbd> look</span><span><kbd>W</kbd>/<kbd>↑</kbd> walk</span>
        <span><kbd>double-click</kbd> go there</span><span><kbd>PgUp</kbd>/<kbd>PgDn</kbd> level</span>
        <button class="share" title="Copy a link to this exact view">Copy link</button>
      </div>
      <div class="toast"></div>`;
    (hud.querySelector(".site") as HTMLElement).textContent = this.site.name;
    const levels = hud.querySelector(".levels") as HTMLElement;
    for (const l of [...this.site.levels].sort((a, b) => b.index - a.index)) {
      const b = document.createElement("button");
      b.textContent = l.name;
      b.dataset.level = String(l.index);
      b.onclick = () => {
        const t = nearestOnLevel(this.site, this.station, l.index);
        if (t) void this.goTo(t);
      };
      levels.appendChild(b);
    }
    (hud.querySelector(".share") as HTMLButtonElement).onclick = async () => {
      this.writeLink();
      try {
        await navigator.clipboard.writeText(location.href);
        this.flash("Link copied: it opens this exact view");
      } catch {
        this.flash("Copy the address bar to share this view");
      }
    };
    this.hud = hud;
    return hud;
  }

  private updateHud() {
    const level = levelOf(this.site, this.station.level);
    (this.hud.querySelector(".room") as HTMLElement).textContent =
      `${this.station.room ?? "Station"} · ${level?.name ?? ""} · #${this.station.id}`;
    this.hud.querySelectorAll<HTMLButtonElement>(".levels button").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.level) === this.station.level);
    });
  }

  private flash(msg: string) {
    const t = this.hud.querySelector(".toast") as HTMLElement;
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout((t as any)._timer);
    (t as any)._timer = setTimeout(() => t.classList.remove("show"), 1800);
  }

  private scheduleLink() {
    clearTimeout(this.linkTimer);
    this.linkTimer = window.setTimeout(() => this.writeLink(), 250);
  }

  private writeLink() {
    const hash = formatLink({ site: this.site.id, station: this.station.id, ...this.view });
    if (location.hash !== hash) history.replaceState(null, "", hash);
  }
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

async function boot() {
  const app = document.getElementById("app")!;
  try {
    const link = parseLink(location.hash);
    const index = await loadSiteIndex();
    const id = link.site && index.some((s) => s.id === link.site) ? link.site : index[0]?.id;
    if (!id) throw new Error("No sites in public/sites/index.json");
    const site = await loadSite(id);
    document.title = `${site.name} · Panorama walkthrough`;
    const viewer = new Viewer(app, site);
    await viewer.start(link.station, { yaw: link.yaw, pitch: link.pitch, fov: link.fov });
  } catch (err) {
    app.innerHTML = `<div class="error"><h2>Could not open the viewer</h2><p>${String((err as Error).message ?? err)}</p></div>`;
    console.error(err);
  }
}

void boot();

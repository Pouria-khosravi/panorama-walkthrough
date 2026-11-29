import type { Station } from "../scene/site.ts";
import type { PanoRenderer } from "./renderer.ts";

/**
 * Panorama textures, loaded progressively and kept in a small LRU.
 *
 * A 512 px preview arrives in a few KB and goes on screen at once; the full image replaces it
 * when it has decoded. Decoding happens off the main thread with createImageBitmap, so walking
 * stays smooth while the next image loads. Neighbours' previews are prefetched so a move
 * never shows a black frame.
 */
interface Entry {
  tex: WebGLTexture;
  full: boolean;
  used: number;
}

export class TextureCache {
  private entries = new Map<number, Entry>();
  private pending = new Map<string, Promise<ImageBitmap>>();
  private clock = 0;
  private depths = new Map<number, Promise<WebGLTexture | null>>();

  constructor(private renderer: PanoRenderer, private capacity = 8) {}

  /** Best texture available right now, if any. */
  peek(station: Station): WebGLTexture | null {
    const e = this.entries.get(station.id);
    if (!e) return null;
    e.used = ++this.clock;
    return e.tex;
  }

  isFull(station: Station): boolean {
    return this.entries.get(station.id)?.full ?? false;
  }

  /** Resolve with the preview as soon as possible; call onFull when the full image is in. */
  async load(station: Station, onFull?: (tex: WebGLTexture) => void): Promise<WebGLTexture> {
    const existing = this.entries.get(station.id);
    if (existing?.full) {
      existing.used = ++this.clock;
      return existing.tex;
    }
    let tex = existing?.tex;
    if (!tex) {
      tex = this.renderer.createTexture(await this.bitmap(station.preview));
      this.put(station.id, { tex, full: false, used: ++this.clock });
    }
    this.bitmap(station.image).then((bmp) => {
      const e = this.entries.get(station.id);
      const full = this.renderer.createTexture(bmp);
      bmp.close();
      if (e) this.renderer.deleteTexture(e.tex);
      this.put(station.id, { tex: full, full: true, used: ++this.clock });
      onFull?.(full);
    }).catch((err) => console.warn("panorama failed to load", station.image, err));
    return tex;
  }

  /** Depth map for parallax transitions; null if the station has none or it failed. */
  depth(station: Station): Promise<WebGLTexture | null> {
    if (!station.depth) return Promise.resolve(null);
    let p = this.depths.get(station.id);
    if (!p) {
      p = this.bitmap(station.depth)
        .then((bmp) => this.renderer.createDepthTexture(bmp))
        .catch(() => null);
      this.depths.set(station.id, p);
      // depth maps are small (~100 KB as RGBA 1024x512 = 2 MB of GPU memory); keep the last 12
      if (this.depths.size > 12) {
        const [oldId, old] = this.depths.entries().next().value!;
        this.depths.delete(oldId);
        void old.then((t) => t && this.renderer.deleteTexture(t));
      }
    }
    return p;
  }

  prefetch(stations: Station[]) {
    for (const s of stations) if (!this.entries.has(s.id)) void this.bitmap(s.preview).catch(() => {});
  }

  private bitmap(url: string): Promise<ImageBitmap> {
    let p = this.pending.get(url);
    if (!p) {
      p = fetch(url)
        .then((r) => {
          if (!r.ok) throw new Error(`${r.status} ${url}`);
          return r.blob();
        })
        .then((b) => createImageBitmap(b, { imageOrientation: "none", premultiplyAlpha: "none", colorSpaceConversion: "none" }));
      this.pending.set(url, p);
      p.finally(() => setTimeout(() => this.pending.delete(url), 30_000));
    }
    return p;
  }

  private put(id: number, e: Entry) {
    this.entries.set(id, e);
    while (this.entries.size > this.capacity) {
      let oldest: number | null = null;
      let oldestUse = Infinity;
      for (const [k, v] of this.entries) if (v.used < oldestUse) ((oldest = k), (oldestUse = v.used));
      if (oldest === null) break;
      this.renderer.deleteTexture(this.entries.get(oldest)!.tex);
      this.entries.delete(oldest);
    }
  }
}

"""Turn a survey folder into a static viewer site (site.json + images).

    python tools/build_site.py SURVEY_DIR public/sites/office --name "Demo office"

SURVEY_DIR is what tools/synthscene.py writes (or any export with the same shape): equirectangular
JPEGs, a pano-poses.csv, a scene.json with levels/rooms, and floorplan-L<n>.png/.json.

The expensive questions are answered here, once, instead of in every browser:
* which stations can see each other (line of sight against the scene geometry),
* 512 px previews for progressive loading.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import shutil
import sys
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).parent))
import synthscene  # noqa: E402

LEVEL_NAMES = {0: "Ground floor", 1: "First floor"}


def line_of_sight(scene, a, b, heights=(1.6, 0.6)) -> bool:
    """True if a straight line between two stations clears the geometry at any test height."""
    for hgt in heights:
        o = np.array([a["x"], a["y"], a["level"] * synthscene.STOREY_HEIGHT + hgt])
        p = np.array([b["x"], b["y"], b["level"] * synthscene.STOREY_HEIGHT + hgt])
        d = p - o
        dist = float(np.linalg.norm(d))
        d = (d / dist).reshape(1, 1, 3)
        t, idx, _ = synthscene._cast(scene, o, d, levels={a["level"]})
        if idx[0, 0] < 0 or t[0, 0] > dist - 0.05:
            return True
    return False


DEPTH_NEAR, DEPTH_FAR = 0.2, 40.0


def write_depth(scene, st, path: Path, width=1024):
    """Distance from the camera per pixel, 8-bit log encoded (fine near, coarse far).

    depth = NEAR * (FAR / NEAR) ** (value / 255); 255 also means "no surface" (sky).
    A 1024x512 PNG is ~100 KB and is only fetched for the stations you walk between.
    """
    dirs = synthscene.equirect_dirs(width, width // 2)
    o = np.array([st["x"], st["y"], st["z"]])
    t, idx, _ = synthscene._cast(scene, o, dirs, levels={st["level"]})
    t = np.where(idx >= 0, t, DEPTH_FAR)
    v = np.log(np.clip(t, DEPTH_NEAR, DEPTH_FAR) / DEPTH_NEAR) / np.log(DEPTH_FAR / DEPTH_NEAR) * 255
    Image.fromarray(np.round(v).astype(np.uint8)).save(path, optimize=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("survey", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--id", default="office")
    ap.add_argument("--name", default="Demo office (synthetic)")
    ap.add_argument("--max-link", type=float, default=14.0, help="ignore stations further apart than this (m)")
    a = ap.parse_args()

    meta = json.loads((a.survey / "scene.json").read_text())
    scene = synthscene.build_office()
    out = a.out
    (out / "panos").mkdir(parents=True, exist_ok=True)
    (out / "previews").mkdir(exist_ok=True)
    (out / "depth").mkdir(exist_ok=True)

    rows = list(csv.DictReader(open(a.survey / "panoramas" / "pano-poses.csv")))
    by_id = {s["id"]: s for s in meta["stations"]}
    stations = []
    for r in rows:
        sid = int(r["ID"])
        src = a.survey / "panoramas" / r["filename"]
        shutil.copy(src, out / "panos" / f"{sid:05d}.jpg")
        Image.open(src).resize((512, 256), Image.LANCZOS).save(out / "previews" / f"{sid:05d}.jpg", quality=80)
        st = by_id[sid]
        write_depth(scene, st, out / "depth" / f"{sid:05d}.png")
        stations.append({
            "id": sid, "level": st["level"],
            "position": [round(float(r["pano_pos_x"]), 4), round(float(r["pano_pos_y"]), 4), round(float(r["pano_pos_z"]), 4)],
            "yawOffset": 0.0, "room": st.get("room"),
            "image": f"panos/{sid:05d}.jpg", "preview": f"previews/{sid:05d}.jpg", "depth": f"depth/{sid:05d}.png",
        })

    visibility: dict[str, list[int]] = {}
    for s in meta["stations"]:
        seen = []
        for o in meta["stations"]:
            if o["id"] == s["id"] or o["level"] != s["level"]:
                continue
            if math.hypot(o["x"] - s["x"], o["y"] - s["y"]) > a.max_link:
                continue
            if line_of_sight(scene, s, o):
                seen.append(o["id"])
        visibility[str(s["id"])] = seen

    levels = []
    for lvl in sorted({s["level"] for s in stations}):
        plan_png = a.survey / f"floorplan-L{lvl}.png"
        entry = {"index": lvl, "name": LEVEL_NAMES.get(lvl, f"Level {lvl}"), "elevation": lvl * synthscene.STOREY_HEIGHT}
        if plan_png.exists():
            tr = json.loads((a.survey / f"floorplan-L{lvl}.json").read_text())
            shutil.copy(plan_png, out / f"plan-L{lvl}.png")
            w, h = Image.open(plan_png).size
            entry["plan"] = {"image": f"plan-L{lvl}.png", "pxPerM": tr["px_per_m"], "originPx": tr["origin_px"],
                             "width": w, "height": h}
        levels.append(entry)

    site = {"id": a.id, "name": a.name,
            "description": "A two-storey office rendered by tools/synthscene.py. No real building is shown.",
            "cameraHeight": 1.6, "depthRange": [DEPTH_NEAR, DEPTH_FAR], "levels": levels, "stations": stations, "visibility": visibility}
    (out / "site.json").write_text(json.dumps(site, indent=1))
    index_path = out.parent / "index.json"
    index = json.loads(index_path.read_text()) if index_path.exists() else []
    index = [e for e in index if e["id"] != a.id]
    index.append({"id": a.id, "name": a.name, "description": site["description"],
                  "stations": len(stations), "levels": len(levels)})
    index_path.write_text(json.dumps(index, indent=1))
    links = sum(len(v) for v in visibility.values())
    print(f"{len(stations)} stations, {len(levels)} levels, {links} line-of-sight links -> {out}")


if __name__ == "__main__":
    main()

"""Synthetic survey generator: a small two-storey office, rendered the way a scanner sees it.

Everything the demos need comes out of one scene description, so panoramas, point cloud and
labels always agree with each other:

* equirectangular panoramas (ray traced, 2:1, NavVis-style convention: image centre looks along +X,
  longitude grows clockwise seen from above),
* a coloured point cloud sampled from the same rays, like a terrestrial scanner at each station,
* a per-point semantic label and a per-pixel label image,
* a poses CSV and a floor-plan PNG per level.

No real building, person or place is involved. Requires numpy and Pillow.
"""
from __future__ import annotations

import csv
import json
import math
import struct
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

# ----------------------------------------------------------------------------- scene model

CLASSES = [
    "void", "floor", "ceiling", "wall", "door", "window_frame", "ceiling_light",
    "radiator", "desk", "cabinet", "column", "stair", "ac_unit", "sign",
]
CLASS_ID = {name: i for i, name in enumerate(CLASSES)}

STOREY_HEIGHT = 3.3
SLAB = 0.3
CLEAR_HEIGHT = STOREY_HEIGHT - SLAB  # 3.0 m floor to ceiling


@dataclass
class Box:
    lo: tuple[float, float, float]
    hi: tuple[float, float, float]
    cls: str
    material: str
    level: int = 0


@dataclass
class Opening:
    offset: float  # along the wall, from its start
    width: float
    sill: float
    head: float
    kind: str  # "door" | "window"
    swing: int = 1  # side of the wall a door leaf opens to (+1 = +y / +x)


@dataclass
class Scene:
    boxes: list[Box] = field(default_factory=list)
    walls_2d: list[dict] = field(default_factory=list)  # for floor plans and ground truth
    stations: list[dict] = field(default_factory=list)
    rooms: list[dict] = field(default_factory=list)

    def add(self, lo, hi, cls, material, level=0):
        lo = tuple(float(v) for v in lo)
        hi = tuple(float(v) for v in hi)
        self.boxes.append(Box(tuple(map(min, lo, hi)), tuple(map(max, lo, hi)), cls, material, level))


def _wall(scene: Scene, level: int, a, b, t: float, openings: list[Opening] = (), material="wall_paint"):
    """Axis-aligned wall from a to b (centreline), split around its openings."""
    z0 = level * STOREY_HEIGHT
    z1 = z0 + CLEAR_HEIGHT
    (ax, ay), (bx, by) = a, b
    horizontal = abs(by - ay) < 1e-9
    length = abs(bx - ax) if horizontal else abs(by - ay)
    start = min(ax, bx) if horizontal else min(ay, by)

    def seg(s0, s1, zlo, zhi, cls=CLASS_ID["wall"], mat=material):
        if s1 - s0 < 1e-6 or zhi - zlo < 1e-6:
            return
        if horizontal:
            scene.add((start + s0, ay - t / 2, zlo), (start + s1, ay + t / 2, zhi), CLASSES[cls], mat, level)
        else:
            scene.add((ax - t / 2, start + s0, zlo), (ax + t / 2, start + s1, zhi), CLASSES[cls], mat, level)

    cursor = 0.0
    for op in sorted(openings, key=lambda o: o.offset):
        seg(cursor, op.offset, z0, z1)
        seg(op.offset, op.offset + op.width, z0, z0 + op.sill)  # below a window
        seg(op.offset, op.offset + op.width, z0 + op.head, z1)  # lintel
        frame = 0.06
        if op.kind == "door":
            # an open door leaf, swung 90 degrees against the jamb
            if horizontal:
                x = start + op.offset + 0.02
                y_face = ay + op.swing * t / 2
                scene.add((x, y_face, z0), (x + 0.045, y_face + op.swing * (op.width - 0.06), z0 + op.head - 0.02),
                          "door", "door_wood", level)
            else:
                y = start + op.offset + 0.02
                x_face = ax + op.swing * t / 2
                scene.add((x_face, y, z0), (x_face + op.swing * (op.width - 0.06), y + 0.045, z0 + op.head - 0.02),
                          "door", "door_wood", level)
            mat = "door_frame"
            seg(op.offset, op.offset + frame, z0, z0 + op.head, CLASS_ID["door"], mat)
            seg(op.offset + op.width - frame, op.offset + op.width, z0, z0 + op.head, CLASS_ID["door"], mat)
        else:
            seg(op.offset, op.offset + frame, z0 + op.sill, z0 + op.head, CLASS_ID["window_frame"], "window_frame")
            seg(op.offset + op.width - frame, op.offset + op.width, z0 + op.sill, z0 + op.head,
                CLASS_ID["window_frame"], "window_frame")
            seg(op.offset + op.width / 2 - 0.03, op.offset + op.width / 2 + 0.03, z0 + op.sill, z0 + op.head,
                CLASS_ID["window_frame"], "window_frame")
        cursor = op.offset + op.width
    seg(cursor, length, z0, z1)
    scene.walls_2d.append({
        "level": level, "a": [ax, ay], "b": [bx, by], "thickness": t,
        "openings": [op.__dict__ for op in openings],
    })


def _light(scene, level, cx, cy, along_x=True, length=1.2, width=0.16):
    z = level * STOREY_HEIGHT + CLEAR_HEIGHT
    hx, hy = (length / 2, width / 2) if along_x else (width / 2, length / 2)
    scene.add((cx - hx, cy - hy, z - 0.04), (cx + hx, cy + hy, z), "ceiling_light", "light", level)


def _radiator(scene, level, x0, x1, y_face, inward):
    z0 = level * STOREY_HEIGHT
    d = 0.1
    y0, y1 = (y_face, y_face + inward * d)
    scene.add((x0, min(y0, y1), z0 + 0.15), (x1, max(y0, y1), z0 + 0.75), "radiator", "radiator", level)


def _radiator_y(scene, level, y0, y1, x_face, inward):
    z0 = level * STOREY_HEIGHT
    d = 0.1
    x0, x1 = (x_face, x_face + inward * d)
    scene.add((min(x0, x1), y0, z0 + 0.15), (max(x0, x1), y1, z0 + 0.75), "radiator", "radiator", level)


def _desk(scene, level, x, y, w=1.6, d=0.8, rot=False):
    z0 = level * STOREY_HEIGHT
    if rot:
        w, d = d, w
    scene.add((x, y, z0 + 0.72), (x + w, y + d, z0 + 0.75), "desk", "desk_top", level)
    for lx, ly in ((x + 0.05, y + 0.05), (x + w - 0.1, y + 0.05), (x + 0.05, y + d - 0.1), (x + w - 0.1, y + d - 0.1)):
        scene.add((lx, ly, z0), (lx + 0.05, ly + 0.05, z0 + 0.72), "desk", "metal", level)


def _cabinet(scene, level, x, y, w=0.9, d=0.45, h=1.9):
    z0 = level * STOREY_HEIGHT
    scene.add((x, y, z0), (x + w, y + d, z0 + h), "cabinet", "cabinet", level)


def build_office() -> Scene:
    """Two storeys, 20 x 12 m, corridor down the middle, offices either side."""
    s = Scene()
    W, D, T, TI = 20.0, 12.0, 0.3, 0.12
    for lvl in (0, 1):
        z0 = lvl * STOREY_HEIGHT
        s.add((-0.15, -0.15, z0 - SLAB), (W + 0.15, D + 0.15, z0), "floor", "floor_wood" if lvl == 0 else "floor_tile", lvl)
        s.add((-0.15, -0.15, z0 + CLEAR_HEIGHT), (W + 0.15, D + 0.15, z0 + CLEAR_HEIGHT + 0.05),
              "ceiling", "ceiling_tile", lvl)
        win = lambda off: Opening(off, 1.6, 0.9, 2.3, "window")
        _wall(s, lvl, (0, 0), (W, 0), T, [win(1.5), win(4.6), win(8.5), win(11.6), win(15.5), win(18.0 - 0.1)])
        _wall(s, lvl, (0, D), (W, D), T, [win(2.0), win(6.0), win(12.0), win(16.0)])
        _wall(s, lvl, (0, 0), (0, D), T, [win(1.6), win(9.0)])
        _wall(s, lvl, (W, 0), (W, D), T, [win(1.6), win(5.2) if lvl == 0 else Opening(5.2, 1.0, 0.0, 2.1, "door", -1), win(9.0)])
        for x in (5.0, 10.0, 15.0):
            s.add((x - 0.2, 5.2 - 0.2, z0), (x + 0.2, 5.2 + 0.2, z0 + CLEAR_HEIGHT), "column", "concrete", lvl)
        for x, y in [(3, 0), (6.5, 0), (10, 0), (13.5, 0), (17, 0)]:
            _radiator(s, lvl, x - 0.6 + 0.4, x + 0.6 - 0.4 + 0.4, T / 2, +1)
        for x in (3.0, 7.0, 13.0, 17.0):
            _radiator(s, lvl, x - 0.6, x + 0.6, D - T / 2, -1)
        _radiator_y(s, lvl, 2.0, 3.0, T / 2, +1)
        _radiator_y(s, lvl, 9.4, 10.4, T / 2, +1)

    # level 0: three offices south, two north, corridor y 5.4 .. 7.2
    door = lambda off, swing=1: Opening(off, 0.95, 0.0, 2.1, "door", swing)
    _wall(s, 0, (0, 5.4), (W, 5.4), TI, [door(2.5, -1), door(9.0, -1), door(16.2, -1)])
    _wall(s, 0, (0, 7.2), (W, 7.2), TI, [door(4.0), door(14.5)])
    _wall(s, 0, (6.8, 0), (6.8, 5.4), TI)
    _wall(s, 0, (13.6, 0), (13.6, 5.4), TI)
    _wall(s, 0, (10.0, 7.2), (10.0, D), TI)
    s.rooms += [
        {"level": 0, "name": "Office A", "poly": [[0, 0], [6.8, 0], [6.8, 5.4], [0, 5.4]]},
        {"level": 0, "name": "Office B", "poly": [[6.8, 0], [13.6, 0], [13.6, 5.4], [6.8, 5.4]]},
        {"level": 0, "name": "Office C", "poly": [[13.6, 0], [20, 0], [20, 5.4], [13.6, 5.4]]},
        {"level": 0, "name": "Corridor", "poly": [[0, 5.4], [20, 5.4], [20, 7.2], [0, 7.2]]},
        {"level": 0, "name": "Meeting room", "poly": [[0, 7.2], [10, 7.2], [10, 12], [0, 12]]},
        {"level": 0, "name": "Archive", "poly": [[10, 7.2], [20, 7.2], [20, 12], [10, 12]]},
    ]
    for x in (1.5, 4.5, 8.5, 11.5, 15.5, 18.5):
        _light(s, 0, x, 2.0)
        _light(s, 0, x, 3.8)
    for x in range(2, 20, 3):
        _light(s, 0, x, 6.3)
    for x in (2.5, 5.0, 7.5, 12.5, 15.0, 17.5):
        _light(s, 0, x, 9.0, along_x=False)
        _light(s, 0, x, 10.8, along_x=False)
    _desk(s, 0, 1.0, 1.0); _desk(s, 0, 3.8, 1.0); _desk(s, 0, 8.0, 1.2); _desk(s, 0, 10.8, 1.2)
    _desk(s, 0, 15.0, 1.0); _desk(s, 0, 17.6, 1.0)
    _desk(s, 0, 3.0, 8.8, w=4.0, d=1.4)  # meeting table
    for x in (10.5, 11.5, 12.5, 13.5, 16.0, 17.0, 18.0):
        _cabinet(s, 0, x, D - T / 2 - 0.46)
    _cabinet(s, 0, 5.6, 4.7, w=1.0)
    _cabinet(s, 0, 12.4, 4.7, w=1.0)
    z = CLEAR_HEIGHT
    s.add((7.6, 10.2, z - 0.6), (8.6, 11.82, z - 0.3), "ac_unit", "ac", 0)  # wall split unit
    s.add((0.25, 6.0, 2.2), (0.27, 6.6, 2.5), "sign", "sign_exit", 0)

    # level 1: open-plan office west, two rooms east
    _wall(s, 1, (12.0, 0), (12.0, D), TI, [door(4.6, -1)])
    _wall(s, 1, (12.0, 6.0), (W, 6.0), TI, [door(3.0)])
    s.rooms += [
        {"level": 1, "name": "Open office", "poly": [[0, 0], [12, 0], [12, 12], [0, 12]]},
        {"level": 1, "name": "Studio", "poly": [[12, 0], [20, 0], [20, 6], [12, 6]]},
        {"level": 1, "name": "Lab", "poly": [[12, 6], [20, 6], [20, 12], [12, 12]]},
    ]
    for x in (1.5, 4.0, 6.5, 9.0):
        for y in (1.5, 4.0, 8.0, 10.5):
            _light(s, 1, x, y, along_x=(y < 6))
    for x in (14.0, 16.5, 19.0):
        _light(s, 1, x, 2.5)
        _light(s, 1, x, 9.0, along_x=False)
    for row, y in enumerate((1.2, 3.2, 8.0, 10.0)):
        for x in (1.0, 4.0, 7.0):
            _desk(s, 1, x, y, w=2.4, d=0.8)
    _desk(s, 1, 14.0, 8.0, w=3.0, d=1.0)
    _desk(s, 1, 14.0, 1.5, w=1.6, d=0.8); _desk(s, 1, 17.0, 1.5, w=1.6, d=0.8)
    for x in (13.0, 14.0, 15.0):
        _cabinet(s, 1, x, D - T / 2 - 0.46)
    s.add((0.18, 6.3, STOREY_HEIGHT + 2.2), (0.2, 6.9, STOREY_HEIGHT + 2.5), "sign", "sign_exit", 1)

    st = lambda id_, lvl, x, y, room: s.stations.append(
        {"id": id_, "level": lvl, "x": x, "y": y, "z": lvl * STOREY_HEIGHT + 1.6, "room": room})
    # stations sit on door axes, the way a surveyor walks a building
    st(1, 0, 3.0, 3.0, "Office A"); st(2, 0, 9.5, 3.0, "Office B"); st(3, 0, 16.7, 3.2, "Office C")
    st(4, 0, 3.0, 6.3, "Corridor"); st(5, 0, 4.5, 6.3, "Corridor"); st(6, 0, 9.5, 6.3, "Corridor")
    st(7, 0, 15.0, 6.3, "Corridor"); st(8, 0, 16.7, 6.3, "Corridor")
    st(9, 0, 4.5, 10.2, "Meeting room"); st(10, 0, 15.0, 9.6, "Archive")
    st(11, 1, 3.0, 6.0, "Open office"); st(12, 1, 8.0, 6.0, "Open office"); st(13, 1, 6.0, 2.4, "Open office")
    st(14, 1, 11.0, 5.1, "Open office"); st(15, 1, 13.2, 5.1, "Studio"); st(16, 1, 15.5, 3.4, "Studio")
    st(17, 1, 15.5, 9.0, "Lab")
    return s


# ----------------------------------------------------------------------------- shading

def _hash_noise(a, b, seed=0):
    """Cheap deterministic value noise in [0,1) for texture variation."""
    h = np.sin(a * 12.9898 + b * 78.233 + seed * 37.719) * 43758.5453
    return h - np.floor(h)


def _material_colour(mat, p, n):
    """Base albedo (0..1, shape (N,3)) for hit points p with normals n."""
    x, y, z = p[:, 0], p[:, 1], p[:, 2]
    N = p.shape[0]
    out = np.empty((N, 3))
    zl = np.mod(z + SLAB, STOREY_HEIGHT)  # height above the local floor
    if mat == "wall_paint":
        base = np.array([0.86, 0.85, 0.81])
        out[:] = base
        out *= (0.97 + 0.03 * _hash_noise(np.floor(x * 40), np.floor(y * 40 + z * 40)))[:, None]
        skirting = zl < 0.08 + SLAB
        out[skirting] = [0.35, 0.33, 0.31]
    elif mat == "floor_wood":
        plank = np.floor(y / 0.18)
        seg = np.floor((x + plank * 0.73) / 1.4)
        tone = 0.75 + 0.25 * _hash_noise(plank, seg, 3)
        grain = 0.94 + 0.06 * np.sin(x * 55 + _hash_noise(plank, seg) * 20)
        out[:] = np.array([0.58, 0.40, 0.24]) * (tone * grain)[:, None]
        gap = (np.mod(y, 0.18) < 0.006)
        out[gap] *= 0.6
    elif mat == "floor_tile":
        ti, tj = np.floor(x / 0.6), np.floor(y / 0.6)
        tone = 0.88 + 0.12 * _hash_noise(ti, tj, 5)
        out[:] = np.array([0.62, 0.63, 0.64]) * tone[:, None]
        grout = (np.mod(x, 0.6) < 0.01) | (np.mod(y, 0.6) < 0.01)
        out[grout] = [0.38, 0.38, 0.39]
    elif mat == "ceiling_tile":
        out[:] = [0.93, 0.93, 0.92]
        grid = (np.mod(x, 0.6) < 0.02) | (np.mod(y, 0.6) < 0.02)
        out[grid] = [0.72, 0.72, 0.72]
        speck = _hash_noise(np.floor(x * 120), np.floor(y * 120), 7) > 0.93
        out[speck & ~grid] *= 0.93
    elif mat == "light":
        out[:] = [1.0, 0.99, 0.95]
    elif mat == "radiator":
        out[:] = [0.96, 0.96, 0.95]
        fins = np.mod((x + y) * 20, 1.0) < 0.35
        out[fins] *= 0.78
    elif mat == "door_wood":
        out[:] = np.array([0.55, 0.36, 0.2]) * (0.92 + 0.08 * np.sin(z * 30))[:, None]
    elif mat == "door_frame":
        out[:] = [0.5, 0.5, 0.52]
    elif mat == "window_frame":
        out[:] = [0.25, 0.27, 0.3]
    elif mat == "desk_top":
        out[:] = [0.85, 0.82, 0.74]
    elif mat == "metal":
        out[:] = [0.3, 0.3, 0.32]
    elif mat == "cabinet":
        out[:] = [0.6, 0.64, 0.68]
        seam = np.abs(np.mod(x * (np.abs(n[:, 1]) > 0.5) + y * (np.abs(n[:, 0]) > 0.5), 0.45) - 0.225) < 0.004
        out[seam] *= 0.55
    elif mat == "concrete":
        out[:] = np.array([0.7, 0.69, 0.66]) * (0.9 + 0.1 * _hash_noise(np.floor(x * 30 + y * 30), np.floor(z * 30)))[:, None]
    elif mat == "ac":
        out[:] = [0.95, 0.95, 0.96]
        vent = (zl - SLAB > CLEAR_HEIGHT - 0.55) & (np.mod(z * 40, 1) < 0.4)
        out[vent] *= 0.8
    elif mat == "sign_exit":
        out[:] = [0.1, 0.62, 0.3]
    else:
        out[:] = 0.7
    return out


SKY_TOP = np.array([0.42, 0.62, 0.88])
SKY_HORIZON = np.array([0.86, 0.9, 0.95])
GROUND = np.array([0.42, 0.46, 0.38])


def _environment(d):
    up = np.clip(d[:, 2], -1, 1)
    sky = SKY_HORIZON + (SKY_TOP - SKY_HORIZON) * np.clip(up, 0, 1)[:, None] ** 0.6
    ground = GROUND * (0.85 + 0.15 * np.clip(-up, 0, 1))[:, None]
    return np.where((up >= 0)[:, None], sky, ground)


# ----------------------------------------------------------------------------- ray casting

def _box_window(box: Box, o, h: int, w: int, margin=2):
    """Conservative pixel window (rows, list of column slices) an axis-aligned box can cover."""
    lo, hi = np.asarray(box.lo), np.asarray(box.hi)
    inside_xy = lo[0] <= o[0] <= hi[0] and lo[1] <= o[1] <= hi[1]
    to_row = lambda lat: (0.5 - lat / np.pi) * h - 0.5
    if inside_xy:
        if hi[2] <= o[2]:
            dmax = max(np.hypot(*(c - o[:2])) for c in ((lo[0], lo[1]), (lo[0], hi[1]), (hi[0], lo[1]), (hi[0], hi[1])))
            r0, r1 = to_row(math.atan2(hi[2] - o[2], dmax)), h
        elif lo[2] >= o[2]:
            dmax = max(np.hypot(*(c - o[:2])) for c in ((lo[0], lo[1]), (lo[0], hi[1]), (hi[0], lo[1]), (hi[0], hi[1])))
            r0, r1 = 0, to_row(math.atan2(lo[2] - o[2], dmax))
        else:
            return None  # the camera is inside this box
        return slice(max(0, int(r0) - margin), min(h, int(math.ceil(r1)) + margin + 1)), [slice(0, w)]
    cx = np.array([lo[0], lo[0], hi[0], hi[0]]) - o[0]
    cy = np.array([lo[1], hi[1], lo[1], hi[1]]) - o[1]
    lon = np.arctan2(-cy, cx)
    rel = np.mod(lon - lon[0] + np.pi, 2 * np.pi) - np.pi
    lon_min, lon_max = lon[0] + rel.min(), lon[0] + rel.max()
    dx = max(lo[0] - o[0], 0, o[0] - hi[0]); dy = max(lo[1] - o[1], 0, o[1] - hi[1])
    dmin = math.hypot(dx, dy)
    dmax = float(np.hypot(cx, cy).max())
    lat_max = math.atan2(hi[2] - o[2], dmin if hi[2] > o[2] else dmax)
    lat_min = math.atan2(lo[2] - o[2], dmin if lo[2] < o[2] else dmax)
    rows = slice(max(0, int(to_row(lat_max)) - margin), min(h, int(math.ceil(to_row(lat_min))) + margin + 1))
    c0 = int(math.floor((lon_min / (2 * np.pi) + 0.5) * w - 0.5)) - margin
    c1 = int(math.ceil((lon_max / (2 * np.pi) + 0.5) * w - 0.5)) + margin + 1
    if c0 >= 0 and c1 <= w:
        cols = [slice(c0, c1)]
    elif c0 < 0 and c1 <= w:
        cols = [slice(0, c1), slice(w + c0, w)]
    elif c0 >= 0:
        cols = [slice(c0, w), slice(0, c1 - w)]
    else:
        cols = [slice(0, w)]
    return rows, cols


def _cast(scene: Scene, origin, dirs, levels=None):
    """Nearest box hit for every ray of an (h, w, 3) direction grid.

    Returns t, box index (-1 = escaped) and the axis of the face that was hit, each (h, w).
    Each box is only tested against the pixel window it can project into, which keeps a
    4096x2048 panorama to a few seconds instead of minutes.
    """
    o = np.asarray(origin, dtype=np.float64)
    h, w, _ = dirs.shape
    inv = 1.0 / np.where(np.abs(dirs) < 1e-12, 1e-12, dirs)
    best_t = np.full((h, w), np.inf)
    best_i = np.full((h, w), -1, dtype=np.int32)
    best_axis = np.zeros((h, w), dtype=np.int8)
    for i, b in enumerate(scene.boxes):
        if levels is not None and b.level not in levels:
            continue
        win = _box_window(b, o, h, w)
        if win is None:
            continue
        rows, cols = win
        for cs in cols:
            iv = inv[rows, cs]
            if iv.size == 0:
                continue
            lo = (np.asarray(b.lo) - o) * iv
            hi = (np.asarray(b.hi) - o) * iv
            tmin3 = np.minimum(lo, hi)
            tmin = tmin3.max(axis=2)
            tmax = np.maximum(lo, hi).min(axis=2)
            bt = best_t[rows, cs]
            hit = (tmin > 1e-4) & (tmax >= tmin) & (tmin < bt)
            if not hit.any():
                continue
            bt[hit] = tmin[hit]
            best_i[rows, cs][hit] = i
            best_axis[rows, cs][hit] = tmin3.argmax(axis=2)[hit]
    return best_t, best_i, best_axis


def _shade(scene: Scene, origin, dirs, t, bi, axis):
    dirs, t, bi, axis = dirs.reshape(-1, 3), t.reshape(-1), bi.reshape(-1), axis.reshape(-1)
    rgb = _environment(dirs)
    labels = np.zeros(dirs.shape[0], dtype=np.uint8)
    hit = bi >= 0
    if not hit.any():
        return rgb, labels, hit
    p = origin + dirs[hit] * t[hit, None]
    normal = np.zeros((p.shape[0], 3))
    ax = axis[hit]
    normal[np.arange(p.shape[0]), ax] = -np.sign(dirs[hit][np.arange(p.shape[0]), ax])
    albedo = np.empty((p.shape[0], 3))
    lab = np.empty(p.shape[0], dtype=np.uint8)
    hit_boxes = bi[hit]
    for i in np.unique(hit_boxes):
        sel = hit_boxes == i
        box = scene.boxes[i]
        albedo[sel] = _material_colour(box.material, p[sel], normal[sel])
        lab[sel] = CLASS_ID[box.cls]
    key = np.array([0.35, -0.25, 0.9]); key /= np.linalg.norm(key)
    lambert = 0.62 + 0.3 * np.abs(normal @ key) + 0.08 * (normal[:, 2] > 0.5)
    zl = np.mod(p[:, 2] + SLAB, STOREY_HEIGHT) - SLAB
    occl = 1.0 - 0.18 * np.exp(-np.clip(zl, 0, None) / 0.35) - 0.12 * np.exp(-np.clip(CLEAR_HEIGHT - zl, 0, None) / 0.3)
    dist = t[hit]
    falloff = 1.0 - 0.18 * np.clip((dist - 2.0) / 14.0, 0, 1)
    shade = (lambert * occl * falloff)[:, None]
    emissive = lab == CLASS_ID["ceiling_light"]
    col = albedo * shade
    col[emissive] = albedo[emissive]
    rgb[hit] = col
    labels[hit] = lab
    return rgb, labels, hit


def equirect_dirs(width: int, height: int):
    """World directions for an equirectangular image with an identity pose (centre looks +X)."""
    u = (np.arange(width) + 0.5) / width
    v = (np.arange(height) + 0.5) / height
    lon = (u - 0.5) * 2 * np.pi
    lat = (0.5 - v) * np.pi
    lon, lat = np.meshgrid(lon, lat)
    # NavVis-style: local y is negated, so longitude increases clockwise seen from above
    d = np.stack([np.cos(lat) * np.cos(lon), -np.cos(lat) * np.sin(lon), np.sin(lat)], axis=-1)
    return d


def render_panorama(scene: Scene, station: dict, width=2048, supersample=2):
    w, h = width * supersample, width * supersample // 2
    origin = np.array([station["x"], station["y"], station["z"]])
    dirs = equirect_dirs(w, h)
    t, bi, ax = _cast(scene, origin, dirs, levels={station["level"]})
    rgb, labels, hit = _shade(scene, origin, dirs, t, bi, ax)
    depth = np.where(hit, t.reshape(-1), 0.0).astype(np.float32)
    img = Image.fromarray((np.clip(rgb, 0, 1) ** (1 / 1.1) * 255).astype(np.uint8).reshape(h, w, 3))
    if supersample > 1:
        img = img.resize((width, width // 2), Image.LANCZOS)
    lab = Image.fromarray(labels.reshape(h, w)).resize((width, width // 2), Image.NEAREST)
    dep = depth.reshape(h, w)[::supersample, ::supersample]
    return img, lab, dep


def scan_station(scene: Scene, station: dict, width=1440, range_noise=0.003, max_range=30.0, rng=None):
    """Points a terrestrial scanner at this station would record (xyz, rgb, label)."""
    rng = rng or np.random.default_rng(station["id"])
    h = width // 2
    dirs = equirect_dirs(width, h)
    # jitter the angular grid a little so stations do not alias into visible patterns
    dirs = dirs + rng.normal(0, 0.3 / width, dirs.shape)
    dirs /= np.linalg.norm(dirs, axis=2, keepdims=True)
    origin = np.array([station["x"], station["y"], station["z"]])
    t, bi, ax = _cast(scene, origin, dirs, levels={station["level"]})
    rgb, lab, hit = _shade(scene, origin, dirs, t, bi, ax)
    t = t.reshape(-1)
    keep = hit & (t < max_range)
    tt = t[keep] + rng.normal(0, range_noise, keep.sum())
    xyz = origin + dirs.reshape(-1, 3)[keep] * tt[:, None]
    return xyz.astype(np.float64), (np.clip(rgb[keep], 0, 1) * 255).astype(np.uint8), lab[keep]


def voxel_downsample(xyz, rgb, lab, voxel=0.01):
    key = np.floor(xyz / voxel).astype(np.int64)
    _, first = np.unique(key, axis=0, return_index=True)
    first.sort()
    return xyz[first], rgb[first], lab[first]


def write_ply(path: Path, xyz, rgb, lab=None):
    """Binary little-endian PLY with float xyz, uchar rgb and an optional uchar label."""
    n = xyz.shape[0]
    fields = [("x", "<f4"), ("y", "<f4"), ("z", "<f4"), ("red", "u1"), ("green", "u1"), ("blue", "u1")]
    if lab is not None:
        fields.append(("label", "u1"))
    arr = np.empty(n, dtype=fields)
    arr["x"], arr["y"], arr["z"] = xyz[:, 0], xyz[:, 1], xyz[:, 2]
    arr["red"], arr["green"], arr["blue"] = rgb[:, 0], rgb[:, 1], rgb[:, 2]
    if lab is not None:
        arr["label"] = lab
    header = ["ply", "format binary_little_endian 1.0", f"element vertex {n}",
              "property float x", "property float y", "property float z",
              "property uchar red", "property uchar green", "property uchar blue"]
    if lab is not None:
        header.append("property uchar label")
    header.append("end_header")
    with open(path, "wb") as f:
        f.write(("\n".join(header) + "\n").encode("ascii"))
        f.write(arr.tobytes())


def floor_plan(scene: Scene, level: int, px_per_m=40, margin=1.0):
    """A clean architectural floor plan PNG plus its world-to-pixel transform."""
    W, D = 20.0, 12.0
    w = int((W + 2 * margin) * px_per_m)
    h = int((D + 2 * margin) * px_per_m)
    img = Image.new("RGB", (w, h), (250, 250, 248))
    dr = ImageDraw.Draw(img)
    to_px = lambda x, y: ((x + margin) * px_per_m, (D + margin - y) * px_per_m)
    for room in scene.rooms:
        if room["level"] != level:
            continue
        dr.polygon([to_px(*p) for p in room["poly"]], fill=(240, 242, 245))
    for b in scene.boxes:
        if b.level != level:
            continue
        x0, y0 = to_px(b.lo[0], b.hi[1]); x1, y1 = to_px(b.hi[0], b.lo[1])
        if b.cls == "wall" or b.cls == "column":
            dr.rectangle([x0, y0, x1, y1], fill=(40, 44, 52))
        elif b.cls == "window_frame":
            dr.rectangle([x0, y0, x1, y1], fill=(120, 160, 200))
        elif b.cls in ("desk", "cabinet") and b.material != "metal":
            dr.rectangle([x0, y0, x1, y1], outline=(170, 175, 185), width=2)
        elif b.cls == "door":
            dr.rectangle([x0, y0, x1, y1], fill=(170, 130, 90))
    transform = {"px_per_m": px_per_m, "origin_px": [margin * px_per_m, (D + margin) * px_per_m],
                 "note": "px = origin_px[0] + x*px_per_m ; py = origin_px[1] - y*px_per_m"}
    return img, transform


def poses_csv(path: Path, stations, names):
    with open(path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["ID", "filename", "timestamp", "pano_pos_x", "pano_pos_y", "pano_pos_z",
                    "pano_ori_w", "pano_ori_x", "pano_ori_y", "pano_ori_z"])
        for st, name in zip(stations, names):
            w.writerow([st["id"], name, f"{1700000000 + st['id'] * 37:.3f}", f"{st['x']:.4f}", f"{st['y']:.4f}",
                        f"{st['z']:.4f}", 1, 0, 0, 0])


if __name__ == "__main__":
    import argparse
    import time

    ap = argparse.ArgumentParser(description="Render the synthetic office survey.")
    ap.add_argument("out", type=Path)
    ap.add_argument("--width", type=int, default=2048)
    ap.add_argument("--supersample", type=int, default=2)
    ap.add_argument("--scan-width", type=int, default=1440)
    ap.add_argument("--voxel", type=float, default=0.015)
    ap.add_argument("--levels", type=int, nargs="*", default=[0, 1])
    ap.add_argument("--no-cloud", action="store_true")
    a = ap.parse_args()
    scene = build_office()
    out: Path = a.out
    (out / "panoramas").mkdir(parents=True, exist_ok=True)
    (out / "labels").mkdir(exist_ok=True)
    stations = [s for s in scene.stations if s["level"] in a.levels]
    names = []
    clouds = []
    for st in stations:
        t0 = time.time()
        img, lab, _ = render_panorama(scene, st, a.width, a.supersample)
        name = f"{st['id']:05d}-pano.jpg"
        img.save(out / "panoramas" / name, quality=88)
        lab.save(out / "labels" / f"{st['id']:05d}-label.png")
        names.append(name)
        if not a.no_cloud:
            clouds.append(scan_station(scene, st, a.scan_width))
        print(f"station {st['id']:2d} level {st['level']}  {time.time() - t0:5.1f}s", flush=True)
    poses_csv(out / "panoramas" / "pano-poses.csv", stations, names)
    for lvl in a.levels:
        img, tr = floor_plan(scene, lvl)
        img.save(out / f"floorplan-L{lvl}.png")
        (out / f"floorplan-L{lvl}.json").write_text(json.dumps(tr, indent=2))
    if clouds:
        xyz = np.concatenate([c[0] for c in clouds]); rgb = np.concatenate([c[1] for c in clouds])
        lab = np.concatenate([c[2] for c in clouds])
        xyz, rgb, lab = voxel_downsample(xyz, rgb, lab, a.voxel)
        write_ply(out / "scan.ply", xyz, rgb, lab)
        print(f"point cloud: {xyz.shape[0]:,} points")
    meta = {"classes": CLASSES, "stations": stations, "rooms": scene.rooms, "walls": scene.walls_2d,
            "storey_height": STOREY_HEIGHT, "clear_height": CLEAR_HEIGHT}
    (out / "scene.json").write_text(json.dumps(meta, indent=1))

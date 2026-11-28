#!/usr/bin/env python3
"""
extract-satellite-features.py

Extracts real inner campus pathways (GeoJSON LineStrings) and real tree
canopy positions (GeoJSON Points) from a top-down Mapbox satellite image
of the UNIUYO main campus core, masking out known buildings and OSM roads.

Usage:
  python3 scripts/extract-satellite-features.py /tmp/campus-sat-core.jpg

Outputs:
  - public/data/campus-extracted.geojson
  - /tmp/sat-extraction-preview.png (overlay QA image)
"""

import json
import math
import sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage

ROOT = Path(__file__).resolve().parent.parent
POLYGONS_PATH = ROOT / "public/data/campus-polygons.geojson"
CONTEXT_PATH = ROOT / "public/data/campus-context.geojson"
OUT_GEOJSON = ROOT / "public/data/campus-extracted.geojson"
PREVIEW_PATH = Path("/tmp/sat-extraction-preview.png")

# Requested bbox for Mapbox Static Images API (1280x1280@2x = 2560x2560)
REQ_MIN_LNG, REQ_MIN_LAT, REQ_MAX_LNG, REQ_MAX_LAT = 7.9715, 5.0370, 7.9830, 5.0475


def lng_to_mx(lng: float) -> float:
    return (lng + 180.0) / 360.0


def lat_to_my(lat: float) -> float:
    rad = math.radians(lat)
    return (1.0 - math.log(math.tan(rad) + 1.0 / math.cos(rad)) / math.pi) / 2.0


def mx_to_lng(mx: float) -> float:
    return mx * 360.0 - 180.0


def my_to_lat(my: float) -> float:
    n = math.pi * (1.0 - 2.0 * my)
    return math.degrees(math.atan(math.sinh(n)))


class MercatorMapper:
    """Maps between (lng, lat) and image (col, row) for a square Mapbox static bbox image."""

    def __init__(self, width: int, height: int):
        self.w = width
        self.h = height
        mx0, mx1 = lng_to_mx(REQ_MIN_LNG), lng_to_mx(REQ_MAX_LNG)
        my0, my1 = lat_to_my(REQ_MAX_LAT), lat_to_my(REQ_MIN_LAT)  # my0 is north (smaller)
        dx = mx1 - mx0
        dy = my1 - my0
        # Mapbox fits the bbox into the square image preserving Mercator aspect ratio
        span = max(dx, dy)
        cx = (mx0 + mx1) / 2.0
        cy = (my0 + my1) / 2.0
        self.mx_left = cx - span / 2.0
        self.my_top = cy - span / 2.0
        self.span = span

    def lnglat_to_px(self, lng: float, lat: float) -> tuple[float, float]:
        x = (lng_to_mx(lng) - self.mx_left) / self.span * self.w
        y = (lat_to_my(lat) - self.my_top) / self.span * self.h
        return (x, y)

    def px_to_lnglat(self, x: float, y: float) -> tuple[float, float]:
        mx = self.mx_left + (x / self.w) * self.span
        my = self.my_top + (y / self.h) * self.span
        return (round(mx_to_lng(mx), 6), round(my_to_lat(my), 6))


def zhang_suen_thin(binary: np.ndarray, max_iter: int = 40) -> np.ndarray:
    """Fast vectorized Zhang-Suen morphological thinning to 1-pixel skeleton."""
    img = binary.astype(np.uint8).copy()
    for _ in range(max_iter):
        changed = False
        for step in (0, 1):
            p2 = img[:-2, 1:-1]
            p3 = img[:-2, 2:]
            p4 = img[1:-1, 2:]
            p5 = img[2:, 2:]
            p6 = img[2:, 1:-1]
            p7 = img[2:, :-2]
            p8 = img[1:-1, :-2]
            p9 = img[:-2, :-2]
            c = img[1:-1, 1:-1]

            neighbors = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9
            transitions = (
                ((p2 == 0) & (p3 == 1)).astype(np.uint8)
                + ((p3 == 0) & (p4 == 1)).astype(np.uint8)
                + ((p4 == 0) & (p5 == 1)).astype(np.uint8)
                + ((p5 == 0) & (p6 == 1)).astype(np.uint8)
                + ((p6 == 0) & (p7 == 1)).astype(np.uint8)
                + ((p7 == 0) & (p8 == 1)).astype(np.uint8)
                + ((p8 == 0) & (p9 == 1)).astype(np.uint8)
                + ((p9 == 0) & (p2 == 1)).astype(np.uint8)
            )
            if step == 0:
                cond = (c == 1) & (neighbors >= 2) & (neighbors <= 6) & (transitions == 1) & (p2 * p4 * p6 == 0) & (p4 * p6 * p8 == 0)
            else:
                cond = (c == 1) & (neighbors >= 2) & (neighbors <= 6) & (transitions == 1) & (p2 * p4 * p8 == 0) & (p2 * p6 * p8 == 0)

            if np.any(cond):
                img[1:-1, 1:-1][cond] = 0
                changed = True
        if not changed:
            break
    return img.astype(bool)


def rdp(points: list[tuple[float, float]], eps: float) -> list[tuple[float, float]]:
    """Ramer-Douglas-Peucker polyline simplification."""
    if len(points) <= 2:
        return points
    x0, y0 = points[0]
    x1, y1 = points[-1]
    dx, dy = x1 - x0, y1 - y0
    denom = math.hypot(dx, dy)
    max_d = -1.0
    idx = 0
    for i in range(1, len(points) - 1):
        px, py = points[i]
        if denom < 1e-9:
            d = math.hypot(px - x0, py - y0)
        else:
            d = abs(dy * px - dx * py + x1 * y0 - y1 * x0) / denom
        if d > max_d:
            max_d = d
            idx = i
    if max_d > eps:
        left = rdp(points[: idx + 1], eps)
        right = rdp(points[idx:], eps)
        return left[:-1] + right
    return [points[0], points[-1]]


def trace_skeleton(skel: np.ndarray, min_len_px: int = 18) -> list[list[tuple[float, float]]]:
    """Trace 8-connected skeleton pixels into polylines split at junctions."""
    ys, xs = np.where(skel)
    pts = set(zip(xs.tolist(), ys.tolist()))
    if not pts:
        return []

    nbrs_map: dict[tuple[int, int], list[tuple[int, int]]] = {}
    for x, y in pts:
        ns = []
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                if dx == 0 and dy == 0:
                    continue
                nb = (x + dx, y + dy)
                if nb in pts:
                    ns.append(nb)
        nbrs_map[(x, y)] = ns

    # Key nodes: endpoints (deg == 1) and junctions (deg >= 3)
    key_nodes = {p for p, ns in nbrs_map.items() if len(ns) != 2}
    visited_edges: set[tuple[tuple[int, int], tuple[int, int]]] = set()
    lines: list[list[tuple[float, float]]] = []

    def walk(start: tuple[int, int], nxt: tuple[int, int]):
        edge = (start, nxt) if start < nxt else (nxt, start)
        if edge in visited_edges:
            return
        visited_edges.add(edge)
        path = [start, nxt]
        prev, cur = start, nxt
        while cur not in key_nodes:
            candidates = [n for n in nbrs_map[cur] if n != prev]
            if not candidates:
                break
            n = candidates[0]
            e = (cur, n) if cur < n else (n, cur)
            if e in visited_edges:
                break
            visited_edges.add(e)
            path.append(n)
            prev, cur = cur, n
        if len(path) >= min_len_px:
            lines.append([(float(x), float(y)) for x, y in path])

    for node in key_nodes:
        for nb in nbrs_map[node]:
            walk(node, nb)

    # Also catch closed loops with no junctions
    for p, ns in nbrs_map.items():
        if len(ns) == 2:
            for nb in ns:
                edge = (p, nb) if p < nb else (nb, p)
                if edge not in visited_edges:
                    walk(p, nb)

    return lines


def main():
    sat_path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/tmp/campus-sat-core.jpg")
    if not sat_path.exists():
        print(f"Satellite image not found: {sat_path}", file=sys.stderr)
        sys.exit(1)

    # Work at half-res (1280x1280, ~0.95 m/px) for fast, clean morphological ops
    img_full = Image.open(sat_path).convert("RGB")
    W, H = 1280, 1280
    img = img_full.resize((W, H), Image.Resampling.BILINEAR)
    arr = np.asarray(img, dtype=np.float32) / 255.0
    R, G, B = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]

    mapper = MercatorMapper(W, H)

    # 1. Rasterize building footprints + OSM roads as exclusion masks
    bldg_mask_img = Image.new("L", (W, H), 0)
    bldg_draw = ImageDraw.Draw(bldg_mask_img)
    polys_data = json.loads(POLYGONS_PATH.read_text())
    for f in polys_data.get("features", []):
        if f.get("geometry", {}).get("type") != "Polygon":
            continue
        if f.get("properties", {}).get("source") == "hand-box":
            continue
        ring = f["geometry"]["coordinates"][0]
        pts = [mapper.lnglat_to_px(lng, lat) for lng, lat in ring]
        if len(pts) >= 3:
            bldg_draw.polygon(pts, fill=255)
    bldg_mask = np.asarray(bldg_mask_img) > 0
    bldg_excl = ndimage.binary_dilation(bldg_mask, iterations=5)

    road_mask_img = Image.new("L", (W, H), 0)
    road_draw = ImageDraw.Draw(road_mask_img)
    if CONTEXT_PATH.exists():
        ctx_data = json.loads(CONTEXT_PATH.read_text())
        for f in ctx_data.get("features", []):
            if f.get("properties", {}).get("kind") != "road":
                continue
            coords = f.get("geometry", {}).get("coordinates", [])
            pts = [mapper.lnglat_to_px(lng, lat) for lng, lat in coords]
            if len(pts) >= 2:
                road_draw.line(pts, fill=255, width=18)
    road_excl = np.asarray(road_mask_img) > 0

    # Keep a small border margin out of extraction
    border_mask = np.zeros((H, W), dtype=bool)
    border_mask[:16, :] = True
    border_mask[-16:, :] = True
    border_mask[:, :16] = True
    border_mask[:, -16:] = True

    # 2. Extract INNER PATHWAYS using multi-scale Hessian ridge detection
    # Responds strongly to thin bright sandy/paved footpaths, ignores flat fields/blobs.
    lum = 0.299 * R + 0.587 * G + 0.114 * B
    ridge = np.zeros_like(lum)
    for sigma in (1.8, 3.0):
        lxx = ndimage.gaussian_filter(lum, sigma=sigma, order=(0, 2))
        lyy = ndimage.gaussian_filter(lum, sigma=sigma, order=(2, 0))
        lxy = ndimage.gaussian_filter(lum, sigma=sigma, order=(1, 1))
        tr = lxx + lyy
        disc = np.sqrt((lxx - lyy) ** 2 + 4.0 * (lxy ** 2))
        lam1 = 0.5 * (tr + disc)
        lam2 = 0.5 * (tr - disc)
        # Bright ridge on darker background => lam2 << 0 and |lam1| small
        r_scale = np.maximum(-lam2 - 0.65 * np.abs(lam1), 0.0) * (sigma ** 1.6)
        ridge = np.maximum(ridge, r_scale)

    # Warm sandy/concrete ground (not lush dark forest or deep shadow)
    warm_soil = (R >= G - 0.02) & (G >= B - 0.015) & (lum > 0.27) & (lum < 0.85)
    path_raw = warm_soil & (ridge > 0.0038) & (~bldg_excl) & (~road_excl) & (~border_mask)

    # Connect tiny gaps along walkways and strip speckles
    path_clean = ndimage.binary_closing(path_raw, iterations=3)
    path_clean = ndimage.binary_opening(path_clean, iterations=1)

    # Drop tiny disconnected fragments (< 60 px)
    labeled, n_comp = ndimage.label(path_clean)
    if n_comp > 0:
        sizes = ndimage.sum(path_clean, labeled, range(1, n_comp + 1))
        keep_ids = np.where(np.asarray(sizes) >= 60)[0] + 1
        path_linear = np.isin(labeled, keep_ids)
    else:
        path_linear = path_clean

    skel = zhang_suen_thin(path_linear)
    raw_lines = trace_skeleton(skel, min_len_px=22)

    path_features = []
    for line in raw_lines:
        simp = rdp(line, eps=2.2)
        if len(simp) < 2:
            continue
        coords = [list(mapper.px_to_lnglat(x, y)) for x, y in simp]
        path_features.append(
            {
                "type": "Feature",
                "geometry": {"type": "LineString", "coordinates": coords},
                "properties": {"kind": "extracted_path", "tier": "path"},
            }
        )

    # 3. Extract REAL TREE CANOPIES (dense dark/rich green foliage clusters)
    # In Uyo satellite imagery, dense tropical trees are darker & greener than grass/dirt
    green_idx = (G - 0.65 * R - 0.35 * B)
    canopy_score = np.where(
        (G > R * 0.88) & (G > B * 1.05) & (lum < 0.42) & (lum > 0.08),
        green_idx + (0.42 - lum) * 0.65,
        0.0,
    )
    canopy_smooth = ndimage.gaussian_filter(canopy_score, sigma=3.2)
    # Exclude buildings, OSM roads, and extracted paths
    path_excl = ndimage.binary_dilation(path_linear, iterations=4)
    tree_valid = (~bldg_excl) & (~road_excl) & (~path_excl) & (~border_mask)
    canopy_masked = np.where(tree_valid, canopy_smooth, 0.0)

    # Local maxima with ~15m minimum spacing (16px at ~0.95 m/px)
    local_max = canopy_masked == ndimage.maximum_filter(canopy_masked, size=17)
    thresh = np.percentile(canopy_masked[canopy_masked > 0], 55) if np.any(canopy_masked > 0) else 0.1
    peaks = local_max & (canopy_masked > max(thresh, 0.09))
    py_arr, px_arr = np.where(peaks)

    # Rank peaks by strength and keep up to 420 strongest real trees
    scores = canopy_masked[py_arr, px_arr]
    order = np.argsort(scores)[::-1][:420]
    tree_features = []
    tree_px_pts = []
    for idx in order:
        x, y = float(px_arr[idx]), float(py_arr[idx])
        s = float(scores[idx])
        lng, lat = mapper.px_to_lnglat(x, y)
        scale = round(0.8 + min(s * 2.2, 0.7), 2)
        tree_px_pts.append((x, y))
        tree_features.append(
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [lng, lat]},
                "properties": {"kind": "tree", "scale": scale},
            }
        )

    out_fc = {
        "type": "FeatureCollection",
        "features": path_features + tree_features,
    }
    OUT_GEOJSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_GEOJSON.write_text(json.dumps(out_fc, separators=(",", ":")))

    # 4. Save QA preview overlay image (red=buildings, yellow=OSM roads, cyan=extracted paths, lime=trees)
    preview = img.copy()
    draw = ImageDraw.Draw(preview)
    for f in polys_data.get("features", []):
        if f.get("geometry", {}).get("type") != "Polygon":
            continue
        if f.get("properties", {}).get("source") == "hand-box":
            continue
        pts = [mapper.lnglat_to_px(lng, lat) for lng, lat in f["geometry"]["coordinates"][0]]
        if len(pts) >= 3:
            draw.polygon(pts, outline=(255, 70, 70))
    if CONTEXT_PATH.exists():
        for f in ctx_data.get("features", []):
            if f.get("properties", {}).get("kind") != "road":
                continue
            pts = [mapper.lnglat_to_px(lng, lat) for lng, lat in f["geometry"]["coordinates"]]
            if len(pts) >= 2:
                draw.line(pts, fill=(255, 220, 60), width=3)
    for line in raw_lines:
        simp = rdp(line, eps=2.2)
        if len(simp) >= 2:
            draw.line(simp, fill=(0, 240, 255), width=3)
    for x, y in tree_px_pts:
        draw.ellipse((x - 3, y - 3, x + 3, y + 3), fill=(50, 255, 90))
    preview.save(PREVIEW_PATH)

    print(
        f"Wrote {OUT_GEOJSON}: {len(path_features)} extracted pathways, {len(tree_features)} real trees."
    )
    print(f"QA preview saved to {PREVIEW_PATH}")


if __name__ == "__main__":
    main()

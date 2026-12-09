#!/usr/bin/env python3
"""
Generic Visual Novel UI Image Localization CLI (Set-of-Mark Scan + Deterministic 4x Render).

Engine-agnostic pipeline for localizing bitmap UI assets (Title, Config, Save/Load, System, etc.):
  1. `scan`   : Discover candidate UI images, detect multi-state button sprite sheets (2..4 states),
                recover clean shared panel backgrounds, extract bboxes/styles, and emit SoM sheets.
  2. `render` : Read id -> {action, zh, ...} plan JSON, erase only `translate` regions, render 4x
                supersampled CJK text locked across all states, and output side-by-side previews.
  3. `stage`  : Copy localized PNG outputs to an isolated staging directory + manifest.json.
"""

import argparse
import hashlib
import json
import math
import os
import shutil
import sys
import time
from collections import defaultdict
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

DEFAULT_INCLUDE_KEYWORDS = (
    "title", "conf", "config", "option", "setting", "menu", "sys", "system", "ui",
    "save", "load", "dialog", "dlg", "msg", "mw", "blog", "backlog", "extra", "gallery",
    "button", "btn", "bt_", "tab", "caution", "notice", "warn", "guide", "manual",
)
EXCLUDE_DIR_KEYWORDS = (
    "cg", "ev", "event", "stand", "chara", "char", "face", "fg", "bgm", "se",
    "voice", "movie", "video", "thumb", "thumbnail", "effect", "eff", "line", "mask",
)
SUPPORTED_IMAGE_EXTS = (".png", ".bmp", ".webp")
PANEL_ASSET_KINDS = ("fullscreen_panel", "single_panel")

CJK_FONT_CANDIDATES = {
    "sans": [
        r"C:\Windows\Fonts\NotoSansSC-VF.ttf", r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\msyh.ttc", r"C:\Windows\Fonts\Dengb.ttf", r"C:\Windows\Fonts\simhei.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
        "/usr/share/fonts/truetype/noto/NotoSansSC-Bold.ttf",
        "/System/Library/Fonts/PingFang.ttc",
    ],
    "serif": [
        r"C:\Windows\Fonts\NotoSerifSC-VF.ttf", r"C:\Windows\Fonts\STZHONGS.TTF",
        r"C:\Windows\Fonts\simsun.ttc", "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc",
        "/System/Library/Fonts/Songti.ttc",
    ],
    "round": [
        r"C:\Windows\Fonts\NotoSansSC-VF.ttf", r"C:\Windows\Fonts\msyhbd.ttc", r"C:\Windows\Fonts\SIMYOU.TTF",
    ],
}


def _rgb_lum(rgb: Any) -> Any:
    f = np.asarray(rgb, dtype=np.float32)
    return 0.299 * f[..., 0] + 0.587 * f[..., 1] + 0.114 * f[..., 2]


def _style_dict(
    ink_rgb: List[int],
    stroke_rgb: Optional[List[int]] = None,
    stroke_w: float = 0.0,
    glow_rgb: Optional[List[int]] = None,
    glow_radius: float = 0.0,
) -> Dict[str, Any]:
    return {
        "ink_rgb": ink_rgb, "stroke_rgb": stroke_rgb, "stroke_w": stroke_w,
        "glow_rgb": glow_rgb, "glow_radius": glow_radius,
    }


def _perimeter(arr: np.ndarray) -> np.ndarray:
    return np.concatenate([arr[0, :], arr[-1, :], arr[:, 0], arr[:, -1]], axis=0)


def _mask_bbox(mask: np.ndarray) -> Optional[Tuple[int, int, int, int]]:
    ys = np.where(mask.any(axis=1))[0]
    if len(ys) == 0:
        return None
    xs = np.where(mask.any(axis=0))[0]
    if len(xs) == 0:
        return None
    return int(xs[0]), int(ys[0]), int(xs[-1]) + 1, int(ys[-1]) + 1


def _dominant_rgb_inliers(
    rgb_px: np.ndarray, bin_step: int = 8, bin_offset: int = 0, tol: int = 18
) -> Tuple[np.ndarray, np.ndarray]:
    q = (rgb_px // bin_step) * bin_step + bin_offset
    uniq, counts = np.unique(q, axis=0, return_counts=True)
    mode_rgb = uniq[int(np.argmax(counts))].astype(np.int16)
    return mode_rgb, np.abs(rgb_px.astype(np.int16) - mode_rgb).max(axis=1) <= tol


def _write_json(path: str, payload: Any) -> None:
    with open(path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)


def _read_json(path: str) -> Any:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def resolve_cjk_font_path(style: str = "sans", explicit_path: Optional[str] = None) -> str:
    if explicit_path and os.path.isfile(explicit_path):
        return explicit_path
    bucket = CJK_FONT_CANDIDATES.get(style.lower(), CJK_FONT_CANDIDATES["sans"])
    for p in bucket + [p for b in CJK_FONT_CANDIDATES.values() for p in b]:
        if os.path.isfile(p):
            return p
    raise FileNotFoundError("No usable CJK TrueType/OpenType font found on host system.")


def load_font(path: str, size: int, weight: Optional[int] = None) -> ImageFont.FreeTypeFont:
    font = ImageFont.truetype(path, max(8, int(size)))
    if weight is not None and hasattr(font, "set_variation_by_axes"):
        try:
            axes = font.get_variation_axes()
            if axes:
                axis_vals = []
                for ax in axes:
                    tag = ax.get("name", b"")
                    if isinstance(tag, bytes):
                        tag = tag.decode("ascii", "ignore")
                    if str(tag).lower() in ("weight", "wght"):
                        axis_vals.append(max(ax.get("minimum", 100), min(ax.get("maximum", 900), weight)))
                    else:
                        axis_vals.append(ax.get("default", 0))
                font.set_variation_by_axes(axis_vals)
        except Exception:
            pass
    return font


def try_open_rgba(path: str) -> Optional[Image.Image]:
    try:
        with Image.open(path) as im:
            return im.convert("RGBA")
    except Exception:
        return None


def make_checker(w: int, h: int, tile: int = 10) -> Image.Image:
    yy, xx = np.indices((h, w))
    c = (xx // tile + yy // tile) % 2 == 0
    bg = np.zeros((h, w, 4), dtype=np.uint8)
    bg[c] = [56, 60, 70, 255]
    bg[~c] = [44, 48, 56, 255]
    return Image.fromarray(bg, "RGBA")


def _paste_on_checker(canvas: Image.Image, im: Image.Image, nw: int, nh: int, pos: Tuple[int, int], tile: int = 8) -> None:
    chk = make_checker(nw, nh, tile)
    chk.alpha_composite(im.resize((nw, nh), Image.Resampling.LANCZOS))
    canvas.alpha_composite(chk, pos)


def find_1d_runs(mask_1d: np.ndarray, min_gap: int = 1, min_len: int = 1) -> List[Tuple[int, int]]:
    idx = np.where(mask_1d)[0]
    if len(idx) == 0:
        return []
    runs: List[Tuple[int, int]] = []
    start = prev = int(idx[0])
    for v in idx[1:]:
        iv = int(v)
        if iv - prev > min_gap:
            if prev + 1 - start >= min_len:
                runs.append((start, prev + 1))
            start = iv
        prev = iv
    if prev + 1 - start >= min_len:
        runs.append((start, prev + 1))
    return runs


def detect_multistate(arr: np.ndarray) -> Optional[Dict[str, Any]]:
    """Detect vertical or horizontal N-state sprite sheets (N in 2..4)."""
    h, w = arr.shape[:2]
    if min(w, h) < 10 or max(w, h) > 1600:
        return None
    rgba = arr.astype(np.float32) / 255.0
    alpha = rgba[:, :, 3]
    gray = _rgb_lum(rgba[:, :, :3])
    feat = alpha * 0.65 + gray * alpha * 0.35

    def edge_map(im_f: np.ndarray) -> np.ndarray:
        return np.abs(np.diff(im_f, axis=1, prepend=im_f[:, :1])) + np.abs(np.diff(im_f, axis=0, prepend=im_f[:1, :]))

    def norm_corr(a: np.ndarray, b: np.ndarray) -> float:
        ac, bc = a - a.mean(), b - b.mean()
        return float(np.sum(ac * bc) / ((float(np.linalg.norm(ac)) + 1e-6) * (float(np.linalg.norm(bc)) + 1e-6)))

    def crop_interior(g: np.ndarray, py: int, px: int) -> np.ndarray:
        return g[py:-py, px:-px] if (g.shape[0] > 2 * py and g.shape[1] > 2 * px) else g

    best = None
    for axis, dim in (("vertical", h), ("horizontal", w)):
        other_dim = w if axis == "vertical" else h
        max_ratio = 1.4 if axis == "vertical" else 4.5
        for n in (3, 4, 2):
            if dim % n != 0:
                continue
            step = dim // n
            if step < 10 or step > other_dim * max_ratio:
                continue
            slices = [(slice(i * step, (i + 1) * step), slice(None)) if axis == "vertical" else (slice(None), slice(i * step, (i + 1) * step)) for i in range(n)]
            frames_feat = [feat[sy, sx] for sy, sx in slices]
            frames_rgba = [rgba[sy, sx, :] for sy, sx in slices]
            frames_gray = [gray[sy, sx] for sy, sx in slices]

            corrs = [norm_corr(frames_feat[0], f) for f in frames_feat[1:]]
            rgba_diffs = [float(np.mean(np.abs(frames_rgba[0] - fr))) for fr in frames_rgba[1:]]
            e0_feat = edge_map(frames_feat[0])
            edge_corrs = [norm_corr(e0_feat, edge_map(f)) for f in frames_feat[1:]]

            pad_y = max(1, min(4, frames_gray[0].shape[0] // 8))
            pad_x = max(1, min(4, frames_gray[0].shape[1] // 8))
            e0_rgb = edge_map(crop_interior(frames_gray[0], pad_y, pad_x))
            rgb_edge_corrs = [norm_corr(e0_rgb, edge_map(crop_interior(g, pad_y, pad_x))) for g in frames_gray[1:]]

            min_corr, min_edge_corr, min_rgb_edge_corr, max_rgba_diff = min(corrs), min(edge_corrs), min(rgb_edge_corrs), max(rgba_diffs)
            matched = (
                (min_corr >= 0.72 and max_rgba_diff >= 0.003)
                or (min_corr >= 0.92 and min_edge_corr >= 0.90)
                or (n >= 3 and corrs[0] >= 0.90 and max(min_edge_corr, min_rgb_edge_corr) >= 0.42 and max_rgba_diff >= 0.004)
            )
            if matched:
                score = max(min_corr, min_edge_corr * 0.95, min_rgb_edge_corr * 0.95) + (0.04 if n == 3 else 0.02 if n == 4 else 0.0)
                if best is None or score > best["score"]:
                    best = {
                        "axis": axis, "states": n,
                        "frame_w": w if axis == "vertical" else step,
                        "frame_h": step if axis == "vertical" else h,
                        "min_corr": round(min_corr, 3), "min_edge_corr": round(min_edge_corr, 3),
                        "min_rgb_edge_corr": round(min_rgb_edge_corr, 3),
                        "max_diff": round(max_rgba_diff, 4), "score": round(score, 4),
                    }
    return best


def slice_frame(arr: np.ndarray, ms: Optional[Dict[str, Any]], idx: int) -> np.ndarray:
    if not ms:
        return arr
    if ms["axis"] == "vertical":
        fh = ms["frame_h"]
        return arr[idx * fh:(idx + 1) * fh, :]
    fw = ms["frame_w"]
    return arr[:, idx * fw:(idx + 1) * fw]


def sample_transparent_text_style(roi: np.ndarray) -> Dict[str, Any]:
    """Sample ink color, optional lighter/darker outline & glow from a transparent RGBA text ROI."""
    a = roi[:, :, 3]
    strong = a > 190
    if not strong.any():
        strong = a > 60
    if not strong.any():
        return _style_dict([80, 60, 100])

    cols = roi[strong][:, :3].astype(np.float32)
    lum = _rgb_lum(cols)
    spread = float(np.percentile(lum, 90) - np.percentile(lum, 15))
    halo_mask = (a >= 15) & (a <= 140)
    halo_ratio = float(halo_mask.sum()) / max(1.0, float(strong.sum()))

    if spread >= 42.0:
        dark_rgb = np.median(cols[lum <= np.percentile(lum, 25)], axis=0).astype(int).tolist()
        light_rgb = np.median(cols[lum >= np.percentile(lum, 80)], axis=0).astype(int).tolist()
        opaque = a > 160
        padded = np.pad(opaque, 1, mode="constant", constant_values=False)
        eroded = padded[:-2, 1:-1] & padded[2:, 1:-1] & padded[1:-1, :-2] & padded[1:-1, 2:] & opaque
        edge = opaque & (~eroded)
        if eroded.sum() >= 10 and edge.sum() >= 10:
            edge_lum = float(np.mean(_rgb_lum(roi[edge, :3])))
            core_lum = float(np.mean(_rgb_lum(roi[eroded, :3])))
            if edge_lum > core_lum + 12:
                if halo_ratio > 0.30:
                    return _style_dict(dark_rgb, glow_rgb=light_rgb, glow_radius=1.6)
                return _style_dict(dark_rgb, stroke_rgb=light_rgb, stroke_w=0.65)
            if core_lum > edge_lum + 12:
                return _style_dict(light_rgb, stroke_rgb=dark_rgb, stroke_w=1.5)

    med = np.median(cols, axis=0).astype(int).tolist()
    soft_glow_rgb, soft_glow_radius = None, 0.0
    if halo_ratio > 0.35 and halo_mask.any():
        halo_rgb = np.median(roi[halo_mask][:, :3].astype(np.float32), axis=0).astype(int).tolist()
        if abs(float(_rgb_lum(halo_rgb)) - float(_rgb_lum(med))) >= 35.0:
            soft_glow_rgb, soft_glow_radius = halo_rgb, 1.4
    return _style_dict(med, glow_rgb=soft_glow_rgb, glow_radius=soft_glow_radius)


def sample_solid_bg_text_style(roi: np.ndarray, bg_rgb: np.ndarray) -> Dict[str, Any]:
    """Sample text ink & optional outline inside a region over a known solid background color."""
    rgb = roi[:, :, :3].astype(np.float32)
    diff = np.abs(rgb - bg_rgb.astype(np.float32)).max(axis=2)
    fg = diff > 24
    if not fg.any():
        fg = diff > 14
    if not fg.any():
        return _style_dict([76, 54, 100])

    cols = rgb[fg]
    lum_map = _rgb_lum(rgb)
    lum = lum_map[fg]
    bg_lum = float(_rgb_lum(bg_rgb))
    if float(np.percentile(lum, 92) - np.percentile(lum, 10)) >= 85.0:
        bright_fg = fg & (lum_map >= max(225.0, min(246.0, bg_lum + 10.0)))
        dark_fg = fg & (lum_map <= 145.0)
        fg_count = max(1, int(fg.sum()))
        if (bright_fg.sum() / fg_count) >= 0.12 and (dark_fg.sum() / fg_count) >= 0.15:
            return _style_dict(
                np.percentile(rgb[bright_fg], 75, axis=0).astype(int).tolist(),
                stroke_rgb=np.percentile(rgb[dark_fg], 35, axis=0).astype(int).tolist(),
                stroke_w=1.5,
            )
    ink = np.percentile(cols, 18 if bg_lum > 128 else 82, axis=0).astype(int).tolist()
    return _style_dict(ink)


def analyze_multistate_button(rel: str, arr: np.ndarray, ms: Dict[str, Any]) -> Dict[str, Any]:
    """Extract per-region bboxes & per-state styles for a multi-state button/tab sprite sheet."""
    states, fw, fh = ms["states"], ms["frame_w"], ms["frame_h"]
    frames = [slice_frame(arr, ms, s) for s in range(states)]
    f0 = frames[0]
    a0 = f0[:, :, 3]
    transparent_ratio_f0 = float(np.mean(a0 < 15))
    is_transparent_sprite = (transparent_ratio_f0 >= 0.25) or (
        transparent_ratio_f0 >= 0.08 and float(np.mean(_perimeter(a0) < 20)) >= 0.12
    )
    regions: List[Dict[str, Any]] = []

    if is_transparent_sprite:
        plate_flags = [
            float(np.mean(fr[:, :, 3] > 40)) > 0.55 and float(np.mean(_perimeter(fr[:, :, 3]) > 40)) > 0.50
            for fr in frames
        ]
        has_any_plate = any(plate_flags)
        transparent_frames = [fr for fr, has_p in zip(frames, plate_flags) if not has_p]
        union_a = np.max(np.stack([fr[:, :, 3] for fr in transparent_frames], axis=0), axis=0) if transparent_frames else a0

        xruns = find_1d_runs((a0 > 20).any(axis=0), min_gap=3, min_len=2)
        tx0 = 0
        if len(xruns) >= 2 and (xruns[0][1] - xruns[0][0]) <= fh * 1.15 and (xruns[1][0] - xruns[0][1]) >= 5 and xruns[1][0] < fw * 0.55:
            tx0 = xruns[1][0]

        yruns = find_1d_runs((a0[:, tx0:] > 20).any(axis=1), min_gap=1, min_len=4) or [(0, fh)]
        for idx, (y0, y1) in enumerate(yruns):
            xs = np.where((a0[y0:y1, tx0:] > 20).any(axis=0))[0]
            if len(xs) == 0:
                continue
            rx0, rx1 = tx0 + int(xs[0]), tx0 + int(xs[-1]) + 1
            core_ys = np.where((a0[y0:y1, rx0:rx1] > 120).any(axis=1))[0]
            core_h = (int(core_ys[-1]) - int(core_ys[0]) + 1) if len(core_ys) > 0 else (y1 - y0)

            if len(yruns) == 1 and not has_any_plate:
                pad_x_l, pad_y_t, pad_x_r, pad_y_b = tx0, 0, fw, fh
            else:
                band_y0, band_y1 = max(0, y0 - 4), min(fh, y1 + 4)
                ub = _mask_bbox(union_a[band_y0:band_y1, tx0:] > 4)
                ux0, uy0, ux1, uy1 = (tx0 + ub[0], band_y0 + ub[1], tx0 + ub[2], band_y0 + ub[3]) if ub else (rx0, y0, rx1, y1)
                pad_x_l = max(tx0, min(rx0, ux0) - 3)
                pad_x_r = min(fw, max(rx1 + 3, ux1 + 3, fw - (10 if has_any_plate else 0)))
                pad_y_t, pad_y_b = max(0, min(y0, uy0) - 3), min(fh, max(y1, uy1) + 3)

            state_styles = []
            for s, fs in enumerate(frames):
                if plate_flags[s]:
                    margin_roi = fs[pad_y_t:pad_y_b, max(0, fw - 22):max(1, fw - 4)]
                    if margin_roi.size > 0:
                        flat_m = margin_roi.reshape(-1, 4)
                        nz = flat_m[flat_m[:, 3] > 40]
                        bg_rgba = np.median(nz if len(nz) > 0 else flat_m, axis=0).astype(int).tolist()
                    else:
                        bg_rgba = [180, 180, 185, 200]
                    st = sample_solid_bg_text_style(fs[pad_y_t:pad_y_b, rx0:rx1], np.array(bg_rgba[:3]))
                    st.update({"erase_mode": "row_interp", "bg_rgba": bg_rgba})
                else:
                    st = sample_transparent_text_style(fs[pad_y_t:pad_y_b, rx0:rx1])
                    st["erase_mode"] = "transparent"
                state_styles.append(st)

            regions.append({
                "id": f"{rel}#{idx + 1}", "local_id": idx + 1,
                "bbox": [rx0, y0, rx1, y1], "erase_box": [pad_x_l, pad_y_t, pad_x_r, pad_y_b],
                "max_w": max(16, pad_x_r - pad_x_l), "target_h": max(9, core_h),
                "align": "left", "state_styles": state_styles,
            })
        layout_kind = "multistate_transparent"
    else:
        margin_x, margin_y = max(8, int(round(fw * 0.10))), max(6, int(round(fh * 0.18)))
        inner_x0, inner_x1 = margin_x, max(margin_x + 8, fw - margin_x)
        inner_y0, inner_y1 = margin_y, max(margin_y + 8, fh - margin_y)

        def _sample_clean_plate_rgba(fs: np.ndarray) -> List[int]:
            strips = (
                fs[max(2, margin_y - 3):min(fh, margin_y + 2), inner_x0:inner_x1, :4],
                fs[max(0, inner_y1 - 2):min(fh - 2, inner_y1 + 3), inner_x0:inner_x1, :4],
                fs[inner_y0:inner_y1, max(2, margin_x - 3):min(fw, margin_x + 2), :4],
                fs[inner_y0:inner_y1, max(0, inner_x1 - 2):min(fw - 2, inner_x1 + 3), :4],
            )
            parts = [p.reshape(-1, 4) for p in strips if p.size > 0]
            if not parts:
                return [230, 230, 230, 255]
            samples = np.concatenate(parts, axis=0)
            opaque_s = samples[samples[:, 3] > 200]
            pool = opaque_s if len(opaque_s) > 0 else samples
            _, inlier_m = _dominant_rgb_inliers(pool[:, :3], bin_step=8, bin_offset=0, tol=18)
            chosen = pool[inlier_m] if int(inlier_m.sum()) >= max(8, len(pool) // 5) else pool
            return np.median(chosen, axis=0).astype(int).tolist()

        state_styles = []
        for fs in frames:
            bg_rgba = _sample_clean_plate_rgba(fs)
            st = sample_solid_bg_text_style(fs[inner_y0:inner_y1, inner_x0:inner_x1], np.array(bg_rgba[:3]))
            st.update({"erase_mode": "row_interp", "bg_rgba": bg_rgba})
            state_styles.append(st)

        bg0 = np.array(state_styles[0]["bg_rgba"], dtype=np.float32)
        bb0 = _mask_bbox(np.abs(f0[inner_y0:inner_y1, inner_x0:inner_x1, :4].astype(np.float32) - bg0).max(axis=2) > 18)
        rx0, ry0, rx1, ry1 = (inner_x0 + bb0[0], inner_y0 + bb0[1], inner_x0 + bb0[2], inner_y0 + bb0[3]) if bb0 else (inner_x0, inner_y0, inner_x1, inner_y1)
        regions.append({
            "id": f"{rel}#1", "local_id": 1, "bbox": [rx0, ry0, rx1, ry1],
            "erase_box": [max(inner_x0, rx0 - 5), max(inner_y0, ry0 - 4), min(inner_x1, rx1 + 5), min(inner_y1, ry1 + 4)],
            "render_x": int(inner_x0), "max_w": max(16, inner_x1 - inner_x0),
            "target_h": max(10, ry1 - ry0), "align": "center", "state_styles": state_styles,
        })
        layout_kind = "multistate_panel"

    return {
        "rel": rel, "w": int(arr.shape[1]), "h": int(arr.shape[0]),
        "kind": layout_kind, "multistate": ms, "regions": regions,
    }


def _dilate_2d_bool(mask: np.ndarray, rx: int, ry: int) -> np.ndarray:
    """Fast separable boolean dilation using NumPy cumulative sums (O(H*W), zero scipy dependency)."""
    h, w = mask.shape
    m = mask.astype(np.int32)
    if rx > 0:
        cs = np.pad(np.cumsum(np.pad(m, ((0, 0), (rx, rx))), axis=1), ((0, 0), (1, 0)))
        m = ((cs[:, 2 * rx + 1:] - cs[:, :w]) > 0).astype(np.int32)
    if ry > 0:
        cs = np.pad(np.cumsum(np.pad(m, ((ry, ry), (0, 0))), axis=0), ((1, 0), (0, 0)))
        m = ((cs[2 * ry + 1:, :] - cs[:h, :]) > 0).astype(np.int32)
    return m > 0


def _cc_run_scan(mask: np.ndarray, track_bboxes: bool = False, track_rows: bool = False):
    """Shared 4-connected run-length Union-Find scanner for component bboxes and exterior flood-fill."""
    h = mask.shape[0]
    parent: List[int] = []
    bboxes: List[List[int]] = []
    row_runs: List[List[Tuple[int, int, int]]] = []

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a: int, b: int) -> int:
        ra, rb = find(a), find(b)
        if ra == rb:
            return ra
        if ra > rb:
            ra, rb = rb, ra
        parent[rb] = ra
        if track_bboxes:
            ba, bb = bboxes[ra], bboxes[rb]
            ba[0], ba[1], ba[2], ba[3] = min(ba[0], bb[0]), min(ba[1], bb[1]), max(ba[2], bb[2]), max(ba[3], bb[3])
        return ra

    diffs = np.diff(np.pad(mask.astype(np.int8), ((0, 0), (1, 1))), axis=1)
    prev_runs: List[Tuple[int, int, int]] = []
    for y in range(h):
        starts = np.where(diffs[y] == 1)[0]
        if len(starts) == 0:
            prev_runs = []
            if track_rows:
                row_runs.append([])
            continue
        ends = np.where(diffs[y] == -1)[0]
        curr_runs: List[Tuple[int, int, int]] = []
        p_idx, n_prev = 0, len(prev_runs)
        for sx, ex in zip(starts.tolist(), ends.tolist()):
            while p_idx < n_prev and prev_runs[p_idx][1] <= sx:
                p_idx += 1
            lbl, k = -1, p_idx
            while k < n_prev and prev_runs[k][0] < ex:
                plbl = find(prev_runs[k][2])
                lbl = plbl if lbl == -1 else union(lbl, plbl)
                k += 1
            if lbl == -1:
                lbl = len(parent)
                parent.append(lbl)
                if track_bboxes:
                    bboxes.append([sx, y, ex, y + 1])
            elif track_bboxes:
                b = bboxes[lbl]
                b[0], b[2], b[3] = min(b[0], sx), max(b[2], ex), max(b[3], y + 1)
            curr_runs.append((sx, ex, lbl))
        prev_runs = curr_runs
        if track_rows:
            row_runs.append(curr_runs)

    return parent, find, bboxes, row_runs


def _connected_component_bboxes(mask: np.ndarray) -> List[Tuple[int, int, int, int]]:
    """Fast pure-Python+NumPy run-length 4-connected component bounding boxes."""
    parent, _, bboxes, _ = _cc_run_scan(mask, track_bboxes=True)
    return [(b[0], b[1], b[2], b[3]) for i, b in enumerate(bboxes) if parent[i] == i]


def _exterior_connected_mask(mask: np.ndarray) -> np.ndarray:
    """Return boolean mask of pixels in `mask` that are 4-connected to the image boundary."""
    h, w = mask.shape
    if h == 0 or w == 0:
        return np.zeros((h, w), dtype=bool)
    padded_mask = np.pad(mask, 1, mode="constant", constant_values=True)
    _, find, _, row_runs = _cc_run_scan(padded_mask, track_rows=True)
    ext_root = find(0)
    out = np.zeros((h, w), dtype=bool)
    for y in range(1, padded_mask.shape[0] - 1):
        for sx, ex, lbl in row_runs[y]:
            if find(lbl) == ext_root:
                x0, x1 = max(0, sx - 1), min(w, ex - 1)
                if x1 > x0:
                    out[y - 1, x0:x1] = True
    return out


def _clamp_erase_box_inside_mask(
    ebox: List[int], bbox: Tuple[int, int, int, int], forbidden_mask: np.ndarray
) -> List[int]:
    """Shrink erase_box padding back toward bbox so it never touches any forbidden (border/exterior) pixel."""
    ex0, ey0, ex1, ey1 = ebox
    bx0, by0, bx1, by1 = bbox
    while ey0 < by0 and forbidden_mask[ey0, ex0:ex1].any():
        ey0 += 1
    while ey1 > by1 and forbidden_mask[ey1 - 1, ex0:ex1].any():
        ey1 -= 1
    while ex0 < bx0 and forbidden_mask[ey0:ey1, ex0].any():
        ex0 += 1
    while ex1 > bx1 and forbidden_mask[ey0:ey1, ex1 - 1].any():
        ex1 -= 1
    return [int(ex0), int(ey0), int(ex1), int(ey1)]


def _split_tall_text_boxes(
    raw_boxes: List[Tuple[int, int, int, int]],
    text_mask: np.ndarray,
    offset_x: int,
    offset_y: int,
    min_h: int = 8,
    min_w: int = 10,
    max_line_h: int = 64,
    max_block_h: int = 240,
    max_fill_density: float = 0.88,
    split_min_h: int = 30,
    card_w: int = 0,
) -> List[Tuple[int, int, int, int]]:
    """Tighten component boxes, split tightly-stacked multi-line text blocks, and filter rules/solid graphics."""
    tight_boxes: List[Tuple[int, int, int, int]] = []
    for gx0, gy0, gx1, gy1 in raw_boxes:
        bb = _mask_bbox(text_mask[gy0:gy1, gx0:gx1])
        if not bb:
            continue
        bx0, by0, bx1, by1 = offset_x + gx0 + bb[0], offset_y + gy0 + bb[1], offset_x + gx0 + bb[2], offset_y + gy0 + bb[3]
        bw, bh = bx1 - bx0, by1 - by0
        if bh < min_h or bw < min_w or bh > max_block_h or (card_w > 0 and bw > card_w * 0.88 and bh <= 6):
            continue
        local_m = text_mask[(by0 - offset_y):(by1 - offset_y), (bx0 - offset_x):(bx1 - offset_x)]
        if float(np.mean(local_m)) > max_fill_density and bh > 20:
            continue
        if split_min_h <= bh <= max_block_h:
            runs = find_1d_runs(local_m.sum(axis=1) > max(1, int(bw * 0.015)), min_gap=2, min_len=max(7, min_h - 1))
            if len(runs) >= 2:
                for r0, r1 in runs:
                    sub_b = local_m[r0:r1, :]
                    sxs = np.where(sub_b.any(axis=0))[0]
                    if len(sxs) == 0:
                        continue
                    sbx0, sbx1, sby0, sby1 = bx0 + int(sxs[0]), bx0 + int(sxs[-1]) + 1, by0 + r0, by0 + r1
                    sbh, sbw = sby1 - sby0, sbx1 - sbx0
                    if min_h <= sbh <= max_line_h and sbw >= min_w:
                        if not (float(np.mean(sub_b[:, int(sxs[0]):int(sxs[-1]) + 1])) > max_fill_density and sbh > 20):
                            tight_boxes.append((sbx0, sby0, sbx1, sby1))
                continue
        if bh <= max_line_h:
            tight_boxes.append((bx0, by0, bx1, by1))
    return tight_boxes


def _build_container_region(
    box: Tuple[int, int, int, int],
    all_boxes: List[Tuple[int, int, int, int]],
    soft_mask: np.ndarray,
    forbidden_mask: np.ndarray,
    bounds_wh: Tuple[int, int],
    style: Dict[str, Any],
    offset_xy: Tuple[int, int] = (0, 0),
    center_tol: float = 0.14,
    min_target_h: int = 0,
) -> Dict[str, Any]:
    """Compute safe erase_box, horizontal span, alignment, and region dict inside a bordered container."""
    bx0, by0, bx1, by1 = box
    bw, bh = bx1 - bx0, by1 - by0
    ebox = _grow_erase_box_safely(
        box, soft_mask, all_boxes, bounds_wh[0], bounds_wh[1],
        base_pad_x=3, base_pad_y=2, max_grow_x=8, max_grow_y=5,
    )
    ebox = _clamp_erase_box_inside_mask(ebox, box, forbidden_mask)

    ok_runs = find_1d_runs((~forbidden_mask[by0:by1, :]).all(axis=0), min_gap=1, min_len=max(8, bw))
    mid_x = (bx0 + bx1) // 2
    span_x0, span_x1 = ebox[0], ebox[2]
    for r0, r1 in ok_runs:
        if r0 <= mid_x < r1:
            span_x0, span_x1 = min(ebox[0], r0 + 3), max(ebox[2], r1 - 3)
            break

    has_h_sibling = False
    for ox0, oy0, ox1, oy1 in all_boxes:
        if (ox0, oy0, ox1, oy1) != box and not (oy1 <= by0 - 4 or oy0 >= by1 + 4):
            has_h_sibling = True
            if ox1 <= bx0:
                span_x0 = max(span_x0, min(ebox[0], ox1 + 4))
            if ox0 >= bx1:
                span_x1 = min(span_x1, max(ebox[2], ox0 - 4))

    span_w = max(16, span_x1 - span_x0)
    is_centered = (not has_h_sibling) and (
        abs(((bx0 + bx1) / 2.0) - ((span_x0 + span_x1) / 2.0)) <= max(8.0, span_w * center_tol)
    )
    dx, dy = offset_xy
    reg_entry: Dict[str, Any] = {
        "bbox": [dx + bx0, dy + by0, dx + bx1, dy + by1],
        "erase_box": [dx + ebox[0], dy + ebox[1], dx + ebox[2], dy + ebox[3]],
        "max_w": int(span_w if is_centered else max(16, span_x1 - ebox[0])),
        "target_h": int(max(min_target_h, bh)),
        "align": "center" if is_centered else "left",
        "state_styles": [style],
    }
    if is_centered:
        reg_entry["render_x"] = int(dx + span_x0)
    return reg_entry


def analyze_single_overlay(rel: str, arr: np.ndarray) -> Dict[str, Any]:
    """Analyze a single-state small UI asset: distinguish backed button cards from floating transparent overlays."""
    h, w = arr.shape[:2]
    alpha = arr[:, :, 3]
    rgb = arr[:, :, :3].astype(np.int16)
    all_bb = _mask_bbox(alpha > 20)
    if not all_bb:
        return {"rel": rel, "w": w, "h": h, "kind": "single_overlay", "multistate": None, "regions": []}

    plate_mask = alpha > 120
    pbb = _mask_bbox(plate_mask)
    if pbb:
        px0, py0, px1, py1 = pbb
        pw, ph = px1 - px0, py1 - py0
        if pw >= 32 and ph >= 18:
            solidity = float(np.mean(plate_mask[py0:py1, px0:px1]))
            cx_m, cy_m = max(2, int(round(pw * 0.18))), max(2, int(round(ph * 0.18)))
            core_slice = plate_mask[py0 + cy_m:max(py0 + cy_m + 1, py1 - cy_m), px0 + cx_m:max(px0 + cx_m + 1, px1 - cx_m)]
            core_opacity = float(np.mean(core_slice)) if core_slice.size > 0 else 0.0
            if solidity >= 0.65 and core_opacity >= 0.90:
                border_r = max(2, min(8, int(round(min(pw, ph) * 0.10))))
                interior_mask = (~_dilate_2d_bool(~np.pad(plate_mask, 1, constant_values=False), border_r, border_r))[1:-1, 1:-1]
                if int(interior_mask.sum()) >= max(36, int(pw * ph * 0.22)):
                    int_rgba = arr[interior_mask]
                    _, inlier_m = _dominant_rgb_inliers(int_rgba[:, :3], bin_step=8, bin_offset=4, tol=24)
                    if float(np.mean(inlier_m)) >= 0.50:
                        bg_pixels = int_rgba[inlier_m]
                        bg_std = float(np.mean(np.std(bg_pixels[:, :3].astype(np.float32), axis=0)))
                        if bg_std <= 16.0:
                            bg_rgba = np.median(bg_pixels, axis=0).astype(int).tolist()
                            bg_rgb = np.array(bg_rgba[:3], dtype=np.int16)
                            diff_max = np.abs(rgb - bg_rgb).max(axis=2)
                            diff_l2 = np.sqrt(np.sum((rgb - bg_rgb).astype(np.float32) ** 2, axis=2))
                            ext_mask = _exterior_connected_mask(~(plate_mask & (diff_max <= (28 if bg_std > 4.0 else 22))))
                            inside_plate = (~ext_mask) & plate_mask
                            interior_fg = inside_plate & ((diff_max > 18) | (diff_l2 > 26.0))
                            soft_fg = inside_plate & ((diff_max > 8) | (diff_l2 > 12.0))
                            forbidden_mask = ext_mask
                            if not interior_fg.any():
                                interior_fg = interior_mask & ((diff_max > 22) | (diff_l2 > 30.0))
                                soft_fg = interior_mask & ((diff_max > 10) | (diff_l2 > 14.0))
                                forbidden_mask = ~interior_mask

                            raw_boxes = _connected_component_bboxes(_dilate_2d_bool(interior_fg, rx=max(6, min(12, pw // 14)), ry=1))
                            tight_boxes = _split_tall_text_boxes(
                                raw_boxes, interior_fg, 0, 0, min_h=7, min_w=6,
                                max_line_h=max(48, ph), max_block_h=ph, max_fill_density=0.90, split_min_h=28,
                            )
                            tight_boxes.sort(key=lambda b: (b[1] // 14, b[0]))
                            regions: List[Dict[str, Any]] = []
                            for reg_idx, box in enumerate(tight_boxes, start=1):
                                st = sample_solid_bg_text_style(arr[box[1]:box[3], box[0]:box[2]], bg_rgb.astype(np.uint8))
                                st.update({"erase_mode": "row_interp", "bg_rgba": bg_rgba})
                                reg = _build_container_region(box, tight_boxes, soft_fg, forbidden_mask, (w, h), st, center_tol=0.14, min_target_h=9)
                                regions.append({"id": f"{rel}#{reg_idx}", "local_id": reg_idx, **reg})
                            return {"rel": rel, "w": w, "h": h, "kind": "single_card", "multistate": None, "regions": regions}

    bx0, by0, bx1, by1 = all_bb
    core_ys = np.where((alpha[by0:by1, bx0:bx1] > 120).any(axis=1))[0]
    core_h = (int(core_ys[-1]) - int(core_ys[0]) + 1) if len(core_ys) > 0 else (by1 - by0)
    if float(np.mean(alpha < 15)) > 0.15:
        st = sample_transparent_text_style(arr[by0:by1, bx0:bx1])
        st["erase_mode"] = "transparent"
    else:
        bg_rgba = np.median(_perimeter(arr[by0:by1, bx0:bx1, :4]), axis=0).astype(int).tolist()
        st = sample_solid_bg_text_style(arr[by0:by1, bx0:bx1], np.array(bg_rgba[:3], dtype=np.uint8))
        st.update({"erase_mode": "solid", "bg_rgba": bg_rgba})

    return {
        "rel": rel, "w": w, "h": h, "kind": "single_overlay", "multistate": None,
        "regions": [{
            "id": f"{rel}#1", "local_id": 1, "bbox": [bx0, by0, bx1, by1], "erase_box": [bx0, by0, bx1, by1],
            "max_w": max(16, bx1 - bx0), "target_h": max(10, core_h), "align": "center", "state_styles": [st],
        }],
    }


def _deduplicate_near_identical_panels(
    rgb_list: List[np.ndarray],
    fg_diff_thresh: int = 12,
    iou_thresh: float = 0.55,
    color_match_thresh: float = 0.85,
) -> List[np.ndarray]:
    """Collapse near-duplicate sibling variants before consensus voting so duplicated text cannot outvote clean bg."""
    n = len(rgb_list)
    if n < 3:
        return rgb_list
    ds_list = [arr[::2, ::2].astype(np.int16) for arr in rgb_list]
    ds_h, ds_w = ds_list[0].shape[:2]
    blur_r = max(3, min(9, min(ds_h, ds_w) // 20))
    fg_masks = [
        np.abs(ds - np.array(Image.fromarray(np.clip(ds, 0, 255).astype(np.uint8)).filter(ImageFilter.BoxBlur(blur_r)), dtype=np.int16)).max(axis=2) > fg_diff_thresh
        for ds in ds_list
    ]
    shared_chrome = np.stack(fg_masks, axis=0).sum(axis=0) >= max(3, int(math.floor(n * 0.75)) + 1)
    uniq_fgs = [m & (~shared_chrome) for m in fg_masks]

    min_inter = max(16, int(ds_h * ds_w * 0.00015))
    rep_indices: List[int] = []
    for i, ui in enumerate(uniq_fgs):
        is_dup = False
        if int(ui.sum()) >= min_inter:
            for r_idx in rep_indices:
                ur = uniq_fgs[r_idx]
                inter_mask = ui & ur
                inter_cnt = int(inter_mask.sum())
                if inter_cnt < min_inter:
                    continue
                union_cnt = int((ui | ur).sum())
                if union_cnt > 0 and (inter_cnt / float(union_cnt)) >= iou_thresh:
                    if float(np.mean(np.abs(ds_list[i][inter_mask] - ds_list[r_idx][inter_mask]).max(axis=1) <= 16)) >= color_match_thresh:
                        is_dup = True
                        break
        if not is_dup:
            rep_indices.append(i)
    return [rgb_list[i] for i in rep_indices] if len(rep_indices) >= 2 else rgb_list


def _recover_consensus_bg(rgb_list: List[np.ndarray]) -> np.ndarray:
    """Recover clean shared canvas from N >= 2 sibling panels via pixelwise consensus."""
    rgb_list = _deduplicate_near_identical_panels(rgb_list)
    stack = np.stack(rgb_list, axis=0).astype(np.int16)
    n, h, w, _ = stack.shape
    med = np.median(stack, axis=0)
    smooth_ref = np.array(
        Image.fromarray(np.clip(med, 0, 255).astype(np.uint8)).filter(ImageFilter.BoxBlur(19)), dtype=np.int16
    )
    clean = np.empty((h, w, 3), dtype=np.uint8)
    for y in range(h):
        valid_idx = [i for i in range(n) if float(np.mean(np.abs(stack[i, y] - med[y]).max(axis=1) > 24)) < 0.25] if n >= 3 else []
        sub = stack[valid_idx if len(valid_idx) >= 2 else list(range(n)), y]
        k = sub.shape[0]
        smooth_y_u8 = np.clip(smooth_ref[y], 0, 255).astype(np.uint8)
        if k == 2:
            agreed = np.abs(sub[0] - sub[1]).max(axis=1) <= 12
            avg = ((sub[0] + sub[1]) // 2).astype(np.uint8)
            dist0 = np.abs(sub[0] - smooth_ref[y]).sum(axis=1)
            dist1 = np.abs(sub[1] - smooth_ref[y]).sum(axis=1)
            res = np.where(agreed[:, None], avg, np.where((dist0 <= dist1)[:, None], sub[0], sub[1]).astype(np.uint8))
            clean[y] = np.where((np.abs(res.astype(np.int16) - smooth_ref[y]).max(axis=1) > 24)[:, None], smooth_y_u8, res)
        else:
            best_diff = np.full(w, 9999, dtype=np.int32)
            best_avg = np.median(sub, axis=0).astype(np.uint8)
            for a in range(k):
                for b in range(a + 1, k):
                    dab = np.abs(sub[a] - sub[b]).max(axis=1).astype(np.int32)
                    better = dab < best_diff
                    if better.any():
                        best_diff = np.where(better, dab, best_diff)
                        best_avg = np.where(better[:, None], ((sub[a] + sub[b]) // 2).astype(np.uint8), best_avg)
            suspect = (best_diff > 14) | (np.abs(best_avg.astype(np.int16) - smooth_ref[y]).max(axis=1) > 24)
            if suspect.any():
                dists = np.stack([np.abs(sub[i] - smooth_ref[y]).sum(axis=1) for i in range(k)], axis=0)
                nearest_px = sub[np.argmin(dists, axis=0), np.arange(w)].astype(np.uint8)
                fallback = np.where((np.abs(nearest_px.astype(np.int16) - smooth_ref[y]).max(axis=1) > 28)[:, None], smooth_y_u8, nearest_px)
                clean[y] = np.where((~suspect)[:, None], best_avg, fallback)
            else:
                clean[y] = best_avg
    return clean


def _grow_erase_box_safely(
    bbox: Tuple[int, int, int, int],
    soft_mask: np.ndarray,
    sibling_boxes: List[Tuple[int, int, int, int]],
    w: int,
    h: int,
    base_pad_x: int = 4,
    base_pad_y: int = 3,
    max_grow_x: int = 12,
    max_grow_y: int = 8,
) -> List[int]:
    """Expand erase_box outward through contiguous soft-halo/outline pixels without encroaching on sibling boxes."""
    bx0, by0, bx1, by1 = bbox
    left_lim, right_lim = max(0, bx0 - max_grow_x), min(w, bx1 + max_grow_x)
    top_lim, bot_lim = max(0, by0 - max_grow_y), min(h, by1 + max_grow_y)

    for ox0, oy0, ox1, oy1 in sibling_boxes:
        if (ox0, oy0, ox1, oy1) == bbox:
            continue
        if not (oy1 <= by0 - 4 or oy0 >= by1 + 4):
            if ox1 <= bx0:
                left_lim = max(left_lim, min(bx0, ox1 + 2))
            if ox0 >= bx1:
                right_lim = min(right_lim, max(bx1, ox0 - 2))
        if not (ox1 <= bx0 - 4 or ox0 >= bx1 + 4):
            if oy1 <= by0:
                top_lim = max(top_lim, min(by0, oy1 + 2))
            if oy0 >= by1:
                bot_lim = min(bot_lim, max(by1, oy0 - 2))

    ex0, ex1 = max(left_lim, bx0 - base_pad_x), min(right_lim, bx1 + base_pad_x)
    ey0, ey1 = max(top_lim, by0 - base_pad_y), min(bot_lim, by1 + base_pad_y)

    def _walk(pos: int, lim: int, step: int, probe) -> int:
        gap = 0
        while (pos > lim) if step < 0 else (pos < lim):
            if probe(pos):
                pos += step
                gap = 0
            else:
                gap += 1
                if gap >= 2:
                    break
                pos += step
        return pos

    ex0 = _walk(ex0, left_lim, -1, lambda p: bool(soft_mask[ey0:ey1, p - 1].any()))
    ex1 = _walk(ex1, right_lim, 1, lambda p: bool(soft_mask[ey0:ey1, p].any()))
    ey0 = _walk(ey0, top_lim, -1, lambda p: bool(soft_mask[p - 1, ex0:ex1].any()))
    ey1 = _walk(ey1, bot_lim, 1, lambda p: bool(soft_mask[p, ex0:ex1].any()))
    return [int(ex0), int(ey0), int(ex1), int(ey1)]


def _detect_inverted_container_regions(
    arr: np.ndarray,
    scan_box: Tuple[int, int, int, int],
    card_rgb: np.ndarray,
    card_lum: float,
    claimed_mask: np.ndarray,
) -> List[Dict[str, Any]]:
    """Detect high-contrast inverted (light) text inside dark local containers (capsules, tab bars, headers)."""
    sx0, sy0, sx1, sy1 = scan_box
    if sx1 - sx0 < 36 or sy1 - sy0 < 16 or card_lum < 140.0:
        return []

    sub_arr = arr[sy0:sy1, sx0:sx1]
    sub_rgb = sub_arr[:, :, :3].astype(np.int16)
    dark_thresh = min(175.0, card_lum - 45.0)
    dark_cand = (
        (sub_arr[:, :, 3] > 200)
        & (~claimed_mask[sy0:sy1, sx0:sx1])
        & (_rgb_lum(sub_rgb) <= dark_thresh)
        & (np.abs(sub_rgb - card_rgb).max(axis=2) >= 45)
    )
    if not dark_cand.any():
        return []

    regions_out: List[Dict[str, Any]] = []
    for gx0, gy0, gx1, gy1 in _connected_component_bboxes(_dilate_2d_bool(dark_cand, rx=1, ry=1)):
        bb = _mask_bbox(dark_cand[gy0:gy1, gx0:gx1])
        if not bb:
            continue
        dx0, dy0, dx1, dy1 = sx0 + gx0 + bb[0], sy0 + gy0 + bb[1], sx0 + gx0 + bb[2], sy0 + gy0 + bb[3]
        dw, dh = dx1 - dx0, dy1 - dy0
        if dw < 36 or dh < 16 or dh > 180:
            continue

        sub = arr[dy0:dy1, dx0:dx1]
        sub_d = dark_cand[(dy0 - sy0):(dy1 - sy0), (dx0 - sx0):(dx1 - sx0)]
        if float(np.mean(sub_d)) < 0.45:
            continue

        cont_mode, _ = _dominant_rgb_inliers(sub[sub_d][:, :3], bin_step=8, bin_offset=4, tol=26)
        cont_inliers = (sub[:, :, 3] > 200) & (np.abs(sub[:, :, :3].astype(np.int16) - cont_mode).max(axis=2) <= 26)
        if float(np.mean(cont_inliers)) < 0.42:
            continue
        cont_pixels = sub[cont_inliers][:, :3]
        if float(np.mean(np.std(cont_pixels.astype(np.float32), axis=0))) > 20.0:
            continue

        cont_rgb = np.median(cont_pixels, axis=0).astype(np.int16)
        cont_lum = float(_rgb_lum(cont_rgb))
        if cont_lum > dark_thresh + 10.0:
            continue
        cont_rgba = [int(cont_rgb[0]), int(cont_rgb[1]), int(cont_rgb[2]), 255]

        cont_mask = (sub[:, :, 3] > 200) & (np.abs(sub[:, :, :3].astype(np.int16) - cont_rgb).max(axis=2) <= 28)
        ext_mask = _exterior_connected_mask(~cont_mask)
        inside_cont = (~ext_mask) & (sub[:, :, 3] > 200)
        s_lum = _rgb_lum(sub[:, :, :3])
        s_diff = np.abs(sub[:, :, :3].astype(np.int16) - cont_rgb).max(axis=2)
        inv_fg = inside_cont & (s_lum >= cont_lum + 45.0) & (s_diff >= 40)
        inv_soft = inside_cont & (s_lum >= cont_lum + 18.0) & (s_diff >= 16)
        if not inv_fg.any():
            continue

        inv_raw = _connected_component_bboxes(_dilate_2d_bool(inv_fg, rx=min(12, max(6, dh // 3)), ry=1))
        inv_tight = [
            b for b in _split_tall_text_boxes(
                inv_raw, inv_fg, 0, 0, min_h=8, min_w=10,
                max_line_h=64, max_block_h=dh, max_fill_density=0.85, split_min_h=28,
            )
            if b[1] >= 2 and b[3] <= dh - 2 and b[0] >= 2 and b[2] <= dw - 2
        ]
        if not inv_tight:
            continue

        claimed_mask[dy0:dy1, dx0:dx1] |= inside_cont | cont_mask | sub_d
        inv_tight.sort(key=lambda b: (b[1] // 14, b[0]))
        for box in inv_tight:
            st = sample_solid_bg_text_style(sub[box[1]:box[3], box[0]:box[2]], cont_rgb.astype(np.uint8))
            st.update({"erase_mode": "row_interp", "bg_rgba": cont_rgba})
            regions_out.append(
                _build_container_region(box, inv_tight, inv_soft, ext_mask, (dw, dh), st, offset_xy=(dx0, dy0), center_tol=0.16)
            )
    return regions_out


def analyze_single_panel(rel: str, arr: np.ndarray) -> Dict[str, Any]:
    """Scan a standalone full-size UI panel (notice cards, pure-white manual/info pages, dark capsule headers)."""
    h, w = arr.shape[:2]
    empty_asset = {"rel": rel, "w": w, "h": h, "kind": "single_panel", "multistate": None, "regions": []}
    if w < 320 or h < 200:
        return empty_asset

    rgb = arr[:, :, :3].astype(np.int16)
    alpha = arr[:, :, 3]
    sy0, sy1, sx0, sx1 = int(h * 0.15), int(h * 0.85), int(w * 0.15), int(w * 0.85)
    valid_px = arr[sy0:sy1:4, sx0:sx1:4, :3][alpha[sy0:sy1:4, sx0:sx1:4] > 200]
    if len(valid_px) < 200:
        return empty_asset

    _, inlier_m = _dominant_rgb_inliers(valid_px, bin_step=16, bin_offset=8, tol=18)
    inliers = valid_px[inlier_m]
    if len(inliers) < 150 or (len(inliers) / float(len(valid_px))) < 0.25:
        return empty_asset
    card_rgb = np.median(inliers, axis=0).astype(np.int16)
    card_rgba = [int(card_rgb[0]), int(card_rgb[1]), int(card_rgb[2]), 255]
    card_lum = float(_rgb_lum(card_rgb))
    card_inliers_std = float(np.mean(np.std(inliers.astype(np.float32), axis=0)))

    ds_card = (np.abs(arr[::4, ::4, :3].astype(np.int16) - card_rgb).max(axis=2) <= 16) & (alpha[::4, ::4] > 200)
    card_boxes = _connected_component_bboxes(ds_card)
    if not card_boxes:
        return empty_asset
    best_cb = max(card_boxes, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))
    cx0, cy0, cx1, cy1 = best_cb[0] * 4, best_cb[1] * 4, min(w, best_cb[2] * 4), min(h, best_cb[3] * 4)
    card_area_ratio = float((cx1 - cx0) * (cy1 - cy0)) / float(w * h)
    if card_area_ratio < 0.18 or (cx1 - cx0) < 240 or (cy1 - cy0) < 120:
        return empty_asset

    base_inset = max(12, min(28, int(min(cx1 - cx0, cy1 - cy0) * 0.04)))
    ix0 = min(w - 1, cx0 + (4 if cx0 <= 8 else base_inset))
    iy0 = min(h - 1, cy0 + (4 if cy0 <= 8 else base_inset))
    ix1 = max(ix0 + 1, cx1 - (4 if cx1 >= w - 8 else base_inset))
    iy1 = max(iy0 + 1, cy1 - (4 if cy1 >= h - 8 else base_inset))

    roi_rgb, roi_a = rgb[iy0:iy1, ix0:ix1], alpha[iy0:iy1, ix0:ix1]
    diff_max = np.abs(roi_rgb - card_rgb).max(axis=2)
    diff_l2 = np.sqrt(np.sum((roi_rgb - card_rgb).astype(np.float32) ** 2, axis=2))
    flat_ratio = float(np.mean((diff_max <= 16) & (roi_a > 200)))
    if flat_ratio < 0.72 and not (flat_ratio >= 0.55 and card_inliers_std <= 6.0):
        return empty_asset

    claimed_mask = np.zeros((h, w), dtype=bool)
    container_regions: List[Dict[str, Any]] = []
    if card_lum >= 140.0:
        scan_boxes = [(ix0, iy0, ix1, iy1)]
        if card_area_ratio >= 0.45 and cx0 <= 8 and cx1 >= w - 8:
            if cy0 >= 20:
                scan_boxes.append((0, 0, w, min(h, cy0 + 4)))
            if h - cy1 >= 20:
                scan_boxes.append((0, max(0, cy1 - 4), w, h))
        if card_area_ratio >= 0.45 and cy0 <= 8 and cy1 >= h - 8:
            if cx0 >= 36:
                scan_boxes.append((0, 0, min(w, cx0 + 4), h))
            if w - cx1 >= 36:
                scan_boxes.append((max(0, cx1 - 4), 0, w, h))
        for sbox in scan_boxes:
            container_regions.extend(_detect_inverted_container_regions(arr, sbox, card_rgb, card_lum, claimed_mask))

    excl_roi = _dilate_2d_bool(claimed_mask[iy0:iy1, ix0:ix1], rx=2, ry=2) if claimed_mask.any() else None
    text_mask = (diff_max > 18) | (diff_l2 > 26.0)
    soft_roi = (diff_max > 8) | (diff_l2 > 12.0)
    if excl_roi is not None:
        text_mask = text_mask & (~excl_roi)
        soft_roi = soft_roi & (~excl_roi)
    soft_mask_full = np.zeros((h, w), dtype=bool)
    soft_mask_full[iy0:iy1, ix0:ix1] = soft_roi

    card_w = ix1 - ix0
    tight_boxes = _split_tall_text_boxes(
        _connected_component_bboxes(_dilate_2d_bool(text_mask, rx=14, ry=1)),
        text_mask, ix0, iy0, min_h=10, min_w=14, max_line_h=64, max_block_h=240,
        max_fill_density=0.88, split_min_h=34, card_w=card_w,
    )
    if not tight_boxes and not container_regions:
        return empty_asset

    card_cx = (ix0 + ix1) / 2.0
    all_boxes = list(tight_boxes) + [tuple(r["bbox"]) for r in container_regions]
    normal_regions: List[Dict[str, Any]] = []
    for bx0, by0, bx1, by1 in tight_boxes:
        bw, bh = bx1 - bx0, by1 - by0
        st = sample_solid_bg_text_style(arr[by0:by1, bx0:bx1], card_rgb.astype(np.uint8))
        st.update({"erase_mode": "solid", "bg_rgba": card_rgba})
        ebox = _grow_erase_box_safely(
            (bx0, by0, bx1, by1), soft_mask_full, all_boxes, w, h,
            base_pad_x=4, base_pad_y=3, max_grow_x=10, max_grow_y=6,
        )
        ebox = [max(ix0, ebox[0]), max(iy0, ebox[1]), min(ix1, ebox[2]), min(iy1, ebox[3])]
        if claimed_mask.any():
            ebox = _clamp_erase_box_inside_mask(ebox, (bx0, by0, bx1, by1), claimed_mask)

        next_x, has_h_sibling = ix1 - 16, False
        for ox0, oy0, ox1, oy1 in all_boxes:
            if (ox0, oy0, ox1, oy1) != (bx0, by0, bx1, by1) and not (oy1 <= by0 - 4 or oy0 >= by1 + 4):
                has_h_sibling = True
                if ox0 > bx1:
                    next_x = min(next_x, ox0 - 14)

        is_centered = (not has_h_sibling) and (abs(((bx0 + bx1) / 2.0) - card_cx) <= card_w * 0.10)
        avail_w = int(min(card_w - 32, max(bw + 48, card_w * 0.86))) if is_centered else int(min(max(bw + 16, next_x - ebox[0]), max(bw + 32, card_w * 0.80)))
        reg_entry: Dict[str, Any] = {
            "bbox": [bx0, by0, bx1, by1], "erase_box": ebox, "max_w": max(24, avail_w),
            "target_h": int(bh), "align": "center" if is_centered else "left", "state_styles": [st],
        }
        if is_centered:
            reg_entry["render_x"] = int(max(ix0 + 16, round(card_cx - avail_w / 2.0)))
        normal_regions.append(reg_entry)

    combined = sorted(normal_regions + container_regions, key=lambda r: (r["bbox"][1] // 18, r["bbox"][0]))
    regions = [{"id": f"{rel}#{idx}", "local_id": idx, **reg} for idx, reg in enumerate(combined, start=1)]
    return {"rel": rel, "w": w, "h": h, "kind": "single_panel", "multistate": None, "regions": regions}


def analyze_shared_panels(group_items: List[Tuple[str, np.ndarray]], work_dir: str, group_key: str) -> List[Dict[str, Any]]:
    """Recover clean shared background across sibling full-size panels (e.g. conf/bg01..03) and box text regions."""
    rgb_list = [arr[:, :, :3].astype(np.uint8) for _, arr in group_items]
    h, w = rgb_list[0].shape[:2]

    shares_bg = len(rgb_list) >= 2 and max(
        float(np.mean(np.abs(rgb_list[i].astype(np.int16) - rgb_list[j].astype(np.int16)).max(axis=2) <= 6))
        for i in range(len(rgb_list)) for j in range(i + 1, len(rgb_list))
    ) >= 0.45
    if not shares_bg:
        return [analyze_single_panel(rel, arr) for rel, arr in group_items]

    clean_bg = _recover_consensus_bg(rgb_list)
    clean_alpha = np.min(np.stack([arr[:, :, 3] for _, arr in group_items], axis=0), axis=0).astype(np.uint8)
    clean_bg_rel = f"clean_bg/{group_key.replace('/', '_').replace(':', '_')}.png"
    clean_bg_abs = os.path.join(work_dir, clean_bg_rel)
    os.makedirs(os.path.dirname(clean_bg_abs), exist_ok=True)
    Image.fromarray(np.dstack([clean_bg, clean_alpha]), "RGBA").save(clean_bg_abs)

    results: List[Dict[str, Any]] = []
    for rel, arr in group_items:
        rgb = arr[:, :, :3].astype(np.int16)
        rgb_diff_max = np.abs(rgb - clean_bg.astype(np.int16)).max(axis=2)
        rgb_diff_l2 = np.sqrt(np.sum((rgb - clean_bg.astype(np.int16)).astype(np.float32) ** 2, axis=2))
        chroma_diff = np.maximum(rgb_diff_max, np.abs(arr[:, :, 3].astype(np.int16) - clean_alpha.astype(np.int16)))
        text_mask = (chroma_diff > 18) | (rgb_diff_l2 > 26.0)
        soft_halo_mask = (chroma_diff > 7) | (rgb_diff_l2 > 11.0)

        tight_boxes: List[Tuple[int, int, int, int]] = []
        for gx0, gy0, gx1, gy1 in _connected_component_bboxes(_dilate_2d_bool(text_mask, rx=10, ry=1)):
            sub_chroma, sub_l2 = chroma_diff[gy0:gy1, gx0:gx1], rgb_diff_l2[gy0:gy1, gx0:gx1]
            own_ink = (sub_chroma > 16) | (sub_l2 > 24.0)
            if not own_ink.any():
                own_ink = sub_chroma > 20
            bb = _mask_bbox(own_ink)
            if not bb:
                continue
            ix0, iy0, ix1, iy1 = gx0 + bb[0], gy0 + bb[1], gx0 + bb[2], gy0 + bb[3]
            iw, ih = ix1 - ix0, iy1 - iy0

            local_ink = own_ink[(iy0 - gy0):(iy1 - gy0), (ix0 - gx0):(ix1 - gx0)]
            y_bands: List[Tuple[int, int]] = [(iy0, iy1)]
            if 26 <= ih <= 120:
                split_runs = find_1d_runs(local_ink.sum(axis=1) > max(1, int(iw * 0.015)), min_gap=1, min_len=7)
                if len(split_runs) >= 2:
                    y_bands = [(iy0 + r0, iy0 + r1) for r0, r1 in split_runs]

            for band_y0, band_y1 in y_bands:
                band_m = own_ink[(band_y0 - gy0):(band_y1 - gy0), (ix0 - gx0):(ix1 - gx0)]
                bys = np.where(band_m.any(axis=1))[0]
                if len(bys) == 0:
                    continue
                by0, by1 = band_y0 + int(bys[0]), band_y0 + int(bys[-1]) + 1
                col_runs = find_1d_runs(own_ink[(by0 - gy0):(by1 - gy0), (ix0 - gx0):(ix1 - gx0)].sum(axis=0) >= 2, min_gap=16, min_len=2)
                if col_runs:
                    max_rw = max(r1 - r0 for r0, r1 in col_runs)
                    kept = [(r0, r1) for r0, r1 in col_runs if (r1 - r0) >= 6 or max_rw < 24] or col_runs
                    bx0, bx1 = ix0 + kept[0][0], ix0 + kept[-1][1]
                else:
                    bxs = np.where(band_m.any(axis=0))[0]
                    if len(bxs) == 0:
                        continue
                    bx0, bx1 = ix0 + int(bxs[0]), ix0 + int(bxs[-1]) + 1

                bw, bh = bx1 - bx0, by1 - by0
                if bh < 8 or bw < 10 or bh > 46 or (float(np.mean(text_mask[by0:by1, bx0:bx1])) > 0.88 and bh > 24):
                    continue
                roi_lum = _rgb_lum(arr[by0:by1, bx0:bx1, :3])
                if float(np.percentile(roi_lum, 96) - np.percentile(roi_lum, 4)) < 22.0 and float(np.percentile(chroma_diff[by0:by1, bx0:bx1], 96)) < 20.0:
                    continue
                tight_boxes.append((bx0, by0, bx1, by1))

        tight_boxes.sort(key=lambda b: (b[1] // 18, b[0]))
        regions: List[Dict[str, Any]] = []
        for reg_idx, (bx0, by0, bx1, by1) in enumerate(tight_boxes, start=1):
            bw, bh = bx1 - bx0, by1 - by0
            st = sample_solid_bg_text_style(arr[by0:by1, bx0:bx1], np.median(clean_bg[by0:by1, bx0:bx1].reshape(-1, 3), axis=0))
            st["erase_mode"] = "clean_bg"
            next_x = min([w - 24] + [ox0 - 14 for ox0, oy0, _, oy1 in tight_boxes if ox0 > bx1 and not (oy1 <= by0 - 4 or oy0 >= by1 + 4)])
            ebox = _grow_erase_box_safely((bx0, by0, bx1, by1), soft_halo_mask, tight_boxes, w, h)
            regions.append({
                "id": f"{rel}#{reg_idx}", "local_id": reg_idx, "bbox": [bx0, by0, bx1, by1], "erase_box": ebox,
                "max_w": int(max(bw + 16, min(next_x - bx0, int(w * 0.38)))),
                "target_h": int(bh), "align": "left", "state_styles": [st],
            })
        results.append({
            "rel": rel, "w": w, "h": h, "kind": "fullscreen_panel",
            "clean_bg_rel": clean_bg_rel, "multistate": None, "regions": regions,
        })
    return results


def draw_som_tag(draw: ImageDraw.ImageDraw, x: int, y: int, label: str, font: ImageFont.FreeTypeFont):
    bb = draw.textbbox((0, 0), label, font=font)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    rx0, ry0 = max(0, x), max(0, y - th - 3)
    draw.rectangle([rx0, ry0, rx0 + tw + 6, ry0 + th + 2], fill=(220, 38, 38, 235))
    draw.text((rx0 + 3 - bb[0], ry0 + 1 - bb[1]), label, font=font, fill=(255, 255, 255, 255))


def build_som_sheets(input_root: str, work_dir: str, assets: List[Dict[str, Any]], font_path: str) -> List[str]:
    os.makedirs(os.path.join(work_dir, "som_sheets"), exist_ok=True)
    tag_font, hdr_font = load_font(font_path, 12, weight=700), load_font(font_path, 13, weight=700)
    out_paths: List[str] = []

    small_assets = [a for a in assets if a["kind"] not in PANEL_ASSET_KINDS and a.get("regions")]
    for page_idx in range(0, len(small_assets), 9):
        chunk = small_assets[page_idx:page_idx + 9]
        cols, cw, ch = 3, 440, 260
        rows = (len(chunk) + cols - 1) // cols
        canvas = Image.new("RGBA", (cols * cw, rows * ch), (24, 26, 32, 255))
        draw = ImageDraw.Draw(canvas)
        for i, asset in enumerate(chunk):
            r, c = divmod(i, cols)
            x0, y0 = c * cw, r * ch
            draw.rectangle([x0, y0, x0 + cw - 1, y0 + ch - 1], fill=(30, 33, 41, 255), outline=(72, 78, 92, 255))
            ms = asset.get("multistate")
            ms_txt = f" [{ms['axis'][0].upper()}x{ms['states']}]" if ms else ""
            draw.text((x0 + 8, y0 + 6), f"{asset['rel']} ({asset['w']}x{asset['h']}){ms_txt}", font=hdr_font, fill=(230, 236, 248, 255))
            im = try_open_rgba(os.path.join(input_root, asset["rel"]))
            if im is None:
                continue
            f0_im = Image.fromarray(slice_frame(np.array(im), ms, 0), "RGBA") if ms else im
            avail_w, avail_h = cw - 24, ch - 46
            scale = min(2.4, avail_w / max(1, f0_im.width), avail_h / max(1, f0_im.height))
            nw, nh = max(1, int(round(f0_im.width * scale))), max(1, int(round(f0_im.height * scale)))
            ox, oy = x0 + (cw - nw) // 2, y0 + 34 + (avail_h - nh) // 2
            _paste_on_checker(canvas, f0_im, nw, nh, (ox, oy))
            for reg in asset.get("regions", []):
                bx0, by0, bx1, by1 = reg["bbox"]
                sx0, sy0 = ox + int(round(bx0 * scale)), oy + int(round(by0 * scale))
                draw.rectangle([sx0, sy0, ox + int(round(bx1 * scale)), oy + int(round(by1 * scale))], outline=(239, 68, 68, 255), width=2)
                draw_som_tag(draw, sx0, sy0, f"#{reg['local_id']}", tag_font)
        sheet_rel = f"som_sheets/som_buttons_{page_idx // 9 + 1}.png"
        canvas.convert("RGB").save(os.path.join(work_dir, sheet_rel))
        out_paths.append(sheet_rel)

    for asset in assets:
        if asset["kind"] not in PANEL_ASSET_KINDS or not asset.get("regions"):
            continue
        orig_clean = try_open_rgba(os.path.join(input_root, asset["rel"]))
        if orig_clean is None:
            continue
        im = orig_clean.copy()
        draw = ImageDraw.Draw(im)
        for reg in asset["regions"]:
            bx0, by0, bx1, by1 = reg["bbox"]
            draw.rectangle([bx0 - 2, by0 - 2, bx1 + 2, by1 + 2], outline=(220, 38, 38, 255), width=2)
            draw_som_tag(draw, bx0 - 2, by0 - 2, f"#{reg['local_id']}", tag_font)
        safe_name = asset["rel"].replace("/", "_").replace("\\", "_")
        sheet_rel = f"som_sheets/som_panel_{safe_name}"
        im_out = im.resize((1280, int(im.height * (1280 / im.width))), Image.Resampling.LANCZOS) if im.width > 1280 else im
        im_out.convert("RGB").save(os.path.join(work_dir, sheet_rel))
        out_paths.append(sheet_rel)

        regs = asset["regions"]
        z_cols, cell_w, cell_h = 2, 620, 68
        z_rows = (len(regs) + z_cols - 1) // z_cols
        z_canvas = Image.new("RGBA", (z_cols * cell_w + 16, z_rows * cell_h + 44), (24, 26, 32, 255))
        zd = ImageDraw.Draw(z_canvas)
        zd.text((12, 10), f"{asset['rel']} — 2.5x Zoomed Regions (cross-check tiny characters here)", font=hdr_font, fill=(235, 240, 252, 255))
        for idx_r, reg in enumerate(regs):
            rr, cc = divmod(idx_r, z_cols)
            cx0, cy0 = 8 + cc * cell_w, 38 + rr * cell_h
            zd.rectangle([cx0 + 2, cy0 + 2, cx0 + cell_w - 4, cy0 + cell_h - 4], fill=(32, 35, 43, 255), outline=(65, 72, 86, 255))
            tag = f"#{reg['local_id']}"
            zd.rectangle([cx0 + 8, cy0 + 18, cx0 + 48, cy0 + 48], fill=(220, 38, 38, 240))
            tbb = zd.textbbox((0, 0), tag, font=hdr_font)
            zd.text((cx0 + 28 - (tbb[2] - tbb[0]) // 2 - tbb[0], cy0 + 33 - (tbb[3] - tbb[1]) // 2 - tbb[1]), tag, font=hdr_font, fill=(255, 255, 255, 255))
            bx0, by0, bx1, by1 = reg["bbox"]
            crop = orig_clean.crop((max(0, bx0 - 4), max(0, by0 - 4), min(orig_clean.width, bx1 + 4), min(orig_clean.height, by1 + 4)))
            zscale = min(2.5, (cell_w - 66) / max(1, crop.width), (cell_h - 14) / max(1, crop.height))
            zw, zh = max(1, int(round(crop.width * zscale))), max(1, int(round(crop.height * zscale)))
            backing = Image.new("RGBA", (zw, zh), (235, 235, 240, 255))
            backing.alpha_composite(crop.resize((zw, zh), Image.Resampling.LANCZOS))
            z_canvas.alpha_composite(backing, (cx0 + 56, cy0 + (cell_h - zh) // 2))
        zoom_rel = f"som_sheets/som_zoom_{safe_name}"
        z_canvas.convert("RGB").save(os.path.join(work_dir, zoom_rel))
        out_paths.append(zoom_rel)

    return out_paths


def cmd_scan(args: argparse.Namespace) -> None:
    t0 = time.perf_counter()
    input_root, work_dir = os.path.abspath(args.input), os.path.abspath(args.out)
    os.makedirs(work_dir, exist_ok=True)
    font_path = resolve_cjk_font_path("sans")
    include_kws = tuple(k.strip().lower() for k in (args.include or "").split(",") if k.strip()) or DEFAULT_INCLUDE_KEYWORDS
    max_images = max(0, int(args.max_images))

    buckets_by_kw: Dict[int, Dict[str, List[Tuple[str, str]]]] = defaultdict(lambda: defaultdict(list))
    total_matched = 0
    for dirpath, dirnames, filenames in os.walk(input_root):
        dirnames[:] = [d for d in sorted(dirnames) if not (d.lower() in EXCLUDE_DIR_KEYWORDS and d.lower() not in include_kws)]
        for fn in sorted(filenames):
            if not fn.lower().endswith(SUPPORTED_IMAGE_EXTS):
                continue
            abs_p = os.path.join(dirpath, fn)
            rel = os.path.relpath(abs_p, input_root).replace("\\", "/")
            rel_low = rel.lower()
            matched_kw_idx = next((i for i, kw in enumerate(include_kws) if kw in rel_low), -1)
            if matched_kw_idx >= 0:
                buckets_by_kw[matched_kw_idx][os.path.dirname(rel) or "."].append((rel, abs_p))
                total_matched += 1

    kw_queues = [
        {"kw_idx": kw_idx, "dir_cursor": 0, "dirs": [{"dir": d, "items": sorted(dir_map[d]), "pos": 0} for d in sorted(dir_map)]}
        for kw_idx, dir_map in sorted(buckets_by_kw.items())
    ]

    def _pop_next(q_obj: Dict[str, Any]) -> Optional[Tuple[str, str]]:
        dirs = q_obj["dirs"]
        for _ in range(len(dirs)):
            d_idx = q_obj["dir_cursor"] % len(dirs)
            q_obj["dir_cursor"] = (d_idx + 1) % len(dirs)
            entry = dirs[d_idx]
            if entry["pos"] < len(entry["items"]):
                item = entry["items"][entry["pos"]]
                entry["pos"] += 1
                return item
        return None

    candidates: List[Tuple[str, Image.Image]] = []
    skipped_unreadable = 0
    active_kw = list(kw_queues)
    while len(candidates) < max_images and active_kw:
        next_active: List[Dict[str, Any]] = []
        for q_obj in active_kw:
            if len(candidates) >= max_images:
                next_active.append(q_obj)
                continue
            while (item := _pop_next(q_obj)) is not None:
                rel, abs_p = item
                im = try_open_rgba(abs_p)
                if im is None:
                    skipped_unreadable += 1
                    continue
                if im.width <= 4 or im.height <= 4:
                    continue
                candidates.append((rel, im))
                next_active.append(q_obj)
                break
        active_kw = next_active

    omitted_by_dir: Dict[str, int] = {}
    for q_obj in kw_queues:
        for entry in q_obj["dirs"]:
            rem = len(entry["items"]) - entry["pos"]
            if rem > 0:
                omitted_by_dir[entry["dir"]] = omitted_by_dir.get(entry["dir"], 0) + rem
    omitted_by_dir = dict(sorted(omitted_by_dir.items()))
    truncated = bool(omitted_by_dir)

    assets: List[Dict[str, Any]] = []
    panel_groups: Dict[str, List[Tuple[str, np.ndarray]]] = defaultdict(list)
    for rel, im in candidates:
        arr = np.array(im)
        h, w = arr.shape[:2]
        if w >= 640 and h >= 360:
            panel_groups[f"{os.path.dirname(rel) or 'root'}_{w}x{h}"].append((rel, arr))
        else:
            ms = detect_multistate(arr)
            assets.append(analyze_multistate_button(rel, arr, ms) if ms else analyze_single_overlay(rel, arr))
    for gkey, group in panel_groups.items():
        assets.extend(analyze_shared_panels(group, work_dir, gkey))

    assets.sort(key=lambda a: a["rel"])
    som_sheets = build_som_sheets(input_root, work_dir, assets, font_path)
    region_count = sum(len(a.get("regions", [])) for a in assets)

    manifest_path = os.path.join(work_dir, "manifest.json")
    _write_json(manifest_path, {
        "schema": 1, "input_root": input_root, "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "asset_count": len(assets), "region_count": region_count, "skipped_unreadable": skipped_unreadable,
        "total_matched": total_matched, "truncated": truncated, "omitted_by_dir": omitted_by_dir,
        "som_sheets": som_sheets, "assets": assets,
    })
    regions_index_path = os.path.join(work_dir, "regions_index.json")
    _write_json(regions_index_path, [
        {"id": r["id"], "file": a["rel"], "kind": a["kind"], "max_w_px": r["max_w"], "target_h_px": r["target_h"]}
        for a in assets for r in a.get("regions", [])
    ])
    print(json.dumps({
        "ok": True, "elapsed_ms": int((time.perf_counter() - t0) * 1000),
        "input_root": input_root, "work_dir": work_dir, "manifest": manifest_path,
        "regions_index": regions_index_path, "asset_count": len(assets), "region_count": region_count,
        "skipped_unreadable": skipped_unreadable, "total_matched": total_matched,
        "truncated": truncated, "omitted_by_dir": omitted_by_dir,
        "som_sheets": [os.path.join(work_dir, p) for p in som_sheets],
    }, ensure_ascii=False, indent=2))


def render_text_4x(
    text: str,
    max_w: int,
    target_h: int,
    fill_rgb: Tuple[int, int, int],
    stroke_rgb: Optional[Tuple[int, int, int]],
    stroke_w: float,
    glow_rgb: Optional[Tuple[int, int, int]],
    glow_radius: float,
    font_path: str,
    weight: int,
    align: str,
    canvas_w: int,
    canvas_h: int,
    letter_spacing: float = 0.25,
    vertical: bool = False,
) -> Tuple[Image.Image, bool]:
    """Deterministic 4x supersampled CJK text renderer. Returns (image, was_compressed)."""
    S = 4
    cw, ch = max(8, int(canvas_w)) * S, max(8, int(canvas_h)) * S
    sw_s = int(round(stroke_w * S)) if (stroke_rgb and stroke_w > 0) else 0
    margin_s = int(round((stroke_w + glow_radius) * S)) * 2 + 2
    step_sp = int(round(letter_spacing * S))

    def measure(font: ImageFont.FreeTypeFont) -> Tuple[int, int, int, int]:
        if vertical:
            bbs = [font.getbbox(c, stroke_width=sw_s) for c in text]
            return (max((b[2] - b[0] for b in bbs), default=0), sum(b[3] - b[1] for b in bbs) + step_sp * max(0, len(bbs) - 1), 0, 0)
        if letter_spacing == 0 or len(text) <= 1:
            bb = font.getbbox(text, stroke_width=sw_s)
            return (bb[2] - bb[0], bb[3] - bb[1], bb[0], bb[1])
        bbs = [font.getbbox(c, stroke_width=sw_s) for c in text]
        min_y, max_y = min(b[1] for b in bbs), max(b[3] for b in bbs)
        return (sum(b[2] - b[0] for b in bbs) + step_sp * (len(bbs) - 1), max_y - min_y, 0, min_y)

    init_size = max(8 * S, int(round(target_h * S * 0.96)))
    size = init_size
    limit_w, limit_h = max(8, int(max_w) * S - margin_s), max(8, int(canvas_h) * S - int(round(stroke_w * S)))
    while size > 7 * S:
        tw, th, bx, by = measure(load_font(font_path, size, weight))
        if tw <= limit_w and th <= limit_h:
            break
        size -= 2

    compressed = size < int(init_size * 0.72)
    font = load_font(font_path, size, weight)
    tw, th, bx, by = measure(font)
    pad_s = int(round((stroke_w + glow_radius) * S)) + 1
    ox = (cw - tw) // 2 if align == "center" else (cw - tw - pad_s if align == "right" else pad_s)
    oy = (ch - th) // 2 - by

    def draw_text_into(draw: ImageDraw.ImageDraw, fill, sw=0, sfill=None):
        if vertical:
            cy = (ch - th) // 2
            for ch_c in text:
                bb = font.getbbox(ch_c, stroke_width=sw_s)
                draw.text(((cw - (bb[2] - bb[0])) // 2 - bb[0], cy - bb[1]), ch_c, font=font, fill=fill, stroke_width=sw, stroke_fill=sfill)
                cy += (bb[3] - bb[1]) + step_sp
        elif letter_spacing == 0 or len(text) <= 1:
            draw.text((ox - bx, oy), text, font=font, fill=fill, stroke_width=sw, stroke_fill=sfill)
        else:
            cx = ox
            for ch_c in text:
                bb = font.getbbox(ch_c, stroke_width=sw_s)
                draw.text((cx - bb[0], oy), ch_c, font=font, fill=fill, stroke_width=sw, stroke_fill=sfill)
                cx += (bb[2] - bb[0]) + step_sp

    # Pre-fill transparent pixels with layer RGB (alpha=0) so blur/Lanczos never bleed black fringing.
    layer = Image.new("RGBA", (cw, ch), (*fill_rgb, 0))

    def _add_layer(rgb: Tuple[int, int, int], alpha_v: int, sw: int = 0, blur_r: float = 0.0):
        nonlocal layer
        sub = Image.new("RGBA", (cw, ch), (*rgb, 0))
        draw_text_into(ImageDraw.Draw(sub), (*rgb, alpha_v), sw=sw, sfill=((*rgb, alpha_v) if sw > 0 else None))
        if blur_r > 0:
            sub = sub.filter(ImageFilter.GaussianBlur(radius=blur_r))
        layer = Image.alpha_composite(layer, sub)

    if glow_rgb and glow_radius > 0:
        _add_layer(glow_rgb, 240, sw=max(1, int(round((stroke_w + 1.4) * S))), blur_r=glow_radius * S)
    if sw_s > 0 and stroke_rgb:
        _add_layer(stroke_rgb, 255, sw=sw_s)
    _add_layer(fill_rgb, 255)
    return layer.resize((cw // S, ch // S), Image.Resampling.LANCZOS), compressed


def _compute_sibling_button_target_heights(
    manifest: Dict[str, Any], plan_by_id: Dict[str, Dict[str, Any]]
) -> Dict[str, int]:
    """Harmonize target_h across single-region sibling menu buttons in the same directory & kind."""
    groups: Dict[Tuple[str, str], List[Dict[str, Any]]] = defaultdict(list)
    for asset in manifest.get("assets", []):
        kind = str(asset.get("kind", ""))
        regs = asset.get("regions", [])
        if kind not in ("multistate_transparent", "multistate_panel") or len(regs) != 1:
            continue
        reg = regs[0]
        entry = plan_by_id.get(reg["id"])
        if not entry or str(entry.get("action", "keep")).strip().lower() != "translate" or not str(entry.get("zh", "")).strip() or "font_scale" in entry:
            continue
        groups[(os.path.dirname(str(asset.get("rel", "")).replace("\\", "/")) or ".", kind)].append(reg)

    harmonized: Dict[str, int] = {}
    for regs in groups.values():
        if len(regs) < 2:
            continue
        heights = sorted(int(r.get("target_h", 0)) for r in regs if int(r.get("target_h", 0)) > 0)
        if len(heights) < 2 or heights[0] <= 0 or (heights[-1] / float(heights[0])) > 1.45:
            continue
        base_h = max(9, int(round(float(np.percentile(heights, 25)))))
        for reg in regs:
            ebox = reg.get("erase_box", [0, 0, 0, base_h])
            ebox_h = max(9, int(ebox[3]) - int(ebox[1])) if len(ebox) == 4 else base_h
            harmonized[str(reg["id"])] = max(9, min(base_h, ebox_h))
    return harmonized


def _parse_plan_by_id(plan: Any) -> Dict[str, Dict[str, Any]]:
    plan_by_id: Dict[str, Dict[str, Any]] = {}
    if isinstance(plan, list):
        for item in plan:
            if isinstance(item, dict) and item.get("id"):
                plan_by_id[str(item["id"])] = item
    elif isinstance(plan, dict):
        for key in ("items", "regions"):
            val = plan.get(key)
            if isinstance(val, list):
                for item in val:
                    if isinstance(item, dict) and item.get("id"):
                        plan_by_id[str(item["id"])] = item
            elif isinstance(val, dict):
                for rid, entry in val.items():
                    if isinstance(entry, dict):
                        plan_by_id[str(rid)] = {"id": str(rid), **entry}
        if not plan_by_id:
            for rid, entry in plan.items():
                if "#" in str(rid) and isinstance(entry, dict):
                    plan_by_id[str(rid)] = {"id": str(rid), **entry}
    return plan_by_id


def cmd_render(args: argparse.Namespace) -> None:
    t0 = time.perf_counter()
    work_dir = os.path.abspath(args.work)
    manifest_path = os.path.join(work_dir, "manifest.json")
    if not os.path.isfile(manifest_path):
        raise FileNotFoundError(f"manifest.json not found in {work_dir}; run `scan` first.")

    manifest = _read_json(manifest_path)
    plan = _read_json(os.path.abspath(args.plan))
    input_root = manifest["input_root"]
    plan_dict = plan if isinstance(plan, dict) else {}
    cli_font = (getattr(args, "font", None) or "").strip()
    cli_font_style = (getattr(args, "font_style", None) or "").strip()
    if cli_font and os.path.isfile(cli_font):
        explicit_font: Optional[str] = cli_font
        font_style = cli_font_style or str(plan_dict.get("font_style") or "sans")
    else:
        font_style = cli_font_style or cli_font or str(plan_dict.get("font_style") or "sans")
        explicit_font = plan_dict["font_path"] if isinstance(plan_dict.get("font_path"), str) and plan_dict.get("font_path") else None
    font_path = resolve_cjk_font_path(font_style, explicit_font)

    plan_by_id = _parse_plan_by_id(plan)
    all_manifest_ids = {reg["id"] for a in manifest.get("assets", []) for reg in a.get("regions", [])}
    unknown_ids = sorted(rid for rid in plan_by_id if rid not in all_manifest_ids)
    warnings = [f"Plan contains {len(unknown_ids)} region ID(s) not in manifest: {unknown_ids[:8]}"] if unknown_ids else []

    out_root = os.path.abspath(args.out) if getattr(args, "out", None) else os.path.join(work_dir, "output")
    preview_root = os.path.abspath(args.preview) if getattr(args, "preview", None) else os.path.join(work_dir, "preview")
    os.makedirs(out_root, exist_ok=True)
    os.makedirs(preview_root, exist_ok=True)

    rendered_files: List[Dict[str, Any]] = []
    skipped_logos: List[Dict[str, Any]] = []
    sibling_target_heights = _compute_sibling_button_target_heights(manifest, plan_by_id)

    for asset in manifest.get("assets", []):
        rel = asset["rel"]
        active_edits = []
        for reg in asset.get("regions", []):
            entry = plan_by_id.get(reg["id"])
            if not entry:
                continue
            action = str(entry.get("action", "keep")).strip().lower()
            if action == "translate" and str(entry.get("zh", "")).strip():
                active_edits.append((reg, entry))
            elif action in ("skip_artistic_logo", "artistic_logo"):
                skipped_logos.append({"id": reg["id"], "file": rel, "note": entry.get("note", "")})
        if not active_edits:
            continue

        orig_path = os.path.join(input_root, rel)
        im = try_open_rgba(orig_path)
        if im is None:
            warnings.append(f"Could not open original image: {rel}")
            continue

        arr = np.array(im)
        ms = asset.get("multistate")
        states = ms["states"] if ms else 1
        cbg_path = os.path.join(work_dir, asset["clean_bg_rel"]) if asset.get("clean_bg_rel") else ""
        clean_bg_arr = np.array(Image.open(cbg_path).convert("RGBA")) if (cbg_path and os.path.isfile(cbg_path)) else None

        out_im = Image.new("RGBA", (im.width, im.height), (0, 0, 0, 0))
        compressed_ids: List[str] = []

        for s in range(states):
            frame_arr = slice_frame(arr, ms, s).copy()
            fh, fw = frame_arr.shape[:2]

            for reg, _ in active_edits:
                ex0, ey0, ex1, ey1 = reg["erase_box"]
                ex0, ey0, ex1, ey1 = max(0, ex0), max(0, ey0), min(fw, ex1), min(fh, ey1)
                styles = reg.get("state_styles", [])
                st = styles[s] if s < len(styles) else (styles[0] if styles else {})
                emode = st.get("erase_mode", "transparent")
                has_bg = isinstance(st.get("bg_rgba"), list) and len(st["bg_rgba"]) == 4
                if emode == "clean_bg" and clean_bg_arr is not None:
                    frame_arr[ey0:ey1, ex0:ex1] = clean_bg_arr[ey0:ey1, ex0:ex1]
                elif emode == "row_interp" and has_bg:
                    bg_ref = np.array(st["bg_rgba"], dtype=np.float32)
                    t_vals = np.linspace(0.0, 1.0, max(1, ex1 - ex0), dtype=np.float32)[:, None]

                    def _side_med(seg: np.ndarray):
                        cand = seg.astype(np.float32)
                        ok = cand[np.abs(cand - bg_ref).max(axis=1) <= 32.0]
                        return np.median(ok, axis=0) if len(ok) > 0 else None

                    for ry in range(ey0, ey1):
                        l_px = _side_med(frame_arr[ry, max(0, ex0 - 4):ex0]) if ex0 >= 2 else None
                        r_px = _side_med(frame_arr[ry, ex1:min(fw, ex1 + 4)]) if ex1 <= fw - 2 else None
                        if l_px is None and r_px is None:
                            l_px = r_px = bg_ref
                        elif l_px is None:
                            l_px = r_px
                        elif r_px is None:
                            r_px = l_px
                        frame_arr[ry, ex0:ex1] = np.clip(np.round(l_px * (1.0 - t_vals) + r_px * t_vals), 0, 255).astype(np.uint8)
                elif emode == "solid" and has_bg:
                    frame_arr[ey0:ey1, ex0:ex1] = np.array(st["bg_rgba"], dtype=np.uint8)
                else:
                    frame_arr[ey0:ey1, ex0:ex1] = 0

            frame_im = Image.fromarray(frame_arr, "RGBA")
            for reg, entry in active_edits:
                ex0, ey0, ex1, ey1 = reg["erase_box"]
                ex0, ey0, ex1, ey1 = max(0, ex0), max(0, ey0), min(fw, ex1), min(fh, ey1)
                styles = reg.get("state_styles", [])
                st = styles[s] if s < len(styles) else (styles[0] if styles else {})
                scale = float(entry.get("font_scale", 1.0))
                base_target_h = sibling_target_heights.get(reg["id"], reg["target_h"]) if "font_scale" not in entry else reg["target_h"]
                target_h = max(9, int(round(base_target_h * scale)))
                max_w = max(12, int(entry.get("max_w", reg["max_w"])))
                stroke_w = float(entry.get("stroke_width", st.get("stroke_w", 0.0)))

                rendered_patch, was_comp = render_text_4x(
                    text=str(entry["zh"]).strip(), max_w=max_w, target_h=target_h,
                    fill_rgb=tuple(st.get("ink_rgb", [76, 54, 100])),
                    stroke_rgb=tuple(st["stroke_rgb"]) if st.get("stroke_rgb") else None, stroke_w=stroke_w,
                    glow_rgb=tuple(st["glow_rgb"]) if st.get("glow_rgb") else None,
                    glow_radius=float(st.get("glow_radius", 0.0)), font_path=font_path,
                    weight=int(entry.get("weight", 700 if stroke_w >= 1.2 else 650)),
                    align=str(entry.get("align", reg.get("align", "left"))),
                    canvas_w=max(max_w, ex1 - ex0), canvas_h=max(target_h + 2, ey1 - ey0),
                    letter_spacing=0.3 if max_w >= 68 else 0.05, vertical=bool(entry.get("vertical", False)),
                )
                if was_comp and s == 0:
                    compressed_ids.append(reg["id"])
                px = max(0, min(fw - 1, int(reg.get("render_x", ex0)) + int(entry.get("dx", 0))))
                py = max(0, min(fh - 1, ey0 + int(entry.get("dy", 0))))
                if px + rendered_patch.width > fw or py + rendered_patch.height > fh:
                    rendered_patch = rendered_patch.crop((0, 0, max(1, fw - px), max(1, fh - py)))
                frame_im.alpha_composite(rendered_patch, (px, py))

            if ms:
                out_im.paste(frame_im, (0, s * ms["frame_h"]) if ms["axis"] == "vertical" else (s * ms["frame_w"], 0))
            else:
                out_im = frame_im

        dest_path = os.path.join(out_root, rel)
        os.makedirs(os.path.dirname(dest_path), exist_ok=True)
        with Image.open(orig_path) as orig_raw:
            (out_im.convert("RGB") if orig_raw.mode == "RGB" else out_im).save(dest_path)
        rendered_files.append({
            "rel": rel, "kind": asset["kind"], "states": states,
            "translated_regions": len(active_edits), "compressed_ids": compressed_ids, "output_path": dest_path,
        })

    for stale_fn in os.listdir(preview_root):
        if stale_fn.startswith(("compare_buttons_", "compare_panel_")) and stale_fn.endswith(SUPPORTED_IMAGE_EXTS):
            try:
                os.remove(os.path.join(preview_root, stale_fn))
            except OSError:
                pass

    preview_paths: List[str] = []
    preview_coverage: Dict[str, List[str]] = {}
    hdr_font, lbl_font = load_font(font_path, 14, weight=700), load_font(font_path, 12, weight=600)
    panel_rendered = [f for f in rendered_files if f["kind"] in PANEL_ASSET_KINDS]
    small_rendered = [f for f in rendered_files if f["kind"] not in PANEL_ASSET_KINDS]

    if small_rendered:
        cols, cw, ch, per_board = 3, 400, 210, 9
        total_pages = (len(small_rendered) + per_board - 1) // per_board
        for p_idx in range(0, len(small_rendered), per_board):
            chunk = small_rendered[p_idx:p_idx + per_board]
            page_num = p_idx // per_board + 1
            rows = (len(chunk) + cols - 1) // cols
            board = Image.new("RGBA", (cols * cw + 24, rows * ch + 46), (24, 26, 32, 255))
            d = ImageDraw.Draw(board)
            page_tag = f" [{page_num}/{total_pages}]" if total_pages > 1 else ""
            d.text((16, 12), f"UI 按钮汉化对比（左/上：原版日文 ｜ 右/下：汉化成品）{page_tag}", font=hdr_font, fill=(235, 240, 252, 255))
            covered_rels: List[str] = []
            for i, info in enumerate(chunk):
                r, c = divmod(i, cols)
                x0, y0 = 12 + c * cw, 40 + r * ch
                d.rectangle([x0 + 4, y0 + 4, x0 + cw - 4, y0 + ch - 4], fill=(32, 35, 43, 255), outline=(72, 78, 92, 255))
                d.text((x0 + 12, y0 + 10), info["rel"], font=lbl_font, fill=(210, 220, 238, 255))
                o_im, l_im = try_open_rgba(os.path.join(input_root, info["rel"])), try_open_rgba(info["output_path"])
                if not o_im or not l_im:
                    continue
                covered_rels.append(info["rel"])
                stack_v = o_im.width > o_im.height * 2.5
                scale = min(1.5, (cw - 24) / max(1, o_im.width), (ch - 56) / max(1, o_im.height * 2)) if stack_v else min(1.5, (cw - 40) / max(1, o_im.width * 2), (ch - 48) / max(1, o_im.height))
                nw, nh = max(1, int(o_im.width * scale)), max(1, int(o_im.height * scale))
                gx = x0 + (cw - (nw if stack_v else nw * 2 + 12)) // 2
                gy = y0 + 34 + (ch - 44 - (nh * 2 + 8 if stack_v else nh)) // 2
                for j, pim in enumerate((o_im, l_im)):
                    _paste_on_checker(board, pim, nw, nh, (gx, gy + j * (nh + 8)) if stack_v else (gx + j * (nw + 12), gy))
            p_path = os.path.join(preview_root, f"compare_buttons_{page_num}.png")
            board.convert("RGB").save(p_path)
            preview_paths.append(p_path)
            preview_coverage[p_path] = covered_rels

    for info in panel_rendered:
        o_im, l_im = try_open_rgba(os.path.join(input_root, info["rel"])), try_open_rgba(info["output_path"])
        if not o_im or not l_im:
            continue
        tw = 620
        th = max(1, int(o_im.height * (tw / o_im.width)))
        board = Image.new("RGBA", (tw * 2 + 36, th + 54), (24, 26, 32, 255))
        ImageDraw.Draw(board).text((16, 14), f"面板汉化对比：{info['rel']}（左：原版 ｜ 右：汉化成品）", font=hdr_font, fill=(235, 240, 252, 255))
        board.alpha_composite(o_im.resize((tw, th), Image.Resampling.LANCZOS), (12, 42))
        board.alpha_composite(l_im.resize((tw, th), Image.Resampling.LANCZOS), (tw + 24, 42))
        safe = info["rel"].replace("/", "_").replace("\\", "_")
        if not safe.lower().endswith(".png"):
            safe = f"{os.path.splitext(safe)[0]}.png"
        p_path = os.path.join(preview_root, f"compare_panel_{safe}")
        board.convert("RGB").save(p_path)
        preview_paths.append(p_path)
        preview_coverage[p_path] = [info["rel"]]

    report = {
        "ok": True, "elapsed_ms": int((time.perf_counter() - t0) * 1000), "font_used": font_path,
        "rendered_count": len(rendered_files), "rendered_files": rendered_files,
        "skipped_artistic_logos": skipped_logos,
        "compressed_regions": [cid for rf in rendered_files for cid in rf["compressed_ids"]],
        "warnings": warnings, "preview_images": preview_paths, "preview_coverage": preview_coverage,
        "output_dir": out_root,
    }
    _write_json(os.path.join(work_dir, "render_report.json"), report)
    print(json.dumps(report, ensure_ascii=False, indent=2))


def _safe_relpath(target: str, base: str, fallback: str) -> str:
    try:
        rel_p = os.path.relpath(target, base).replace("\\", "/")
        return rel_p if not rel_p.startswith("..") else fallback
    except ValueError:
        return fallback


def cmd_stage(args: argparse.Namespace) -> None:
    work_dir = os.path.abspath(args.work)
    src_root = os.path.join(work_dir, "output")
    dest_root = os.path.abspath(args.dest)
    install_prefix = "/".join(
        part for part in (getattr(args, "install_prefix", "") or "").replace("\\", "/").strip("/").split("/")
        if part and part not in (".", "..")
    )
    manifest_out = getattr(args, "manifest_out", "") or ""
    workspace_root = os.path.abspath(getattr(args, "workspace", "") or os.getcwd())

    regions_by_rel: Dict[str, int] = {}
    report_path = os.path.join(work_dir, "render_report.json")
    if os.path.isfile(report_path):
        try:
            rep = _read_json(report_path)
            if isinstance(rep.get("output_dir"), str) and rep["output_dir"] and os.path.isdir(rep["output_dir"]):
                src_root = os.path.abspath(rep["output_dir"])
            for item in rep.get("rendered_files", []):
                if isinstance(item, dict) and item.get("rel"):
                    regions_by_rel[str(item["rel"]).replace("\\", "/")] = int(item.get("translated_regions", 0))
        except Exception:
            pass
    if not os.path.isdir(src_root):
        raise FileNotFoundError(f"Rendered output directory not found: {src_root}; run `render` first.")

    input_root_rel = ""
    scan_manifest_path = os.path.join(work_dir, "manifest.json")
    if os.path.isfile(scan_manifest_path):
        try:
            ir = _read_json(scan_manifest_path).get("input_root", "")
            if isinstance(ir, str) and ir:
                input_root_rel = _safe_relpath(ir, workspace_root, "")
        except Exception:
            pass

    copied: List[str] = []
    manifest_entries: List[Dict[str, Any]] = []
    for dirpath, _, filenames in os.walk(src_root):
        for fn in sorted(filenames):
            src_p = os.path.join(dirpath, fn)
            rel = os.path.relpath(src_p, src_root).replace("\\", "/")
            install_rel = f"{install_prefix}/{rel}" if install_prefix else rel
            dst_p = os.path.join(dest_root, *(p for p in install_rel.split("/") if p and p not in (".", "..")))
            os.makedirs(os.path.dirname(dst_p), exist_ok=True)
            shutil.copy2(src_p, dst_p)
            copied.append(install_rel)
            with open(dst_p, "rb") as bf:
                raw = bf.read()
            entry: Dict[str, Any] = {
                "rel": rel, "install_rel": install_rel,
                "staged_rel": _safe_relpath(dst_p, workspace_root, install_rel),
                "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw),
            }
            if rel in regions_by_rel:
                entry["translated_regions"] = regions_by_rel[rel]
            manifest_entries.append(entry)

    manifest_written = None
    total_manifest_entries = len(manifest_entries)
    if manifest_out:
        manifest_abs = os.path.abspath(manifest_out)
        os.makedirs(os.path.dirname(manifest_abs), exist_ok=True)
        merged_entries = manifest_entries
        if getattr(args, "append", False) and os.path.isfile(manifest_abs):
            try:
                prev = _read_json(manifest_abs)
                prev_entries = prev.get("entries", []) if isinstance(prev, dict) else []
                by_key = {
                    str(item["install_rel"]).replace("\\", "/").lower(): item
                    for item in prev_entries if isinstance(item, dict) and item.get("install_rel")
                }
                for item in manifest_entries:
                    by_key[str(item["install_rel"]).replace("\\", "/").lower()] = item
                merged_entries = sorted(by_key.values(), key=lambda x: str(x.get("install_rel", "")).lower())
            except Exception:
                merged_entries = manifest_entries
        total_manifest_entries = len(merged_entries)
        _write_json(manifest_abs, {
            "schema": 1, "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "input_root_rel": input_root_rel, "install_prefix": install_prefix, "entries": merged_entries,
        })
        manifest_written = manifest_abs

    out_summary: Dict[str, Any] = {
        "ok": True, "staged_count": len(copied), "total_manifest_entries": total_manifest_entries,
        "dest_dir": dest_root, "files": copied,
    }
    if manifest_written:
        out_summary.update({
            "manifest_path": manifest_written,
            "install_prefix": install_prefix,
            "auto_merged_by": [
                "vn_adapter_run(build_patch)", "vn_adapter_verify",
                "vn_smoke_live(preTranslateProbe=true)", "vn_writeback",
            ],
            "note": (
                "Staged UI assets recorded in manifest_path are automatically merged by Paper Cup during "
                "build_patch, vn_adapter_verify, vn_smoke_live(preTranslateProbe=true), and vn_writeback."
            ),
        })
    print(json.dumps(out_summary, ensure_ascii=False, indent=2))


def main() -> None:
    parser = argparse.ArgumentParser(description="Generic VN UI Image Localization CLI (Set-of-Mark + 4x Render)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_scan = sub.add_parser("scan", help="Scan unpacked UI images and generate Set-of-Mark numbered sheets")
    p_scan.add_argument("--input", required=True)
    p_scan.add_argument("--out", required=True)
    p_scan.add_argument("--include", default="")
    p_scan.add_argument("--max-images", type=int, default=120)

    p_render = sub.add_parser("render", help="Render localized UI PNGs and comparison previews from translations JSON")
    p_render.add_argument("--work", required=True)
    p_render.add_argument("--plan", "--translations", dest="plan", required=True)
    p_render.add_argument("--font", default=None)
    p_render.add_argument("--font-style", dest="font_style", default=None)
    p_render.add_argument("--out", default=None)
    p_render.add_argument("--preview", default=None)

    p_stage = sub.add_parser("stage", help="Stage rendered PNGs into an isolated patch/overlay staging directory")
    p_stage.add_argument("--work", required=True)
    p_stage.add_argument("--dest", required=True)
    p_stage.add_argument("--install-prefix", default="")
    p_stage.add_argument("--manifest-out", default="")
    p_stage.add_argument("--workspace", default="")
    p_stage.add_argument("--append", action="store_true")

    args = parser.parse_args()
    {"scan": cmd_scan, "render": cmd_render, "stage": cmd_stage}[args.cmd](args)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""
Generic Visual Novel UI Image Localization CLI (Set-of-Mark Scan + Deterministic 4x Render).

Engine-agnostic, zero-hardcoding pipeline for localizing bitmap UI assets
(Title menus, Config panels, Save/Load, Backlog, System buttons, etc.):
  1. `scan`   : Discover candidate UI images, detect multi-state button sprite sheets
                (vertical/horizontal 2..4 states), recover clean shared panel backgrounds
                across sibling tabs, extract exact pixel bounding boxes & sampled colors,
                and emit Set-of-Mark (SoM) numbered annotation sheets for multimodal LLMs.
  2. `render` : Read a concise id -> {action, zh, ...} translation plan JSON (no pixel math
                required from the LLM), erase only `translate` regions while preserving
                borders/icons/English headers/alpha 100%, render crisp 4x supersampled CJK
                text locked across all button states, and output side-by-side comparison boards.
  3. `stage`  : Copy localized PNG outputs to an isolated staging directory (never mutating
                original game assets).
"""

import argparse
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

# Ensure UTF-8 stdout on Windows consoles
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

DEFAULT_INCLUDE_KEYWORDS = (
    "title",
    "conf",
    "config",
    "option",
    "setting",
    "menu",
    "sys",
    "system",
    "ui",
    "save",
    "load",
    "dialog",
    "dlg",
    "msg",
    "mw",
    "blog",
    "backlog",
    "extra",
    "gallery",
    "button",
    "btn",
    "bt_",
    "tab",
    "caution",
    "notice",
    "warn",
    "guide",
    "manual",
)

EXCLUDE_DIR_KEYWORDS = (
    "cg",
    "ev",
    "event",
    "stand",
    "chara",
    "char",
    "face",
    "fg",
    "bgm",
    "se",
    "voice",
    "movie",
    "video",
    "thumb",
    "thumbnail",
    "effect",
    "eff",
    "line",
    "mask",
)

SUPPORTED_IMAGE_EXTS = (".png", ".bmp", ".webp")
PANEL_ASSET_KINDS = ("fullscreen_panel", "single_panel")

# Font discovery (read-only lookup of common system CJK fonts; never writes outside workspace)
CJK_FONT_CANDIDATES = {
    "sans": [
        r"C:\Windows\Fonts\NotoSansSC-VF.ttf",
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\Dengb.ttf",
        r"C:\Windows\Fonts\simhei.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
        "/usr/share/fonts/truetype/noto/NotoSansSC-Bold.ttf",
        "/System/Library/Fonts/PingFang.ttc",
    ],
    "serif": [
        r"C:\Windows\Fonts\NotoSerifSC-VF.ttf",
        r"C:\Windows\Fonts\STZHONGS.TTF",
        r"C:\Windows\Fonts\simsun.ttc",
        "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc",
        "/System/Library/Fonts/Songti.ttc",
    ],
    "round": [
        r"C:\Windows\Fonts\NotoSansSC-VF.ttf",
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\SIMYOU.TTF",
    ],
}


def resolve_cjk_font_path(style: str = "sans", explicit_path: Optional[str] = None) -> str:
    if explicit_path and os.path.isfile(explicit_path):
        return explicit_path
    bucket = CJK_FONT_CANDIDATES.get(style.lower(), CJK_FONT_CANDIDATES["sans"])
    for p in bucket:
        if os.path.isfile(p):
            return p
    for b in CJK_FONT_CANDIDATES.values():
        for p in b:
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
                        lo = ax.get("minimum", 100)
                        hi = ax.get("maximum", 900)
                        axis_vals.append(max(lo, min(hi, weight)))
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


def find_1d_runs(mask_1d: np.ndarray, min_gap: int = 1, min_len: int = 1) -> List[Tuple[int, int]]:
    idx = np.where(mask_1d)[0]
    if len(idx) == 0:
        return []
    runs: List[Tuple[int, int]] = []
    start = int(idx[0])
    prev = int(idx[0])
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
    gray = 0.299 * rgba[:, :, 0] + 0.587 * rgba[:, :, 1] + 0.114 * rgba[:, :, 2]
    feat = alpha * 0.65 + gray * alpha * 0.35

    def edge_map(im_f: np.ndarray) -> np.ndarray:
        gx = np.abs(np.diff(im_f, axis=1, prepend=im_f[:, :1]))
        gy = np.abs(np.diff(im_f, axis=0, prepend=im_f[:1, :]))
        return gx + gy

    def norm_corr(a: np.ndarray, b: np.ndarray) -> float:
        ac = a - a.mean()
        bc = b - b.mean()
        return float(np.sum(ac * bc) / ((float(np.linalg.norm(ac)) + 1e-6) * (float(np.linalg.norm(bc)) + 1e-6)))

    best = None
    for axis, dim in [("vertical", h), ("horizontal", w)]:
        for n in (3, 4, 2):
            if dim % n != 0:
                continue
            step = dim // n
            if step < 10:
                continue
            # Avoid misclassifying single non-button illustrations as split frames
            other_dim = w if axis == "vertical" else h
            if axis == "vertical" and step > other_dim * 1.4:
                continue
            if axis == "horizontal" and step > other_dim * 4.5:
                continue

            if axis == "vertical":
                frames_feat = [feat[i * step:(i + 1) * step, :] for i in range(n)]
                frames_rgba = [rgba[i * step:(i + 1) * step, :, :] for i in range(n)]
                frames_gray = [gray[i * step:(i + 1) * step, :] for i in range(n)]
            else:
                frames_feat = [feat[:, i * step:(i + 1) * step] for i in range(n)]
                frames_rgba = [rgba[:, i * step:(i + 1) * step, :] for i in range(n)]
                frames_gray = [gray[:, i * step:(i + 1) * step] for i in range(n)]

            corrs = [norm_corr(frames_feat[0], f) for f in frames_feat[1:]]
            # Measure full RGBA difference (catches hue shifts with similar luminance, e.g. lavender -> amber)
            rgba_diffs = [float(np.mean(np.abs(frames_rgba[0] - fr))) for fr in frames_rgba[1:]]

            e0_feat = edge_map(frames_feat[0])
            edge_corrs = [norm_corr(e0_feat, edge_map(f)) for f in frames_feat[1:]]

            # Pure-luminance edge correlation on interior (robust when selected state adds a solid background plate!)
            pad_y = max(1, min(4, frames_gray[0].shape[0] // 8))
            pad_x = max(1, min(4, frames_gray[0].shape[1] // 8))
            e0_rgb = edge_map(frames_gray[0][pad_y:-pad_y, pad_x:-pad_x]) if frames_gray[0].shape[0] > 2 * pad_y and frames_gray[0].shape[1] > 2 * pad_x else edge_map(frames_gray[0])
            rgb_edge_corrs = [
                norm_corr(
                    e0_rgb,
                    edge_map(g[pad_y:-pad_y, pad_x:-pad_x]) if g.shape[0] > 2 * pad_y and g.shape[1] > 2 * pad_x else edge_map(g),
                )
                for g in frames_gray[1:]
            ]

            pair01_corr = corrs[0]
            min_corr = min(corrs)
            min_edge_corr = min(edge_corrs)
            min_rgb_edge_corr = min(rgb_edge_corrs)
            max_rgba_diff = max(rgba_diffs)

            matched = (
                (min_corr >= 0.72 and max_rgba_diff >= 0.003)
                or (min_corr >= 0.92 and min_edge_corr >= 0.90)
                or (n >= 3 and pair01_corr >= 0.90 and max(min_edge_corr, min_rgb_edge_corr) >= 0.42 and max_rgba_diff >= 0.004)
            )
            if matched:
                score = max(min_corr, min_edge_corr * 0.95, min_rgb_edge_corr * 0.95) + (0.04 if n == 3 else 0.02 if n == 4 else 0.0)
                if best is None or score > best["score"]:
                    best = {
                        "axis": axis,
                        "states": n,
                        "frame_w": w if axis == "vertical" else step,
                        "frame_h": step if axis == "vertical" else h,
                        "min_corr": round(min_corr, 3),
                        "min_edge_corr": round(min_edge_corr, 3),
                        "min_rgb_edge_corr": round(min_rgb_edge_corr, 3),
                        "max_diff": round(max_rgba_diff, 4),
                        "score": round(score, 4),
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
        return {"ink_rgb": [80, 60, 100], "stroke_rgb": None, "stroke_w": 0.0, "glow_rgb": None, "glow_radius": 0.0}

    cols = roi[strong][:, :3].astype(np.float32)
    lum = 0.299 * cols[:, 0] + 0.587 * cols[:, 1] + 0.114 * cols[:, 2]
    spread = float(np.percentile(lum, 90) - np.percentile(lum, 15))

    # Also detect soft outer halo (semi-transparent pixels around opaque stroke)
    halo_mask = (a >= 15) & (a <= 140)
    halo_ratio = float(halo_mask.sum()) / max(1.0, float(strong.sum()))

    if spread >= 42.0:
        # Two-tone text (core + contrasting stroke/halo)
        # Check border vs interior luminance to know whether stroke is lighter or darker than fill
        p15_idx = lum <= np.percentile(lum, 25)
        p85_idx = lum >= np.percentile(lum, 80)
        dark_rgb = np.median(cols[p15_idx], axis=0).astype(int).tolist()
        light_rgb = np.median(cols[p85_idx], axis=0).astype(int).tolist()

        # Heuristic: inspect outermost pixels (adjacent to alpha < 80) vs interior
        opaque = a > 160
        padded = np.pad(opaque, 1, mode="constant", constant_values=False)
        eroded = (
            padded[:-2, 1:-1]
            & padded[2:, 1:-1]
            & padded[1:-1, :-2]
            & padded[1:-1, 2:]
            & opaque
        )
        edge = opaque & (~eroded)
        if eroded.sum() >= 10 and edge.sum() >= 10:
            edge_lum = float(
                np.mean(
                    0.299 * roi[edge, 0] + 0.587 * roi[edge, 1] + 0.114 * roi[edge, 2]
                )
            )
            core_lum = float(
                np.mean(
                    0.299 * roi[eroded, 0] + 0.587 * roi[eroded, 1] + 0.114 * roi[eroded, 2]
                )
            )
            if edge_lum > core_lum + 12:
                # Darker core with lighter halo/outline (e.g., dark/pink text with soft white glow).
                # When a genuine semi-transparent outer halo is present, render it strictly as a
                # soft blurred glow behind crisp solid ink (stroke_w=0) so thin fonts never turn hollow.
                if halo_ratio > 0.30:
                    return {
                        "ink_rgb": dark_rgb,
                        "stroke_rgb": None,
                        "stroke_w": 0.0,
                        "glow_rgb": light_rgb,
                        "glow_radius": 1.6,
                    }
                return {
                    "ink_rgb": dark_rgb,
                    "stroke_rgb": light_rgb,
                    "stroke_w": 0.65,
                    "glow_rgb": None,
                    "glow_radius": 0.0,
                }
            elif core_lum > edge_lum + 12:
                # Bright core with dark outline (e.g., white text with dark purple stroke)
                return {
                    "ink_rgb": light_rgb,
                    "stroke_rgb": dark_rgb,
                    "stroke_w": 1.5,
                    "glow_rgb": None,
                    "glow_radius": 0.0,
                }

    med = np.median(cols, axis=0).astype(int).tolist()
    med_lum = float(0.299 * med[0] + 0.587 * med[1] + 0.114 * med[2])
    soft_glow_rgb = None
    soft_glow_radius = 0.0
    if halo_ratio > 0.35 and halo_mask.any():
        halo_rgb = np.median(roi[halo_mask][:, :3].astype(np.float32), axis=0).astype(int).tolist()
        halo_lum = float(0.299 * halo_rgb[0] + 0.587 * halo_rgb[1] + 0.114 * halo_rgb[2])
        if abs(halo_lum - med_lum) >= 35.0:
            soft_glow_rgb = halo_rgb
            soft_glow_radius = 1.4
    return {
        "ink_rgb": med,
        "stroke_rgb": None,
        "stroke_w": 0.0,
        "glow_rgb": soft_glow_rgb,
        "glow_radius": soft_glow_radius,
    }


def sample_solid_bg_text_style(roi: np.ndarray, bg_rgb: np.ndarray) -> Dict[str, Any]:
    """Sample text ink & optional outline inside a region over a known solid background color."""
    rgb = roi[:, :, :3].astype(np.float32)
    diff = np.abs(rgb - bg_rgb.astype(np.float32)).max(axis=2)
    fg = diff > 24
    if not fg.any():
        fg = diff > 14
    if not fg.any():
        return {"ink_rgb": [76, 54, 100], "stroke_rgb": None, "stroke_w": 0.0, "glow_rgb": None, "glow_radius": 0.0}

    cols = rgb[fg]
    lum_map = 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]
    lum = lum_map[fg]
    bg_lum = float(0.299 * bg_rgb[0] + 0.587 * bg_rgb[1] + 0.114 * bg_rgb[2])
    spread = float(np.percentile(lum, 92) - np.percentile(lum, 10))

    if spread >= 85.0:
        # True white-filled dark-outlined text (e.g. pill buttons or outlined keycap labels) has BOTH:
        # 1) a substantial bright core genuinely brighter than the surrounding background (not background bleed!), AND
        # 2) a substantial dark outline ring.
        bright_thresh = max(225.0, min(246.0, bg_lum + 10.0))
        bright_fg = fg & (lum_map >= bright_thresh)
        dark_fg = fg & (lum_map <= 145.0)
        fg_count = max(1, int(fg.sum()))
        if (bright_fg.sum() / fg_count) >= 0.12 and (dark_fg.sum() / fg_count) >= 0.15:
            p_dark = np.percentile(rgb[dark_fg], 35, axis=0).astype(int).tolist()
            p_light = np.percentile(rgb[bright_fg], 75, axis=0).astype(int).tolist()
            return {
                "ink_rgb": p_light,
                "stroke_rgb": p_dark,
                "stroke_w": 1.5,
                "glow_rgb": None,
                "glow_radius": 0.0,
            }

    if bg_lum > 128:
        ink = np.percentile(cols, 18, axis=0).astype(int).tolist()
    else:
        ink = np.percentile(cols, 82, axis=0).astype(int).tolist()
    return {
        "ink_rgb": ink,
        "stroke_rgb": None,
        "stroke_w": 0.0,
        "glow_rgb": None,
        "glow_radius": 0.0,
    }


def analyze_multistate_button(rel: str, arr: np.ndarray, ms: Dict[str, Any]) -> Dict[str, Any]:
    """Extract per-region bboxes & per-state styles for a multi-state button/tab sprite sheet."""
    states = ms["states"]
    fw, fh = ms["frame_w"], ms["frame_h"]
    frames = [slice_frame(arr, ms, s) for s in range(states)]
    f0 = frames[0]
    a0 = f0[:, :, 3]
    transparent_ratio_f0 = float(np.mean(a0 < 15))

    regions: List[Dict[str, Any]] = []

    if transparent_ratio_f0 >= 0.25:
        # Transparent-background button or tab (possibly with icon on left, and possibly solid plate in selected state!)
        col_has = (a0 > 20).any(axis=0)
        xruns = find_1d_runs(col_has, min_gap=3, min_len=2)
        # Detect standalone icon on left (narrower block separated by clear horizontal gap)
        tx0 = 0
        if len(xruns) >= 2:
            left_w = xruns[0][1] - xruns[0][0]
            gap = xruns[1][0] - xruns[0][1]
            if left_w <= fh * 1.15 and gap >= 5 and xruns[1][0] < fw * 0.55:
                tx0 = xruns[1][0]

        sub_a0 = a0[:, tx0:] > 20
        yruns = find_1d_runs(sub_a0.any(axis=1), min_gap=1, min_len=4)
        if not yruns:
            yruns = [(0, fh)]

        def _frame_has_bg_plate(fs: np.ndarray) -> bool:
            a = fs[:, :, 3]
            if float(np.mean(a > 40)) <= 0.55:
                return False
            border_a = np.concatenate([a[0, :], a[-1, :], a[:, 0], a[:, -1]])
            return float(np.mean(border_a > 40)) > 0.50

        has_any_plate = any(_frame_has_bg_plate(frames[s]) for s in range(states))

        for idx, (y0, y1) in enumerate(yruns):
            # Find tight x bounds inside this row band on frame 0
            xs = np.where((a0[y0:y1, tx0:] > 20).any(axis=0))[0]
            if len(xs) == 0:
                continue
            rx0 = tx0 + int(xs[0])
            rx1 = tx0 + int(xs[-1]) + 1
            # Measure core glyph height on opaque pixels (a > 120) so soft outer glow doesn't inflate font size
            core_ys = np.where((a0[y0:y1, rx0:rx1] > 120).any(axis=1))[0]
            core_h = (int(core_ys[-1]) - int(core_ys[0]) + 1) if len(core_ys) > 0 else (y1 - y0)

            # Expand erase/render box cleanly within available band space without leaving stray rightmost pixels
            pad_x_l = max(tx0, rx0 - 2)
            pad_x_r = min(fw, max(rx1 + 2, fw - (10 if has_any_plate else 0)))
            pad_y_t = max(0, y0 - 1)
            pad_y_b = min(fh, y1 + 2)

            state_styles = []
            for s in range(states):
                fs = frames[s]
                # Check if this specific state has an opaque or semi-transparent background plate (like a selected tab!)
                if _frame_has_bg_plate(fs):
                    # Sample background plate color (including translucent alpha!) from clean right margin
                    margin_roi = fs[pad_y_t:pad_y_b, max(0, fw - 22):max(1, fw - 4)]
                    if margin_roi.size > 0:
                        flat_m = margin_roi.reshape(-1, 4)
                        non_zero = flat_m[flat_m[:, 3] > 40]
                        bg_rgba = np.median(non_zero if len(non_zero) > 0 else flat_m, axis=0).astype(int).tolist()
                    else:
                        bg_rgba = [180, 180, 185, 200]
                    st = sample_solid_bg_text_style(fs[pad_y_t:pad_y_b, rx0:rx1], np.array(bg_rgba[:3]))
                    st["erase_mode"] = "row_interp"
                    st["bg_rgba"] = bg_rgba
                else:
                    st = sample_transparent_text_style(fs[pad_y_t:pad_y_b, rx0:rx1])
                    st["erase_mode"] = "transparent"
                state_styles.append(st)

            regions.append({
                "id": f"{rel}#{idx + 1}",
                "local_id": idx + 1,
                "bbox": [rx0, y0, rx1, y1],
                "erase_box": [pad_x_l, pad_y_t, pad_x_r, pad_y_b],
                "max_w": max(16, pad_x_r - pad_x_l),
                "target_h": max(9, core_h),
                "align": "left",
                "state_styles": state_styles,
            })
        layout_kind = "multistate_transparent"
    else:
        # Solid/pill button (like Window / Fullscreen / ON / OFF): detect safe inner text box inside borders!
        margin_x = max(8, int(round(fw * 0.10)))
        margin_y = max(6, int(round(fh * 0.18)))
        inner_x0, inner_x1 = margin_x, max(margin_x + 8, fw - margin_x)
        inner_y0, inner_y1 = margin_y, max(margin_y + 8, fh - margin_y)

        def _sample_clean_plate_rgba(fs: np.ndarray) -> List[int]:
            # Sample all 4 thin interior edge strips (top/bottom/left/right inside border) and cluster around modal interior color
            # so wide Japanese labels reaching near margin_x never pollute the background color sample.
            top_strip = fs[max(2, margin_y - 3):min(fh, margin_y + 2), inner_x0:inner_x1, :4]
            bot_strip = fs[max(0, inner_y1 - 2):min(fh - 2, inner_y1 + 3), inner_x0:inner_x1, :4]
            left_strip = fs[inner_y0:inner_y1, max(2, margin_x - 3):min(fw, margin_x + 2), :4]
            right_strip = fs[inner_y0:inner_y1, max(0, inner_x1 - 2):min(fw - 2, inner_x1 + 3), :4]
            parts = [p.reshape(-1, 4) for p in (top_strip, bot_strip, left_strip, right_strip) if p.size > 0]
            if not parts:
                return [230, 230, 230, 255]
            samples = np.concatenate(parts, axis=0)
            opaque_s = samples[samples[:, 3] > 200]
            pool = opaque_s if len(opaque_s) > 0 else samples
            # Use quantized RGB mode to resist text/border outliers
            q = (pool[:, :3] // 8) * 8
            uniq, counts = np.unique(q, axis=0, return_counts=True)
            mode_rgb = uniq[int(np.argmax(counts))].astype(np.int16)
            inliers = pool[np.abs(pool[:, :3].astype(np.int16) - mode_rgb).max(axis=1) <= 18]
            chosen = inliers if len(inliers) >= max(8, len(pool) // 5) else pool
            return np.median(chosen, axis=0).astype(int).tolist()

        state_styles = []
        for s in range(states):
            fs = frames[s]
            bg_rgba = _sample_clean_plate_rgba(fs)
            st = sample_solid_bg_text_style(fs[inner_y0:inner_y1, inner_x0:inner_x1], np.array(bg_rgba[:3]))
            st["erase_mode"] = "row_interp"
            st["bg_rgba"] = bg_rgba
            state_styles.append(st)

        # Tighten text bbox inside inner region using full-channel RGB+Alpha diff on frame 0
        bg0 = np.array(state_styles[0]["bg_rgba"], dtype=np.float32)
        roi0 = f0[inner_y0:inner_y1, inner_x0:inner_x1, :4].astype(np.float32)
        diff0 = np.abs(roi0 - bg0).max(axis=2) > 18
        ys = np.where(diff0.any(axis=1))[0]
        xs = np.where(diff0.any(axis=0))[0]
        if len(ys) > 0 and len(xs) > 0:
            rx0, rx1 = inner_x0 + int(xs[0]), inner_x0 + int(xs[-1]) + 1
            ry0, ry1 = inner_y0 + int(ys[0]), inner_y0 + int(ys[-1]) + 1
        else:
            rx0, ry0, rx1, ry1 = inner_x0, inner_y0, inner_x1, inner_y1

        # Keep erase_box tight around actual text (+4px halo margin) inside inner borders so outer plate gradients remain intact
        ex0 = max(inner_x0, rx0 - 5)
        ey0 = max(inner_y0, ry0 - 4)
        ex1 = min(inner_x1, rx1 + 5)
        ey1 = min(inner_y1, ry1 + 4)

        regions.append({
            "id": f"{rel}#1",
            "local_id": 1,
            "bbox": [rx0, ry0, rx1, ry1],
            "erase_box": [ex0, ey0, ex1, ey1],
            "render_x": int(inner_x0),
            "max_w": max(16, inner_x1 - inner_x0),
            "target_h": max(10, ry1 - ry0),
            "align": "center",
            "state_styles": state_styles,
        })
        layout_kind = "multistate_panel"

    return {
        "rel": rel,
        "w": int(arr.shape[1]),
        "h": int(arr.shape[0]),
        "kind": layout_kind,
        "multistate": ms,
        "regions": regions,
    }


def _dilate_2d_bool(mask: np.ndarray, rx: int, ry: int) -> np.ndarray:
    """Fast separable boolean dilation using NumPy cumulative sums (O(H*W), zero scipy dependency)."""
    h, w = mask.shape
    m = mask.astype(np.int32)
    if rx > 0:
        pad = np.pad(m, ((0, 0), (rx, rx)), mode="constant", constant_values=0)
        cs = np.cumsum(pad, axis=1)
        cs = np.pad(cs, ((0, 0), (1, 0)), mode="constant", constant_values=0)
        m = ((cs[:, 2 * rx + 1:] - cs[:, :w]) > 0).astype(np.int32)
    if ry > 0:
        pad = np.pad(m, ((ry, ry), (0, 0)), mode="constant", constant_values=0)
        cs = np.cumsum(pad, axis=0)
        cs = np.pad(cs, ((1, 0), (0, 0)), mode="constant", constant_values=0)
        m = ((cs[2 * ry + 1:, :] - cs[:h, :]) > 0).astype(np.int32)
    return m > 0


def _connected_component_bboxes(mask: np.ndarray) -> List[Tuple[int, int, int, int]]:
    """Fast pure-Python+NumPy run-length 4-connected component bounding boxes."""
    h, w = mask.shape
    parent: List[int] = []
    bboxes: List[List[int]] = []  # [x0, y0, x1, y1]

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
        ba, bb = bboxes[ra], bboxes[rb]
        if bb[0] < ba[0]:
            ba[0] = bb[0]
        if bb[1] < ba[1]:
            ba[1] = bb[1]
        if bb[2] > ba[2]:
            ba[2] = bb[2]
        if bb[3] > ba[3]:
            ba[3] = bb[3]
        return ra

    prev_runs: List[Tuple[int, int, int]] = []  # (x0, x1, label)
    padded = np.pad(mask.astype(np.int8), ((0, 0), (1, 1)), mode="constant", constant_values=0)
    diffs = np.diff(padded, axis=1)

    for y in range(h):
        starts = np.where(diffs[y] == 1)[0]
        if len(starts) == 0:
            prev_runs = []
            continue
        ends = np.where(diffs[y] == -1)[0]
        curr_runs: List[Tuple[int, int, int]] = []
        p_idx = 0
        n_prev = len(prev_runs)
        for sx, ex in zip(starts.tolist(), ends.tolist()):
            while p_idx < n_prev and prev_runs[p_idx][1] <= sx:
                p_idx += 1
            lbl = -1
            k = p_idx
            while k < n_prev and prev_runs[k][0] < ex:
                plbl = find(prev_runs[k][2])
                if lbl == -1:
                    lbl = plbl
                else:
                    lbl = union(lbl, plbl)
                k += 1
            if lbl == -1:
                lbl = len(parent)
                parent.append(lbl)
                bboxes.append([sx, y, ex, y + 1])
            else:
                b = bboxes[lbl]
                if sx < b[0]:
                    b[0] = sx
                if ex > b[2]:
                    b[2] = ex
                if y + 1 > b[3]:
                    b[3] = y + 1
            curr_runs.append((sx, ex, lbl))
        prev_runs = curr_runs

    out: List[Tuple[int, int, int, int]] = []
    for i in range(len(parent)):
        if parent[i] == i:
            b = bboxes[i]
            out.append((b[0], b[1], b[2], b[3]))
    return out


def _exterior_connected_mask(mask: np.ndarray) -> np.ndarray:
    """Return boolean mask of pixels in `mask` that are 4-connected to the image boundary."""
    h, w = mask.shape
    if h == 0 or w == 0:
        return np.zeros((h, w), dtype=bool)
    padded_mask = np.pad(mask, 1, mode="constant", constant_values=True)
    ph, _ = padded_mask.shape
    parent: List[int] = []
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
        return ra

    diff_pad = np.pad(padded_mask.astype(np.int8), ((0, 0), (1, 1)), mode="constant", constant_values=0)
    diffs = np.diff(diff_pad, axis=1)
    prev_runs: List[Tuple[int, int, int]] = []

    for y in range(ph):
        starts = np.where(diffs[y] == 1)[0]
        if len(starts) == 0:
            prev_runs = []
            row_runs.append([])
            continue
        ends = np.where(diffs[y] == -1)[0]
        curr_runs: List[Tuple[int, int, int]] = []
        p_idx = 0
        n_prev = len(prev_runs)
        for sx, ex in zip(starts.tolist(), ends.tolist()):
            while p_idx < n_prev and prev_runs[p_idx][1] <= sx:
                p_idx += 1
            lbl = -1
            k = p_idx
            while k < n_prev and prev_runs[k][0] < ex:
                plbl = find(prev_runs[k][2])
                lbl = plbl if lbl == -1 else union(lbl, plbl)
                k += 1
            if lbl == -1:
                lbl = len(parent)
                parent.append(lbl)
            curr_runs.append((sx, ex, lbl))
        prev_runs = curr_runs
        row_runs.append(curr_runs)

    ext_root = find(0)
    out = np.zeros((h, w), dtype=bool)
    for y in range(1, ph - 1):
        for sx, ex, lbl in row_runs[y]:
            if find(lbl) == ext_root:
                x0 = max(0, sx - 1)
                x1 = min(w, ex - 1)
                if x1 > x0:
                    out[y - 1, x0:x1] = True
    return out


def _clamp_erase_box_inside_mask(
    ebox: List[int],
    bbox: Tuple[int, int, int, int],
    forbidden_mask: np.ndarray,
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
        sub_m = text_mask[gy0:gy1, gx0:gx1]
        ys = np.where(sub_m.any(axis=1))[0]
        xs = np.where(sub_m.any(axis=0))[0]
        if len(ys) == 0 or len(xs) == 0:
            continue
        bx0 = offset_x + gx0 + int(xs[0])
        bx1 = offset_x + gx0 + int(xs[-1]) + 1
        by0 = offset_y + gy0 + int(ys[0])
        by1 = offset_y + gy0 + int(ys[-1]) + 1
        bw, bh = bx1 - bx0, by1 - by0
        if bh < min_h or bw < min_w or bh > max_block_h:
            continue
        if card_w > 0 and bw > card_w * 0.88 and bh <= 6:
            continue
        local_m = text_mask[(by0 - offset_y):(by1 - offset_y), (bx0 - offset_x):(bx1 - offset_x)]
        fill_density = float(np.mean(local_m))
        if fill_density > max_fill_density and bh > 20:
            continue
        if split_min_h <= bh <= max_block_h:
            row_counts = local_m.sum(axis=1)
            row_thresh = max(1, int(bw * 0.015))
            runs = find_1d_runs(row_counts > row_thresh, min_gap=2, min_len=max(7, min_h - 1))
            if len(runs) >= 2:
                for r0, r1 in runs:
                    sub_b = local_m[r0:r1, :]
                    sxs = np.where(sub_b.any(axis=0))[0]
                    if len(sxs) == 0:
                        continue
                    sbx0, sbx1 = bx0 + int(sxs[0]), bx0 + int(sxs[-1]) + 1
                    sby0, sby1 = by0 + r0, by0 + r1
                    sbh, sbw = sby1 - sby0, sbx1 - sbx0
                    if min_h <= sbh <= max_line_h and sbw >= min_w:
                        sub_fill = float(np.mean(sub_b[:, int(sxs[0]):int(sxs[-1]) + 1]))
                        if not (sub_fill > max_fill_density and sbh > 20):
                            tight_boxes.append((sbx0, sby0, sbx1, sby1))
                continue
        if bh > max_line_h:
            continue
        tight_boxes.append((bx0, by0, bx1, by1))
    return tight_boxes


def analyze_single_overlay(rel: str, arr: np.ndarray) -> Dict[str, Any]:
    """Analyze a single-state small UI asset: distinguish backed button cards from floating transparent overlays.

    - Backed single-state button cards (rounded/bordered solid or gentle-gradient plates, even with >15%
      outer transparent margin) keep their backing plate & outer border intact by localizing strictly
      enclosed text components and erasing with `row_interp`.
    - Genuine floating text on transparent background retains `single_overlay` + `transparent` erase.
    """
    h, w = arr.shape[:2]
    alpha = arr[:, :, 3]
    rgb = arr[:, :, :3].astype(np.int16)

    xs_all = np.where((alpha > 20).any(axis=0))[0]
    ys_all = np.where((alpha > 20).any(axis=1))[0]
    if len(xs_all) == 0 or len(ys_all) == 0:
        return {
            "rel": rel,
            "w": w,
            "h": h,
            "kind": "single_overlay",
            "multistate": None,
            "regions": [],
        }

    # Check whether non-transparent pixels form a contiguous low-variance backed button card
    plate_mask = alpha > 120
    pxs = np.where(plate_mask.any(axis=0))[0]
    pys = np.where(plate_mask.any(axis=1))[0]
    if len(pxs) > 0 and len(pys) > 0:
        px0, px1 = int(pxs[0]), int(pxs[-1]) + 1
        py0, py1 = int(pys[0]), int(pys[-1]) + 1
        pw, ph = px1 - px0, py1 - py0
        if pw >= 32 and ph >= 18:
            solidity = float(np.mean(plate_mask[py0:py1, px0:px1]))
            cx_m = max(2, int(round(pw * 0.18)))
            cy_m = max(2, int(round(ph * 0.18)))
            core_slice = plate_mask[
                py0 + cy_m:max(py0 + cy_m + 1, py1 - cy_m),
                px0 + cx_m:max(px0 + cx_m + 1, px1 - cx_m),
            ]
            core_opacity = float(np.mean(core_slice)) if core_slice.size > 0 else 0.0

            if solidity >= 0.65 and core_opacity >= 0.90:
                border_r = max(2, min(8, int(round(min(pw, ph) * 0.10))))
                padded_plate = np.pad(plate_mask, 1, mode="constant", constant_values=False)
                interior_mask = (~_dilate_2d_bool(~padded_plate, border_r, border_r))[1:-1, 1:-1]
                if int(interior_mask.sum()) >= max(36, int(pw * ph * 0.22)):
                    int_rgba = arr[interior_mask]
                    q = (int_rgba[:, :3] // 8) * 8 + 4
                    uniq, counts = np.unique(q, axis=0, return_counts=True)
                    mode_rgb = uniq[int(np.argmax(counts))].astype(np.int16)
                    inlier_m = np.abs(int_rgba[:, :3].astype(np.int16) - mode_rgb).max(axis=1) <= 24
                    bg_ratio = float(np.mean(inlier_m))
                    if bg_ratio >= 0.50:
                        bg_pixels = int_rgba[inlier_m]
                        bg_std = float(np.mean(np.std(bg_pixels[:, :3].astype(np.float32), axis=0)))
                        if bg_std <= 16.0:
                            bg_rgba = np.median(bg_pixels, axis=0).astype(int).tolist()
                            bg_rgb = np.array(bg_rgba[:3], dtype=np.int16)
                            bg_tol = 28 if bg_std > 4.0 else 22

                            diff_max = np.abs(rgb - bg_rgb).max(axis=2)
                            diff_l2 = np.sqrt(np.sum((rgb - bg_rgb).astype(np.float32) ** 2, axis=2))
                            bg_match = plate_mask & (diff_max <= bg_tol)
                            # Exterior flood-fill peels off BOTH outer transparent margins AND any colored outer border!
                            ext_mask = _exterior_connected_mask(~bg_match)
                            inside_plate = (~ext_mask) & plate_mask

                            interior_fg = inside_plate & ((diff_max > 18) | (diff_l2 > 26.0))
                            soft_fg = inside_plate & ((diff_max > 8) | (diff_l2 > 12.0))

                            # Fallback for compact cards where text barely touches the inner border edge
                            if not interior_fg.any():
                                interior_fg = interior_mask & ((diff_max > 22) | (diff_l2 > 30.0))
                                soft_fg = interior_mask & ((diff_max > 10) | (diff_l2 > 14.0))
                                forbidden_mask = ~interior_mask
                            else:
                                forbidden_mask = ext_mask

                            rx = max(6, min(12, pw // 14))
                            raw_boxes = _connected_component_bboxes(_dilate_2d_bool(interior_fg, rx=rx, ry=1))
                            tight_boxes = _split_tall_text_boxes(
                                raw_boxes,
                                interior_fg,
                                offset_x=0,
                                offset_y=0,
                                min_h=7,
                                min_w=6,
                                max_line_h=max(48, ph),
                                max_block_h=ph,
                                max_fill_density=0.90,
                                split_min_h=28,
                            )
                            tight_boxes.sort(key=lambda b: (b[1] // 14, b[0]))

                            regions: List[Dict[str, Any]] = []
                            for reg_idx, (bx0, by0, bx1, by1) in enumerate(tight_boxes, start=1):
                                bw, bh = bx1 - bx0, by1 - by0
                                roi = arr[by0:by1, bx0:bx1]
                                st = sample_solid_bg_text_style(roi, bg_rgb.astype(np.uint8))
                                st["erase_mode"] = "row_interp"
                                st["bg_rgba"] = bg_rgba

                                ebox = _grow_erase_box_safely(
                                    (bx0, by0, bx1, by1),
                                    soft_fg,
                                    tight_boxes,
                                    w,
                                    h,
                                    base_pad_x=3,
                                    base_pad_y=2,
                                    max_grow_x=8,
                                    max_grow_y=5,
                                )
                                ebox = _clamp_erase_box_inside_mask(ebox, (bx0, by0, bx1, by1), forbidden_mask)

                                # Determine safe horizontal backing span across this text line's vertical band
                                row_ok = (~forbidden_mask[by0:by1, :]).all(axis=0)
                                ok_runs = find_1d_runs(row_ok, min_gap=1, min_len=max(8, bw))
                                mid_x = (bx0 + bx1) // 2
                                span_x0, span_x1 = ebox[0], ebox[2]
                                for r0, r1 in ok_runs:
                                    if r0 <= mid_x < r1:
                                        span_x0 = min(ebox[0], r0 + 3)
                                        span_x1 = max(ebox[2], r1 - 3)
                                        break
                                has_h_sibling = False
                                for ox0, oy0, ox1, oy1 in tight_boxes:
                                    if (ox0, oy0, ox1, oy1) == (bx0, by0, bx1, by1):
                                        continue
                                    if not (oy1 <= by0 - 4 or oy0 >= by1 + 4):
                                        has_h_sibling = True
                                        if ox1 <= bx0:
                                            span_x0 = max(span_x0, min(ebox[0], ox1 + 4))
                                        if ox0 >= bx1:
                                            span_x1 = min(span_x1, max(ebox[2], ox0 - 4))

                                span_w = max(16, span_x1 - span_x0)
                                line_cx = (bx0 + bx1) / 2.0
                                span_cx = (span_x0 + span_x1) / 2.0
                                is_centered = (not has_h_sibling) and (abs(line_cx - span_cx) <= max(8.0, span_w * 0.14))

                                reg_entry: Dict[str, Any] = {
                                    "id": f"{rel}#{reg_idx}",
                                    "local_id": reg_idx,
                                    "bbox": [bx0, by0, bx1, by1],
                                    "erase_box": ebox,
                                    "max_w": span_w if is_centered else max(16, span_x1 - ebox[0]),
                                    "target_h": max(9, bh),
                                    "align": "center" if is_centered else "left",
                                    "state_styles": [st],
                                }
                                if is_centered:
                                    reg_entry["render_x"] = int(span_x0)
                                regions.append(reg_entry)

                            return {
                                "rel": rel,
                                "w": w,
                                "h": h,
                                "kind": "single_card",
                                "multistate": None,
                                "regions": regions,
                            }

    # Genuine floating text / overlay on transparent background (or textured non-card graphic)
    transparent_ratio = float(np.mean(alpha < 15))
    bx0, bx1 = int(xs_all[0]), int(xs_all[-1]) + 1
    by0, by1 = int(ys_all[0]), int(ys_all[-1]) + 1
    core_ys = np.where((alpha[by0:by1, bx0:bx1] > 120).any(axis=1))[0]
    core_h = (int(core_ys[-1]) - int(core_ys[0]) + 1) if len(core_ys) > 0 else (by1 - by0)

    if transparent_ratio > 0.15:
        st = sample_transparent_text_style(arr[by0:by1, bx0:bx1])
        st["erase_mode"] = "transparent"
    else:
        edge_px = np.concatenate(
            [arr[by0, bx0:bx1, :4], arr[by1 - 1, bx0:bx1, :4], arr[by0:by1, bx0, :4], arr[by0:by1, bx1 - 1, :4]],
            axis=0,
        )
        bg_rgba = np.median(edge_px, axis=0).astype(int).tolist()
        st = sample_solid_bg_text_style(arr[by0:by1, bx0:bx1], np.array(bg_rgba[:3], dtype=np.uint8))
        st["erase_mode"] = "solid"
        st["bg_rgba"] = bg_rgba

    return {
        "rel": rel,
        "w": w,
        "h": h,
        "kind": "single_overlay",
        "multistate": None,
        "regions": [
            {
                "id": f"{rel}#1",
                "local_id": 1,
                "bbox": [bx0, by0, bx1, by1],
                "erase_box": [bx0, by0, bx1, by1],
                "max_w": max(16, bx1 - bx0),
                "target_h": max(10, core_h),
                "align": "center",
                "state_styles": [st],
            }
        ],
    }


def _deduplicate_near_identical_panels(
    rgb_list: List[np.ndarray],
    fg_diff_thresh: int = 12,
    iou_thresh: float = 0.55,
    color_match_thresh: float = 0.85,
) -> List[np.ndarray]:
    """Collapse near-duplicate sibling variants (e.g. trial/full copies of the same tab)
    before consensus voting so duplicated text cannot outvote genuine clean background pixels.

    Uses foreground masks relative to local smooth background minus panel-wide shared chrome,
    so sparse distinct tabs (whose few text lines do not overlap) are never falsely merged,
    and blank clean canvases are always preserved as voters.
    """
    n = len(rgb_list)
    if n < 3:
        return rgb_list

    # Downsample 2x for fast, noise-tolerant structural comparison
    ds_list = [arr[::2, ::2].astype(np.int16) for arr in rgb_list]
    ds_h, ds_w = ds_list[0].shape[:2]
    blur_r = max(3, min(9, min(ds_h, ds_w) // 20))

    fg_masks: List[np.ndarray] = []
    for ds in ds_list:
        blurred = np.array(
            Image.fromarray(np.clip(ds, 0, 255).astype(np.uint8)).filter(ImageFilter.BoxBlur(blur_r)),
            dtype=np.int16,
        )
        fg_masks.append(np.abs(ds - blurred).max(axis=2) > fg_diff_thresh)

    fg_stack = np.stack(fg_masks, axis=0)  # (N, ds_h, ds_w)
    # Shared chrome present in > 75% of panels (for N=3 -> 3/3, N=4 -> 4/4, N=5 -> 4/5, N=6 -> 5/6)
    shared_min = max(3, int(math.floor(n * 0.75)) + 1)
    shared_chrome = fg_stack.sum(axis=0) >= shared_min
    uniq_fgs = [m & (~shared_chrome) for m in fg_masks]

    min_inter = max(16, int(ds_h * ds_w * 0.00015))
    rep_indices: List[int] = []
    for i in range(n):
        is_dup = False
        ui = uniq_fgs[i]
        ui_cnt = int(ui.sum())
        if ui_cnt >= min_inter:
            for r_idx in rep_indices:
                ur = uniq_fgs[r_idx]
                inter_mask = ui & ur
                inter_cnt = int(inter_mask.sum())
                if inter_cnt < min_inter:
                    continue
                union_cnt = int((ui | ur).sum())
                if union_cnt <= 0 or (inter_cnt / float(union_cnt)) < iou_thresh:
                    continue
                col_diff = np.abs(ds_list[i][inter_mask] - ds_list[r_idx][inter_mask]).max(axis=1)
                if float(np.mean(col_diff <= 16)) >= color_match_thresh:
                    is_dup = True
                    break
        if not is_dup:
            rep_indices.append(i)

    if len(rep_indices) < 2:
        return rgb_list
    return [rgb_list[i] for i in rep_indices]


def _recover_consensus_bg(rgb_list: List[np.ndarray]) -> np.ndarray:
    """Recover clean shared canvas from N >= 2 sibling panels via pixelwise consensus (lighting-agnostic).

    - Deduplicates near-identical sibling variants first so duplicated text never wins pairwise consensus.
    - Excludes heterogeneous panel rows (e.g. character portrait cards on one tab).
    - Where >= 2 panels agree within tolerance, averages the closest agreeing pair (zero white/dark text bleed!).
    - Where all valid panels disagree (e.g. N=2 and one has text), picks the pixel closest to the spatially smoothed canvas.
    """
    rgb_list = _deduplicate_near_identical_panels(rgb_list)
    stack = np.stack(rgb_list, axis=0).astype(np.int16)  # (N, H, W, 3)
    n, h, w, _ = stack.shape
    med = np.median(stack, axis=0)  # (H, W, 3)
    smooth_ref = np.array(
        Image.fromarray(np.clip(med, 0, 255).astype(np.uint8)).filter(ImageFilter.BoxBlur(19)),
        dtype=np.int16,
    )

    clean = np.empty((h, w, 3), dtype=np.uint8)
    for y in range(h):
        valid_idx: List[int] = []
        if n >= 3:
            for i in range(n):
                row_diff = np.abs(stack[i, y] - med[y]).max(axis=1)
                if float(np.mean(row_diff > 24)) < 0.25:
                    valid_idx.append(i)
        if len(valid_idx) < 2:
            valid_idx = list(range(n))

        sub = stack[valid_idx, y]  # (K, W, 3)
        k = sub.shape[0]
        if k == 2:
            d01 = np.abs(sub[0] - sub[1]).max(axis=1)  # (W,)
            agreed = d01 <= 12
            avg = ((sub[0] + sub[1]) // 2).astype(np.uint8)
            # Where disagreed, pick whichever is closer to local smooth reference
            dist0 = np.abs(sub[0] - smooth_ref[y]).sum(axis=1)
            dist1 = np.abs(sub[1] - smooth_ref[y]).sum(axis=1)
            pick = np.where((dist0 <= dist1)[:, None], sub[0], sub[1]).astype(np.uint8)
            res = np.where(agreed[:, None], avg, pick)
            # If BOTH remaining panels happened to have foreground text at the exact same pixel,
            # fall back to local smooth canvas color so no dark/white ghost text leaks into clean_bg!
            res_vs_smooth = np.abs(res.astype(np.int16) - smooth_ref[y]).max(axis=1)
            clean[y] = np.where((res_vs_smooth > 24)[:, None], np.clip(smooth_ref[y], 0, 255).astype(np.uint8), res)
        else:
            # Find closest pair across all valid panels for each x (exact consensus!)
            best_diff = np.full(w, 9999, dtype=np.int32)
            best_avg = np.median(sub, axis=0).astype(np.uint8)
            for a in range(k):
                for b in range(a + 1, k):
                    dab = np.abs(sub[a] - sub[b]).max(axis=1).astype(np.int32)
                    better = dab < best_diff
                    if better.any():
                        best_diff = np.where(better, dab, best_diff)
                        pair_avg = ((sub[a] + sub[b]) // 2).astype(np.uint8)
                        best_avg = np.where(better[:, None], pair_avg, best_avg)
            # If best agreeing pair is far from local smooth background (meaning 2 panels overlapped text at same pixel!)
            # OR even closest pair disagrees (>14), pick whichever valid panel pixel is closest to smooth_ref.
            pair_vs_smooth = np.abs(best_avg.astype(np.int16) - smooth_ref[y]).max(axis=1)
            suspect = (best_diff > 14) | (pair_vs_smooth > 24)
            if suspect.any():
                dists = np.stack([np.abs(sub[i] - smooth_ref[y]).sum(axis=1) for i in range(k)], axis=0)
                nearest_i = np.argmin(dists, axis=0)
                nearest_px = sub[nearest_i, np.arange(w)].astype(np.uint8)
                # If even nearest pixel is far from smooth_ref (all panels had text here), use smooth_ref
                nearest_vs_smooth = np.abs(nearest_px.astype(np.int16) - smooth_ref[y]).max(axis=1)
                fallback = np.where((nearest_vs_smooth > 28)[:, None], np.clip(smooth_ref[y], 0, 255).astype(np.uint8), nearest_px)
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
    left_lim = max(0, bx0 - max_grow_x)
    right_lim = min(w, bx1 + max_grow_x)
    top_lim = max(0, by0 - max_grow_y)
    bot_lim = min(h, by1 + max_grow_y)

    # Clamp hard limits against sibling regions so adjacent kept labels (e.g. "CONFIG") are never clipped
    for ox0, oy0, ox1, oy1 in sibling_boxes:
        if (ox0, oy0, ox1, oy1) == bbox:
            continue
        v_overlap = not (oy1 <= by0 - 4 or oy0 >= by1 + 4)
        h_overlap = not (ox1 <= bx0 - 4 or ox0 >= bx1 + 4)
        if v_overlap:
            if ox1 <= bx0:
                left_lim = max(left_lim, min(bx0, ox1 + 2))
            if ox0 >= bx1:
                right_lim = min(right_lim, max(bx1, ox0 - 2))
        if h_overlap:
            if oy1 <= by0:
                top_lim = max(top_lim, min(by0, oy1 + 2))
            if oy0 >= by1:
                bot_lim = min(bot_lim, max(by1, oy0 - 2))

    ex0 = max(left_lim, bx0 - base_pad_x)
    ex1 = min(right_lim, bx1 + base_pad_x)
    ey0 = max(top_lim, by0 - base_pad_y)
    ey1 = min(bot_lim, by1 + base_pad_y)

    # Walk outward up to limits while soft-halo pixels remain contiguous (stopping on a 2px clean gap)
    gap = 0
    while ex0 > left_lim:
        col_hit = bool(soft_mask[ey0:ey1, ex0 - 1].any())
        if col_hit:
            ex0 -= 1
            gap = 0
        else:
            gap += 1
            if gap >= 2:
                break
            ex0 -= 1
    gap = 0
    while ex1 < right_lim:
        col_hit = bool(soft_mask[ey0:ey1, ex1].any())
        if col_hit:
            ex1 += 1
            gap = 0
        else:
            gap += 1
            if gap >= 2:
                break
            ex1 += 1
    gap = 0
    while ey0 > top_lim:
        row_hit = bool(soft_mask[ey0 - 1, ex0:ex1].any())
        if row_hit:
            ey0 -= 1
            gap = 0
        else:
            gap += 1
            if gap >= 2:
                break
            ey0 -= 1
    gap = 0
    while ey1 < bot_lim:
        row_hit = bool(soft_mask[ey1, ex0:ex1].any())
        if row_hit:
            ey1 += 1
            gap = 0
        else:
            gap += 1
            if gap >= 2:
                break
            ey1 += 1

    return [int(ex0), int(ey0), int(ex1), int(ey1)]


def _detect_inverted_container_regions(
    arr: np.ndarray,
    scan_box: Tuple[int, int, int, int],
    card_rgb: np.ndarray,
    card_lum: float,
    claimed_mask: np.ndarray,
) -> List[Dict[str, Any]]:
    """Detect high-contrast inverted (light) text inside dark local containers (capsules, tab bars, headers)."""
    h, w = arr.shape[:2]
    sx0, sy0, sx1, sy1 = scan_box
    if sx1 - sx0 < 36 or sy1 - sy0 < 16 or card_lum < 140.0:
        return []

    sub_arr = arr[sy0:sy1, sx0:sx1]
    sub_rgb = sub_arr[:, :, :3].astype(np.int16)
    sub_a = sub_arr[:, :, 3]
    sub_lum = (
        0.299 * sub_rgb[:, :, 0].astype(np.float32)
        + 0.587 * sub_rgb[:, :, 1].astype(np.float32)
        + 0.114 * sub_rgb[:, :, 2].astype(np.float32)
    )
    dark_thresh = min(175.0, card_lum - 45.0)
    dark_cand = (
        (sub_a > 200)
        & (~claimed_mask[sy0:sy1, sx0:sx1])
        & (sub_lum <= dark_thresh)
        & (np.abs(sub_rgb - card_rgb).max(axis=2) >= 45)
    )
    if not dark_cand.any():
        return []

    raw_conts = _connected_component_bboxes(_dilate_2d_bool(dark_cand, rx=1, ry=1))
    regions_out: List[Dict[str, Any]] = []

    for gx0, gy0, gx1, gy1 in raw_conts:
        sub_d_raw = dark_cand[gy0:gy1, gx0:gx1]
        ys = np.where(sub_d_raw.any(axis=1))[0]
        xs = np.where(sub_d_raw.any(axis=0))[0]
        if len(ys) == 0 or len(xs) == 0:
            continue
        dx0 = sx0 + gx0 + int(xs[0])
        dx1 = sx0 + gx0 + int(xs[-1]) + 1
        dy0 = sy0 + gy0 + int(ys[0])
        dy1 = sy0 + gy0 + int(ys[-1]) + 1
        dw, dh = dx1 - dx0, dy1 - dy0
        if dw < 36 or dh < 16 or dh > 180:
            continue

        sub = arr[dy0:dy1, dx0:dx1]
        sub_d = dark_cand[(dy0 - sy0):(dy1 - sy0), (dx0 - sx0):(dx1 - sx0)]
        if float(np.mean(sub_d)) < 0.45:
            continue

        dark_px = sub[sub_d][:, :3]
        q = (dark_px // 8) * 8 + 4
        uniq, counts = np.unique(q, axis=0, return_counts=True)
        cont_mode = uniq[int(np.argmax(counts))].astype(np.int16)
        cont_inliers = (sub[:, :, 3] > 200) & (np.abs(sub[:, :, :3].astype(np.int16) - cont_mode).max(axis=2) <= 26)
        if float(np.mean(cont_inliers)) < 0.42:
            continue

        cont_pixels = sub[cont_inliers][:, :3]
        cont_std = float(np.mean(np.std(cont_pixels.astype(np.float32), axis=0)))
        if cont_std > 20.0:
            continue

        cont_rgb = np.median(cont_pixels, axis=0).astype(np.int16)
        cont_rgba = [int(cont_rgb[0]), int(cont_rgb[1]), int(cont_rgb[2]), 255]
        cont_lum = float(0.299 * cont_rgb[0] + 0.587 * cont_rgb[1] + 0.114 * cont_rgb[2])
        if cont_lum > dark_thresh + 10.0:
            continue

        cont_mask = (sub[:, :, 3] > 200) & (np.abs(sub[:, :, :3].astype(np.int16) - cont_rgb).max(axis=2) <= 28)
        ext_mask = _exterior_connected_mask(~cont_mask)
        inside_cont = (~ext_mask) & (sub[:, :, 3] > 200)

        s_rgb = sub[:, :, :3].astype(np.float32)
        s_lum = 0.299 * s_rgb[:, :, 0] + 0.587 * s_rgb[:, :, 1] + 0.114 * s_rgb[:, :, 2]
        s_diff = np.abs(sub[:, :, :3].astype(np.int16) - cont_rgb).max(axis=2)

        inv_fg = inside_cont & (s_lum >= cont_lum + 45.0) & (s_diff >= 40)
        inv_soft = inside_cont & (s_lum >= cont_lum + 18.0) & (s_diff >= 16)
        if not inv_fg.any():
            continue

        rx = min(12, max(6, dh // 3))
        inv_raw = _connected_component_bboxes(_dilate_2d_bool(inv_fg, rx=rx, ry=1))
        inv_tight = _split_tall_text_boxes(
            inv_raw,
            inv_fg,
            offset_x=0,
            offset_y=0,
            min_h=8,
            min_w=10,
            max_line_h=64,
            max_block_h=dh,
            max_fill_density=0.85,
            split_min_h=28,
        )
        # Keep only genuine interior text strictly inside the container bounds
        inv_tight = [
            (tx0, ty0, tx1, ty1)
            for tx0, ty0, tx1, ty1 in inv_tight
            if ty0 >= 2 and ty1 <= dh - 2 and tx0 >= 2 and tx1 <= dw - 2
        ]
        if not inv_tight:
            continue

        # Claim the entire dark container so normal card-background pass never erases or double-boxes it
        claimed_mask[dy0:dy1, dx0:dx1] |= inside_cont | cont_mask | sub_d
        inv_tight.sort(key=lambda b: (b[1] // 14, b[0]))

        for tx0, ty0, tx1, ty1 in inv_tight:
            tw, th = tx1 - tx0, ty1 - ty0
            st = sample_solid_bg_text_style(sub[ty0:ty1, tx0:tx1], cont_rgb.astype(np.uint8))
            st["erase_mode"] = "row_interp"
            st["bg_rgba"] = cont_rgba

            local_ebox = _grow_erase_box_safely(
                (tx0, ty0, tx1, ty1),
                inv_soft,
                inv_tight,
                dw,
                dh,
                base_pad_x=3,
                base_pad_y=2,
                max_grow_x=8,
                max_grow_y=5,
            )
            local_ebox = _clamp_erase_box_inside_mask(local_ebox, (tx0, ty0, tx1, ty1), ext_mask)

            # Determine usable horizontal interior span inside this container across the text band
            row_ok = (~ext_mask[ty0:ty1, :]).all(axis=0)
            ok_runs = find_1d_runs(row_ok, min_gap=1, min_len=max(8, tw))
            mid_x = (tx0 + tx1) // 2
            span_x0, span_x1 = local_ebox[0], local_ebox[2]
            for r0, r1 in ok_runs:
                if r0 <= mid_x < r1:
                    span_x0 = min(local_ebox[0], r0 + 3)
                    span_x1 = max(local_ebox[2], r1 - 3)
                    break

            has_h_sibling = False
            for ox0, oy0, ox1, oy1 in inv_tight:
                if (ox0, oy0, ox1, oy1) == (tx0, ty0, tx1, ty1):
                    continue
                if not (oy1 <= ty0 - 4 or oy0 >= ty1 + 4):
                    has_h_sibling = True
                    if ox1 <= tx0:
                        span_x0 = max(span_x0, min(local_ebox[0], ox1 + 4))
                    if ox0 >= tx1:
                        span_x1 = min(span_x1, max(local_ebox[2], ox0 - 4))

            span_w = max(16, span_x1 - span_x0)
            is_centered = (not has_h_sibling) and (
                abs(((tx0 + tx1) / 2.0) - ((span_x0 + span_x1) / 2.0)) <= max(8.0, span_w * 0.16)
            )

            reg_entry: Dict[str, Any] = {
                "bbox": [dx0 + tx0, dy0 + ty0, dx0 + tx1, dy0 + ty1],
                "erase_box": [dx0 + local_ebox[0], dy0 + local_ebox[1], dx0 + local_ebox[2], dy0 + local_ebox[3]],
                "max_w": int(span_w if is_centered else max(16, span_x1 - local_ebox[0])),
                "target_h": int(th),
                "align": "center" if is_centered else "left",
                "state_styles": [st],
            }
            if is_centered:
                reg_entry["render_x"] = int(dx0 + span_x0)
            regions_out.append(reg_entry)

    return regions_out


def analyze_single_panel(rel: str, arr: np.ndarray) -> Dict[str, Any]:
    """Scan a standalone full-size UI panel (notice cards, pure-white manual/info pages, dark capsule headers)."""
    h, w = arr.shape[:2]
    empty_asset = {
        "rel": rel,
        "w": w,
        "h": h,
        "kind": "single_panel",
        "multistate": None,
        "regions": [],
    }
    if w < 320 or h < 200:
        return empty_asset

    rgb = arr[:, :, :3].astype(np.int16)
    alpha = arr[:, :, 3]

    # Sample central 70% region at 4x stride to discover whether a dominant uniform UI card exists
    sy0, sy1 = int(h * 0.15), int(h * 0.85)
    sx0, sx1 = int(w * 0.15), int(w * 0.85)
    sub_rgb = arr[sy0:sy1:4, sx0:sx1:4, :3]
    sub_a = alpha[sy0:sy1:4, sx0:sx1:4]
    valid_px = sub_rgb[sub_a > 200]
    if len(valid_px) < 200:
        return empty_asset

    q = (valid_px // 16) * 16 + 8
    uniq, counts = np.unique(q, axis=0, return_counts=True)
    top_idx = int(np.argmax(counts))
    mode_rgb = uniq[top_idx].astype(np.int16)

    # Refine exact modal card color (cluster within +-18 so subtle paper grain across bin boundaries is never split)
    inliers = valid_px[np.abs(valid_px.astype(np.int16) - mode_rgb).max(axis=1) <= 18]
    if len(inliers) < 150 or float(len(inliers)) / float(len(valid_px)) < 0.25:
        return empty_asset
    card_rgb = np.median(inliers, axis=0).astype(np.int16)
    card_rgba = [int(card_rgb[0]), int(card_rgb[1]), int(card_rgb[2]), 255]
    card_lum = float(0.299 * card_rgb[0] + 0.587 * card_rgb[1] + 0.114 * card_rgb[2])
    card_inliers_std = float(np.mean(np.std(inliers.astype(np.float32), axis=0)))

    # Locate largest contiguous card component on 4x downsampled grid
    ds_rgb = arr[::4, ::4, :3].astype(np.int16)
    ds_a = alpha[::4, ::4]
    ds_card = (np.abs(ds_rgb - card_rgb).max(axis=2) <= 16) & (ds_a > 200)
    card_boxes = _connected_component_bboxes(ds_card)
    if not card_boxes:
        return empty_asset
    best_cb = max(card_boxes, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))
    cx0, cy0, cx1, cy1 = best_cb[0] * 4, best_cb[1] * 4, min(w, best_cb[2] * 4), min(h, best_cb[3] * 4)
    card_area_ratio = float((cx1 - cx0) * (cy1 - cy0)) / float(w * h)
    if card_area_ratio < 0.18 or (cx1 - cx0) < 240 or (cy1 - cy0) < 120:
        return empty_asset

    # Inset floating modal card borders to protect frame strokes; keep flush full-screen edges minimally inset
    base_inset = max(12, min(28, int(min(cx1 - cx0, cy1 - cy0) * 0.04)))
    edge_inset = 4
    ix0 = min(w - 1, cx0 + (edge_inset if cx0 <= 8 else base_inset))
    iy0 = min(h - 1, cy0 + (edge_inset if cy0 <= 8 else base_inset))
    ix1 = max(ix0 + 1, cx1 - (edge_inset if cx1 >= w - 8 else base_inset))
    iy1 = max(iy0 + 1, cy1 - (edge_inset if cy1 >= h - 8 else base_inset))

    roi_rgb = rgb[iy0:iy1, ix0:ix1]
    roi_a = alpha[iy0:iy1, ix0:ix1]
    diff_max = np.abs(roi_rgb - card_rgb).max(axis=2)
    diff_l2 = np.sqrt(np.sum((roi_rgb - card_rgb).astype(np.float32) ** 2, axis=2))
    # Verify interior is genuinely a clean UI card (allow slightly denser text/containers on ultra-uniform pages)
    flat_ratio = float(np.mean((diff_max <= 16) & (roi_a > 200)))
    if flat_ratio < 0.72 and not (flat_ratio >= 0.55 and card_inliers_std <= 6.0):
        return empty_asset

    # Pass 1: Detect inverted (light) text inside dark local containers (e.g. dark capsule/tab headers)
    claimed_mask = np.zeros((h, w), dtype=bool)
    container_regions: List[Dict[str, Any]] = []
    if card_lum >= 140.0:
        container_regions.extend(
            _detect_inverted_container_regions(arr, (ix0, iy0, ix1, iy1), card_rgb, card_lum, claimed_mask)
        )
        # On full-screen light/white info pages, also scan flush dark header/footer/sidebar strips outside ds_card
        if card_area_ratio >= 0.45 and cx0 <= 8 and cx1 >= w - 8:
            if cy0 >= 20:
                container_regions.extend(
                    _detect_inverted_container_regions(arr, (0, 0, w, min(h, cy0 + 4)), card_rgb, card_lum, claimed_mask)
                )
            if h - cy1 >= 20:
                container_regions.extend(
                    _detect_inverted_container_regions(arr, (0, max(0, cy1 - 4), w, h), card_rgb, card_lum, claimed_mask)
                )
        if card_area_ratio >= 0.45 and cy0 <= 8 and cy1 >= h - 8:
            if cx0 >= 36:
                container_regions.extend(
                    _detect_inverted_container_regions(arr, (0, 0, min(w, cx0 + 4), h), card_rgb, card_lum, claimed_mask)
                )
            if w - cx1 >= 36:
                container_regions.extend(
                    _detect_inverted_container_regions(arr, (max(0, cx1 - 4), 0, w, h), card_rgb, card_lum, claimed_mask)
                )

    # Pass 2: Normal foreground text on card_rgb (excluding claimed dark containers + 2px outer border margin)
    excl_roi = _dilate_2d_bool(claimed_mask[iy0:iy1, ix0:ix1], rx=2, ry=2) if claimed_mask.any() else None
    text_mask = (diff_max > 18) | (diff_l2 > 26.0)
    if excl_roi is not None:
        text_mask = text_mask & (~excl_roi)

    soft_mask_full = np.zeros((h, w), dtype=bool)
    soft_roi = (diff_max > 8) | (diff_l2 > 12.0)
    if excl_roi is not None:
        soft_roi = soft_roi & (~excl_roi)
    soft_mask_full[iy0:iy1, ix0:ix1] = soft_roi

    dilated = _dilate_2d_bool(text_mask, rx=14, ry=1)
    raw_boxes = _connected_component_bboxes(dilated)

    card_w = ix1 - ix0
    tight_boxes = _split_tall_text_boxes(
        raw_boxes,
        text_mask,
        offset_x=ix0,
        offset_y=iy0,
        min_h=10,
        min_w=14,
        max_line_h=64,
        max_block_h=240,
        max_fill_density=0.88,
        split_min_h=34,
        card_w=card_w,
    )

    if not tight_boxes and not container_regions:
        return empty_asset

    card_cx = (ix0 + ix1) / 2.0
    all_normal_and_cont_boxes = list(tight_boxes) + [tuple(r["bbox"]) for r in container_regions]
    normal_regions: List[Dict[str, Any]] = []
    for bx0, by0, bx1, by1 in tight_boxes:
        bw, bh = bx1 - bx0, by1 - by0
        roi = arr[by0:by1, bx0:bx1]
        st = sample_solid_bg_text_style(roi, card_rgb.astype(np.uint8))
        st["erase_mode"] = "solid"
        st["bg_rgba"] = card_rgba
        ebox = _grow_erase_box_safely(
            (bx0, by0, bx1, by1),
            soft_mask_full,
            all_normal_and_cont_boxes,
            w,
            h,
            base_pad_x=4,
            base_pad_y=3,
            max_grow_x=10,
            max_grow_y=6,
        )
        # Clamp erase box safely inside card interior and away from claimed dark containers
        ebox = [max(ix0, ebox[0]), max(iy0, ebox[1]), min(ix1, ebox[2]), min(iy1, ebox[3])]
        if claimed_mask.any():
            ebox = _clamp_erase_box_inside_mask(ebox, (bx0, by0, bx1, by1), claimed_mask)

        # Check for sibling regions on the same horizontal band (e.g. 2-column manual layouts)
        next_x = ix1 - 16
        has_h_sibling = False
        for ox0, oy0, ox1, oy1 in all_normal_and_cont_boxes:
            if (ox0, oy0, ox1, oy1) == (bx0, by0, bx1, by1):
                continue
            if not (oy1 <= by0 - 4 or oy0 >= by1 + 4):
                has_h_sibling = True
                if ox0 > bx1:
                    next_x = min(next_x, ox0 - 14)

        line_cx = (bx0 + bx1) / 2.0
        is_centered = (not has_h_sibling) and (abs(line_cx - card_cx) <= card_w * 0.10)
        align = "center" if is_centered else "left"
        if is_centered:
            avail_w = int(min(card_w - 32, max(bw + 48, card_w * 0.86)))
            normal_regions.append({
                "bbox": [bx0, by0, bx1, by1],
                "erase_box": ebox,
                "render_x": int(max(ix0 + 16, round(card_cx - avail_w / 2.0))),
                "max_w": max(24, avail_w),
                "target_h": int(bh),
                "align": align,
                "state_styles": [st],
            })
        else:
            max_right_w = max(bw + 16, next_x - ebox[0])
            avail_w = int(min(max_right_w, max(bw + 32, card_w * 0.80)))
            normal_regions.append({
                "bbox": [bx0, by0, bx1, by1],
                "erase_box": ebox,
                "max_w": max(24, avail_w),
                "target_h": int(bh),
                "align": align,
                "state_styles": [st],
            })

    combined = normal_regions + container_regions
    combined.sort(key=lambda r: (r["bbox"][1] // 18, r["bbox"][0]))
    regions: List[Dict[str, Any]] = []
    for reg_idx, reg in enumerate(combined, start=1):
        regions.append({
            "id": f"{rel}#{reg_idx}",
            "local_id": reg_idx,
            **reg,
        })

    return {
        "rel": rel,
        "w": w,
        "h": h,
        "kind": "single_panel",
        "multistate": None,
        "regions": regions,
    }


def analyze_shared_panels(group_items: List[Tuple[str, np.ndarray]], work_dir: str, group_key: str) -> List[Dict[str, Any]]:
    """Recover clean shared background across sibling full-size panels (e.g. conf/bg01..03) and box text regions."""
    rgb_list = [arr[:, :, :3].astype(np.uint8) for _, arr in group_items]
    h, w = rgb_list[0].shape[:2]

    # Check pairwise similarity to make sure panels truly share a common canvas
    if len(rgb_list) >= 2:
        sim_ratios = []
        for i in range(len(rgb_list)):
            for j in range(i + 1, len(rgb_list)):
                d = np.abs(rgb_list[i].astype(np.int16) - rgb_list[j].astype(np.int16)).max(axis=2)
                sim_ratios.append(float(np.mean(d <= 6)))
        shares_bg = max(sim_ratios) >= 0.45
    else:
        shares_bg = False

    results: List[Dict[str, Any]] = []
    if not shares_bg:
        for rel, arr in group_items:
            results.append(analyze_single_panel(rel, arr))
        return results

    clean_bg = _recover_consensus_bg(rgb_list)
    # Also recover clean alpha channel (critical for semi-transparent UI panels where alpha < 255!)
    alpha_stack = np.stack([arr[:, :, 3] for _, arr in group_items], axis=0)
    clean_alpha = np.min(alpha_stack, axis=0).astype(np.uint8)
    clean_bg_rgba = np.dstack([clean_bg, clean_alpha])

    clean_bg_rel = f"clean_bg/{group_key.replace('/', '_').replace(':', '_')}.png"
    clean_bg_abs = os.path.join(work_dir, clean_bg_rel)
    os.makedirs(os.path.dirname(clean_bg_abs), exist_ok=True)
    Image.fromarray(clean_bg_rgba, "RGBA").save(clean_bg_abs)

    for rel, arr in group_items:
        rgb = arr[:, :, :3].astype(np.int16)
        alpha = arr[:, :, 3].astype(np.int16)
        rgb_diff_max = np.abs(rgb - clean_bg.astype(np.int16)).max(axis=2)
        rgb_diff_l2 = np.sqrt(np.sum((rgb - clean_bg.astype(np.int16)).astype(np.float32) ** 2, axis=2))
        alpha_diff = np.abs(alpha - clean_alpha.astype(np.int16))
        chroma_diff = np.maximum(rgb_diff_max, alpha_diff)
        text_mask = (chroma_diff > 18) | (rgb_diff_l2 > 26.0)
        soft_halo_mask = (chroma_diff > 7) | (rgb_diff_l2 > 11.0)

        # 2D horizontal dilation (joins characters within one label, keeps columns & stacked rows separate!)
        dilated = _dilate_2d_bool(text_mask, rx=10, ry=1)
        raw_boxes = _connected_component_bboxes(dilated)

        # Tighten every component bbox using full-channel RGB+Alpha diff against local clean_bg
        # (catches pastel pink/blue text whose luminance is close to cream/light canvas!).
        tight_boxes: List[Tuple[int, int, int, int]] = []
        for gx0, gy0, gx1, gy1 in raw_boxes:
            sub_chroma = chroma_diff[gy0:gy1, gx0:gx1]
            sub_l2 = rgb_diff_l2[gy0:gy1, gx0:gx1]
            own_ink = (sub_chroma > 16) | (sub_l2 > 24.0)
            if not own_ink.any():
                own_ink = sub_chroma > 20
            ys = np.where(own_ink.any(axis=1))[0]
            xs = np.where(own_ink.any(axis=0))[0]
            if len(ys) == 0 or len(xs) == 0:
                continue
            ix0, ix1 = gx0 + int(xs[0]), gx0 + int(xs[-1]) + 1
            iy0, iy1 = gy0 + int(ys[0]), gy0 + int(ys[-1]) + 1
            iw, ih = ix1 - ix0, iy1 - iy0

            # If a component is tall enough to contain 2+ stacked lines (e.g. tight multi-line descriptions),
            # project the panel's OWN ink density horizontally and split across internal near-empty valleys!
            local_ink = own_ink[(iy0 - gy0):(iy1 - gy0), (ix0 - gx0):(ix1 - gx0)]
            y_bands: List[Tuple[int, int]] = [(iy0, iy1)]
            if 26 <= ih <= 120:
                row_counts = local_ink.sum(axis=1)
                row_thresh = max(1, int(iw * 0.015))
                split_runs = find_1d_runs(row_counts > row_thresh, min_gap=1, min_len=7)
                if len(split_runs) >= 2:
                    y_bands = [(iy0 + r0, iy0 + r1) for r0, r1 in split_runs]

            for band_y0, band_y1 in y_bands:
                band_m = own_ink[(band_y0 - gy0):(band_y1 - gy0), (ix0 - gx0):(ix1 - gx0)]
                bys = np.where(band_m.any(axis=1))[0]
                if len(bys) == 0:
                    continue
                by0, by1 = band_y0 + int(bys[0]), band_y0 + int(bys[-1]) + 1

                # Trim distant 1-2px overlap residue specks on left/right edges while keeping bullets (`• `) intact
                col_counts = own_ink[(by0 - gy0):(by1 - gy0), (ix0 - gx0):(ix1 - gx0)].sum(axis=0)
                col_runs = find_1d_runs(col_counts >= 2, min_gap=16, min_len=2)
                if col_runs:
                    max_run_w = max(r1 - r0 for r0, r1 in col_runs)
                    kept_runs = [
                        (r0, r1)
                        for r0, r1 in col_runs
                        if (r1 - r0) >= 6 or max_run_w < 24
                    ]
                    if not kept_runs:
                        kept_runs = col_runs
                    bx0, bx1 = ix0 + kept_runs[0][0], ix0 + kept_runs[-1][1]
                else:
                    bxs = np.where(band_m.any(axis=0))[0]
                    if len(bxs) == 0:
                        continue
                    bx0, bx1 = ix0 + int(bxs[0]), ix0 + int(bxs[-1]) + 1

                bw, bh = bx1 - bx0, by1 - by0
                # Skip tiny pixel noise and giant portrait/illustration cards
                if bh < 8 or bw < 10 or bh > 46:
                    continue
                # Skip large nearly-solid graphic rectangles (fill density > 0.88 and tall)
                fill_density = float(np.mean(text_mask[by0:by1, bx0:bx1]))
                if fill_density > 0.88 and bh > 24:
                    continue
                # Reject ghost boxes where the panel itself is flat background (accept either luminance OR chroma contrast!)
                roi_rgb = arr[by0:by1, bx0:bx1, :3].astype(np.float32)
                roi_lum = 0.299 * roi_rgb[:, :, 0] + 0.587 * roi_rgb[:, :, 1] + 0.114 * roi_rgb[:, :, 2]
                roi_chroma = chroma_diff[by0:by1, bx0:bx1]
                if float(np.percentile(roi_lum, 96) - np.percentile(roi_lum, 4)) < 22.0 and float(np.percentile(roi_chroma, 96)) < 20.0:
                    continue
                tight_boxes.append((bx0, by0, bx1, by1))

        # Reading-order sort: top-to-bottom in row bands (tolerance 14px), left-to-right within band
        tight_boxes.sort(key=lambda b: (b[1] // 18, b[0]))

        regions: List[Dict[str, Any]] = []
        for reg_idx, (bx0, by0, bx1, by1) in enumerate(tight_boxes, start=1):
            bw, bh = bx1 - bx0, by1 - by0
            roi = arr[by0:by1, bx0:bx1]
            bg_patch = clean_bg[by0:by1, bx0:bx1]
            bg_med = np.median(bg_patch.reshape(-1, 3), axis=0)
            st = sample_solid_bg_text_style(roi, bg_med)
            st["erase_mode"] = "clean_bg"

            # Estimate safe horizontal room before colliding with another label on the same vertical band
            next_x = w - 24
            for ox0, oy0, ox1, oy1 in tight_boxes:
                if ox0 > bx1 and not (oy1 <= by0 - 4 or oy0 >= by1 + 4):
                    next_x = min(next_x, ox0 - 14)
            avail_w = max(bw + 16, min(next_x - bx0, int(w * 0.38)))
            ebox = _grow_erase_box_safely(
                (bx0, by0, bx1, by1),
                soft_halo_mask,
                tight_boxes,
                w,
                h,
                base_pad_x=4,
                base_pad_y=3,
                max_grow_x=12,
                max_grow_y=8,
            )

            regions.append({
                "id": f"{rel}#{reg_idx}",
                "local_id": reg_idx,
                "bbox": [bx0, by0, bx1, by1],
                "erase_box": ebox,
                "max_w": int(avail_w),
                "target_h": int(bh),
                "align": "left",
                "state_styles": [st],
            })

        results.append({
            "rel": rel,
            "w": w,
            "h": h,
            "kind": "fullscreen_panel",
            "clean_bg_rel": clean_bg_rel,
            "multistate": None,
            "regions": regions,
        })

    return results


def draw_som_tag(draw: ImageDraw.ImageDraw, x: int, y: int, label: str, font: ImageFont.FreeTypeFont):
    bb = draw.textbbox((0, 0), label, font=font)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    pad_x, pad_y = 3, 1
    rx0 = max(0, x)
    ry0 = max(0, y - th - pad_y * 2 - 1)
    draw.rectangle([rx0, ry0, rx0 + tw + pad_x * 2, ry0 + th + pad_y * 2], fill=(220, 38, 38, 235))
    draw.text((rx0 + pad_x - bb[0], ry0 + pad_y - bb[1]), label, font=font, fill=(255, 255, 255, 255))


def build_som_sheets(input_root: str, work_dir: str, assets: List[Dict[str, Any]], font_path: str) -> List[str]:
    som_dir = os.path.join(work_dir, "som_sheets")
    os.makedirs(som_dir, exist_ok=True)
    tag_font = load_font(font_path, 12, weight=700)
    hdr_font = load_font(font_path, 13, weight=700)
    out_paths: List[str] = []

    # 1. Group buttons/small overlays/backed cards into compact 2x magnified Contact Sheets (up to 9 per sheet)
    small_assets = [a for a in assets if a["kind"] not in PANEL_ASSET_KINDS and a.get("regions")]
    per_sheet = 9
    for page_idx in range(0, len(small_assets), per_sheet):
        chunk = small_assets[page_idx:page_idx + per_sheet]
        cols = 3
        rows = (len(chunk) + cols - 1) // cols
        cw, ch = 440, 260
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
            # Show Frame 0 magnified (with red SoM boxes) on left + compact full multistate thumbnail on right
            if ms:
                arr = np.array(im)
                f0_im = Image.fromarray(slice_frame(arr, ms, 0), "RGBA")
            else:
                f0_im = im

            avail_w, avail_h = cw - 24, ch - 46
            scale = min(2.4, avail_w / max(1, f0_im.width), avail_h / max(1, f0_im.height))
            nw, nh = max(1, int(round(f0_im.width * scale))), max(1, int(round(f0_im.height * scale)))
            ox = x0 + (cw - nw) // 2
            oy = y0 + 34 + (avail_h - nh) // 2
            chk = make_checker(nw, nh, 8)
            chk.alpha_composite(f0_im.resize((nw, nh), Image.Resampling.LANCZOS))
            canvas.alpha_composite(chk, (ox, oy))

            for reg in asset.get("regions", []):
                bx0, by0, bx1, by1 = reg["bbox"]
                sx0 = ox + int(round(bx0 * scale))
                sy0 = oy + int(round(by0 * scale))
                sx1 = ox + int(round(bx1 * scale))
                sy1 = oy + int(round(by1 * scale))
                draw.rectangle([sx0, sy0, sx1, sy1], outline=(239, 68, 68, 255), width=2)
                draw_som_tag(draw, sx0, sy0, f"#{reg['local_id']}", tag_font)

        sheet_rel = f"som_sheets/som_buttons_{page_idx // per_sheet + 1}.png"
        canvas.convert("RGB").save(os.path.join(work_dir, sheet_rel))
        out_paths.append(sheet_rel)

    # 2. Emit per-page annotated SoM PNG for each fullscreen panel with detected regions
    for asset in assets:
        if asset["kind"] not in PANEL_ASSET_KINDS:
            continue
        if not asset.get("regions"):
            continue
        im = try_open_rgba(os.path.join(input_root, asset["rel"]))
        if im is None:
            continue
        draw = ImageDraw.Draw(im)
        for reg in asset["regions"]:
            bx0, by0, bx1, by1 = reg["bbox"]
            draw.rectangle([bx0 - 2, by0 - 2, bx1 + 2, by1 + 2], outline=(220, 38, 38, 255), width=2)
            draw_som_tag(draw, bx0 - 2, by0 - 2, f"#{reg['local_id']}", tag_font)
        safe_name = asset["rel"].replace("/", "_").replace("\\", "_")
        sheet_rel = f"som_sheets/som_panel_{safe_name}"
        # Keep readable resolution (max 1280px wide)
        if im.width > 1280:
            ratio = 1280 / im.width
            im_out = im.resize((1280, int(im.height * ratio)), Image.Resampling.LANCZOS)
        else:
            im_out = im
        im_out.convert("RGB").save(os.path.join(work_dir, sheet_rel))
        out_paths.append(sheet_rel)

        # Also emit a 2.5x magnified numbered Region Zoom Strip so lightweight VLMs never misread tiny glyphs
        orig_clean = try_open_rgba(os.path.join(input_root, asset["rel"]))
        if orig_clean is not None and asset["regions"]:
            regs = asset["regions"]
            z_cols = 2
            z_rows = (len(regs) + z_cols - 1) // z_cols
            cell_w, cell_h = 620, 68
            z_canvas = Image.new("RGBA", (z_cols * cell_w + 16, z_rows * cell_h + 44), (24, 26, 32, 255))
            zd = ImageDraw.Draw(z_canvas)
            zd.text((12, 10), f"{asset['rel']} — 2.5x Zoomed Regions (cross-check tiny characters here)", font=hdr_font, fill=(235, 240, 252, 255))
            for idx_r, reg in enumerate(regs):
                rr, cc = divmod(idx_r, z_cols)
                cx0, cy0 = 8 + cc * cell_w, 38 + rr * cell_h
                zd.rectangle([cx0 + 2, cy0 + 2, cx0 + cell_w - 4, cy0 + cell_h - 4], fill=(32, 35, 43, 255), outline=(65, 72, 86, 255))
                # Draw red #N pill on left of cell
                tag = f"#{reg['local_id']}"
                zd.rectangle([cx0 + 8, cy0 + 18, cx0 + 48, cy0 + 48], fill=(220, 38, 38, 240))
                tbb = zd.textbbox((0, 0), tag, font=hdr_font)
                zd.text(
                    (cx0 + 28 - (tbb[2] - tbb[0]) // 2 - tbb[0], cy0 + 33 - (tbb[3] - tbb[1]) // 2 - tbb[1]),
                    tag,
                    font=hdr_font,
                    fill=(255, 255, 255, 255),
                )
                bx0, by0, bx1, by1 = reg["bbox"]
                pad = 4
                crop = orig_clean.crop((
                    max(0, bx0 - pad),
                    max(0, by0 - pad),
                    min(orig_clean.width, bx1 + pad),
                    min(orig_clean.height, by1 + pad),
                ))
                avail_zw, avail_zh = cell_w - 66, cell_h - 14
                zscale = min(2.5, avail_zw / max(1, crop.width), avail_zh / max(1, crop.height))
                zw, zh = max(1, int(round(crop.width * zscale))), max(1, int(round(crop.height * zscale)))
                z_im = crop.resize((zw, zh), Image.Resampling.LANCZOS)
                # Composite over light neutral backing if translucent so dark text remains crisp
                backing = Image.new("RGBA", (zw, zh), (235, 235, 240, 255))
                backing.alpha_composite(z_im)
                z_canvas.alpha_composite(backing, (cx0 + 56, cy0 + (cell_h - zh) // 2))
            zoom_rel = f"som_sheets/som_zoom_{safe_name}"
            z_canvas.convert("RGB").save(os.path.join(work_dir, zoom_rel))
            out_paths.append(zoom_rel)

    return out_paths


def cmd_scan(args: argparse.Namespace) -> None:
    t0 = time.perf_counter()
    input_root = os.path.abspath(args.input)
    work_dir = os.path.abspath(args.out)
    os.makedirs(work_dir, exist_ok=True)
    font_path = resolve_cjk_font_path("sans")

    include_kws = tuple(k.strip().lower() for k in (args.include or "").split(",") if k.strip()) or DEFAULT_INCLUDE_KEYWORDS
    max_images = max(0, int(args.max_images))

    # Pass 1: Collect ALL matching image paths across the entire directory tree before applying max_images cap
    # Two-level bucketing: outer = matched include-keyword order, inner = relative directory (balanced Round-Robin)
    buckets_by_kw: Dict[int, Dict[str, List[Tuple[str, str]]]] = defaultdict(lambda: defaultdict(list))
    total_matched = 0

    for dirpath, dirnames, filenames in os.walk(input_root):
        # Prune obviously non-UI directories unless explicitly matched by include_kws
        dirnames[:] = [
            d for d in sorted(dirnames)
            if not (d.lower() in EXCLUDE_DIR_KEYWORDS and d.lower() not in include_kws)
        ]
        for fn in sorted(filenames):
            if not fn.lower().endswith(SUPPORTED_IMAGE_EXTS):
                continue
            abs_p = os.path.join(dirpath, fn)
            rel = os.path.relpath(abs_p, input_root).replace("\\", "/")
            rel_low = rel.lower()
            matched_kw_idx = -1
            for idx_kw, kw in enumerate(include_kws):
                if kw in rel_low:
                    matched_kw_idx = idx_kw
                    break
            if matched_kw_idx < 0:
                continue
            rel_dir = os.path.dirname(rel) or "."
            buckets_by_kw[matched_kw_idx][rel_dir].append((rel, abs_p))
            total_matched += 1

    # Pass 2: Balanced two-level Round-Robin quota sampling up to max_images
    # Preserves proportional representation across all requested keywords and subdirectories
    kw_queues: List[Dict[str, Any]] = []
    for kw_idx in sorted(buckets_by_kw.keys()):
        dir_map = buckets_by_kw[kw_idx]
        dir_list = []
        for d_name in sorted(dir_map.keys()):
            items_sorted = sorted(dir_map[d_name], key=lambda x: x[0])
            dir_list.append({"dir": d_name, "items": items_sorted, "pos": 0})
        kw_queues.append({"kw_idx": kw_idx, "dirs": dir_list, "dir_cursor": 0})

    candidates: List[Tuple[str, Image.Image]] = []
    skipped_unreadable = 0

    def _pop_next_from_kw(q_obj: Dict[str, Any]) -> Optional[Tuple[str, str]]:
        dirs = q_obj["dirs"]
        n_dirs = len(dirs)
        if n_dirs == 0:
            return None
        for _ in range(n_dirs):
            d_idx = q_obj["dir_cursor"] % n_dirs
            q_obj["dir_cursor"] = (d_idx + 1) % n_dirs
            entry = dirs[d_idx]
            if entry["pos"] < len(entry["items"]):
                item = entry["items"][entry["pos"]]
                entry["pos"] += 1
                return item
        return None

    active_kw = list(kw_queues)
    while len(candidates) < max_images and active_kw:
        next_active: List[Dict[str, Any]] = []
        for q_obj in active_kw:
            if len(candidates) >= max_images:
                next_active.append(q_obj)
                continue
            picked = False
            while True:
                item = _pop_next_from_kw(q_obj)
                if item is None:
                    break
                rel, abs_p = item
                im = try_open_rgba(abs_p)
                if im is None:
                    skipped_unreadable += 1
                    continue
                if im.width <= 4 or im.height <= 4:
                    continue
                candidates.append((rel, im))
                picked = True
                break
            if picked:
                next_active.append(q_obj)
        active_kw = next_active

    # Tally remaining unvisited matched files by directory for explicit truncation diagnostics
    omitted_by_dir: Dict[str, int] = {}
    for q_obj in kw_queues:
        for entry in q_obj["dirs"]:
            rem = len(entry["items"]) - entry["pos"]
            if rem > 0:
                d_name = entry["dir"]
                omitted_by_dir[d_name] = omitted_by_dir.get(d_name, 0) + rem
    omitted_by_dir = dict(sorted(omitted_by_dir.items()))
    truncated = len(omitted_by_dir) > 0

    assets: List[Dict[str, Any]] = []
    panel_groups: Dict[str, List[Tuple[str, np.ndarray]]] = defaultdict(list)

    for rel, im in candidates:
        arr = np.array(im)
        h, w = arr.shape[:2]
        if w >= 640 and h >= 360:
            gkey = f"{os.path.dirname(rel) or 'root'}_{w}x{h}"
            panel_groups[gkey].append((rel, arr))
            continue

        ms = detect_multistate(arr)
        if ms:
            assets.append(analyze_multistate_button(rel, arr, ms))
        else:
            assets.append(analyze_single_overlay(rel, arr))

    for gkey, group in panel_groups.items():
        assets.extend(analyze_shared_panels(group, work_dir, gkey))

    assets.sort(key=lambda a: a["rel"])
    som_sheets = build_som_sheets(input_root, work_dir, assets, font_path)

    manifest = {
        "schema": 1,
        "input_root": input_root,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "asset_count": len(assets),
        "region_count": sum(len(a.get("regions", [])) for a in assets),
        "skipped_unreadable": skipped_unreadable,
        "total_matched": total_matched,
        "truncated": truncated,
        "omitted_by_dir": omitted_by_dir,
        "som_sheets": som_sheets,
        "assets": assets,
    }

    manifest_path = os.path.join(work_dir, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)

    # Also write a compact LLM-friendly checklist of all region IDs (no bulky RGB/pixel arrays)
    compact_items = []
    for a in assets:
        for r in a.get("regions", []):
            compact_items.append({
                "id": r["id"],
                "file": a["rel"],
                "kind": a["kind"],
                "max_w_px": r["max_w"],
                "target_h_px": r["target_h"],
            })
    with open(os.path.join(work_dir, "regions_index.json"), "w", encoding="utf-8") as f:
        json.dump(compact_items, f, ensure_ascii=False, indent=2)

    summary = {
        "ok": True,
        "elapsed_ms": int((time.perf_counter() - t0) * 1000),
        "input_root": input_root,
        "work_dir": work_dir,
        "manifest": manifest_path,
        "regions_index": os.path.join(work_dir, "regions_index.json"),
        "asset_count": len(assets),
        "region_count": manifest["region_count"],
        "skipped_unreadable": skipped_unreadable,
        "total_matched": total_matched,
        "truncated": truncated,
        "omitted_by_dir": omitted_by_dir,
        "som_sheets": [os.path.join(work_dir, p) for p in som_sheets],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))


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
    cw = max(8, int(canvas_w)) * S
    ch = max(8, int(canvas_h)) * S
    sw_s = int(round(stroke_w * S)) if (stroke_rgb and stroke_w > 0) else 0
    margin_s = int(round((stroke_w + glow_radius) * S)) * 2 + 2

    def measure(font: ImageFont.FreeTypeFont) -> Tuple[int, int, int, int]:
        if vertical:
            max_cw = 0
            total_h = 0
            for i, ch_c in enumerate(text):
                bb = font.getbbox(ch_c, stroke_width=sw_s)
                max_cw = max(max_cw, bb[2] - bb[0])
                total_h += (bb[3] - bb[1]) + (int(round(letter_spacing * S)) if i < len(text) - 1 else 0)
            return (max_cw, total_h, 0, 0)
        if letter_spacing == 0 or len(text) <= 1:
            bb = font.getbbox(text, stroke_width=sw_s)
            return (bb[2] - bb[0], bb[3] - bb[1], bb[0], bb[1])
        total_w = 0
        min_y, max_y = 10**9, -10**9
        for i, ch_c in enumerate(text):
            bb = font.getbbox(ch_c, stroke_width=sw_s)
            total_w += (bb[2] - bb[0]) + (int(round(letter_spacing * S)) if i < len(text) - 1 else 0)
            min_y = min(min_y, bb[1])
            max_y = max(max_y, bb[3])
        return (total_w, max_y - min_y, 0, min_y)

    init_size = max(8 * S, int(round(target_h * S * 0.96)))
    size = init_size
    limit_w = max(8, int(max_w) * S - margin_s)
    limit_h = max(8, int(canvas_h) * S - int(round(stroke_w * S)))

    while size > 7 * S:
        f = load_font(font_path, size, weight)
        tw, th, bx, by = measure(f)
        if tw <= limit_w and th <= limit_h:
            break
        size -= 2

    compressed = size < int(init_size * 0.72)
    font = load_font(font_path, size, weight)
    tw, th, bx, by = measure(font)

    if align == "center":
        ox = (cw - tw) // 2
    elif align == "right":
        ox = cw - tw - int(round((stroke_w + glow_radius) * S)) - 1
    else:
        ox = int(round((stroke_w + glow_radius) * S)) + 1
    oy = (ch - th) // 2 - by

    def draw_text_into(draw: ImageDraw.ImageDraw, fill, sw=0, sfill=None):
        if vertical:
            cy = (ch - th) // 2
            for ch_c in text:
                ref_bb = font.getbbox(ch_c, stroke_width=sw_s)
                ch_w = ref_bb[2] - ref_bb[0]
                cx = (cw - ch_w) // 2 - ref_bb[0]
                draw.text((cx, cy - ref_bb[1]), ch_c, font=font, fill=fill, stroke_width=sw, stroke_fill=sfill)
                cy += (ref_bb[3] - ref_bb[1]) + int(round(letter_spacing * S))
            return
        if letter_spacing == 0 or len(text) <= 1:
            draw.text((ox - bx, oy), text, font=font, fill=fill, stroke_width=sw, stroke_fill=sfill)
        else:
            cx = ox
            for ch_c in text:
                ref_bb = font.getbbox(ch_c, stroke_width=sw_s)
                draw.text((cx - ref_bb[0], oy), ch_c, font=font, fill=fill, stroke_width=sw, stroke_fill=sfill)
                cx += (ref_bb[2] - ref_bb[0]) + int(round(letter_spacing * S))

    # Pre-fill transparent pixels with the target layer RGB (alpha=0) so GaussianBlur
    # and Lanczos downsampling never bleed black (0,0,0) fringing into bright halos or text.
    layer = Image.new("RGBA", (cw, ch), (*fill_rgb, 0))
    if glow_rgb and glow_radius > 0:
        gl = Image.new("RGBA", (cw, ch), (*glow_rgb, 0))
        gd = ImageDraw.Draw(gl)
        glow_sw = max(1, int(round((stroke_w + 1.4) * S)))
        draw_text_into(gd, (*glow_rgb, 240), sw=glow_sw, sfill=(*glow_rgb, 240))
        gl = gl.filter(ImageFilter.GaussianBlur(radius=glow_radius * S))
        layer = Image.alpha_composite(layer, gl)

    # Draw outward stroke strictly underneath pure unstroked solid fill so Pillow's centered
    # stroke expansion never eats into the glyph interior (preventing hollow thin strokes).
    if sw_s > 0 and stroke_rgb:
        sl = Image.new("RGBA", (cw, ch), (*stroke_rgb, 0))
        sd = ImageDraw.Draw(sl)
        draw_text_into(sd, (*stroke_rgb, 255), sw=sw_s, sfill=(*stroke_rgb, 255))
        layer = Image.alpha_composite(layer, sl)

    fl = Image.new("RGBA", (cw, ch), (*fill_rgb, 0))
    fd = ImageDraw.Draw(fl)
    draw_text_into(fd, (*fill_rgb, 255), sw=0, sfill=None)
    layer = Image.alpha_composite(layer, fl)
    return layer.resize((cw // S, ch // S), Image.Resampling.LANCZOS), compressed


def cmd_render(args: argparse.Namespace) -> None:
    t0 = time.perf_counter()
    work_dir = os.path.abspath(args.work)
    manifest_path = os.path.join(work_dir, "manifest.json")
    if not os.path.isfile(manifest_path):
        raise FileNotFoundError(f"manifest.json not found in {work_dir}; run `scan` first.")

    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)
    with open(os.path.abspath(args.plan), "r", encoding="utf-8") as f:
        plan = json.load(f)

    input_root = manifest["input_root"]
    plan_dict = plan if isinstance(plan, dict) else {}
    cli_font = (getattr(args, "font", None) or "").strip()
    cli_font_style = (getattr(args, "font_style", None) or "").strip()
    explicit_font: Optional[str] = None
    if cli_font and os.path.isfile(cli_font):
        explicit_font = cli_font
        font_style = cli_font_style or str(plan_dict.get("font_style") or "sans")
    else:
        font_style = cli_font_style or cli_font or str(plan_dict.get("font_style") or "sans")
        if isinstance(plan_dict.get("font_path"), str) and plan_dict.get("font_path"):
            explicit_font = plan_dict["font_path"]
    font_path = resolve_cjk_font_path(font_style, explicit_font)

    plan_by_id: Dict[str, Dict[str, Any]] = {}
    if isinstance(plan, list):
        for item in plan:
            if isinstance(item, dict) and item.get("id"):
                plan_by_id[str(item["id"])] = item
    elif isinstance(plan, dict):
        if isinstance(plan.get("items"), list):
            for item in plan["items"]:
                if isinstance(item, dict) and item.get("id"):
                    plan_by_id[str(item["id"])] = item
        if isinstance(plan.get("regions"), dict):
            for rid, entry in plan["regions"].items():
                if isinstance(entry, dict):
                    plan_by_id[str(rid)] = {"id": str(rid), **entry}
        elif isinstance(plan.get("regions"), list):
            for item in plan["regions"]:
                if isinstance(item, dict) and item.get("id"):
                    plan_by_id[str(item["id"])] = item
        if not plan_by_id:
            # Also tolerate flat map {"file#1": {"action": "translate", "zh": "..."}}
            for rid, entry in plan.items():
                if "#" in str(rid) and isinstance(entry, dict):
                    plan_by_id[str(rid)] = {"id": str(rid), **entry}

    all_manifest_ids = {
        reg["id"]
        for asset in manifest.get("assets", [])
        for reg in asset.get("regions", [])
    }
    unknown_ids = sorted(rid for rid in plan_by_id if rid not in all_manifest_ids)
    warnings: List[str] = []
    if unknown_ids:
        warnings.append(f"Plan contains {len(unknown_ids)} region ID(s) not in manifest: {unknown_ids[:8]}")

    out_root = os.path.abspath(args.out) if getattr(args, "out", None) else os.path.join(work_dir, "output")
    preview_root = os.path.abspath(args.preview) if getattr(args, "preview", None) else os.path.join(work_dir, "preview")
    os.makedirs(out_root, exist_ok=True)
    os.makedirs(preview_root, exist_ok=True)

    rendered_files: List[Dict[str, Any]] = []
    skipped_logos: List[Dict[str, Any]] = []

    for asset in manifest.get("assets", []):
        rel = asset["rel"]
        asset_regions = asset.get("regions", [])
        active_edits = []
        for reg in asset_regions:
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
        clean_bg_arr = None
        if asset.get("clean_bg_rel"):
            cbg_path = os.path.join(work_dir, asset["clean_bg_rel"])
            if os.path.isfile(cbg_path):
                clean_bg_arr = np.array(Image.open(cbg_path).convert("RGBA"))

        out_im = Image.new("RGBA", (im.width, im.height), (0, 0, 0, 0))
        compressed_ids: List[str] = []

        for s in range(states):
            frame_arr = slice_frame(arr, ms, s).copy()
            fh, fw = frame_arr.shape[:2]

            # Pass 1: Erase ONLY translated regions for this state
            for reg, entry in active_edits:
                ex0, ey0, ex1, ey1 = reg["erase_box"]
                ex0, ey0 = max(0, ex0), max(0, ey0)
                ex1, ey1 = min(fw, ex1), min(fh, ey1)
                styles = reg.get("state_styles", [])
                st = styles[s] if s < len(styles) else (styles[0] if styles else {})
                emode = st.get("erase_mode", "transparent")
                if emode == "clean_bg" and clean_bg_arr is not None:
                    frame_arr[ey0:ey1, ex0:ex1] = clean_bg_arr[ey0:ey1, ex0:ex1]
                elif emode == "row_interp" and isinstance(st.get("bg_rgba"), list) and len(st["bg_rgba"]) == 4:
                    bg_ref = np.array(st["bg_rgba"], dtype=np.float32)
                    span_w = max(1, ex1 - ex0)
                    t_vals = np.linspace(0.0, 1.0, span_w, dtype=np.float32)[:, None]
                    for ry in range(ey0, ey1):
                        l_px = None
                        r_px = None
                        if ex0 >= 2:
                            cand_l = frame_arr[ry, max(0, ex0 - 4):ex0].astype(np.float32)
                            ok_l = cand_l[np.abs(cand_l - bg_ref).max(axis=1) <= 32.0]
                            if len(ok_l) > 0:
                                l_px = np.median(ok_l, axis=0)
                        if ex1 <= fw - 2:
                            cand_r = frame_arr[ry, ex1:min(fw, ex1 + 4)].astype(np.float32)
                            ok_r = cand_r[np.abs(cand_r - bg_ref).max(axis=1) <= 32.0]
                            if len(ok_r) > 0:
                                r_px = np.median(ok_r, axis=0)
                        if l_px is None and r_px is None:
                            l_px = bg_ref
                            r_px = bg_ref
                        elif l_px is None:
                            l_px = r_px
                        elif r_px is None:
                            r_px = l_px
                        row_fill = np.clip(np.round(l_px * (1.0 - t_vals) + r_px * t_vals), 0, 255).astype(np.uint8)
                        frame_arr[ry, ex0:ex1] = row_fill
                elif emode == "solid" and isinstance(st.get("bg_rgba"), list) and len(st["bg_rgba"]) == 4:
                    frame_arr[ey0:ey1, ex0:ex1] = np.array(st["bg_rgba"], dtype=np.uint8)
                else:
                    frame_arr[ey0:ey1, ex0:ex1] = 0

            frame_im = Image.fromarray(frame_arr, "RGBA")

            # Pass 2: Render localized CJK text at locked coordinates across all states
            for reg, entry in active_edits:
                zh = str(entry["zh"]).strip()
                ex0, ey0, ex1, ey1 = reg["erase_box"]
                ex0, ey0 = max(0, ex0), max(0, ey0)
                ex1, ey1 = min(fw, ex1), min(fh, ey1)
                styles = reg.get("state_styles", [])
                st = styles[s] if s < len(styles) else (styles[0] if styles else {})

                scale = float(entry.get("font_scale", 1.0))
                dx = int(entry.get("dx", 0))
                dy = int(entry.get("dy", 0))
                align = str(entry.get("align", reg.get("align", "left")))
                vertical = bool(entry.get("vertical", False))
                target_h = max(9, int(round(reg["target_h"] * scale)))
                max_w = max(12, int(entry.get("max_w", reg["max_w"])))
                canvas_w = max(max_w, ex1 - ex0)
                canvas_h = max(target_h + 2, ey1 - ey0)

                ink_rgb = tuple(st.get("ink_rgb", [76, 54, 100]))
                stroke_rgb = tuple(st["stroke_rgb"]) if st.get("stroke_rgb") else None
                stroke_w = float(entry.get("stroke_width", st.get("stroke_w", 0.0)))
                glow_rgb = tuple(st["glow_rgb"]) if st.get("glow_rgb") else None
                glow_radius = float(st.get("glow_radius", 0.0))
                weight = int(entry.get("weight", 700 if stroke_w >= 1.2 else 650))

                rendered_patch, was_comp = render_text_4x(
                    text=zh,
                    max_w=max_w,
                    target_h=target_h,
                    fill_rgb=ink_rgb,
                    stroke_rgb=stroke_rgb,
                    stroke_w=stroke_w,
                    glow_rgb=glow_rgb,
                    glow_radius=glow_radius,
                    font_path=font_path,
                    weight=weight,
                    align=align,
                    canvas_w=canvas_w,
                    canvas_h=canvas_h,
                    letter_spacing=0.3 if max_w >= 68 else 0.05,
                    vertical=vertical,
                )
                if was_comp and s == 0:
                    compressed_ids.append(reg["id"])

                render_x0 = int(reg.get("render_x", ex0))
                px = max(0, min(fw - 1, render_x0 + dx))
                py = max(0, min(fh - 1, ey0 + dy))
                # Clip patch if slightly wider than remaining frame edge
                if px + rendered_patch.width > fw or py + rendered_patch.height > fh:
                    rendered_patch = rendered_patch.crop((0, 0, max(1, fw - px), max(1, fh - py)))
                frame_im.alpha_composite(rendered_patch, (px, py))

            if ms:
                if ms["axis"] == "vertical":
                    out_im.paste(frame_im, (0, s * ms["frame_h"]))
                else:
                    out_im.paste(frame_im, (s * ms["frame_w"], 0))
            else:
                out_im = frame_im

        dest_path = os.path.join(out_root, rel)
        os.makedirs(os.path.dirname(dest_path), exist_ok=True)
        # Preserve RGB vs RGBA mode of original image
        with Image.open(orig_path) as orig_raw:
            save_im = out_im.convert("RGB") if orig_raw.mode == "RGB" else out_im
        save_im.save(dest_path)
        rendered_files.append({
            "rel": rel,
            "kind": asset["kind"],
            "states": states,
            "translated_regions": len(active_edits),
            "compressed_ids": compressed_ids,
            "output_path": dest_path,
        })

    # Build side-by-side comparison preview boards for visual QA (exhaustive partition: zero omitted files)
    for stale_fn in os.listdir(preview_root):
        if stale_fn.startswith(("compare_buttons_", "compare_panel_")) and stale_fn.endswith((".png", ".bmp", ".webp")):
            try:
                os.remove(os.path.join(preview_root, stale_fn))
            except OSError:
                pass

    preview_paths: List[str] = []
    preview_coverage: Dict[str, List[str]] = {}
    hdr_font = load_font(font_path, 14, weight=700)
    lbl_font = load_font(font_path, 12, weight=600)

    panel_rendered = [f for f in rendered_files if f["kind"] in PANEL_ASSET_KINDS]
    small_rendered = [f for f in rendered_files if f["kind"] not in PANEL_ASSET_KINDS]

    if small_rendered:
        cols = 3
        cw, ch = 400, 210
        per_board = 9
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
                o_im = try_open_rgba(os.path.join(input_root, info["rel"]))
                l_im = try_open_rgba(info["output_path"])
                if not o_im or not l_im:
                    continue
                covered_rels.append(info["rel"])
                if o_im.width > o_im.height * 2.5:
                    # Stack wide horizontal strips vertically (Original top, Localized bottom) for 2x legibility
                    scale = min(1.5, (cw - 24) / max(1, o_im.width), (ch - 56) / max(1, o_im.height * 2))
                    nw, nh = max(1, int(o_im.width * scale)), max(1, int(o_im.height * scale))
                    gx = x0 + (cw - nw) // 2
                    gy = y0 + 34 + (ch - 44 - (nh * 2 + 8)) // 2
                    for j, pim in enumerate([o_im, l_im]):
                        chk = make_checker(nw, nh, 8)
                        chk.alpha_composite(pim.resize((nw, nh), Image.Resampling.LANCZOS))
                        board.alpha_composite(chk, (gx, gy + j * (nh + 8)))
                else:
                    scale = min(1.5, (cw - 40) / max(1, o_im.width * 2), (ch - 48) / max(1, o_im.height))
                    nw, nh = max(1, int(o_im.width * scale)), max(1, int(o_im.height * scale))
                    gx = x0 + (cw - (nw * 2 + 12)) // 2
                    gy = y0 + 34 + (ch - 44 - nh) // 2
                    for j, pim in enumerate([o_im, l_im]):
                        chk = make_checker(nw, nh, 8)
                        chk.alpha_composite(pim.resize((nw, nh), Image.Resampling.LANCZOS))
                        board.alpha_composite(chk, (gx + j * (nw + 12), gy))
            p_path = os.path.join(preview_root, f"compare_buttons_{page_num}.png")
            board.convert("RGB").save(p_path)
            preview_paths.append(p_path)
            preview_coverage[p_path] = covered_rels

    for info in panel_rendered:
        o_im = try_open_rgba(os.path.join(input_root, info["rel"]))
        l_im = try_open_rgba(info["output_path"])
        if not o_im or not l_im:
            continue
        tw = 620
        th = max(1, int(o_im.height * (tw / o_im.width)))
        board = Image.new("RGBA", (tw * 2 + 36, th + 54), (24, 26, 32, 255))
        d = ImageDraw.Draw(board)
        d.text((16, 14), f"面板汉化对比：{info['rel']}（左：原版 ｜ 右：汉化成品）", font=hdr_font, fill=(235, 240, 252, 255))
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
        "ok": True,
        "elapsed_ms": int((time.perf_counter() - t0) * 1000),
        "font_used": font_path,
        "rendered_count": len(rendered_files),
        "rendered_files": rendered_files,
        "skipped_artistic_logos": skipped_logos,
        "compressed_regions": [cid for rf in rendered_files for cid in rf["compressed_ids"]],
        "warnings": warnings,
        "preview_images": preview_paths,
        "preview_coverage": preview_coverage,
        "output_dir": out_root,
    }
    with open(os.path.join(work_dir, "render_report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=False, indent=2))


def _safe_relpath(target: str, base: str, fallback: str) -> str:
    try:
        rel_p = os.path.relpath(target, base).replace("\\", "/")
        return rel_p if not rel_p.startswith("..") else fallback
    except ValueError:
        return fallback


def cmd_stage(args: argparse.Namespace) -> None:
    import hashlib
    work_dir = os.path.abspath(args.work)
    src_root = os.path.join(work_dir, "output")
    dest_root = os.path.abspath(args.dest)

    install_prefix_parts = [
        part
        for part in (getattr(args, "install_prefix", "") or "").replace("\\", "/").strip("/").split("/")
        if part and part not in (".", "..")
    ]
    install_prefix = "/".join(install_prefix_parts)
    manifest_out = getattr(args, "manifest_out", "") or ""
    workspace_root = os.path.abspath(getattr(args, "workspace", "") or os.getcwd())

    # Load optional render_report.json to preserve per-file translated_regions metadata
    # and automatically pick up custom `--out` directories used during `render`.
    regions_by_rel: Dict[str, int] = {}
    report_path = os.path.join(work_dir, "render_report.json")
    if os.path.isfile(report_path):
        try:
            with open(report_path, "r", encoding="utf-8") as rf:
                rep = json.load(rf)
            rep_out = rep.get("output_dir")
            if isinstance(rep_out, str) and rep_out and os.path.isdir(rep_out):
                src_root = os.path.abspath(rep_out)
            for item in rep.get("rendered_files", []):
                if isinstance(item, dict) and item.get("rel"):
                    regions_by_rel[str(item["rel"]).replace("\\", "/")] = int(item.get("translated_regions", 0))
        except Exception:
            pass

    if not os.path.isdir(src_root):
        raise FileNotFoundError(f"Rendered output directory not found: {src_root}; run `render` first.")

    # Load optional scan manifest.json for input_root_rel recording
    input_root_rel = ""
    scan_manifest_path = os.path.join(work_dir, "manifest.json")
    if os.path.isfile(scan_manifest_path):
        try:
            with open(scan_manifest_path, "r", encoding="utf-8") as sf:
                sm = json.load(sf)
            ir = sm.get("input_root", "")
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
            rel_parts = [part for part in install_rel.split("/") if part and part not in (".", "..")]
            dst_p = os.path.join(dest_root, *rel_parts)
            os.makedirs(os.path.dirname(dst_p), exist_ok=True)
            shutil.copy2(src_p, dst_p)
            copied.append(install_rel)
            with open(dst_p, "rb") as bf:
                raw = bf.read()
            staged_rel = _safe_relpath(dst_p, workspace_root, install_rel)
            entry: Dict[str, Any] = {
                "rel": rel,
                "install_rel": install_rel,
                "staged_rel": staged_rel,
                "sha256": hashlib.sha256(raw).hexdigest(),
                "bytes": len(raw),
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
                with open(manifest_abs, "r", encoding="utf-8") as ef:
                    prev = json.load(ef)
                prev_entries = prev.get("entries", []) if isinstance(prev, dict) else []
                by_key: Dict[str, Dict[str, Any]] = {}
                for item in prev_entries:
                    if isinstance(item, dict) and item.get("install_rel"):
                        by_key[str(item["install_rel"]).replace("\\", "/").lower()] = item
                for item in manifest_entries:
                    by_key[str(item["install_rel"]).replace("\\", "/").lower()] = item
                merged_entries = sorted(by_key.values(), key=lambda x: str(x.get("install_rel", "")).lower())
            except Exception:
                merged_entries = manifest_entries
        total_manifest_entries = len(merged_entries)
        payload = {
            "schema": 1,
            "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "input_root_rel": input_root_rel,
            "install_prefix": install_prefix,
            "entries": merged_entries,
        }
        with open(manifest_abs, "w", encoding="utf-8") as mf:
            json.dump(payload, mf, ensure_ascii=False, indent=2)
        manifest_written = manifest_abs

    out_summary: Dict[str, Any] = {
        "ok": True,
        "staged_count": len(copied),
        "total_manifest_entries": total_manifest_entries,
        "dest_dir": dest_root,
        "files": copied,
    }
    if manifest_written:
        out_summary["manifest_path"] = manifest_written
        out_summary["install_prefix"] = install_prefix
        out_summary["auto_merged_by"] = [
            "vn_adapter_run(build_patch)",
            "vn_adapter_verify",
            "vn_smoke_live(preTranslateProbe=true)",
            "vn_writeback",
        ]
        out_summary["note"] = (
            "Staged UI assets recorded in manifest_path are automatically merged by Paper Cup during "
            "build_patch, vn_adapter_verify, vn_smoke_live(preTranslateProbe=true), and vn_writeback."
        )
    print(json.dumps(out_summary, ensure_ascii=False, indent=2))


def main() -> None:
    parser = argparse.ArgumentParser(description="Generic VN UI Image Localization CLI (Set-of-Mark + 4x Render)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_scan = sub.add_parser("scan", help="Scan unpacked UI images and generate Set-of-Mark numbered sheets")
    p_scan.add_argument("--input", required=True, help="Directory containing unpacked/decrypted UI images")
    p_scan.add_argument("--out", required=True, help="Workspace tmp working directory (e.g. .papercup/tmp/ui_localize)")
    p_scan.add_argument("--include", default="", help="Optional comma-separated path keywords to include")
    p_scan.add_argument("--max-images", type=int, default=120, help="Maximum UI images to scan")

    p_render = sub.add_parser("render", help="Render localized UI PNGs and comparison previews from translations JSON")
    p_render.add_argument("--work", required=True, help="Working directory produced by `scan`")
    p_render.add_argument("--plan", "--translations", dest="plan", required=True, help="Path to translations JSON")
    p_render.add_argument("--font", default=None, help="Font style preset (sans | serif | round) or explicit font file path override")
    p_render.add_argument("--font-style", dest="font_style", default=None, help="Font style preset override: sans | serif | round")
    p_render.add_argument("--out", default=None, help="Optional output directory override for rendered PNGs (defaults to <work>/output)")
    p_render.add_argument("--preview", default=None, help="Optional preview directory override for comparison boards (defaults to <work>/preview)")

    p_stage = sub.add_parser("stage", help="Stage rendered PNGs into an isolated patch/overlay staging directory")
    p_stage.add_argument("--work", required=True, help="Working directory produced by `render`")
    p_stage.add_argument("--dest", required=True, help="Target staging directory inside workspace (e.g. .papercup/data/vn/ui-localize/files)")
    p_stage.add_argument("--install-prefix", default="", help="Optional game-root relative path prefix (e.g. pc/ja) prepended to each install_rel")
    p_stage.add_argument("--manifest-out", default="", help="Optional path to emit Paper Cup ui-localize manifest.json (e.g. .papercup/data/vn/ui-localize/manifest.json)")
    p_stage.add_argument("--workspace", default="", help="Optional workspace root for computing workspace-relative staged_rel paths (defaults to cwd)")
    p_stage.add_argument("--append", action="store_true", help="Merge staged entries into an existing manifest_out by install_rel instead of overwriting")

    args = parser.parse_args()
    if args.cmd == "scan":
        cmd_scan(args)
    elif args.cmd == "render":
        cmd_render(args)
    elif args.cmd == "stage":
        cmd_stage(args)


if __name__ == "__main__":
    main()

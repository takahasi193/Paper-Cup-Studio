#!/usr/bin/env python3
"""
Patch a bundled game font (.ttf/.otf/.ttc) with missing CJK/Chinese glyphs copied
from a fallback CJK font while preserving base font family name, unitsPerEm,
vertical metrics, fixed-pitch flags, and CJK advance width grid alignment.

Usage:
  patch_font.py <base_font> <fallback_font> <out_font> [--mode merge_inplace|subset] [--family-name <name>] [--charset-file <path>] [--include-gb2312] [--remap-mode none|sjis_fullwidth_slots] [--remap-out <path>]
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import re
import shutil
import sys
import unicodedata
from typing import Dict, List, Optional, Set, Tuple

try:
    from fontTools.pens.basePen import BasePen
    from fontTools.pens.cu2quPen import Cu2QuPen
    from fontTools.pens.recordingPen import DecomposingRecordingPen
    from fontTools.pens.t2CharStringPen import T2CharStringPen
    from fontTools.pens.transformPen import TransformPen
    from fontTools.pens.ttGlyphPen import TTGlyphPen
    from fontTools.ttLib import TTCollection, TTFont
    from fontTools.ttLib.tables import ttProgram
    from fontTools.ttLib.tables._c_m_a_p import CmapSubtable
    from fontTools.ttLib.tables._g_l_y_f import Glyph, GlyphCoordinates
except ImportError as exc:
    sys.stderr.write(
        json.dumps(
            {
                "ok": False,
                "error": f"fontTools is required to patch fonts ({exc}). Install it via: pip install fonttools",
            },
            ensure_ascii=False,
        )
        + "\n"
    )
    sys.exit(3)


FULLWIDTH_CHINESE_PUNCT = "，。！？；：“”‘’（）【】《》—…·"
SUBSET_STANDARD_CJK_PUNCT = FULLWIDTH_CHINESE_PUNCT + "、　「」『』・～〈〉〔〕〖〗—―ー"
CODEPAGE_GB2312_BIT = 1 << 18
UNICODE_RANGE2_CJK_BIT = 1 << (59 - 32)  # Bit 59 overall -> bit 27 of ulUnicodeRange2
MAX_OPENTYPE_GLYPHS = 65535


class GlyphLimitExceededError(ValueError):
    """Raised when appending glyphs would overflow OpenType maxp.numGlyphs (uint16 max 65535)."""

    def __init__(self, current_glyphs: int, requested_additions: int, max_glyphs: int = MAX_OPENTYPE_GLYPHS):
        self.current_glyphs = current_glyphs
        self.requested_additions = requested_additions
        self.max_glyphs = max_glyphs
        super().__init__(
            f"Cannot append {requested_additions} glyph(s) to base font with {current_glyphs} existing glyphs "
            f"(total {current_glyphs + requested_additions} exceeds OpenType maxp.numGlyphs uint16 limit of {max_glyphs}). "
            f"Use --mode subset to build a compact CJK fallback font, or skip patching an already-covered base font."
        )


class QuadToCubicPen(BasePen):
    """Exact lossless quadratic-to-cubic Bezier elevation for drawing TrueType glyphs into CFF T2CharStringPen."""

    def __init__(self, out_pen):
        super().__init__(glyphSet=None)
        self._out = out_pen

    def _moveTo(self, pt):
        self._out.moveTo(pt)

    def _lineTo(self, pt):
        self._out.lineTo(pt)

    def _curveToOne(self, pt1, pt2, pt3):
        self._out.curveTo(pt1, pt2, pt3)

    def _qCurveToOne(self, pt1, pt2):
        x0, y0 = self._getCurrentPoint()
        x1, y1 = pt1
        x2, y2 = pt2
        c1 = (x0 + (2.0 / 3.0) * (x1 - x0), y0 + (2.0 / 3.0) * (y1 - y0))
        c2 = (x2 + (2.0 / 3.0) * (x1 - x2), y2 + (2.0 / 3.0) * (y1 - y2))
        self._out.curveTo(c1, c2, pt2)

    def _closePath(self):
        self._out.closePath()

    def _endPath(self):
        self._out.endPath()


def extract_family_name(tt: TTFont) -> str:
    if "name" not in tt:
        return ""
    for name_id in (1, 16, 4):
        rec = tt["name"].getName(name_id, 3, 1, 0x0409) or tt["name"].getName(name_id, 3, 1) or tt["name"].getName(name_id, 1, 0)
        if rec is not None:
            try:
                text = rec.toUnicode().strip()
                if text:
                    return text
            except Exception:
                pass
    for rec in tt["name"].names:
        if rec.nameID in (1, 16, 4):
            try:
                text = rec.toUnicode().strip()
                if text:
                    return text
            except Exception:
                pass
    return ""


def open_fallback_font(fallback_path: str) -> Tuple[TTFont, Optional[TTCollection]]:
    if fallback_path.lower().endswith(".ttc"):
        ttc = TTCollection(fallback_path)
        best_font: Optional[TTFont] = None
        best_cjk_hits = -1
        for font in ttc.fonts:
            cmap = font.getBestCmap() or {}
            hits = sum(1 for cp in (0x4E2D, 0x6F22, 0x4F60, 0x8FD9, 0x8BF4, 0x8BDD) if cp in cmap)
            if hits > best_cjk_hits:
                best_cjk_hits = hits
                best_font = font
            if hits >= 4:
                return font, ttc
        if best_font is not None and best_cjk_hits > 0:
            return best_font, ttc
        if ttc.fonts:
            return ttc.fonts[0], ttc
        raise ValueError(f"Empty TTC collection: {fallback_path}")
    return TTFont(fallback_path), None


def collect_target_codepoints(charset_file: Optional[str], include_gb2312: bool) -> List[int]:
    seen: Set[int] = set()
    ordered: List[int] = []

    def add_cp(cp: int) -> None:
        if cp < 0x80 or cp in seen:
            return
        seen.add(cp)
        ordered.append(cp)

    if charset_file and os.path.isfile(charset_file):
        with open(charset_file, "r", encoding="utf-8") as fh:
            for ch in fh.read():
                add_cp(ord(ch))

    if include_gb2312:
        for b1 in range(0xB0, 0xF8):
            for b2 in range(0xA1, 0xFF):
                try:
                    ch = bytes([b1, b2]).decode("gb2312")
                except UnicodeDecodeError:
                    continue
                if len(ch) == 1:
                    add_cp(ord(ch))
        for ch in FULLWIDTH_CHINESE_PUNCT:
            add_cp(ord(ch))

    return ordered


def resolve_ref_cjk_advance(base: TTFont, base_cmap: Dict[int, str], base_upm: int) -> int:
    hmtx = base["hmtx"]
    for ref_cp in (0x4E2D, 0x6F22):  # '中', '漢'
        gname = base_cmap.get(ref_cp)
        if gname and gname in hmtx.metrics:
            adv = int(hmtx.metrics[gname][0])
            if adv > 0:
                return adv
    return int(base_upm)


def resolve_ref_cjk_vmetrics(base: TTFont, base_cmap: Dict[int, str], base_upm: int) -> Tuple[int, int]:
    if "vmtx" not in base:
        return int(base_upm), 0
    vmtx = base["vmtx"]
    for ref_cp in (0x4E2D, 0x6F22):  # '中', '漢'
        gname = base_cmap.get(ref_cp)
        if gname and gname in vmtx.metrics:
            adv, tsb = vmtx.metrics[gname]
            if int(adv) > 0:
                return int(adv), int(tsb)
    return int(base_upm), 0


def verify_patched_ttfont(tt: TTFont, label: str = "patched font") -> None:
    if not (tt.getBestCmap() or {}):
        raise ValueError(f"Verification failed: {label} has empty cmap.")
    num_glyphs = int(tt["maxp"].numGlyphs)
    glyph_order = tt.getGlyphOrder()
    if len(glyph_order) != num_glyphs:
        raise ValueError(
            f"Verification failed: {label} glyphOrder ({len(glyph_order)}) != maxp.numGlyphs ({num_glyphs})."
        )
    hmtx = tt["hmtx"]
    if len(hmtx.metrics) != num_glyphs:
        raise ValueError(
            f"Verification failed: {label} hmtx ({len(hmtx.metrics)}) != maxp.numGlyphs ({num_glyphs})."
        )
    if "vmtx" in tt:
        vmtx = tt["vmtx"]
        if len(vmtx.metrics) != num_glyphs:
            raise ValueError(
                f"Verification failed: {label} vmtx ({len(vmtx.metrics)}) != maxp.numGlyphs ({num_glyphs})."
            )
    if "vhea" in tt:
        _ = tt["vhea"].numberOfVMetrics
    if "hhea" in tt:
        _ = tt["hhea"].numberOfHMetrics
    if "post" in tt:
        _ = tt["post"].formatType
    if "glyf" in tt:
        _ = len(tt["glyf"].glyphs)
    elif "CFF " in tt:
        _ = len(tt["CFF "].cff.topDictIndex[0].CharStrings.charStrings)


def can_encode_cp932(ch: str) -> bool:
    if len(ch) != 1:
        return False
    try:
        encoded = ch.encode("cp932")
        return encoded.decode("cp932") == ch
    except (UnicodeEncodeError, UnicodeDecodeError):
        return False


def is_excluded_slot_char(ch: str) -> bool:
    cp = ord(ch)
    if cp < 0x80:
        return True
    if 0x3000 <= cp <= 0x30FF:  # CJK punctuation, Hiragana, Katakana
        return True
    if 0xFF00 <= cp <= 0xFFEF:  # Halfwidth and Fullwidth Forms
        return True
    if 0x2000 <= cp <= 0x206F:  # General Punctuation
        return True
    if ch in FULLWIDTH_CHINESE_PUNCT:
        return True
    cat = unicodedata.category(ch)
    if cat.startswith(("P", "S", "Z", "C")):
        return True
    return False


def build_sjis_fullwidth_slot_pool(target_set: Set[int]) -> List[int]:
    """
    Build a deterministic 2-tier pool of valid 2-byte CP932 Kanji slots:
    - Tier 1: JIS X 0208 Level-2 (0xEAA4 down to 0x989F)
    - Tier 2: unused JIS X 0208 Level-1 Kanji (0x9872 down to 0x889F),
      skipping any codepoint present in target_set or excluded ranges.
    """
    slots: List[int] = []
    seen_slot_cps: Set[int] = set()

    def try_append_range(lead_bytes: List[int], hi_lead: int, hi_trail: int, lo_lead: int, lo_trail: int) -> None:
        for b1 in lead_bytes:
            b2_hi = hi_trail if b1 == hi_lead else 0xFC
            b2_lo = lo_trail if b1 == lo_lead else 0x40
            for b2 in range(b2_hi, b2_lo - 1, -1):
                if b2 == 0x7F:
                    continue
                raw = bytes([b1, b2])
                try:
                    ch = raw.decode("cp932")
                except UnicodeDecodeError:
                    continue
                if len(ch) != 1:
                    continue
                cp = ord(ch)
                if cp > 0xFFFF or cp in target_set or cp in seen_slot_cps:
                    continue
                if is_excluded_slot_char(ch):
                    continue
                try:
                    if ch.encode("cp932") != raw:
                        continue
                except UnicodeEncodeError:
                    continue
                seen_slot_cps.add(cp)
                slots.append(cp)

    # Tier 1: JIS X 0208 Level-2 (0xEAA4 down to 0x989F)
    tier1_leads = list(range(0xEA, 0xDF, -1)) + list(range(0x9F, 0x97, -1))
    try_append_range(tier1_leads, 0xEA, 0xA4, 0x98, 0x9F)

    # Tier 2: unused JIS X 0208 Level-1 Kanji (0x9872 down to 0x889F)
    tier2_leads = list(range(0x98, 0x87, -1))
    try_append_range(tier2_leads, 0x98, 0x72, 0x88, 0x9F)

    return slots


def ensure_unicode_cmap_tables(
    base: TTFont,
    added_map: Dict[int, str],
    slot_remap: Optional[Dict[int, str]] = None,
) -> None:
    combined_map: Dict[int, str] = dict(added_map)
    if slot_remap:
        combined_map.update(slot_remap)
    if not combined_map:
        return
    cmap_table = base["cmap"]
    need_non_bmp = any(cp > 0xFFFF for cp in combined_map)
    has_format12 = False
    updated_any = False

    for sub in cmap_table.tables:
        if sub.platformID not in (0, 3):
            continue
        if sub.format == 4:
            for cp, gname in combined_map.items():
                if cp <= 0xFFFF:
                    sub.cmap[cp] = gname
            updated_any = True
        elif sub.format == 12:
            for cp, gname in combined_map.items():
                sub.cmap[cp] = gname
            has_format12 = True
            updated_any = True

    if not updated_any:
        sub4 = CmapSubtable.newSubtable(4)
        sub4.platformID = 3
        sub4.platEncID = 1
        sub4.language = 0
        sub4.cmap = {cp: g for cp, g in combined_map.items() if cp <= 0xFFFF}
        cmap_table.tables.append(sub4)

    if need_non_bmp and not has_format12:
        merged = dict(base.getBestCmap() or {})
        merged.update(combined_map)
        sub12 = CmapSubtable.newSubtable(12)
        sub12.platformID = 3
        sub12.platEncID = 10
        sub12.language = 0
        sub12.cmap = merged
        cmap_table.tables.append(sub12)


def _needs_os2_update(base: TTFont) -> bool:
    if "OS/2" not in base:
        return False
    os2 = base["OS/2"]
    if getattr(os2, "version", 0) < 1:
        return True
    cp1 = int(getattr(os2, "ulCodePageRange1", 0))
    ur2 = int(getattr(os2, "ulUnicodeRange2", 0))
    return (cp1 & CODEPAGE_GB2312_BIT) == 0 or (ur2 & UNICODE_RANGE2_CJK_BIT) == 0


def update_os2_flags(base: TTFont) -> None:
    if "OS/2" not in base:
        return
    os2 = base["OS/2"]
    if getattr(os2, "version", 0) < 1:
        os2.version = 1
        if not hasattr(os2, "ulCodePageRange1"):
            os2.ulCodePageRange1 = 0
        if not hasattr(os2, "ulCodePageRange2"):
            os2.ulCodePageRange2 = 0
    os2.ulCodePageRange1 = int(getattr(os2, "ulCodePageRange1", 0)) | CODEPAGE_GB2312_BIT
    os2.ulUnicodeRange2 = int(getattr(os2, "ulUnicodeRange2", 0)) | UNICODE_RANGE2_CJK_BIT


def unique_glyph_name(cp: int, existing: Set[str]) -> str:
    stem = f"uni{cp:04X}" if cp <= 0xFFFF else f"u{cp:X}"
    if stem not in existing:
        existing.add(stem)
        return stem
    idx = 1
    while True:
        cand = f"{stem}_pcup{idx}"
        if cand not in existing:
            existing.add(cand)
            return cand
        idx += 1


def draw_scaled_via_decomposing(
    fb_glyph_set,
    fb_gname: str,
    scale: float,
    target_pen,
) -> None:
    rec = DecomposingRecordingPen(fb_glyph_set)
    fb_glyph_set[fb_gname].draw(rec)
    tpen = TransformPen(target_pen, (scale, 0, 0, scale, 0, 0))
    rec.replay(tpen)


def rewrite_private_family(base: TTFont, private_family: str) -> None:
    if "name" not in base:
        return
    name_table = base["name"]
    target_ids = (1, 4, 6, 16)
    existing_keys = [
        (rec.nameID, rec.platformID, rec.platEncID, rec.langID)
        for rec in name_table.names
        if rec.nameID in target_ids
    ]
    for nid, pid, eid, lid in existing_keys:
        try:
            name_table.setName(private_family, nid, pid, eid, lid)
        except Exception:
            name_table.removeNames(nameID=nid, platformID=pid, platEncID=eid, langID=lid)
    for nid in target_ids:
        for lang_id in (0x0409, 0x0411):
            name_table.setName(private_family, nid, 3, 1, lang_id)


def rewrite_subset_family_name(tt: TTFont, family_name: str) -> None:
    if "name" not in tt:
        return
    name_table = tt["name"]
    ps_name = re.sub(r"[^A-Za-z0-9_-]+", "", family_name) or "PaperCupZh"
    ps_name = ps_name[:63]
    for nid in (1, 2, 3, 4, 6, 16, 17):
        name_table.removeNames(nameID=nid)
    is_ascii = all(ord(ch) < 128 for ch in family_name)
    entries = [
        (1, family_name),
        (2, "Regular"),
        (3, f"PaperCup:{ps_name}"),
        (4, family_name),
        (6, ps_name),
        (16, family_name),
        (17, "Regular"),
    ]
    for nid, val in entries:
        name_table.setName(val, nid, 3, 1, 0x0409)
        name_table.setName(val, nid, 3, 1, 0x0804)
        if is_ascii:
            name_table.setName(val, nid, 1, 0, 0)


def collect_subset_codepoints(charset_file: Optional[str], include_gb2312: bool) -> Tuple[Set[int], Set[int]]:
    """
    Returns (all_subset_codepoints, requested_non_ascii_codepoints).
    Includes printable ASCII, standard CJK punctuation, charset-file chars, and optional GB2312.
    """
    all_cps: Set[int] = set(range(0x20, 0x7F))
    for ch in SUBSET_STANDARD_CJK_PUNCT:
        all_cps.add(ord(ch))

    requested_non_ascii: Set[int] = set()
    for cp in collect_target_codepoints(charset_file, include_gb2312):
        all_cps.add(cp)
        requested_non_ascii.add(cp)

    if charset_file and os.path.isfile(charset_file):
        with open(charset_file, "r", encoding="utf-8") as fh:
            for ch in fh.read():
                cp = ord(ch)
                if cp >= 0x20:
                    all_cps.add(cp)

    return all_cps, requested_non_ascii


def build_subset_ttfont(
    source_font_path: str,
    out_font_path: str,
    charset_file: Optional[str],
    include_gb2312: bool,
    family_name: Optional[str],
) -> Tuple[int, int, str, int]:
    from fontTools.subset import Options as SubsetOptions, Subsetter

    all_cps, requested_non_ascii = collect_subset_codepoints(charset_file, include_gb2312)
    src_font, src_ttc = open_fallback_font(source_font_path)
    instantiated_font: Optional[TTFont] = None
    out_dir = os.path.dirname(os.path.abspath(out_font_path))
    os.makedirs(out_dir, exist_ok=True)
    tmp_out = os.path.join(out_dir, f".{os.path.basename(out_font_path)}.{os.getpid()}.tmp")

    try:
        work_font = src_font
        if "fvar" in work_font:
            try:
                from fontTools.varLib.instancer import instantiateVariableFont

                axes = {axis.axisTag: axis for axis in work_font["fvar"].axes}
                axis_limits: Dict[str, float] = {}
                if "wght" in axes:
                    wght_axis = axes["wght"]
                    axis_limits["wght"] = min(max(400.0, float(wght_axis.minValue)), float(wght_axis.maxValue))
                for tag, axis in axes.items():
                    if tag not in axis_limits:
                        axis_limits[tag] = float(axis.defaultValue)
                if axis_limits:
                    instantiated_font = instantiateVariableFont(work_font, axis_limits, inplace=False)
                    work_font = instantiated_font
            except Exception:
                # Graceful fallback if static or instancer unavailable
                work_font = src_font

        sub_opts = SubsetOptions()
        sub_opts.layout_features = ["*"]
        sub_opts.name_IDs = ["*"]
        sub_opts.name_legacy = True
        sub_opts.notdef_outline = True
        sub_opts.hinting = False
        sub_opts.desubroutinize = True

        subsetter = Subsetter(options=sub_opts)
        subsetter.populate(unicodes=sorted(all_cps))
        subsetter.subset(work_font)

        if any(cp >= 0x3000 for cp in (work_font.getBestCmap() or {})):
            update_os2_flags(work_font)

        if family_name:
            rewrite_subset_family_name(work_font, family_name)

        final_family = family_name or extract_family_name(work_font)
        final_cmap = work_font.getBestCmap() or {}
        still_missing = sum(1 for cp in requested_non_ascii if cp not in final_cmap)
        glyph_count = len(work_font.getGlyphOrder())

        work_font.save(tmp_out)
        verify_font = TTFont(tmp_out)
        try:
            verify_patched_ttfont(verify_font, "subset font")
        finally:
            verify_font.close()
        os.replace(tmp_out, out_font_path)
        out_bytes = os.path.getsize(out_font_path)
        return glyph_count, still_missing, final_family, out_bytes
    except Exception:
        if os.path.exists(tmp_out):
            try:
                os.remove(tmp_out)
            except OSError:
                pass
        raise
    finally:
        if instantiated_font is not None:
            try:
                instantiated_font.close()
            except Exception:
                pass
        if src_ttc is not None:
            src_ttc.close()
        else:
            src_font.close()


def select_primary_cjk_ttc_face(ttc: TTCollection) -> TTFont:
    if not ttc.fonts:
        raise ValueError("Empty TTC collection.")
    best_idx = 0
    best_score = (-1, -1, -1)
    for idx, face in enumerate(ttc.fonts):
        cmap = face.getBestCmap() or {}
        cjk_hits = sum(1 for cp in (0x4E2D, 0x6F22) if cp in cmap)
        is_fixed = 1 if ("post" in face and int(getattr(face["post"], "isFixedPitch", 0) or 0) != 0) else 0
        score = (cjk_hits, is_fixed, -idx)
        if score > best_score:
            best_score = score
            best_idx = idx
    return ttc.fonts[best_idx]


def resolve_base_weight_class(base: TTFont) -> float:
    """Resolve base font OpenType OS/2 usWeightClass (clamped to standard 100..1000)."""
    if "OS/2" in base:
        raw = getattr(base["OS/2"], "usWeightClass", None)
        if isinstance(raw, (int, float)) and raw > 0:
            val = float(raw)
            if val < 50.0:
                val *= 100.0
            return min(max(val, 100.0), 1000.0)
    return 400.0


def instantiate_variable_fallback_for_base(
    base: TTFont,
    fb: TTFont,
    cache: Optional[Dict[float, TTFont]] = None,
) -> Tuple[TTFont, Optional[float]]:
    """
    If `fb` is a Variable Font (`fvar` table present), statically instantiate it to match
    `base`'s OS/2 usWeightClass (clamped to the `wght` axis range) so merged CJK glyphs
    retain visual weight parity with Medium/Bold/Light game fonts instead of defaulting to 400.
    Returns (effective_fb, instantiated_wght_or_none).
    """
    if "fvar" not in fb:
        return fb, None
    try:
        from fontTools.varLib.instancer import instantiateVariableFont

        axes = {axis.axisTag: axis for axis in fb["fvar"].axes}
        if not axes:
            return fb, None

        axis_limits: Dict[str, float] = {}
        inst_wght: Optional[float] = None
        if "wght" in axes:
            wght_axis = axes["wght"]
            target_wght = resolve_base_weight_class(base)
            clamped_wght = min(max(target_wght, float(wght_axis.minValue)), float(wght_axis.maxValue))
            axis_limits["wght"] = clamped_wght
            inst_wght = clamped_wght

        for tag, axis in axes.items():
            if tag not in axis_limits:
                axis_limits[tag] = float(axis.defaultValue)

        cache_key = inst_wght if inst_wght is not None else -1.0
        if cache is not None and cache_key in cache:
            return cache[cache_key], inst_wght

        instantiated = instantiateVariableFont(fb, axis_limits, inplace=False)
        if cache is not None:
            cache[cache_key] = instantiated
        return instantiated, inst_wght
    except Exception:
        return fb, None


def patch_single_ttfont(
    base: TTFont,
    fb: TTFont,
    target_codepoints: List[int],
    remap_mode: str = "none",
    private_family: Optional[str] = None,
    fb_weight_cache: Optional[Dict[float, TTFont]] = None,
    meta_out: Optional[Dict[str, object]] = None,
) -> Tuple[int, int, str, Dict[str, str], int]:
    base_cmap = dict(base.getBestCmap() or {})
    missing_cps = [cp for cp in target_codepoints if cp not in base_cmap]
    needs_any_remap = remap_mode == "sjis_fullwidth_slots" and any(
        not can_encode_cp932(chr(cp)) for cp in target_codepoints
    )

    # Fast path: 0 missing glyphs and no slot remapping -> avoid instantiating variable fallback
    # and avoid decompiling/recompiling huge CFF/glyf tables (e.g. 65,535-glyph CID-CFF OTFs).
    if not missing_cps and not needs_any_remap:
        os2_dirty = _needs_os2_update(base)
        if os2_dirty:
            update_os2_flags(base)
        if private_family:
            rewrite_private_family(base, private_family)
        if meta_out is not None:
            meta_out["fast_path"] = True
            meta_out["metadata_only_modified"] = bool(os2_dirty or private_family)
        return 0, 0, extract_family_name(base), {}, 0

    fb_cmap = fb.getBestCmap() or {}
    appendable_count = sum(1 for cp in missing_cps if cp in fb_cmap)
    if appendable_count > 0:
        current_glyphs = int(base["maxp"].numGlyphs)
        if current_glyphs + appendable_count > MAX_OPENTYPE_GLYPHS:
            raise GlyphLimitExceededError(current_glyphs, appendable_count, MAX_OPENTYPE_GLYPHS)
    elif not needs_any_remap:
        # Missing codepoints are also absent from fallback font; nothing to append or remap.
        os2_dirty = _needs_os2_update(base)
        if os2_dirty:
            update_os2_flags(base)
        if private_family:
            rewrite_private_family(base, private_family)
        if meta_out is not None:
            meta_out["fast_path"] = True
            meta_out["metadata_only_modified"] = bool(os2_dirty or private_family)
        return 0, len(missing_cps), extract_family_name(base), {}, 0

    if appendable_count > 0:
        work_fb, inst_wght = instantiate_variable_fallback_for_base(base, fb, cache=fb_weight_cache)
        if meta_out is not None and inst_wght is not None:
            meta_out["fallback_instantiated_wght"] = int(round(inst_wght))
    else:
        work_fb = fb

    owns_work_fb = work_fb is not fb and fb_weight_cache is None
    try:
        return _patch_single_ttfont_with_fb(
            base=base,
            fb=work_fb,
            target_codepoints=target_codepoints,
            remap_mode=remap_mode,
            private_family=private_family,
        )
    finally:
        if owns_work_fb:
            try:
                work_fb.close()
            except Exception:
                pass


def _patch_single_ttfont_with_fb(
    base: TTFont,
    fb: TTFont,
    target_codepoints: List[int],
    remap_mode: str = "none",
    private_family: Optional[str] = None,
) -> Tuple[int, int, str, Dict[str, str], int]:
    base_upm = int(base["head"].unitsPerEm)
    fb_upm = int(fb["head"].unitsPerEm)
    scale = float(base_upm) / float(fb_upm) if fb_upm > 0 else 1.0

    base_cmap = dict(base.getBestCmap() or {})
    fb_cmap = fb.getBestCmap() or {}

    base_has_glyf = "glyf" in base
    fb_has_glyf = "glyf" in fb
    base_has_cff = "CFF " in base

    if not base_has_glyf and not base_has_cff:
        raise ValueError("Unsupported base font outline format (expected glyf or CFF).")

    ref_advance = resolve_ref_cjk_advance(base, base_cmap, base_upm)
    fb_glyph_set = fb.getGlyphSet()
    glyph_order = list(base.getGlyphOrder())
    existing_names = set(glyph_order)
    hmtx = base["hmtx"]
    vmtx = base["vmtx"] if "vmtx" in base else None
    fb_vmtx = fb["vmtx"] if "vmtx" in fb else None
    ref_v_advance, ref_tsb = resolve_ref_cjk_vmetrics(base, base_cmap, base_upm)

    added_map: Dict[int, str] = {}
    still_missing_count = 0
    slot_pool: List[int] = (
        build_sjis_fullwidth_slot_pool(set(target_codepoints))
        if remap_mode == "sjis_fullwidth_slots"
        else []
    )
    slot_idx = 0
    slot_remap: Dict[int, str] = {}
    char_map: Dict[str, str] = {}
    overflow_count = 0

    will_append_any = any(cp not in base_cmap and cp in fb_cmap for cp in target_codepoints)
    if will_append_any:
        needed = sum(1 for cp in target_codepoints if cp not in base_cmap and cp in fb_cmap)
        if len(glyph_order) + needed > MAX_OPENTYPE_GLYPHS:
            raise GlyphLimitExceededError(len(glyph_order), needed, MAX_OPENTYPE_GLYPHS)

    base_glyf = base["glyf"] if (base_has_glyf and will_append_any) else None
    fb_glyf = fb["glyf"] if (fb_has_glyf and will_append_any) else None

    cff_charstrings = None
    cff_private = None
    cff_top_dict = None
    is_cid_cff = False
    next_cid = 0
    if base_has_cff and will_append_any:
        cff_top_dict = base["CFF "].cff.topDictIndex[0]
        cff_charstrings = cff_top_dict.CharStrings
        is_cid_cff = bool(getattr(cff_top_dict, "ROS", None))
        if is_cid_cff and hasattr(cff_top_dict, "FDArray") and len(cff_top_dict.FDArray) > 0:
            cff_private = getattr(cff_top_dict.FDArray[0], "Private", None)
        else:
            cff_private = getattr(cff_top_dict, "Private", None)
        if is_cid_cff:
            max_cid = 0
            for gn in glyph_order:
                m_cid = re.match(r"^cid(\d+)$", gn)
                if m_cid:
                    val = int(m_cid.group(1))
                    if val > max_cid:
                        max_cid = val
            next_cid = max(max_cid + 1, len(glyph_order))

    for cp in target_codepoints:
        ch = chr(cp)
        needs_remap = remap_mode == "sjis_fullwidth_slots" and not can_encode_cp932(ch)
        target_gname: Optional[str] = base_cmap.get(cp)

        if target_gname is None:
            fb_gname = fb_cmap.get(cp)
            if not fb_gname:
                still_missing_count += 1
                continue

            if base_has_cff and is_cid_cff:
                while f"cid{next_cid:05d}" in existing_names:
                    next_cid += 1
                new_gname = f"cid{next_cid:05d}"
                next_cid += 1
                existing_names.add(new_gname)
            else:
                new_gname = unique_glyph_name(cp, existing_names)

            if base_has_glyf and base_glyf is not None:
                new_glyph: Optional[Glyph] = None
                if fb_has_glyf and fb_glyf is not None:
                    src_glyph = fb_glyf[fb_gname]
                    if not src_glyph.isComposite():
                        new_glyph = Glyph()
                        new_glyph.numberOfContours = src_glyph.numberOfContours
                        if src_glyph.numberOfContours > 0 and getattr(src_glyph, "coordinates", None) is not None:
                            if abs(scale - 1.0) < 1e-9:
                                new_glyph.coordinates = GlyphCoordinates(src_glyph.coordinates)
                            else:
                                new_glyph.coordinates = GlyphCoordinates(
                                    [(int(round(x * scale)), int(round(y * scale))) for x, y in src_glyph.coordinates]
                                )
                            new_glyph.flags = copy.copy(src_glyph.flags)
                            new_glyph.endPtsOfContours = list(src_glyph.endPtsOfContours)
                        # Drop fallback bytecode instructions because base font fpgm/prep/cvt differ.
                        new_glyph.program = ttProgram.Program()
                        new_glyph.recalcBounds(base_glyf)
                    else:
                        tt_pen = TTGlyphPen(None)
                        draw_scaled_via_decomposing(fb_glyph_set, fb_gname, scale, tt_pen)
                        new_glyph = tt_pen.glyph()
                        new_glyph.recalcBounds(base_glyf)
                else:
                    tt_pen = TTGlyphPen(None)
                    cu2qu = Cu2QuPen(tt_pen, max_err=1.0, reverse_direction=True)
                    draw_scaled_via_decomposing(fb_glyph_set, fb_gname, scale, cu2qu)
                    new_glyph = tt_pen.glyph()
                    new_glyph.recalcBounds(base_glyf)

                if new_glyph.numberOfContours > 0 and hasattr(new_glyph, "xMin") and hasattr(new_glyph, "xMax"):
                    glyph_w = new_glyph.xMax - new_glyph.xMin
                    desired_lsb = int(round((ref_advance - glyph_w) / 2.0))
                    dx = desired_lsb - new_glyph.xMin
                    if dx != 0 and getattr(new_glyph, "coordinates", None) is not None:
                        new_glyph.coordinates.translate((dx, 0))
                        new_glyph.recalcBounds(base_glyf)
                    lsb = int(new_glyph.xMin)
                else:
                    lsb = 0

                base_glyf[new_gname] = new_glyph
                hmtx[new_gname] = (ref_advance, lsb)
            else:
                # CFF base font path (supports both name-keyed and CID-keyed CFF, plus TrueType quadratic -> cubic)
                assert cff_charstrings is not None
                t2_pen = T2CharStringPen(ref_advance, None)
                draw_target = QuadToCubicPen(t2_pen) if fb_has_glyf else t2_pen
                draw_scaled_via_decomposing(fb_glyph_set, fb_gname, scale, draw_target)
                cs = t2_pen.getCharString(private=cff_private)
                cs.width = ref_advance
                if hasattr(cs, "calcBounds"):
                    bounds = cs.calcBounds(None)
                    if bounds is not None:
                        x_min, _y_min, x_max, _y_max = bounds
                        glyph_w = x_max - x_min
                        desired_lsb = int(round((ref_advance - glyph_w) / 2.0))
                        dx = desired_lsb - x_min
                        if abs(dx) >= 1.0:
                            t2_shift_pen = T2CharStringPen(ref_advance, None)
                            shift_target = QuadToCubicPen(t2_shift_pen) if fb_has_glyf else t2_shift_pen
                            rec = DecomposingRecordingPen(fb_glyph_set)
                            fb_glyph_set[fb_gname].draw(rec)
                            rec.replay(TransformPen(shift_target, (scale, 0, 0, scale, dx, 0)))
                            cs = t2_shift_pen.getCharString(private=cff_private)
                            cs.width = ref_advance
                        lsb = desired_lsb
                    else:
                        lsb = 0
                else:
                    lsb = 0
                if new_gname in cff_charstrings.charStrings:
                    cff_charstrings[new_gname] = cs
                else:
                    new_gid = len(cff_charstrings.charStringsIndex)
                    cff_charstrings.charStringsIndex.append(cs)
                    cff_charstrings.charStrings[new_gname] = new_gid
                    if is_cid_cff and cff_top_dict is not None:
                        fd_select = getattr(cff_top_dict, "FDSelect", None)
                        if fd_select is not None and getattr(fd_select, "gidArray", None) is not None:
                            fd_select.gidArray.append(0)
                hmtx[new_gname] = (ref_advance, lsb)

            if vmtx is not None:
                if fb_vmtx is not None and fb_gname in fb_vmtx.metrics:
                    fb_vadv, fb_tsb = fb_vmtx.metrics[fb_gname]
                    v_adv = int(round(fb_vadv * scale)) if int(fb_vadv) > 0 else ref_v_advance
                    tsb = int(round(fb_tsb * scale))
                    vmtx[new_gname] = (v_adv, tsb)
                else:
                    vmtx[new_gname] = (ref_v_advance, ref_tsb)

            glyph_order.append(new_gname)
            added_map[cp] = new_gname
            target_gname = new_gname
        elif not needs_remap:
            continue

        if needs_remap and target_gname is not None:
            if slot_idx < len(slot_pool):
                slot_cp = slot_pool[slot_idx]
                slot_idx += 1
                slot_remap[slot_cp] = target_gname
                char_map[ch] = chr(slot_cp)
            else:
                overflow_count += 1

    if added_map:
        if len(glyph_order) > MAX_OPENTYPE_GLYPHS:
            raise GlyphLimitExceededError(
                len(glyph_order) - len(added_map), len(added_map), MAX_OPENTYPE_GLYPHS
            )
        base.setGlyphOrder(glyph_order)
        base["maxp"].numGlyphs = len(glyph_order)
        if vmtx is not None:
            for gname in glyph_order:
                if gname not in vmtx.metrics:
                    vmtx[gname] = (ref_v_advance, ref_tsb)
        if base_has_cff:
            base["CFF "].cff.topDictIndex[0].charset = glyph_order
    ensure_unicode_cmap_tables(base, added_map, slot_remap)
    update_os2_flags(base)
    if private_family:
        rewrite_private_family(base, private_family)

    base_family = extract_family_name(base)
    return len(added_map), still_missing_count, base_family, char_map, overflow_count


def write_atomic_json(out_path: str, payload: dict) -> None:
    abs_path = os.path.abspath(out_path)
    out_dir = os.path.dirname(abs_path)
    os.makedirs(out_dir, exist_ok=True)
    tmp_path = os.path.join(out_dir, f".{os.path.basename(abs_path)}.{os.getpid()}.tmp")
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.replace(tmp_path, abs_path)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description="Patch bundled VN font with CJK fallback glyphs.")
    parser.add_argument("base_font", help="Path to base game font (.ttf/.otf/.ttc) or CJK source font in subset mode")
    parser.add_argument("fallback_font", help="Path to fallback/source CJK font (.ttf/.otf/.ttc)")
    parser.add_argument("out_font", help="Output patched font path")
    parser.add_argument(
        "--mode",
        choices=["merge_inplace", "subset"],
        default="merge_inplace",
        help="Font patching mode: merge_inplace (default) or subset (compact static CJK fallback TTF)",
    )
    parser.add_argument(
        "--family-name",
        default=None,
        help="Optional SFNT family/full/PostScript name for subset mode (e.g. PaperCupZh)",
    )
    parser.add_argument("--charset-file", default=None, help="Optional UTF-8 file containing required target characters")
    parser.add_argument("--include-gb2312", action="store_true", help="Include all GB2312 Level-1/2 Hanzi and standard Chinese punctuation")
    parser.add_argument(
        "--remap-mode",
        choices=["none", "sjis_fullwidth_slots"],
        default="none",
        help="Optional CP932 fullwidth slot remapping mode (default: none)",
    )
    parser.add_argument("--remap-out", default=None, help="Optional output path for char_remap.json")
    parser.add_argument(
        "--private-family",
        default=None,
        help="Optional private family name; rewrites nameID 1/4/6/16 and extracts primary CJK face from .ttc as standalone .ttf",
    )
    args = parser.parse_args()
    private_family = args.private_family.strip() if args.private_family and args.private_family.strip() else None
    family_name = args.family_name.strip() if args.family_name and args.family_name.strip() else None

    if args.mode == "subset":
        source_font_path = (
            args.fallback_font
            if args.fallback_font and os.path.isfile(args.fallback_font)
            else args.base_font
        )
        if not source_font_path or not os.path.isfile(source_font_path):
            raise FileNotFoundError(f"Subset source CJK font not found: {source_font_path}")
        glyph_count, still_missing, final_family, out_bytes = build_subset_ttfont(
            source_font_path=source_font_path,
            out_font_path=args.out_font,
            charset_file=args.charset_file,
            include_gb2312=args.include_gb2312,
            family_name=family_name or private_family,
        )
        stdout_payload = {
            "ok": True,
            "mode": "subset",
            "family_name": final_family,
            "base_family": final_family,
            "added_glyphs": glyph_count,
            "glyph_count": glyph_count,
            "still_missing_count": still_missing,
            "out_bytes": out_bytes,
            "output_bytes": out_bytes,
        }
        sys.stdout.write(json.dumps(stdout_payload, ensure_ascii=False) + "\n")
        return 0

    target_codepoints = collect_target_codepoints(args.charset_file, args.include_gb2312)
    fb_font, fb_ttc = open_fallback_font(args.fallback_font)
    out_dir = os.path.dirname(os.path.abspath(args.out_font))
    os.makedirs(out_dir, exist_ok=True)
    tmp_out = os.path.join(out_dir, f".{os.path.basename(args.out_font)}.{os.getpid()}.tmp")

    char_map: Dict[str, str] = {}
    overflow_count = 0
    fb_weight_cache: Dict[float, TTFont] = {}
    patch_meta: Dict[str, object] = {}
    try:
        is_base_ttc = args.base_font.lower().endswith(".ttc")
        if is_base_ttc and private_family:
            base_ttc = TTCollection(args.base_font)
            try:
                chosen_face = select_primary_cjk_ttc_face(base_ttc)
                total_added, total_missing, base_family, char_map, overflow_count = patch_single_ttfont(
                    chosen_face,
                    fb_font,
                    target_codepoints,
                    remap_mode=args.remap_mode,
                    private_family=private_family,
                    fb_weight_cache=fb_weight_cache,
                    meta_out=patch_meta,
                )
                chosen_face.save(tmp_out)
            finally:
                base_ttc.close()
            verify_font = TTFont(tmp_out)
            try:
                verify_patched_ttfont(verify_font, "patched private TTF")
            finally:
                verify_font.close()
            os.replace(tmp_out, args.out_font)
        elif is_base_ttc:
            base_ttc = TTCollection(args.base_font)
            total_added = 0
            total_missing = 0
            base_family = ""
            try:
                for idx, face in enumerate(base_ttc.fonts):
                    face_meta: Dict[str, object] = {}
                    added, missing, fam, face_map, face_overflow = patch_single_ttfont(
                        face,
                        fb_font,
                        target_codepoints,
                        remap_mode=args.remap_mode,
                        fb_weight_cache=fb_weight_cache,
                        meta_out=face_meta,
                    )
                    if idx == 0:
                        total_added = added
                        total_missing = missing
                        base_family = fam
                        char_map = face_map
                        overflow_count = face_overflow
                        patch_meta.update(face_meta)
                base_ttc.save(tmp_out)
            finally:
                base_ttc.close()
            verify_ttc = TTCollection(tmp_out)
            try:
                if not verify_ttc.fonts:
                    raise ValueError("Verification failed: patched TTC has no faces.")
                for idx, face in enumerate(verify_ttc.fonts):
                    verify_patched_ttfont(face, f"patched TTC face[{idx}]")
            finally:
                verify_ttc.close()
            os.replace(tmp_out, args.out_font)
        else:
            base_font = TTFont(args.base_font)
            fast_path_used = False
            metadata_only_modified = False
            try:
                total_added, total_missing, base_family, char_map, overflow_count = patch_single_ttfont(
                    base_font,
                    fb_font,
                    target_codepoints,
                    remap_mode=args.remap_mode,
                    private_family=private_family,
                    fb_weight_cache=fb_weight_cache,
                    meta_out=patch_meta,
                )
                fast_path_used = bool(patch_meta.get("fast_path"))
                metadata_only_modified = bool(patch_meta.get("metadata_only_modified"))
                if not fast_path_used:
                    base_font.save(tmp_out)
            finally:
                base_font.close()

            if fast_path_used:
                if not metadata_only_modified:
                    # Byte-for-byte lossless fast copy (zero CFF/glyf decompile or recompile)
                    shutil.copy2(args.base_font, tmp_out)
                else:
                    # Reopen lazily without accessing cmap/CFF/glyf so raw outline bytes copy untouched
                    meta_font = TTFont(args.base_font, lazy=True)
                    try:
                        if _needs_os2_update(meta_font):
                            update_os2_flags(meta_font)
                        if private_family:
                            rewrite_private_family(meta_font, private_family)
                        meta_font.save(tmp_out)
                    finally:
                        meta_font.close()

            verify_font = TTFont(tmp_out)
            try:
                verify_patched_ttfont(verify_font, "patched font")
            finally:
                verify_font.close()
            os.replace(tmp_out, args.out_font)
    except GlyphLimitExceededError as exc:
        if os.path.exists(tmp_out):
            try:
                os.remove(tmp_out)
            except OSError:
                pass
        sys.stderr.write(
            json.dumps(
                {
                    "ok": False,
                    "code": "GLYPH_LIMIT_EXCEEDED",
                    "error": str(exc),
                    "current_glyphs": exc.current_glyphs,
                    "requested_additions": exc.requested_additions,
                    "max_glyphs": exc.max_glyphs,
                    "recommended_mode": "subset",
                },
                ensure_ascii=False,
            )
            + "\n"
        )
        return 4
    except Exception:
        if os.path.exists(tmp_out):
            try:
                os.remove(tmp_out)
            except OSError:
                pass
        raise
    finally:
        for cached_fb in fb_weight_cache.values():
            try:
                cached_fb.close()
            except Exception:
                pass
        if fb_ttc is not None:
            fb_ttc.close()
        else:
            fb_font.close()

    remap_file_written: Optional[str] = None
    if args.remap_mode == "sjis_fullwidth_slots" and args.remap_out:
        write_atomic_json(
            args.remap_out,
            {
                "schema": 1,
                "mode": "sjis_fullwidth_slots",
                "base_family": base_family,
                "remapped_count": len(char_map),
                "overflow_count": overflow_count,
                "char_map": char_map,
            },
        )
        remap_file_written = os.path.abspath(args.remap_out)

    out_bytes = os.path.getsize(args.out_font)
    stdout_payload = {
        "ok": True,
        "mode": "merge_inplace",
        "family_name": base_family,
        "added_glyphs": total_added,
        "still_missing_count": total_missing,
        "base_family": base_family,
        "out_bytes": out_bytes,
        "output_bytes": out_bytes,
    }
    if "fallback_instantiated_wght" in patch_meta:
        stdout_payload["fallback_instantiated_wght"] = patch_meta["fallback_instantiated_wght"]
    if args.remap_mode == "sjis_fullwidth_slots":
        stdout_payload.update(
            {
                "remap_mode": args.remap_mode,
                "remapped_count": len(char_map),
                "remap_overflow_count": overflow_count,
                "remap_file": remap_file_written,
            }
        )
    sys.stdout.write(json.dumps(stdout_payload, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

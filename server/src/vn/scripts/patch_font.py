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
    from fontTools.pens.basePen import BasePen, NullPen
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
    sys.stderr.write(json.dumps({
        "ok": False,
        "error": f"fontTools is required to patch fonts ({exc}). Install it via: pip install fonttools",
    }, ensure_ascii=False) + "\n")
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

    def _moveTo(self, pt): self._out.moveTo(pt)
    def _lineTo(self, pt): self._out.lineTo(pt)
    def _curveToOne(self, pt1, pt2, pt3): self._out.curveTo(pt1, pt2, pt3)
    def _closePath(self): self._out.closePath()
    def _endPath(self): self._out.endPath()

    def _qCurveToOne(self, pt1, pt2):
        x0, y0 = self._getCurrentPoint()
        x1, y1 = pt1
        x2, y2 = pt2
        c1 = (x0 + (2.0 / 3.0) * (x1 - x0), y0 + (2.0 / 3.0) * (y1 - y0))
        c2 = (x2 + (2.0 / 3.0) * (x1 - x2), y2 + (2.0 / 3.0) * (y1 - y2))
        self._out.curveTo(c1, c2, pt2)


def _close_quietly(obj) -> None:
    if obj is not None:
        try:
            obj.close()
        except Exception:
            pass


def _remove_quietly(path: str) -> None:
    if path and os.path.exists(path):
        try:
            os.remove(path)
        except OSError:
            pass


def _make_tmp_path(out_path: str) -> str:
    abs_path = os.path.abspath(out_path)
    out_dir = os.path.dirname(abs_path)
    os.makedirs(out_dir, exist_ok=True)
    return os.path.join(out_dir, f".{os.path.basename(abs_path)}.{os.getpid()}.tmp")


def extract_family_name(tt: TTFont) -> str:
    if "name" not in tt:
        return ""
    name_tbl = tt["name"]
    candidates = [
        name_tbl.getName(nid, 3, 1, 0x0409) or name_tbl.getName(nid, 3, 1) or name_tbl.getName(nid, 1, 0)
        for nid in (1, 16, 4)
    ] + [rec for rec in name_tbl.names if rec.nameID in (1, 16, 4)]
    for rec in candidates:
        if rec is None:
            continue
        try:
            text = rec.toUnicode().strip()
            if text:
                return text
        except Exception:
            pass
    return ""


def open_fallback_font(fallback_path: str) -> Tuple[TTFont, Optional[TTCollection]]:
    if not fallback_path.lower().endswith(".ttc"):
        return TTFont(fallback_path), None
    ttc = TTCollection(fallback_path)
    best_font: Optional[TTFont] = None
    best_cjk_hits = -1
    for font in ttc.fonts:
        cmap = font.getBestCmap() or {}
        hits = sum(1 for cp in (0x4E2D, 0x6F22, 0x4F60, 0x8FD9, 0x8BF4, 0x8BDD) if cp in cmap)
        if hits > best_cjk_hits:
            best_cjk_hits, best_font = hits, font
        if hits >= 4:
            return font, ttc
    if best_font is not None and best_cjk_hits > 0:
        return best_font, ttc
    if ttc.fonts:
        return ttc.fonts[0], ttc
    raise ValueError(f"Empty TTC collection: {fallback_path}")


def collect_target_codepoints(charset_file: Optional[str], include_gb2312: bool) -> List[int]:
    seen: Set[int] = set()
    ordered: List[int] = []

    def add_cp(cp: int) -> None:
        if cp >= 0x80 and cp not in seen:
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
        if gname and gname in hmtx.metrics and int(hmtx.metrics[gname][0]) > 0:
            return int(hmtx.metrics[gname][0])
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


def _resolve_cff_pen_width(ref_advance: int, cff_private: object) -> Optional[float]:
    """Return the Type 2 CharString width operand (delta from nominalWidthX), or None when equal to defaultWidthX."""
    if cff_private is None:
        return ref_advance
    default_w = getattr(cff_private, "defaultWidthX", 0) or 0
    nominal_w = getattr(cff_private, "nominalWidthX", 0) or 0
    if abs(float(ref_advance) - float(default_w)) < 1e-6:
        return None
    return float(ref_advance) - float(nominal_w)


def verify_patched_ttfont(
    tt: TTFont,
    label: str = "patched font",
    check_cff_glyphs: Optional[List[str]] = None,
) -> None:
    if not (tt.getBestCmap() or {}):
        raise ValueError(f"Verification failed: {label} has empty cmap.")
    num_glyphs = int(tt["maxp"].numGlyphs)
    checks = [("glyphOrder", len(tt.getGlyphOrder())), ("hmtx", len(tt["hmtx"].metrics))]
    if "vmtx" in tt:
        checks.append(("vmtx", len(tt["vmtx"].metrics)))
    for tbl_name, count in checks:
        if count != num_glyphs:
            raise ValueError(f"Verification failed: {label} {tbl_name} ({count}) != maxp.numGlyphs ({num_glyphs}).")
    for tbl_name, attr in (("vhea", "numberOfVMetrics"), ("hhea", "numberOfHMetrics"), ("post", "formatType")):
        if tbl_name in tt:
            getattr(tt[tbl_name], attr)
    if "glyf" in tt:
        len(tt["glyf"].glyphs)
    elif "CFF " in tt:
        top_dict = tt["CFF "].cff.topDictIndex[0]
        charstrings = top_dict.CharStrings
        len(charstrings.charStrings)
        if getattr(top_dict, "ROS", None):
            fd_select = getattr(top_dict, "FDSelect", None)
            gid_array = getattr(fd_select, "gidArray", None) if fd_select is not None else None
            if gid_array is not None and len(gid_array) != num_glyphs:
                raise ValueError(
                    f"Verification failed: {label} CFF FDSelect ({len(gid_array)}) != maxp.numGlyphs ({num_glyphs})."
                )
        if check_cff_glyphs:
            max_samples = 64
            unique_names = [gn for gn in dict.fromkeys(check_cff_glyphs) if gn in charstrings.charStrings]
            if len(unique_names) > max_samples:
                step = (len(unique_names) - 1) / float(max_samples - 1)
                sample_names = [unique_names[int(round(i * step))] for i in range(max_samples)]
            else:
                sample_names = unique_names
            hmtx_metrics = tt["hmtx"].metrics
            null_pen = NullPen()
            for gname in sample_names:
                cs = charstrings[gname]
                cs.draw(null_pen)
                cff_width = getattr(cs, "width", None)
                hmtx_adv = hmtx_metrics[gname][0]
                if cff_width is None or abs(float(cff_width) - float(hmtx_adv)) > 1.0:
                    raise ValueError(
                        f"Verification failed: {label} CFF CharString width ({cff_width}) != "
                        f"hmtx advance ({hmtx_adv}) for glyph {gname}."
                    )


def _verify_and_commit_font(
    tmp_out: str,
    out_path: str,
    label: str,
    is_ttc: bool = False,
    check_cff_glyphs: Optional[List[str]] = None,
    face_check_cff_glyphs: Optional[List[List[str]]] = None,
) -> None:
    if is_ttc:
        verify_ttc = TTCollection(tmp_out)
        try:
            if not verify_ttc.fonts:
                raise ValueError("Verification failed: patched TTC has no faces.")
            for idx, face in enumerate(verify_ttc.fonts):
                face_glyphs = (
                    face_check_cff_glyphs[idx]
                    if face_check_cff_glyphs is not None and idx < len(face_check_cff_glyphs)
                    else check_cff_glyphs
                )
                verify_patched_ttfont(face, f"{label}[{idx}]", check_cff_glyphs=face_glyphs)
        finally:
            verify_ttc.close()
    else:
        verify_font = TTFont(tmp_out)
        try:
            verify_patched_ttfont(verify_font, label, check_cff_glyphs=check_cff_glyphs)
        finally:
            verify_font.close()
    os.replace(tmp_out, out_path)


def can_encode_cp932(ch: str) -> bool:
    if len(ch) != 1:
        return False
    try:
        return ch.encode("cp932").decode("cp932") == ch
    except (UnicodeEncodeError, UnicodeDecodeError):
        return False


def is_excluded_slot_char(ch: str) -> bool:
    cp = ord(ch)
    return (
        cp < 0x80
        or 0x3000 <= cp <= 0x30FF  # CJK punctuation, Hiragana, Katakana
        or 0xFF00 <= cp <= 0xFFEF  # Halfwidth and Fullwidth Forms
        or 0x2000 <= cp <= 0x206F  # General Punctuation
        or ch in FULLWIDTH_CHINESE_PUNCT
        or unicodedata.category(ch).startswith(("P", "S", "Z", "C"))
    )


def build_sjis_fullwidth_slot_pool(target_set: Set[int]) -> List[int]:
    """Build deterministic 2-tier pool of valid 2-byte CP932 Kanji slots (Level-2 then unused Level-1)."""
    slots: List[int] = []
    seen_slot_cps: Set[int] = set()
    tiers = (
        (list(range(0xEA, 0xDF, -1)) + list(range(0x9F, 0x97, -1)), 0xEA, 0xA4, 0x98, 0x9F),
        (list(range(0x98, 0x87, -1)), 0x98, 0x72, 0x88, 0x9F),
    )
    for lead_bytes, hi_lead, hi_trail, lo_lead, lo_trail in tiers:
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
                if cp > 0xFFFF or cp in target_set or cp in seen_slot_cps or is_excluded_slot_char(ch):
                    continue
                try:
                    if ch.encode("cp932") != raw:
                        continue
                except UnicodeEncodeError:
                    continue
                seen_slot_cps.add(cp)
                slots.append(cp)
    return slots


def ensure_unicode_cmap_tables(
    base: TTFont,
    added_map: Dict[int, str],
    slot_remap: Optional[Dict[int, str]] = None,
) -> None:
    combined_map = dict(added_map)
    if slot_remap:
        combined_map.update(slot_remap)
    if not combined_map:
        return
    cmap_table = base["cmap"]
    has_format12 = updated_any = False

    for sub in cmap_table.tables:
        if sub.platformID not in (0, 3):
            continue
        if sub.format == 4:
            sub.cmap.update({cp: g for cp, g in combined_map.items() if cp <= 0xFFFF})
            updated_any = True
        elif sub.format == 12:
            sub.cmap.update(combined_map)
            has_format12 = updated_any = True

    if not updated_any:
        sub4 = CmapSubtable.newSubtable(4)
        sub4.platformID, sub4.platEncID, sub4.language = 3, 1, 0
        sub4.cmap = {cp: g for cp, g in combined_map.items() if cp <= 0xFFFF}
        cmap_table.tables.append(sub4)

    if any(cp > 0xFFFF for cp in combined_map) and not has_format12:
        merged = dict(base.getBestCmap() or {})
        merged.update(combined_map)
        sub12 = CmapSubtable.newSubtable(12)
        sub12.platformID, sub12.platEncID, sub12.language = 3, 10, 0
        sub12.cmap = merged
        cmap_table.tables.append(sub12)


def _needs_os2_update(base: TTFont) -> bool:
    if "OS/2" not in base:
        return False
    os2 = base["OS/2"]
    return (
        getattr(os2, "version", 0) < 1
        or (int(getattr(os2, "ulCodePageRange1", 0)) & CODEPAGE_GB2312_BIT) == 0
        or (int(getattr(os2, "ulUnicodeRange2", 0)) & UNICODE_RANGE2_CJK_BIT) == 0
    )


def update_os2_flags(base: TTFont) -> None:
    if "OS/2" not in base:
        return
    os2 = base["OS/2"]
    if getattr(os2, "version", 0) < 1:
        os2.version = 1
        for attr in ("ulCodePageRange1", "ulCodePageRange2"):
            if not hasattr(os2, attr):
                setattr(os2, attr, 0)
    os2.ulCodePageRange1 = int(getattr(os2, "ulCodePageRange1", 0)) | CODEPAGE_GB2312_BIT
    os2.ulUnicodeRange2 = int(getattr(os2, "ulUnicodeRange2", 0)) | UNICODE_RANGE2_CJK_BIT


def unique_glyph_name(cp: int, existing: Set[str]) -> str:
    stem = f"uni{cp:04X}" if cp <= 0xFFFF else f"u{cp:X}"
    cand, idx = stem, 1
    while cand in existing:
        cand = f"{stem}_pcup{idx}"
        idx += 1
    existing.add(cand)
    return cand


def draw_scaled_via_decomposing(fb_glyph_set, fb_gname: str, scale: float, target_pen, dx: float = 0.0) -> None:
    rec = DecomposingRecordingPen(fb_glyph_set)
    fb_glyph_set[fb_gname].draw(rec)
    rec.replay(TransformPen(target_pen, (scale, 0, 0, scale, dx, 0)))


def rewrite_private_family(base: TTFont, private_family: str) -> None:
    if "name" not in base:
        return
    name_table = base["name"]
    target_ids = (1, 4, 6, 16)
    for nid, pid, eid, lid in [
        (rec.nameID, rec.platformID, rec.platEncID, rec.langID)
        for rec in name_table.names if rec.nameID in target_ids
    ]:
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
    ps_name = (re.sub(r"[^A-Za-z0-9_-]+", "", family_name) or "PaperCupZh")[:63]
    for nid in (1, 2, 3, 4, 6, 16, 17):
        name_table.removeNames(nameID=nid)
    is_ascii = all(ord(ch) < 128 for ch in family_name)
    entries = (
        (1, family_name), (2, "Regular"), (3, f"PaperCup:{ps_name}"),
        (4, family_name), (6, ps_name), (16, family_name), (17, "Regular"),
    )
    for nid, val in entries:
        name_table.setName(val, nid, 3, 1, 0x0409)
        name_table.setName(val, nid, 3, 1, 0x0804)
        if is_ascii:
            name_table.setName(val, nid, 1, 0, 0)


def collect_subset_codepoints(charset_file: Optional[str], include_gb2312: bool) -> Tuple[Set[int], Set[int]]:
    """Returns (all_subset_codepoints, requested_non_ascii_codepoints)."""
    all_cps: Set[int] = set(range(0x20, 0x7F)) | {ord(ch) for ch in SUBSET_STANDARD_CJK_PUNCT}
    requested_non_ascii = set(collect_target_codepoints(charset_file, include_gb2312))
    all_cps |= requested_non_ascii
    if charset_file and os.path.isfile(charset_file):
        with open(charset_file, "r", encoding="utf-8") as fh:
            all_cps.update(ord(ch) for ch in fh.read() if ord(ch) >= 0x20)
    return all_cps, requested_non_ascii


def _instantiate_variable_font(
    font: TTFont,
    target_wght: float,
    cache: Optional[Dict[float, TTFont]] = None,
) -> Tuple[TTFont, Optional[float]]:
    if "fvar" not in font:
        return font, None
    try:
        from fontTools.varLib.instancer import instantiateVariableFont

        axes = {axis.axisTag: axis for axis in font["fvar"].axes}
        if not axes:
            return font, None
        axis_limits: Dict[str, float] = {}
        inst_wght: Optional[float] = None
        if "wght" in axes:
            wght_axis = axes["wght"]
            inst_wght = min(max(target_wght, float(wght_axis.minValue)), float(wght_axis.maxValue))
            axis_limits["wght"] = inst_wght
        for tag, axis in axes.items():
            axis_limits.setdefault(tag, float(axis.defaultValue))

        cache_key = inst_wght if inst_wght is not None else -1.0
        if cache is not None and cache_key in cache:
            return cache[cache_key], inst_wght
        instantiated = instantiateVariableFont(font, axis_limits, inplace=False)
        if cache is not None:
            cache[cache_key] = instantiated
        return instantiated, inst_wght
    except Exception:
        return font, None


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
    tmp_out = _make_tmp_path(out_font_path)

    try:
        work_font, _ = _instantiate_variable_font(src_font, 400.0)
        if work_font is not src_font:
            instantiated_font = work_font

        sub_opts = SubsetOptions(
            layout_features=["*"], name_IDs=["*"], name_legacy=True,
            notdef_outline=True, hinting=False, desubroutinize=True,
        )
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
        _verify_and_commit_font(tmp_out, out_font_path, "subset font")
        return glyph_count, still_missing, final_family, os.path.getsize(out_font_path)
    except Exception:
        _remove_quietly(tmp_out)
        raise
    finally:
        _close_quietly(instantiated_font)
        _close_quietly(src_ttc if src_ttc is not None else src_font)


def select_primary_cjk_ttc_face(ttc: TTCollection) -> TTFont:
    if not ttc.fonts:
        raise ValueError("Empty TTC collection.")
    def _face_score(pair: Tuple[int, TTFont]) -> Tuple[int, int, int]:
        idx, face = pair
        cmap = face.getBestCmap() or {}
        cjk_hits = sum(1 for cp in (0x4E2D, 0x6F22) if cp in cmap)
        is_fixed = 1 if ("post" in face and int(getattr(face["post"], "isFixedPitch", 0) or 0) != 0) else 0
        return (cjk_hits, is_fixed, -idx)
    return max(enumerate(ttc.fonts), key=_face_score)[1]


def resolve_base_weight_class(base: TTFont) -> float:
    """Resolve base font OpenType OS/2 usWeightClass (clamped to standard 100..1000)."""
    if "OS/2" in base:
        raw = getattr(base["OS/2"], "usWeightClass", None)
        if isinstance(raw, (int, float)) and raw > 0:
            val = float(raw) * (100.0 if float(raw) < 50.0 else 1.0)
            return min(max(val, 100.0), 1000.0)
    return 400.0


def instantiate_variable_fallback_for_base(
    base: TTFont,
    fb: TTFont,
    cache: Optional[Dict[float, TTFont]] = None,
) -> Tuple[TTFont, Optional[float]]:
    """Statically instantiate Variable Font `fb` at `base`'s OS/2 usWeightClass if `fvar` is present."""
    return _instantiate_variable_font(fb, resolve_base_weight_class(base), cache=cache)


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
    fb_cmap = (fb.getBestCmap() or {}) if missing_cps else {}
    appendable_count = sum(1 for cp in missing_cps if cp in fb_cmap)

    # Fast path: 0 appendable glyphs and no slot remapping -> avoid instantiating variable fallback
    # and avoid decompiling/recompiling huge CFF/glyf tables (e.g. 65,535-glyph CID-CFF OTFs).
    if appendable_count == 0 and not needs_any_remap:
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
        current_glyphs = int(base["maxp"].numGlyphs)
        if current_glyphs + appendable_count > MAX_OPENTYPE_GLYPHS:
            raise GlyphLimitExceededError(current_glyphs, appendable_count, MAX_OPENTYPE_GLYPHS)
        work_fb, inst_wght = instantiate_variable_fallback_for_base(base, fb, cache=fb_weight_cache)
        if meta_out is not None and inst_wght is not None:
            meta_out["fallback_instantiated_wght"] = int(round(inst_wght))
    else:
        work_fb = fb

    owns_work_fb = work_fb is not fb and fb_weight_cache is None
    try:
        return _patch_single_ttfont_with_fb(
            base=base, fb=work_fb, target_codepoints=target_codepoints,
            remap_mode=remap_mode, private_family=private_family,
            meta_out=meta_out,
        )
    finally:
        if owns_work_fb:
            _close_quietly(work_fb)


def _patch_single_ttfont_with_fb(
    base: TTFont,
    fb: TTFont,
    target_codepoints: List[int],
    remap_mode: str = "none",
    private_family: Optional[str] = None,
    meta_out: Optional[Dict[str, object]] = None,
) -> Tuple[int, int, str, Dict[str, str], int]:
    base_upm, fb_upm = int(base["head"].unitsPerEm), int(fb["head"].unitsPerEm)
    scale = float(base_upm) / float(fb_upm) if fb_upm > 0 else 1.0
    base_cmap, fb_cmap = dict(base.getBestCmap() or {}), fb.getBestCmap() or {}
    base_has_glyf, fb_has_glyf, base_has_cff = "glyf" in base, "glyf" in fb, "CFF " in base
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
    still_missing_count = slot_idx = overflow_count = 0
    slot_pool = build_sjis_fullwidth_slot_pool(set(target_codepoints)) if remap_mode == "sjis_fullwidth_slots" else []
    slot_remap: Dict[int, str] = {}
    char_map: Dict[str, str] = {}

    needed = sum(1 for cp in target_codepoints if cp not in base_cmap and cp in fb_cmap)
    will_append_any = needed > 0
    if will_append_any and len(glyph_order) + needed > MAX_OPENTYPE_GLYPHS:
        raise GlyphLimitExceededError(len(glyph_order), needed, MAX_OPENTYPE_GLYPHS)

    base_glyf = base["glyf"] if (base_has_glyf and will_append_any) else None
    fb_glyf = fb["glyf"] if (fb_has_glyf and will_append_any) else None

    cff_charstrings = cff_private = cff_top_dict = None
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
            max_cid = max((int(m.group(1)) for gn in glyph_order if (m := re.match(r"^cid(\d+)$", gn))), default=0)
            next_cid = max(max_cid + 1, len(glyph_order))

    for cp in target_codepoints:
        ch = chr(cp)
        needs_remap = remap_mode == "sjis_fullwidth_slots" and not can_encode_cp932(ch)
        target_gname = base_cmap.get(cp)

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
                if fb_has_glyf and fb_glyf is not None and not fb_glyf[fb_gname].isComposite():
                    src_glyph = fb_glyf[fb_gname]
                    new_glyph = Glyph()
                    new_glyph.numberOfContours = src_glyph.numberOfContours
                    if src_glyph.numberOfContours > 0 and getattr(src_glyph, "coordinates", None) is not None:
                        coords = src_glyph.coordinates if abs(scale - 1.0) < 1e-9 else [
                            (int(round(x * scale)), int(round(y * scale))) for x, y in src_glyph.coordinates
                        ]
                        new_glyph.coordinates = GlyphCoordinates(coords)
                        new_glyph.flags = copy.copy(src_glyph.flags)
                        new_glyph.endPtsOfContours = list(src_glyph.endPtsOfContours)
                    # Drop fallback bytecode instructions because base font fpgm/prep/cvt differ.
                    new_glyph.program = ttProgram.Program()
                else:
                    tt_pen = TTGlyphPen(None)
                    target_pen = tt_pen if fb_has_glyf else Cu2QuPen(tt_pen, max_err=1.0, reverse_direction=True)
                    draw_scaled_via_decomposing(fb_glyph_set, fb_gname, scale, target_pen)
                    new_glyph = tt_pen.glyph()
                new_glyph.recalcBounds(base_glyf)

                lsb = 0
                if new_glyph.numberOfContours > 0 and hasattr(new_glyph, "xMin") and hasattr(new_glyph, "xMax"):
                    desired_lsb = int(round((ref_advance - (new_glyph.xMax - new_glyph.xMin)) / 2.0))
                    dx = desired_lsb - new_glyph.xMin
                    if dx != 0 and getattr(new_glyph, "coordinates", None) is not None:
                        new_glyph.coordinates.translate((dx, 0))
                        new_glyph.recalcBounds(base_glyf)
                    lsb = int(new_glyph.xMin)
                base_glyf[new_gname] = new_glyph
                hmtx[new_gname] = (ref_advance, lsb)
            else:
                assert cff_charstrings is not None
                rec = DecomposingRecordingPen(fb_glyph_set)
                fb_glyph_set[fb_gname].draw(rec)
                cff_pen_width = _resolve_cff_pen_width(ref_advance, cff_private)
                def _make_cs(shift_x: float = 0.0):
                    t2_pen = T2CharStringPen(cff_pen_width, None)
                    target_pen = QuadToCubicPen(t2_pen) if fb_has_glyf else t2_pen
                    rec.replay(TransformPen(target_pen, (scale, 0, 0, scale, shift_x, 0)))
                    return t2_pen.getCharString(private=cff_private)
                cs = _make_cs()
                lsb = 0
                if hasattr(cs, "calcBounds"):
                    bounds = cs.calcBounds(None)
                    if bounds is not None:
                        x_min, _, x_max, _ = bounds
                        desired_lsb = int(round((ref_advance - (x_max - x_min)) / 2.0))
                        if abs(desired_lsb - x_min) >= 1.0:
                            cs = _make_cs(desired_lsb - x_min)
                        lsb = desired_lsb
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
                    vmtx[new_gname] = (v_adv, int(round(fb_tsb * scale)))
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
            raise GlyphLimitExceededError(len(glyph_order) - len(added_map), len(added_map), MAX_OPENTYPE_GLYPHS)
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
    if meta_out is not None and added_map:
        meta_out["added_glyph_names"] = list(added_map.values())

    return len(added_map), still_missing_count, extract_family_name(base), char_map, overflow_count


def write_atomic_json(out_path: str, payload: dict) -> None:
    abs_path = os.path.abspath(out_path)
    tmp_path = _make_tmp_path(abs_path)
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.replace(tmp_path, abs_path)
    except Exception:
        _remove_quietly(tmp_path)
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description="Patch bundled VN font with CJK fallback glyphs.")
    parser.add_argument("base_font", help="Path to base game font (.ttf/.otf/.ttc) or CJK source font in subset mode")
    parser.add_argument("fallback_font", help="Path to fallback/source CJK font (.ttf/.otf/.ttc)")
    parser.add_argument("out_font", help="Output patched font path")
    parser.add_argument("--mode", choices=["merge_inplace", "subset"], default="merge_inplace")
    parser.add_argument("--family-name", default=None)
    parser.add_argument("--charset-file", default=None)
    parser.add_argument("--include-gb2312", action="store_true")
    parser.add_argument("--remap-mode", choices=["none", "sjis_fullwidth_slots"], default="none")
    parser.add_argument("--remap-out", default=None)
    parser.add_argument("--private-family", default=None)
    args = parser.parse_args()
    private_family = (args.private_family or "").strip() or None
    family_name = (args.family_name or "").strip() or None

    if args.mode == "subset":
        src_path = args.fallback_font if (args.fallback_font and os.path.isfile(args.fallback_font)) else args.base_font
        if not src_path or not os.path.isfile(src_path):
            raise FileNotFoundError(f"Subset source CJK font not found: {src_path}")
        glyph_count, still_missing, final_family, out_bytes = build_subset_ttfont(
            source_font_path=src_path, out_font_path=args.out_font, charset_file=args.charset_file,
            include_gb2312=args.include_gb2312, family_name=family_name or private_family,
        )
        sys.stdout.write(json.dumps({
            "ok": True, "mode": "subset", "family_name": final_family, "base_family": final_family,
            "added_glyphs": glyph_count, "glyph_count": glyph_count, "still_missing_count": still_missing,
            "out_bytes": out_bytes, "output_bytes": out_bytes,
        }, ensure_ascii=False) + "\n")
        return 0

    target_codepoints = collect_target_codepoints(args.charset_file, args.include_gb2312)
    fb_font, fb_ttc = open_fallback_font(args.fallback_font)
    tmp_out = _make_tmp_path(args.out_font)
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
                    chosen_face, fb_font, target_codepoints, remap_mode=args.remap_mode,
                    private_family=private_family, fb_weight_cache=fb_weight_cache, meta_out=patch_meta,
                )
                chosen_face.save(tmp_out)
            finally:
                base_ttc.close()
            _verify_and_commit_font(
                tmp_out,
                args.out_font,
                "patched private TTF",
                check_cff_glyphs=patch_meta.get("added_glyph_names") if isinstance(patch_meta.get("added_glyph_names"), list) else None,
            )
        elif is_base_ttc:
            base_ttc = TTCollection(args.base_font)
            total_added = total_missing = 0
            base_family = ""
            ttc_face_added_glyphs: List[List[str]] = []
            try:
                for idx, face in enumerate(base_ttc.fonts):
                    face_meta: Dict[str, object] = {}
                    res = patch_single_ttfont(
                        face, fb_font, target_codepoints, remap_mode=args.remap_mode,
                        fb_weight_cache=fb_weight_cache, meta_out=face_meta,
                    )
                    face_added = face_meta.get("added_glyph_names")
                    ttc_face_added_glyphs.append(face_added if isinstance(face_added, list) else [])
                    if idx == 0:
                        total_added, total_missing, base_family, char_map, overflow_count = res
                        patch_meta.update(face_meta)
                base_ttc.save(tmp_out)
            finally:
                base_ttc.close()
            _verify_and_commit_font(
                tmp_out,
                args.out_font,
                "patched TTC face",
                is_ttc=True,
                face_check_cff_glyphs=ttc_face_added_glyphs,
            )
        else:
            base_font = TTFont(args.base_font)
            try:
                total_added, total_missing, base_family, char_map, overflow_count = patch_single_ttfont(
                    base_font, fb_font, target_codepoints, remap_mode=args.remap_mode,
                    private_family=private_family, fb_weight_cache=fb_weight_cache, meta_out=patch_meta,
                )
                fast_path_used = bool(patch_meta.get("fast_path"))
                metadata_only_modified = bool(patch_meta.get("metadata_only_modified"))
                if not fast_path_used:
                    base_font.save(tmp_out)
            finally:
                base_font.close()

            if fast_path_used:
                if not metadata_only_modified:
                    shutil.copy2(args.base_font, tmp_out)
                else:
                    meta_font = TTFont(args.base_font, lazy=True)
                    try:
                        if _needs_os2_update(meta_font):
                            update_os2_flags(meta_font)
                        if private_family:
                            rewrite_private_family(meta_font, private_family)
                        meta_font.save(tmp_out)
                    finally:
                        meta_font.close()
            _verify_and_commit_font(
                tmp_out,
                args.out_font,
                "patched font",
                check_cff_glyphs=patch_meta.get("added_glyph_names") if isinstance(patch_meta.get("added_glyph_names"), list) else None,
            )
    except GlyphLimitExceededError as exc:
        _remove_quietly(tmp_out)
        sys.stderr.write(json.dumps({
            "ok": False, "code": "GLYPH_LIMIT_EXCEEDED", "error": str(exc),
            "current_glyphs": exc.current_glyphs, "requested_additions": exc.requested_additions,
            "max_glyphs": exc.max_glyphs, "recommended_mode": "subset",
        }, ensure_ascii=False) + "\n")
        return 4
    except Exception:
        _remove_quietly(tmp_out)
        raise
    finally:
        for cached_fb in fb_weight_cache.values():
            _close_quietly(cached_fb)
        _close_quietly(fb_ttc if fb_ttc is not None else fb_font)

    remap_file_written: Optional[str] = None
    if args.remap_mode == "sjis_fullwidth_slots" and args.remap_out:
        write_atomic_json(args.remap_out, {
            "schema": 1, "mode": "sjis_fullwidth_slots", "base_family": base_family,
            "remapped_count": len(char_map), "overflow_count": overflow_count, "char_map": char_map,
        })
        remap_file_written = os.path.abspath(args.remap_out)

    out_bytes = os.path.getsize(args.out_font)
    stdout_payload: Dict[str, object] = {
        "ok": True, "mode": "merge_inplace", "family_name": base_family, "added_glyphs": total_added,
        "still_missing_count": total_missing, "base_family": base_family,
        "out_bytes": out_bytes, "output_bytes": out_bytes,
    }
    if "fallback_instantiated_wght" in patch_meta:
        stdout_payload["fallback_instantiated_wght"] = patch_meta["fallback_instantiated_wght"]
    if args.remap_mode == "sjis_fullwidth_slots":
        stdout_payload.update({
            "remap_mode": args.remap_mode, "remapped_count": len(char_map),
            "remap_overflow_count": overflow_count, "remap_file": remap_file_written,
        })
    sys.stdout.write(json.dumps(stdout_payload, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

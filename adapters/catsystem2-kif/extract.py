#!/usr/bin/env python3
"""CatSystem2 (.int KIF + .cst CatScene + .fes UI) streaming corpus extractor.

Usage:
  python extract.py <game_dir> <out_corpus.jsonl>

Environment variables honored:
  PAPERCUP_EXTRACT_MODE=source|verify_readback
  PAPERCUP_VERIFY_PATCHED_FILES=<json list of patched install_rel paths>
  PAPERCUP_TARGET_ENCODING=<optional target encoding, default gb18030 on verify_readback>
  PAPERCUP_CHAR_REMAP_PATH=<optional char_remap.json for Path B sjis_fullwidth_slots>
  PAPERCUP_CS2_VCODE=<optional explicit vcode override>
"""

from __future__ import annotations

import json
import os
import re
import sys
from typing import Dict, List, Optional, Set, Tuple

sys.dont_write_bytecode = True

_ADAPTER_DIR = os.path.dirname(os.path.abspath(__file__))
if _ADAPTER_DIR not in sys.path:
    sys.path.insert(0, _ADAPTER_DIR)

import cst_codec
import fes_codec
import kif_codec

_NON_SCRIPT_ARCHIVE_RE = re.compile(
    r"^(?:pcm|bgm|se|voice|image|img|psz|movie|mot|ptcl|tag)(?:$|[0-9_])",
    re.IGNORECASE,
)


def _load_char_remap_inverse() -> Optional[Dict[str, str]]:
    remap_path = (os.environ.get("PAPERCUP_CHAR_REMAP_PATH") or "").strip()
    if not remap_path or not os.path.isfile(remap_path):
        return None
    try:
        data = json.loads(open(remap_path, "r", encoding="utf-8").read())
        mapping = None
        if isinstance(data, dict):
            if isinstance(data.get("char_map"), dict):
                mapping = data["char_map"]
            elif isinstance(data.get("map"), dict):
                mapping = data["map"]
            else:
                mapping = data
        if isinstance(mapping, dict) and mapping:
            return {str(v): str(k) for k, v in mapping.items() if isinstance(k, str) and isinstance(v, str)}
    except Exception:
        return None
    return None


def _load_verify_patched_set() -> Set[str]:
    raw = (os.environ.get("PAPERCUP_VERIFY_PATCHED_FILES") or "").strip()
    if not raw:
        return set()
    try:
        arr = json.loads(raw)
        if isinstance(arr, list):
            return {str(x).replace("\\", "/").lstrip("/").lower() for x in arr if isinstance(x, str)}
    except Exception:
        pass
    return set()


def _iter_kif_archives(engine_root: str) -> List[Tuple[str, str]]:
    """Return sorted list of (archive_stem, abs_path) for .int archives containing scripts."""
    found: List[Tuple[str, str]] = []
    if not os.path.isdir(engine_root):
        return found
    for fname in sorted(os.listdir(engine_root), key=lambda s: s.lower()):
        if not fname.lower().endswith(".int"):
            continue
        full = os.path.join(engine_root, fname)
        if not os.path.isfile(full):
            continue
        stem = os.path.splitext(fname)[0].lower()
        found.append((stem, full))
    return found


def _should_scan_archive_for_scripts(stem: str) -> bool:
    """Only open script-bearing KIF archives (skip multi-hundred-MB audio/image archives)."""
    return not bool(_NON_SCRIPT_ARCHIVE_RE.match(stem))


def _collect_script_entries(
    game_dir: str,
    engine_root: str,
    vcode: Optional[str],
) -> Tuple[List[Tuple[str, str, bytes]], List[Tuple[str, str, bytes]], List[str]]:
    """Return (cst_items, fes_items, archive_fonts) from KIF archives and loose overrides."""
    cst_by_key: Dict[str, Tuple[str, str, bytes]] = {}
    fes_by_key: Dict[str, Tuple[str, str, bytes]] = {}
    cst_order: List[str] = []
    fes_order: List[str] = []
    archive_font_map: Dict[str, str] = {}

    for stem, arc_abs in _iter_kif_archives(engine_root):
        if not _should_scan_archive_for_scripts(stem):
            continue
        arc_rel = os.path.relpath(arc_abs, game_dir).replace("\\", "/")
        try:
            arc = kif_codec.KifArchive(arc_abs, vcode=vcode)
        except Exception:
            continue
        for ent in sorted(arc.entries, key=lambda e: e.name.lower()):
            low = ent.name.lower()
            if low.endswith((".ttf", ".otf", ".ttc")):
                font_rel = f"{stem}/{ent.name}"
                archive_font_map[font_rel.lower()] = font_rel
            elif low.endswith(".cst"):
                file_rel = f"{stem}/{ent.name}"
                key = ent.name.lower()
                if key not in cst_by_key:
                    cst_order.append(key)
                cst_by_key[key] = (file_rel, arc_rel, arc.read_entry(ent))
            elif low.endswith(".fes"):
                file_rel = f"{stem}/{ent.name}"
                key = ent.name.lower()
                if key not in fes_by_key:
                    fes_order.append(key)
                fes_by_key[key] = (file_rel, arc_rel, arc.read_entry(ent))

    # Loose disk overrides (e.g. engine_root/scene/*.cst or engine_root/fes/*.fes)
    for subdir, ext, target_map, order_list in (
        ("scene", ".cst", cst_by_key, cst_order),
        ("fes", ".fes", fes_by_key, fes_order),
    ):
        dpath = os.path.join(engine_root, subdir)
        if not os.path.isdir(dpath):
            continue
        for fname in sorted(os.listdir(dpath), key=lambda s: s.lower()):
            if not fname.lower().endswith(ext):
                continue
            fpath = os.path.join(dpath, fname)
            if not os.path.isfile(fpath):
                continue
            file_rel = f"{subdir}/{fname}"
            rel_from_game = os.path.relpath(fpath, game_dir).replace("\\", "/")
            key = fname.lower()
            if key not in target_map:
                order_list.append(key)
            target_map[key] = (file_rel, rel_from_game, open(fpath, "rb").read())

    archive_fonts = [archive_font_map[k] for k in sorted(archive_font_map.keys())][:32]
    return [cst_by_key[k] for k in cst_order], [fes_by_key[k] for k in fes_order], archive_fonts


def extract_corpus(game_dir: str, out_corpus: str) -> Dict[str, object]:
    game_dir = os.path.abspath(game_dir)
    mode = (os.environ.get("PAPERCUP_EXTRACT_MODE") or "source").strip().lower()
    patched_set = _load_verify_patched_set() if mode == "verify_readback" else set()
    remap_inv = _load_char_remap_inverse() if mode == "verify_readback" else None
    target_enc = (os.environ.get("PAPERCUP_TARGET_ENCODING") or "").strip().lower()
    if not target_enc:
        target_enc = "cp932" if remap_inv else "gb18030"

    engine_root, vcode, _exe_rel = kif_codec.find_game_engine_root_and_vcode(game_dir)
    cst_items, fes_items, archive_fonts = _collect_script_entries(game_dir, engine_root, vcode)

    all_rows: List[Dict[str, object]] = []
    seen_speakers: Dict[str, str] = {}

    for file_rel, arc_rel, raw_cst in cst_items:
        is_patched = mode == "verify_readback" and (
            arc_rel.lower() in patched_set or file_rel.lower() in patched_set
        )
        enc = target_enc if is_patched else "cp932"
        inv = remap_inv if is_patched else None
        try:
            rows = cst_codec.extract_cst_rows(
                file_rel,
                raw_cst,
                encoding=enc,
                char_remap_inv=inv,
                seen_speakers=seen_speakers,
            )
            all_rows.extend(rows)
        except Exception:
            continue

    for file_rel, arc_rel, raw_fes in fes_items:
        is_patched = mode == "verify_readback" and (
            arc_rel.lower() in patched_set or file_rel.lower() in patched_set
        )
        override_enc = target_enc if (is_patched and target_enc != "cp932") else None
        try:
            rows = fes_codec.extract_fes_rows(file_rel, raw_fes, override_encoding=override_enc)
            all_rows.extend(rows)
        except Exception:
            continue

    out_abs = os.path.abspath(out_corpus)
    os.makedirs(os.path.dirname(out_abs), exist_ok=True)
    tmp_out = f"{out_abs}.{os.getpid()}.tmp"
    try:
        with open(tmp_out, "w", encoding="utf-8", newline="\n") as fh:
            for row in all_rows:
                fh.write(json.dumps(row, ensure_ascii=False) + "\n")
        os.replace(tmp_out, out_abs)
    finally:
        if os.path.exists(tmp_out):
            try:
                os.remove(tmp_out)
            except OSError:
                pass

    say_cnt = sum(1 for r in all_rows if r.get("kind") == "say")
    ui_cnt = len(all_rows) - say_cnt
    result: Dict[str, object] = {
        "ok": True,
        "engine": "catsystem2",
        "rows": len(all_rows),
        "say": say_cnt,
        "ui": ui_cnt,
        "cst_files": len(cst_items),
        "fes_files": len(fes_items),
    }
    if archive_fonts:
        result["archive_fonts"] = archive_fonts
    return result


def main(argv: List[str]) -> int:
    if len(argv) != 3:
        sys.stderr.write("Usage: extract.py <game_dir> <out_corpus.jsonl>\n")
        return 2
    res = extract_corpus(argv[1], argv[2])
    print(json.dumps(res, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

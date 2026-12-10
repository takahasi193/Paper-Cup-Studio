#!/usr/bin/env python3
"""Paper Cup v2 GameAdapter build_patch phase for NScripter / ONScripter.

Usage:
  build_patch.py <game_dir> <translated_jsonl> <out_patch_dir>

Writes back minimal modified `nscript.dat` (re-XORed with 0x84) or loose `0.txt`/`00.txt`
without touching multi-GB `arc.nsa` media archives. Supports Path A (GBK + Win32 proxy)
and Path B (`PAPERCUP_CHAR_REMAP_PATH` zero-DLL Shift-JIS slot remap).
"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sys
from typing import Dict, List, Optional, Tuple

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

from nscr_codec import (
    apply_nscr_translations,
    normalize_rel_name,
    resolve_nscr_scripts,
    xor_nscript_dat,
)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _prepend_root(rel_path: str, root_rel: str) -> str:
    norm = normalize_rel_name(rel_path)
    if not root_rel:
        return norm
    pref = normalize_rel_name(root_rel)
    if norm.lower() == pref.lower() or norm.lower().startswith(pref.lower() + "/"):
        return norm
    return f"{pref}/{norm}"


def _load_char_map() -> Optional[Dict[str, str]]:
    remap_path = os.environ.get("PAPERCUP_CHAR_REMAP_PATH", "").strip()
    if not remap_path:
        return None
    p = Path(remap_path)
    if not p.is_file() or p.is_symlink():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None
    cmap = data.get("char_map") if isinstance(data, dict) else None
    if not isinstance(cmap, dict) or not cmap:
        return None
    return {str(k): str(v) for k, v in cmap.items() if isinstance(k, str) and isinstance(v, str)}


def load_translated_jsonl(jsonl_path: Path) -> Dict[str, Dict[str, str]]:
    by_file: Dict[str, Dict[str, str]] = {}
    with jsonl_path.open("r", encoding="utf-8-sig") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            line = raw_line.strip()
            if not line:
                continue
            row = json.loads(line)
            if not isinstance(row, dict):
                raise ValueError(f"Line {line_no} in translated JSONL is not an object")
            row_id = str(row.get("id", "")).strip()
            file_rel = normalize_rel_name(str(row.get("file", "")).strip())
            source = row.get("source")
            raw_target = row.get("target")
            raw_trans = row.get("translation")
            if isinstance(raw_target, str) and raw_target != "":
                target = raw_target
            elif isinstance(raw_trans, str) and raw_trans != "":
                target = raw_trans
            else:
                target = source
            if not row_id or not file_rel or not isinstance(target, str):
                continue
            if isinstance(source, str) and target != source:
                by_file.setdefault(file_rel.lower(), {})[row_id] = target
    return by_file


def build_nscr_patch(game_dir: Path, translated_jsonl: Path, out_patch_dir: Path) -> Dict[str, object]:
    game_dir = Path(game_dir).resolve()
    engine_root, scripts = resolve_nscr_scripts(game_dir)
    engine_root_rel = "" if engine_root == game_dir else engine_root.relative_to(game_dir).as_posix()

    by_file = load_translated_jsonl(translated_jsonl)
    char_map = _load_char_map()
    if char_map:
        target_encoding = "cp932"
        needs_cp_hook = False
    else:
        target_encoding = os.environ.get("PAPERCUP_TARGET_ENCODING", "").strip() or "gbk"
        needs_cp_hook = target_encoding.lower() in ("gbk", "gb18030", "cp936")

    out_patch_dir.mkdir(parents=True, exist_ok=True)
    artifacts: List[Dict[str, object]] = []
    total_changed = 0

    for script in scripts:
        file_edits = by_file.get(script.rel_path.lower(), {})
        if not file_edits:
            continue
        plain_text = script.read_plain_bytes().decode("cp932", errors="strict")
        updated_text, changed = apply_nscr_translations(
            script.rel_path,
            plain_text,
            file_edits,
            char_map=char_map,
        )
        if changed <= 0:
            continue
        total_changed += changed
        encoded = updated_text.encode(target_encoding)
        out_bytes = xor_nscript_dat(encoded) if script.is_xor_dat else encoded

        install_rel = _prepend_root(script.rel_path, engine_root_rel)
        patch_rel = f"files/{install_rel}"
        dst = out_patch_dir / Path(*patch_rel.split("/"))
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(out_bytes)
        artifacts.append(
            {
                "kind": "replace_file",
                "patch_rel": patch_rel,
                "install_rel": install_rel,
                "action": "replace",
                "sha256": sha256_bytes(out_bytes),
                "bytes": len(out_bytes),
            }
        )

    if not artifacts:
        raise RuntimeError("No modified NScripter script slots detected; refusing to emit empty patch")

    created_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    manifest: Dict[str, object] = {
        "schema": 1,
        "format": "papercup-delta-patch",
        "engine": "nscripter",
        "adapter": "nscripter-dat",
        "created_at": created_at,
        "encoding": {
            "source_detected": "cp932",
            "target": target_encoding,
            "override": bool(char_map),
        },
        "summary": {
            "changed_slots": total_changed,
            "patched_scripts": len(artifacts),
            "encoding": target_encoding,
        },
        "artifacts": artifacts,
    }
    if needs_cp_hook:
        font_name = os.environ.get("PAPERCUP_FONT_FAMILY", "").strip() or "SimHei"
        manifest["hook"] = {
            "needed": True,
            "mode": "win32_proxy",
            "phase": "phase1_config_ready",
            "codepage": 936,
            "charset": 134,
            "font_name": font_name,
            "force_font_name": True,
            "enable_width_compat": True,
            "config_file": "papercup_patch.ini",
        }

    manifest_path = out_patch_dir / "patch_manifest.json"
    tmp_manifest = out_patch_dir / f".patch_manifest.{os.getpid()}.tmp"
    try:
        tmp_manifest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp_manifest, manifest_path)
    finally:
        if tmp_manifest.exists():
            try:
                tmp_manifest.unlink()
            except OSError:
                pass

    return manifest


def main(argv: List[str]) -> int:
    if len(argv) < 4:
        sys.stderr.write("Usage: build_patch.py <game_dir> <translated_jsonl> <out_patch_dir>\n")
        return 2
    game_dir = Path(argv[1]).resolve()
    translated_jsonl = Path(argv[2]).resolve()
    out_patch_dir = Path(argv[3]).resolve()
    manifest = build_nscr_patch(game_dir, translated_jsonl, out_patch_dir)
    sys.stdout.write(json.dumps(manifest["summary"], ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

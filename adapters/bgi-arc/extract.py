#!/usr/bin/env python3
"""Paper Cup v2 GameAdapter extract phase for BGI / Ethornell (.arc + BurikoCompiledScriptVer1.00).

Usage:
  extract.py <game_dir> <out_corpus_jsonl>
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
from typing import Dict, List, Optional, Set

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

from arc_codec import collect_bgi_scripts, normalize_rel_name
from bgi_script import extract_bgi_slots


def _load_reverse_char_map() -> Optional[Dict[str, str]]:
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
    return {str(v): str(k) for k, v in cmap.items() if isinstance(k, str) and isinstance(v, str)}


def _load_patched_files_set() -> Set[str]:
    raw = os.environ.get("PAPERCUP_VERIFY_PATCHED_FILES", "").strip()
    if not raw:
        return set()
    try:
        arr = json.loads(raw)
    except ValueError:
        return set()
    if not isinstance(arr, list):
        return set()
    out: Set[str] = set()
    for item in arr:
        if isinstance(item, str) and item.strip():
            norm = normalize_rel_name(item).lower()
            out.add(norm)
            out.add(Path(norm).name.lower())
    return out


def extract_game_to_jsonl(game_dir: Path, out_corpus: Path) -> Dict[str, int]:
    mode = os.environ.get("PAPERCUP_EXTRACT_MODE", "source").strip().lower() or "source"
    target_enc = os.environ.get("PAPERCUP_TARGET_ENCODING", "").strip() or "gbk"
    patched_files = _load_patched_files_set() if mode == "verify_readback" else set()
    reverse_map = _load_reverse_char_map() if mode == "verify_readback" else None

    _engine_root, scripts, archives = collect_bgi_scripts(game_dir)
    if not scripts:
        raise RuntimeError(
            f"No BGI BurikoCompiledScriptVer1.00 scripts found in {game_dir} (scanned {len(archives)} .arc archive(s))"
        )

    rows: List[Dict[str, object]] = []
    seen_ids: Set[str] = set()
    seen_names: Set[str] = set()
    scenario_count = 0
    ui_count = 0

    for script in scripts:
        raw = script.read_bytes()
        is_patched_readback = mode == "verify_readback" and (
            script.rel_path.lower() in patched_files or Path(script.rel_path).name.lower() in patched_files
        )
        if is_patched_readback:
            tail_enc = "cp932" if reverse_map else target_enc
            rev = reverse_map
            if script.shadowed_arc_size is not None:
                # Patched loose script shadowing an .arc entry: untouched pool (< orig size) is CP932,
                # while tail-appended translations (>= orig size) use target_enc / char_remap.
                enc = "cp932"
                tail_start = script.shadowed_arc_size
            else:
                enc = tail_enc
                tail_start = None
        else:
            # Iron Rule: PAPERCUP_EXTRACT_MODE=source strictly decodes original scripts as CP932
            enc = "cp932"
            tail_enc = None
            tail_start = None
            rev = None

        try:
            slots = extract_bgi_slots(
                script.rel_path,
                raw,
                encoding=enc,
                reverse_char_map=rev,
                tail_encoding=tail_enc,
                tail_start_offset=tail_start,
            )
        except ValueError:
            continue

        for slot in slots:
            if slot.kind == "name":
                if slot.source in seen_names:
                    continue
                seen_names.add(slot.source)
            if slot.slot_id in seen_ids:
                continue
            seen_ids.add(slot.slot_id)
            rows.append(
                {
                    "id": slot.slot_id,
                    "file": slot.file_rel,
                    "line": slot.line,
                    "scene": slot.scene,
                    "speaker": slot.speaker,
                    "kind": slot.kind,
                    "track": slot.track,
                    "source": slot.source,
                }
            )
            if slot.track == "scenario":
                scenario_count += 1
            else:
                ui_count += 1

    if not rows:
        raise RuntimeError(
            f"Scanned {len(scripts)} BGI script(s) across {len(archives)} .arc archive(s), but extracted 0 dialogue/UI rows"
        )

    out_corpus.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_corpus.with_name(f".{out_corpus.name}.{os.getpid()}.tmp")
    try:
        with tmp_path.open("w", encoding="utf-8", newline="\n") as fh:
            for row in rows:
                fh.write(json.dumps(row, ensure_ascii=False) + "\n")
        os.replace(tmp_path, out_corpus)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass

    return {
        "archives": len(archives),
        "scripts": len(scripts),
        "total": len(rows),
        "scenario": scenario_count,
        "ui": ui_count,
    }


def main(argv: List[str]) -> int:
    if len(argv) < 3:
        sys.stderr.write("Usage: extract.py <game_dir> <out_corpus_jsonl>\n")
        return 2
    game_dir = Path(argv[1]).resolve()
    out_corpus = Path(argv[2]).resolve()
    stats = extract_game_to_jsonl(game_dir, out_corpus)
    sys.stdout.write(json.dumps(stats, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

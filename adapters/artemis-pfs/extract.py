#!/usr/bin/env python3
"""Paper Cup v2 GameAdapter extract phase for Artemis Engine (.pfs pf2/pf6/pf8 + .ast Lua scripts).

Usage:
  extract.py <game_dir> <out_corpus_jsonl>
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
from typing import Dict, List, Set

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

from ast_parser import extract_ast_slots
from pfs_codec import collect_virtual_ast_files


def decode_ast_bytes(raw: bytes, rel_path: str) -> str:
    """Decode Artemis .ast script strictly as UTF-8 (standard Artemis UTF-8 Lua scripts)."""
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        # Legacy pf2/pf6 games occasionally store CP932 .ast scripts.
        mode = os.environ.get("PAPERCUP_EXTRACT_MODE", "source").strip().lower()
        if mode == "source" or not mode:
            try:
                return raw.decode("cp932")
            except UnicodeDecodeError:
                raise ValueError(f"Unable to decode Artemis .ast script {rel_path} as UTF-8 or CP932") from exc
        raise ValueError(f"Unable to decode patched Artemis .ast script {rel_path} as UTF-8") from exc


def extract_game_to_jsonl(game_dir: Path, out_corpus: Path) -> Dict[str, int]:
    assets, archives = collect_virtual_ast_files(game_dir)
    if not assets:
        raise RuntimeError(
            f"No Artemis .ast or scenario/*.lua scripts found in {game_dir} (scanned {len(archives)} .pfs archive(s))"
        )

    rows: List[Dict[str, object]] = []
    seen_ids: Set[str] = set()
    seen_names: Set[str] = set()
    scenario_count = 0
    ui_count = 0

    for asset in assets:
        raw = asset.read_bytes()
        if not raw or b"\x00" in raw:
            continue
        try:
            text = decode_ast_bytes(raw, asset.rel_path)
        except ValueError:
            continue
        if "ast" not in text and "scenario" not in text:
            continue
        try:
            slots = extract_ast_slots(asset.rel_path, text)
        except ValueError:
            continue

        for slot in slots:
            # Deduplicate repeated character names globally while anchoring ID to first occurrence.
            if slot.kind == "name":
                if slot.source in seen_names:
                    continue
                seen_names.add(slot.source)

            if slot.slot_id in seen_ids:
                continue
            seen_ids.add(slot.slot_id)

            row: Dict[str, object] = {
                "id": slot.slot_id,
                "file": slot.file_rel,
                "line": slot.line,
                "scene": slot.scene,
                "speaker": slot.speaker,
                "kind": slot.kind,
                "track": slot.track,
                "source": slot.source,
            }
            rows.append(row)
            if slot.track == "scenario":
                scenario_count += 1
            else:
                ui_count += 1

    if not rows:
        raise RuntimeError(
            f"Scanned {len(assets)} script file(s) across {len(archives)} .pfs archive(s), but extracted 0 dialogue/UI rows"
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

    archive_font_map: Dict[str, str] = {}
    archive_bitmap_font_map: Dict[str, str] = {}
    for arc in archives:
        for entry in arc.entries:
            low = entry.name.lower()
            if low.endswith((".ttf", ".otf", ".ttc")):
                archive_font_map[low] = entry.name
            elif low.endswith(".rft"):
                archive_bitmap_font_map[low] = entry.name
    archive_fonts = [archive_font_map[k] for k in sorted(archive_font_map.keys())][:32]
    archive_bitmap_fonts = [archive_bitmap_font_map[k] for k in sorted(archive_bitmap_font_map.keys())][:32]

    script_dialect = "scenario_lua" if all(a.rel_path.lower().endswith(".lua") for a in assets) else "ast"
    result: Dict[str, object] = {
        "archives": len(archives),
        "ast_files": len(assets),
        "script_dialect": script_dialect,
        "total": len(rows),
        "scenario": scenario_count,
        "ui": ui_count,
    }
    if archive_fonts:
        result["archive_fonts"] = archive_fonts
    if archive_bitmap_fonts:
        result["archive_bitmap_fonts"] = archive_bitmap_fonts
    return result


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

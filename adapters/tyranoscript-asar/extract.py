#!/usr/bin/env python3
"""Paper Cup v2 GameAdapter extract phase for TyranoScript (Electron app.asar & loose .ks).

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

from asar_codec import collect_tyrano_assets, resolve_tyrano_source
from ks_parser import build_chara_registry, extract_config_tjs_slots, extract_ks_slots


def decode_utf8_text(raw: bytes, rel_path: str) -> str:
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        mode = os.environ.get("PAPERCUP_EXTRACT_MODE", "source").strip().lower()
        if mode == "source" or not mode:
            try:
                return raw.decode("cp932")
            except UnicodeDecodeError:
                raise ValueError(f"Unable to decode TyranoScript file {rel_path} as UTF-8 or CP932") from exc
        raise ValueError(f"Unable to decode patched TyranoScript file {rel_path} as UTF-8") from exc


def extract_game_to_jsonl(game_dir: Path, out_corpus: Path) -> Dict[str, int]:
    source = resolve_tyrano_source(game_dir)
    assets = collect_tyrano_assets(source)
    if not assets:
        raise RuntimeError(f"No TyranoScript .ks or config.tjs files found in {game_dir} (mode={source.mode})")

    rows: List[Dict[str, object]] = []
    seen_ids: Set[str] = set()
    seen_names: Set[str] = set()
    scenario_count = 0
    ui_count = 0

    decoded_assets = []
    ks_texts = []
    for asset in assets:
        raw = asset.read_bytes()
        if not raw or b"\x00" in raw:
            continue
        try:
            text = decode_utf8_text(raw, asset.rel_path)
        except ValueError:
            continue
        decoded_assets.append((asset, text))
        if asset.kind == "ks":
            ks_texts.append((asset.rel_path, text))

    chara_registry = build_chara_registry(ks_texts)

    for asset, text in decoded_assets:
        slots = (
            extract_ks_slots(asset.rel_path, text, chara_registry=chara_registry)
            if asset.kind == "ks"
            else extract_config_tjs_slots(asset.rel_path, text)
        )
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
        raise RuntimeError(f"Scanned {len(assets)} TyranoScript file(s), but extracted 0 dialogue/UI rows")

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
        "mode": source.mode,
        "assets": len(assets),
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

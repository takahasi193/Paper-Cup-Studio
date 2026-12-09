#!/usr/bin/env python3
"""Paper Cup v2 GameAdapter extract phase for NeXAS PACF (.pac + .binu8/.bin + .lngt).

Usage:
  extract.py <game_dir> <out_corpus.jsonl>

Features:
- Streams TOC headers from .pac archives without unpacking multi-GB media archives.
- Automatically builds a TOC jump-target guard across every archive entry and loose file
  so scene transition targets (ASCII or Japanese) are never extracted.
- Extracts .binu8/.bin 0x1C string pools (`kind="say"`, `track="scenario"`) and
  .lngt language tables (`kind="system"`, `track="ui"`).
- Supports Oracle-1 `PAPERCUP_EXTRACT_MODE=verify_readback` with
  `PAPERCUP_VERIFY_PATCHED_FILES` and `PAPERCUP_TARGET_ENCODING`.
- Never mutates `<game_dir>` or writes sidecar files.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
from typing import Dict, List, Optional, Set, Tuple

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

import nexas_codec as NC  # noqa: E402


def _load_verify_patched_set() -> Set[str]:
    if os.environ.get("PAPERCUP_EXTRACT_MODE") not in ("verify_readback", "readback"):
        return set()
    raw = (os.environ.get("PAPERCUP_VERIFY_PATCHED_FILES") or "").strip()
    if not raw:
        return set()
    try:
        arr = json.loads(raw)
        if isinstance(arr, list):
            return {
                str(x).replace("\\", "/").lstrip("/").lower()
                for x in arr
                if isinstance(x, str) and x.strip()
            }
    except Exception:
        pass
    return set()


def _load_char_remap_inverse() -> Optional[Dict[str, str]]:
    if os.environ.get("PAPERCUP_EXTRACT_MODE") not in ("verify_readback", "readback"):
        return None
    remap_path = (os.environ.get("PAPERCUP_CHAR_REMAP_PATH") or "").strip()
    if not remap_path or not os.path.isfile(remap_path):
        return None
    try:
        data = json.loads(Path(remap_path).read_text(encoding="utf-8-sig"))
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


def _apply_remap(text: str, remap: Optional[Dict[str, str]]) -> str:
    if not remap:
        return text
    return "".join(remap.get(ch, ch) for ch in text)


def _resolve_readback_encoding(rel_owner: str, is_binu8: bool, patched_set: Set[str]) -> Optional[str]:
    if is_binu8:
        return "utf-8"
    if not patched_set or rel_owner.lower() not in patched_set:
        return None
    env_enc = (os.environ.get("PAPERCUP_TARGET_ENCODING") or "").strip().lower()
    if not env_enc or env_enc == "auto":
        return None
    return NC.resolve_target_encoding("cp932", is_binu8=False)


def extract_nexas_corpus(game_dir: Path, out_corpus: Path) -> Dict[str, object]:
    game_dir = Path(game_dir).resolve()
    patched_set = _load_verify_patched_set()
    remap_inv = _load_char_remap_inverse()

    pac_paths = NC.discover_pac_archives(game_dir)
    loose_files = NC.discover_loose_script_files(game_dir)

    archives: List[Tuple[str, NC.PacArchive]] = []
    all_toc_names: List[str] = []
    archive_font_map: Dict[str, str] = {}

    for arc_rel, arc_abs in pac_paths:
        try:
            arc = NC.PacArchive(arc_abs)
        except Exception as exc:
            sys.stderr.write(f"[nexas-pacf:extract] skip {arc_rel}: {exc}\n")
            continue
        archives.append((arc_rel, arc))
        arc_prefix = NC.strip_pac_extension(arc_rel)
        for ent in arc.entries:
            all_toc_names.append(ent.name)
            if ent.name.lower().endswith((".ttf", ".otf", ".ttc")):
                font_rel = f"{arc_prefix}/{ent.name}"
                archive_font_map[font_rel.lower()] = font_rel

    for loose_rel, _loose_abs in loose_files:
        all_toc_names.append(loose_rel)

    toc_targets = NC.collect_toc_jump_targets_from_names(all_toc_names)

    # Map loose script files by lowercase rel_path so loose files override archive entries if identical
    loose_by_lower: Dict[str, Tuple[str, Path]] = {rel.lower(): (rel, p) for rel, p in loose_files}
    consumed_loose: Set[str] = set()

    # Collect (file_rel, owner_install_rel, raw_bytes)
    sources: List[Tuple[str, str, bytes]] = []

    for arc_rel, arc in archives:
        arc_prefix = NC.strip_pac_extension(arc_rel)
        script_entries = [
            ent
            for ent in arc.entries
            if ent.name.lower().endswith(NC.BIN_SCRIPT_EXTS) or ent.name.lower().endswith(NC.LNGT_EXTS)
        ]
        if not script_entries:
            continue
        for ent in sorted(script_entries, key=lambda e: e.name.lower()):
            file_rel = f"{arc_prefix}/{ent.name}"
            if file_rel.lower() in loose_by_lower:
                l_rel, l_path = loose_by_lower[file_rel.lower()]
                consumed_loose.add(file_rel.lower())
                sources.append((file_rel, l_rel, l_path.read_bytes()))
            else:
                try:
                    raw = arc.read_entry(ent)
                except Exception as exc:
                    sys.stderr.write(f"[nexas-pacf:extract] read fail {file_rel}: {exc}\n")
                    continue
                sources.append((file_rel, arc_rel, raw))

    for loose_rel, loose_abs in loose_files:
        if loose_rel.lower() in consumed_loose:
            continue
        sources.append((loose_rel, loose_rel, loose_abs.read_bytes()))

    rows: List[Dict[str, object]] = []
    files_with_rows = 0
    scenario_count = 0
    ui_count = 0

    for file_rel, owner_rel, raw in sources:
        low = file_rel.lower()
        scene = os.path.splitext(os.path.basename(file_rel))[0]
        file_rows = 0

        if low.endswith(NC.BIN_SCRIPT_EXTS):
            is_binu8 = low.endswith(".binu8")
            is_patched = bool(patched_set and owner_rel.lower() in patched_set)
            enc_override = _resolve_readback_encoding(owner_rel, is_binu8, patched_set)
            parsed = NC.parse_nexas_bin_script(raw, is_utf8=is_binu8, encoding_override=enc_override)
            if parsed is None:
                continue
            entries = parsed["entries"]
            for idx, (_start, _end, text) in enumerate(entries):  # type: ignore[arg-type]
                if is_patched and not is_binu8 and remap_inv:
                    text = _apply_remap(text, remap_inv)
                if not NC.is_translatable_bin_string(text, toc_targets):
                    continue
                escaped = NC.escape_source_line(text)
                if not escaped.strip():
                    continue
                rows.append(
                    {
                        "id": f"{file_rel}#S{idx}",
                        "file": file_rel,
                        "line": idx + 1,
                        "scene": scene,
                        "speaker": "",
                        "kind": "say",
                        "track": "scenario",
                        "source": escaped,
                    }
                )
                file_rows += 1
                scenario_count += 1
        elif low.endswith(NC.LNGT_EXTS):
            is_patched = bool(patched_set and owner_rel.lower() in patched_set)
            enc_override = _resolve_readback_encoding(owner_rel, is_binu8=False, patched_set=patched_set)
            text, _enc, _nl = NC.decode_lngt_file(raw, encoding_override=enc_override)
            for line_idx, raw_line in enumerate(text.splitlines(), start=1):
                if is_patched and remap_inv:
                    raw_line = _apply_remap(raw_line, remap_inv)
                if not NC.is_translatable_lngt_line(raw_line, toc_targets):
                    continue
                rows.append(
                    {
                        "id": f"{file_rel}#L{line_idx}",
                        "file": file_rel,
                        "line": line_idx,
                        "scene": scene,
                        "speaker": "",
                        "kind": "system",
                        "track": "ui",
                        "source": NC.escape_source_line(raw_line),
                    }
                )
                file_rows += 1
                ui_count += 1

        if file_rows > 0:
            files_with_rows += 1

    if not rows:
        raise RuntimeError(
            f"No translatable NeXAS .binu8/.bin/.lngt rows found in {game_dir} "
            f"(scanned {len(archives)} .pac archive(s), {len(loose_files)} loose file(s))"
        )

    out_corpus.parent.mkdir(parents=True, exist_ok=True)
    tmp_out = out_corpus.parent / f".{out_corpus.name}.{os.getpid()}.tmp"
    try:
        with tmp_out.open("w", encoding="utf-8", newline="\n") as fh:
            for row in rows:
                fh.write(json.dumps(row, ensure_ascii=False) + "\n")
        os.replace(tmp_out, out_corpus)
    finally:
        if tmp_out.exists():
            try:
                tmp_out.unlink()
            except OSError:
                pass

    archive_fonts = [archive_font_map[k] for k in sorted(archive_font_map.keys())][:32]
    result: Dict[str, object] = {
        "ok": True,
        "engine": "nexas-pacf",
        "archives": len(archives),
        "files": files_with_rows,
        "rows": len(rows),
        "scenario": scenario_count,
        "ui": ui_count,
    }
    if archive_fonts:
        result["archive_fonts"] = archive_fonts
    return result


def main(argv: List[str]) -> int:
    if len(argv) < 3:
        sys.stderr.write("Usage: extract.py <game_dir> <out_corpus.jsonl>\n")
        return 2
    game_dir = Path(argv[1]).resolve()
    out_corpus = Path(argv[2]).resolve()
    summary = extract_nexas_corpus(game_dir, out_corpus)
    sys.stdout.write(json.dumps(summary, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

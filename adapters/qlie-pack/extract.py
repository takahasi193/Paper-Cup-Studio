#!/usr/bin/env python3
"""Paper Cup v2 GameAdapter extract phase for QLIE / IMOSURUME (.pack FilePackVer3.1).

Usage:
  extract.py <game_dir> <out_corpus.jsonl>

Mirrors QLIE runtime archive precedence:
- Higher-numbered packs shadow earlier packs (e.g. data8.pack > data0..data7.pack).
- `System/etc/Game.txt` is additionally read from loose disk if present (CreateFileW before pack).
- Supports Oracle-1 `PAPERCUP_EXTRACT_MODE=verify_readback` with `PAPERCUP_VERIFY_PATCHED_FILES`.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
from typing import Callable, Dict, List, Tuple

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

import qlie_pack as QP  # noqa: E402
import qlie_text as QT  # noqa: E402


def _readback_overlays(engine_root: Path, game_dir: Path) -> List[Tuple[str, Path]]:
    if os.environ.get("PAPERCUP_EXTRACT_MODE") not in ("verify_readback", "readback"):
        return []
    raw = os.environ.get("PAPERCUP_VERIFY_PATCHED_FILES") or ""
    try:
        rels = json.loads(raw)
    except Exception:
        return []
    if not isinstance(rels, list):
        return []

    bases: List[Path] = [engine_root]
    if game_dir != engine_root:
        bases.append(game_dir)
    parent = engine_root.parent
    if parent not in bases:
        bases.append(parent)

    found: List[Tuple[str, Path]] = []
    seen_paths = set()
    for rel_item in rels:
        try:
            rel = QP.normalize_rel_path(str(rel_item or ""))
        except ValueError:
            continue
        if not rel:
            continue
        for base in bases:
            cand = base / rel
            if cand.is_file() and not cand.is_symlink():
                key = str(cand.resolve()).lower()
                if key not in seen_paths:
                    seen_paths.add(key)
                    found.append((rel, cand))
                break
    return found


def collect_virtual_entries(
    game_dir: Path,
) -> Tuple[Path, Path, Dict[str, Callable[[], bytes]], Dict[str, str]]:
    engine_root, pack_dir = QP.resolve_qlie_game_root(game_dir)
    packs: List[Path] = []
    seen_packs = set()
    overrides: Dict[str, Path] = {}

    for rel, path in _readback_overlays(engine_root, game_dir):
        if rel.lower().endswith(".pack") and QP.looks_like_qlie_pack(path):
            resolved_key = str(path.resolve()).lower()
            if resolved_key not in seen_packs:
                seen_packs.add(resolved_key)
                packs.append(path)
        else:
            overrides[rel] = path

    disk_packs = [
        p
        for p in pack_dir.iterdir()
        if p.name.lower().endswith(".pack") and QP.looks_like_qlie_pack(p)
    ]
    for p in sorted(disk_packs, key=lambda x: QP.pack_order_key(x.name), reverse=True):
        resolved_key = str(p.resolve()).lower()
        if resolved_key not in seen_packs:
            seen_packs.add(resolved_key)
            packs.append(p)

    files: Dict[str, Callable[[], bytes]] = {}
    origin: Dict[str, str] = {}
    lower_to_canonical: Dict[str, str] = {}

    for p in packs:
        try:
            _meta, entries = QP.load_entries(p)
        except Exception as exc:  # pragma: no cover
            sys.stderr.write(f"[qlie:extract] skip {p.name}: {exc}\n")
            continue
        for name, getter in entries.items():
            low = name.lower()
            if low in lower_to_canonical:
                continue
            lower_to_canonical[low] = name
            files[name] = getter
            origin[name] = p.name

    for rel, path in overrides.items():
        key = lower_to_canonical.get(rel.lower())
        if key is None:
            continue
        data = path.read_bytes()
        files[key] = (lambda d: (lambda: d))(data)
        origin[key] = "overlay"

    # Runtime reads loose System/etc/Game.txt via CreateFileW before consulting packs
    game_cfg_key = lower_to_canonical.get("system/etc/game.txt")
    if game_cfg_key is not None:
        for rel_candidate in (game_cfg_key, "System/etc/Game.txt", "system/etc/game.txt"):
            loose = engine_root / rel_candidate
            if loose.is_file() and not loose.is_symlink():
                data = loose.read_bytes()
                files[game_cfg_key] = (lambda d: (lambda: d))(data)
                origin[game_cfg_key] = "loose"
                break

    return engine_root, pack_dir, files, origin


def extract_qlie_corpus(game_dir: Path, out_corpus: Path) -> Dict[str, object]:
    engine_root, _pack_dir, files, _origin = collect_virtual_entries(game_dir)

    rows: List[Dict[str, object]] = []
    seen_names = set()
    files_with_rows = 0

    for name in sorted(files, key=lambda s: s.lower()):
        mode = QT.file_mode(name)
        if not mode:
            continue
        try:
            data = files[name]()
        except Exception as exc:  # pragma: no cover
            sys.stderr.write(f"[qlie:extract] read fail {name}: {exc}\n")
            continue
        decoded = QT.decode_text(data)
        if decoded is None:
            continue
        text, _enc, _bom = decoded
        n_rows = 0
        for line_no, _raw, toks, speaker in QT.walk_file_lines(text, mode):
            for ord_, tok in enumerate(toks):
                src = str(tok["text"])
                if not src or not src.strip():
                    continue
                kind = str(tok["kind"])
                if kind == "name":
                    if src in seen_names:
                        continue
                    seen_names.add(src)
                row: Dict[str, object] = {
                    "id": f"{name}#{line_no}#{ord_}",
                    "file": name,
                    "line": line_no,
                    "kind": kind,
                    "source": src,
                }
                if kind == "say":
                    row["speaker"] = speaker
                    row["track"] = "scenario"
                elif kind in ("name", "choice"):
                    row["track"] = "scenario"
                    if speaker:
                        row["speaker"] = speaker
                else:
                    row["track"] = "ui"
                row["scene"] = Path(name).stem
                rows.append(row)
                n_rows += 1
        if n_rows:
            files_with_rows += 1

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

    kinds: Dict[str, int] = {}
    tracks: Dict[str, int] = {}
    for r in rows:
        k = str(r["kind"])
        t = str(r["track"])
        kinds[k] = kinds.get(k, 0) + 1
        tracks[t] = tracks.get(t, 0) + 1

    archive_font_map: Dict[str, str] = {}
    for name in files:
        low = name.lower()
        if low.endswith((".ttf", ".otf", ".ttc")):
            archive_font_map[low] = name
    archive_fonts = [archive_font_map[k] for k in sorted(archive_font_map.keys())][:32]

    result: Dict[str, object] = {
        "engine_root": str(engine_root),
        "files": files_with_rows,
        "rows": len(rows),
        "kinds": kinds,
        "tracks": tracks,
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
    summary = extract_qlie_corpus(game_dir, out_corpus)
    sys.stdout.write(json.dumps(summary, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

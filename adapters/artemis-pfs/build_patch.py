#!/usr/bin/env python3
"""Paper Cup v2 GameAdapter build_patch phase for Artemis Engine (.pfs incremental overlay + loose overrides).

Usage:
  build_patch.py <game_dir> <translated_jsonl> <out_patch_dir>

Builds an isolated minimal-delta patch containing ONLY modified .ast scripts:
  - Scripts sourced from .pfs archives -> packed into the next incremental overlay
    archive (e.g. root.pfs.000 / root.pfs.001, matching base pf6/pf8 version).
  - Scripts sourced from loose disk files -> emitted as loose replacement files so
    they are not shadowed by Artemis loose-file load precedence.
  - Patched fonts declared in <workspace>/.papercup/data/vn/fonts/manifest.json
    are merged cleanly into <out_patch_dir>/files/<install_rel>.
"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
from typing import Dict, List, Optional, Tuple

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

from ast_parser import apply_ast_translations
from pfs_codec import (
    VirtualAsset,
    collect_virtual_ast_files,
    compute_next_overlay_target,
    normalize_pfs_name,
    write_pfs_archive,
)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def load_translated_jsonl(
    jsonl_path: Path,
) -> Tuple[Dict[str, Dict[str, str]], Dict[str, str]]:
    """Return (by_file: file_rel -> {id: target_text}, name_map: orig_name -> target_name)."""
    by_file: Dict[str, Dict[str, str]] = {}
    name_map: Dict[str, str] = {}

    with jsonl_path.open("r", encoding="utf-8-sig") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            line = raw_line.strip()
            if not line:
                continue
            row = json.loads(line)
            if not isinstance(row, dict):
                raise ValueError(f"Line {line_no} in translated JSONL is not an object")
            row_id = str(row.get("id", "")).strip()
            file_rel = normalize_pfs_name(str(row.get("file", "")).strip())
            source = row.get("source")
            raw_target = row.get("target")
            raw_translation = row.get("translation")
            if isinstance(raw_target, str) and raw_target != "":
                target = raw_target
            elif isinstance(raw_translation, str) and raw_translation != "":
                target = raw_translation
            else:
                target = source
            if not row_id or not file_rel or not isinstance(target, str):
                continue

            if isinstance(source, str) and target != source:
                by_file.setdefault(file_rel.lower(), {})[row_id] = target
                if str(row.get("kind", "")).strip().lower() == "name":
                    name_map[source] = target

    return by_file, name_map


def decode_with_bom_info(raw: bytes) -> Tuple[str, bool, str]:
    has_bom = raw.startswith(b"\xef\xbb\xbf")
    try:
        return raw.decode("utf-8-sig"), has_bom, "utf-8"
    except UnicodeDecodeError:
        return raw.decode("cp932"), False, "cp932"


def encode_preserving_bom(text: str, has_bom: bool) -> bytes:
    # Artemis .ast scripts are UTF-8 Lua tables; always emit clean UTF-8 for CJK localization.
    prefix = b"\xef\xbb\xbf" if has_bom else b""
    return prefix + text.encode("utf-8")


def merge_patched_fonts(
    workspace_dir: Optional[Path],
    game_dir: Path,
    out_patch_dir: Path,
    artifacts: List[Dict[str, object]],
) -> None:
    if workspace_dir is None:
        return
    fonts_dir = workspace_dir / ".papercup" / "data" / "vn" / "fonts"
    manifest_path = fonts_dir / "manifest.json"
    if not manifest_path.is_file() or manifest_path.is_symlink():
        return
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return
    entries = data.get("entries")
    if not isinstance(entries, list):
        return

    seen_installs = {str(a.get("install_rel", "")).lower() for a in artifacts}
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        install_rel_raw = str(entry.get("install_rel", "")).strip()
        patched_rel_raw = str(entry.get("patched_rel", "")).strip()
        if not install_rel_raw or not patched_rel_raw:
            continue
        try:
            install_rel = normalize_pfs_name(install_rel_raw)
            patched_rel = normalize_pfs_name(patched_rel_raw)
        except ValueError:
            continue
        if not install_rel or install_rel.lower() in seen_installs:
            continue
        src_font = (fonts_dir / patched_rel).resolve()
        fonts_real = fonts_dir.resolve()
        if not src_font.is_file() or src_font.is_symlink():
            continue
        try:
            src_font.relative_to(fonts_real)
        except ValueError:
            continue

        patch_rel = f"files/{install_rel}"
        dst_font = out_patch_dir / patch_rel
        dst_font.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src_font, dst_font)
        action = "replace" if (game_dir / install_rel).exists() else "add"
        artifacts.append(
            {
                "kind": "font",
                "patch_rel": patch_rel,
                "install_rel": install_rel,
                "action": action,
                "sha256": sha256_file(dst_font),
                "bytes": dst_font.stat().st_size,
            }
        )
        seen_installs.add(install_rel.lower())


def build_artemis_patch(game_dir: Path, translated_jsonl: Path, out_patch_dir: Path) -> Dict[str, object]:
    by_file, name_map = load_translated_jsonl(translated_jsonl)
    assets, archives = collect_virtual_ast_files(game_dir)
    if not assets:
        raise RuntimeError(f"No Artemis .ast scripts found in {game_dir}")

    pfs_updates: List[Tuple[str, bytes]] = []
    loose_updates: List[Tuple[str, bytes]] = []
    total_changed_slots = 0

    for asset in assets:
        file_translations = by_file.get(asset.rel_path.lower(), {})
        if not file_translations and not name_map:
            continue
        raw = asset.read_bytes()
        if not raw or b"\x00" in raw:
            continue
        try:
            text, has_bom, _ = decode_with_bom_info(raw)
        except UnicodeDecodeError:
            continue
        if "ast" not in text:
            continue
        updated_text, changed_slots = apply_ast_translations(
            asset.rel_path,
            text,
            file_translations,
            name_translations_by_source=name_map,
        )
        if changed_slots <= 0:
            continue
        total_changed_slots += changed_slots
        out_bytes = encode_preserving_bom(updated_text, has_bom)
        if asset.source_kind == "loose":
            loose_updates.append((asset.rel_path, out_bytes))
        else:
            pfs_updates.append((asset.rel_path, out_bytes))

    if not pfs_updates and not loose_updates:
        raise RuntimeError("No modified .ast slots detected from translated JSONL; refusing to emit empty patch")

    out_patch_dir.mkdir(parents=True, exist_ok=True)
    artifacts: List[Dict[str, object]] = []

    # 1) Incremental PFS overlay archive (root.pfs.000 / root.pfs.001 / ...)
    if pfs_updates:
        overlay_rel, target_ver = compute_next_overlay_target(game_dir, archives)
        if overlay_rel:
            patch_rel = f"files/{overlay_rel}"
            overlay_out = out_patch_dir / patch_rel
            write_pfs_archive(overlay_out, pfs_updates, version=target_ver)
            artifacts.append(
                {
                    "kind": "archive_overlay",
                    "patch_rel": patch_rel,
                    "install_rel": overlay_rel,
                    "action": "replace" if (game_dir / overlay_rel).exists() else "add",
                    "sha256": sha256_file(overlay_out),
                    "bytes": overlay_out.stat().st_size,
                    "pfs_version": f"pf{target_ver}",
                    "patched_scripts": len(pfs_updates),
                }
            )
        else:
            # No base archive present; emit loose files directly.
            loose_updates.extend(pfs_updates)

    # 2) Loose .ast overrides (never shadowed by PFS archives)
    for rel_path, payload in sorted(loose_updates, key=lambda x: x[0].lower()):
        patch_rel = f"files/{rel_path}"
        dst_path = out_patch_dir / patch_rel
        dst_path.parent.mkdir(parents=True, exist_ok=True)
        dst_path.write_bytes(payload)
        artifacts.append(
            {
                "kind": "replace_file",
                "patch_rel": patch_rel,
                "install_rel": rel_path,
                "action": "replace" if (game_dir / rel_path).exists() else "add",
                "sha256": sha256_file(dst_path),
                "bytes": dst_path.stat().st_size,
            }
        )

    # 3) Merge patched fonts if present in workspace
    ws_env = os.environ.get("PAPERCUP_WORKSPACE", "").strip()
    workspace_dir = Path(ws_env).resolve() if ws_env else None
    merge_patched_fonts(workspace_dir, game_dir, out_patch_dir, artifacts)

    created_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    manifest: Dict[str, object] = {
        "schema": 1,
        "format": "papercup-delta-patch",
        "engine": "artemis",
        "adapter": "artemis-pfs",
        "created_at": created_at,
        "summary": {
            "changed_slots": total_changed_slots,
            "pfs_scripts": len(pfs_updates),
            "loose_scripts": len(loose_updates),
            "artifact_count": len(artifacts),
        },
        "artifacts": artifacts,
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
    manifest = build_artemis_patch(game_dir, translated_jsonl, out_patch_dir)
    sys.stdout.write(json.dumps(manifest["summary"], ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

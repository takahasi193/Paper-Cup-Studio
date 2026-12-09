#!/usr/bin/env python3
"""Paper Cup v2 GameAdapter build_patch phase for NeXAS PACF (.pac + .binu8/.bin + .lngt).

Usage:
  build_patch.py <game_dir> <translated.jsonl> <out_patch_dir>

Builds an isolated minimal-delta patch package without mutating `<game_dir>`:
- Only `.pac` archives that actually contain modified `.binu8`/`.bin`/`.lngt` entries
  are rebuilt into `<out_patch_dir>/files/<archive_rel>`.
- Inside each rebuilt `.pac` archive, untouched entries are raw-copied verbatim without
  decompression/recompression; only modified entries are patched and recompressed using
  the archive's original `pack_type` and `magic`.
- Loose script/language table files (when present) are emitted as isolated file replacements.
- Preserves `.lngt` BOM, line endings, blank lines, and required trailing blank line.
- Optional workspace patched fonts (`.papercup/data/vn/fonts/manifest.json`) are merged cleanly.
- Writes ZERO sidecar files into `<game_dir>`.
"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
from typing import Dict, List, Optional, Set, Tuple

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

import nexas_codec as NC  # noqa: E402


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _resolve_safe_file_inside(candidate: Path, root_dir: Path) -> Optional[Path]:
    try:
        if candidate.is_symlink() or not candidate.is_file():
            return None
        real_root = root_dir.resolve()
        real_cand = candidate.resolve()
        real_cand.relative_to(real_root)
        return real_cand
    except (OSError, ValueError):
        return None


def _parse_slot_index(row: Dict[str, object], is_bin: bool) -> int:
    row_id = str(row.get("id") or "")
    if is_bin and "#S" in row_id:
        tail = row_id.rsplit("#S", 1)[1]
        if tail.isdigit():
            return int(tail)
    if not is_bin and "#L" in row_id:
        tail = row_id.rsplit("#L", 1)[1]
        if tail.isdigit():
            return int(tail)
    line_val = row.get("line")
    if isinstance(line_val, int) and line_val >= 1:
        return (line_val - 1) if is_bin else line_val
    raise ValueError(f"Row missing valid positive integer line/slot: {row_id!r}")


def _load_translations(translated_jsonl: Path) -> Tuple[Dict[str, Dict[int, Tuple[str, str]]], int]:
    per_file: Dict[str, Dict[int, Tuple[str, str]]] = {}
    total_rows = 0
    with translated_jsonl.open("r", encoding="utf-8-sig") as fh:
        for line_idx, raw_line in enumerate(fh, start=1):
            stripped = raw_line.strip()
            if not stripped:
                continue
            obj = json.loads(stripped)
            if not isinstance(obj, dict):
                raise ValueError(f"JSONL line {line_idx} must be a JSON object")
            rel = str(obj.get("file") or "").strip().replace("\\", "/").lstrip("/")
            if not rel:
                continue
            low = rel.lower()
            if not (low.endswith(NC.BIN_SCRIPT_EXTS) or low.endswith(NC.LNGT_EXTS)):
                continue
            source = str(obj.get("source") or "")
            raw_target = obj.get("target")
            raw_trans = obj.get("translation")
            if isinstance(raw_target, str) and raw_target != "":
                target = raw_target
            elif isinstance(raw_trans, str) and raw_trans != "":
                target = raw_trans
            else:
                continue
            if target == source:
                continue
            slot = _parse_slot_index(obj, is_bin=low.endswith(NC.BIN_SCRIPT_EXTS))
            per_file.setdefault(rel, {})[slot] = (source, target)
            total_rows += 1
    return per_file, total_rows


def _load_char_remap() -> Optional[Dict[str, str]]:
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
            return {str(k): str(v) for k, v in mapping.items() if isinstance(k, str) and isinstance(v, str)}
    except Exception:
        return None
    return None


def _remap_updates(
    updates: Dict[int, Tuple[str, str]],
    char_remap: Optional[Dict[str, str]],
) -> Dict[int, Tuple[str, str]]:
    if not char_remap:
        return updates
    return {
        slot: (src, "".join(char_remap.get(ch, ch) for ch in tgt))
        for slot, (src, tgt) in updates.items()
    }


def _match_pac_entry(
    local_rel: str,
    archives_by_rel: Dict[str, NC.PacArchive],
    prefix_to_arc_rel: Dict[str, str],
    entry_index: Dict[str, List[Tuple[str, str]]],
    sorted_prefixes: List[str],
) -> Optional[Tuple[str, str]]:
    local_low = local_rel.lower()
    for prefix in sorted_prefixes:
        pref_slash = prefix + "/"
        if local_low.startswith(pref_slash):
            arc_rel = prefix_to_arc_rel[prefix]
            entry_part = local_rel[len(pref_slash) :]
            arc = archives_by_rel[arc_rel]
            ent = arc.by_lower.get(entry_part.lower())
            if ent is not None:
                return arc_rel, ent.name
    cands = entry_index.get(local_low, [])
    if len(cands) == 1:
        return cands[0]
    return None


def _collect_staged_ui_assets(
    workspace_dir: Optional[Path],
    game_dir: Path,
    archives_by_rel: Dict[str, NC.PacArchive],
    prefix_to_arc_rel: Dict[str, str],
    entry_index: Dict[str, List[Tuple[str, str]]],
    sorted_prefixes: List[str],
    game_root_rel: str,
) -> Tuple[Dict[str, Dict[str, Tuple[str, bytes]]], List[str], int]:
    """Pack archive-resident staged UI assets into matching `.pac` archives.

    Returns `(pac_ui_overrides[arc_rel][entry_lower] = (entry_name, bytes), consumed_rels, total_valid_entries)`.
    Loose-on-disk or non-archive UI assets remain unconsumed so Paper Cup merges them as loose files.
    """
    env_manifest = os.environ.get("PAPERCUP_UI_LOCALIZE_MANIFEST", "").strip()
    manifest_path: Optional[Path] = None
    manifest_base_root: Optional[Path] = None

    if env_manifest:
        cand = Path(env_manifest)
        if cand.is_file() and not cand.is_symlink():
            manifest_path = cand.resolve()
            if workspace_dir is not None:
                try:
                    manifest_path.relative_to(workspace_dir.resolve())
                    manifest_base_root = workspace_dir.resolve()
                except ValueError:
                    manifest_base_root = manifest_path.parent
            else:
                manifest_base_root = manifest_path.parent
    elif workspace_dir is not None:
        default_manifest = workspace_dir / ".papercup" / "data" / "vn" / "ui-localize" / "manifest.json"
        if default_manifest.is_file() and not default_manifest.is_symlink():
            manifest_path = default_manifest.resolve()
            manifest_base_root = workspace_dir.resolve()

    if manifest_path is None or manifest_base_root is None:
        return {}, [], 0

    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return {}, [], 0
    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list) or not entries:
        return {}, [], 0

    manifest_dir = manifest_path.parent
    pac_ui_overrides: Dict[str, Dict[str, Tuple[str, bytes]]] = {}
    consumed_rels: Set[str] = set()
    total_valid = 0
    matched_valid = 0

    for entry in entries:
        if not isinstance(entry, dict):
            continue
        raw_install_str = str(entry.get("install_rel", "")).strip()
        raw_rel_str = str(entry.get("rel", "")).strip()
        raw_staged_str = str(entry.get("staged_rel", "")).strip()
        if not raw_install_str or not raw_staged_str:
            continue
        try:
            raw_install = NC.normalize_rel_path(raw_install_str)
            raw_rel = NC.normalize_rel_path(raw_rel_str) if raw_rel_str else ""
            raw_staged = NC.normalize_rel_path(raw_staged_str)
        except ValueError:
            continue

        src_file: Optional[Path] = None
        candidates: List[Tuple[Path, Path]] = []
        if workspace_dir is not None:
            candidates.append((workspace_dir / raw_staged, workspace_dir))
        candidates.append((manifest_base_root / raw_staged, manifest_base_root))
        candidates.append((manifest_dir / raw_staged, manifest_dir))
        for cand_path, cand_root in candidates:
            src_file = _resolve_safe_file_inside(cand_path, cand_root)
            if src_file is not None:
                break
        if src_file is None:
            continue

        total_valid += 1
        local_install = _strip_rel_prefix(raw_install, game_root_rel)
        local_rel = _strip_rel_prefix(raw_rel, game_root_rel) if raw_rel else ""

        # Respect loose-over-PAC precedence: never shadow an existing loose file on disk
        loose_disk_target = game_dir / local_install
        if not loose_disk_target.is_symlink() and loose_disk_target.is_file():
            continue

        matched = _match_pac_entry(
            local_install, archives_by_rel, prefix_to_arc_rel, entry_index, sorted_prefixes
        )
        if matched is None and local_rel:
            matched = _match_pac_entry(
                local_rel, archives_by_rel, prefix_to_arc_rel, entry_index, sorted_prefixes
            )
        if matched is None:
            continue

        arc_rel, entry_name = matched
        pac_ui_overrides.setdefault(arc_rel, {})[entry_name.lower()] = (entry_name, src_file.read_bytes())
        consumed_rels.add(raw_install)
        if raw_rel:
            consumed_rels.add(raw_rel)
        matched_valid += 1

    # Return total_valid as negative marker when partial, or exact count via caller check
    return pac_ui_overrides, sorted(consumed_rels), (total_valid if matched_valid == total_valid and total_valid > 0 else -total_valid)


def _collect_patched_fonts(
    workspace_dir: Optional[Path],
    game_dir: Path,
    archives_by_rel: Dict[str, NC.PacArchive],
    prefix_to_arc_rel: Dict[str, str],
    entry_index: Dict[str, List[Tuple[str, str]]],
    sorted_prefixes: List[str],
    game_root_rel: str,
) -> Tuple[Dict[str, Dict[str, Tuple[str, bytes]]], List[Tuple[str, Path, bool]], List[str]]:
    """Collect workspace patched fonts and route archive-resident fonts into owning `.pac` archives.

    Returns `(pac_font_overrides[arc_rel][entry_lower] = (entry_name, bytes), loose_font_specs, merged_rels)`.
    """
    if workspace_dir is None:
        return {}, [], []
    fonts_dir = workspace_dir / ".papercup" / "data" / "vn" / "fonts"
    manifest_path = fonts_dir / "manifest.json"
    if not manifest_path.is_file() or manifest_path.is_symlink():
        return {}, [], []
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return {}, [], []
    entries = data.get("entries")
    if not isinstance(entries, list):
        return {}, [], []

    pac_font_overrides: Dict[str, Dict[str, Tuple[str, bytes]]] = {}
    loose_font_specs: List[Tuple[str, Path, bool]] = []
    seen_targets: Set[str] = set()
    merged_rels: List[str] = []

    for entry in entries:
        if not isinstance(entry, dict):
            continue
        install_rel_raw = str(entry.get("install_rel", "")).strip()
        patched_rel_raw = str(entry.get("patched_rel", "")).strip()
        if not install_rel_raw or not patched_rel_raw:
            continue
        try:
            raw_install = NC.normalize_rel_path(install_rel_raw)
            patched_rel = NC.normalize_rel_path(patched_rel_raw)
        except ValueError:
            continue

        install_rel = _strip_rel_prefix(raw_install, game_root_rel)
        matched_arc = _match_pac_entry(
            install_rel, archives_by_rel, prefix_to_arc_rel, entry_index, sorted_prefixes
        )

        mode = str(entry.get("mode", "")).strip().lower()
        if mode == "subset":
            targets_existing = (game_dir / install_rel).is_file() or (matched_arc is not None)
            if not targets_existing:
                continue

        dedupe_key = install_rel.lower()
        if dedupe_key in seen_targets:
            continue
        src_font = _resolve_safe_file_inside(fonts_dir / patched_rel, fonts_dir)
        if src_font is None:
            continue

        requires_proxy_load = bool(entry.get("requires_proxy_load"))
        disk_target = game_dir / install_rel
        exists_loose_on_disk = not disk_target.is_symlink() and disk_target.is_file()

        if not requires_proxy_load and not exists_loose_on_disk and matched_arc is not None:
            arc_rel, entry_name = matched_arc
            pac_font_overrides.setdefault(arc_rel, {})[entry_name.lower()] = (entry_name, src_font.read_bytes())
        else:
            loose_font_specs.append((install_rel, src_font, requires_proxy_load))

        seen_targets.add(dedupe_key)
        merged_rels.append(install_rel)
        if raw_install.lower() != install_rel.lower():
            merged_rels.append(raw_install)

    return pac_font_overrides, loose_font_specs, sorted(set(merged_rels))


def _emit_loose_patched_fonts(
    game_dir: Path,
    out_patch_dir: Path,
    artifacts: List[Dict[str, object]],
    loose_font_specs: List[Tuple[str, Path, bool]],
) -> int:
    seen_installs = {str(a.get("install_rel", "")).lower() for a in artifacts}
    emitted = 0
    for install_rel, src_font, requires_proxy_load in loose_font_specs:
        if install_rel.lower() in seen_installs:
            continue
        patch_rel = f"files/{install_rel}"
        dst_font = out_patch_dir / patch_rel
        dst_font.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src_font, dst_font)
        disk_target = game_dir / install_rel
        action = (
            "replace"
            if (not requires_proxy_load and not disk_target.is_symlink() and disk_target.is_file())
            else "add"
        )
        font_bytes = dst_font.read_bytes()
        artifacts.append(
            {
                "kind": "font",
                "patch_rel": patch_rel,
                "install_rel": install_rel,
                "action": action,
                "sha256": _sha256_bytes(font_bytes),
                "bytes": len(font_bytes),
            }
        )
        seen_installs.add(install_rel.lower())
        emitted += 1
    return emitted


def _strip_rel_prefix(rel_path: str, prefix: str) -> str:
    norm = rel_path.replace("\\", "/").lstrip("/")
    pref = prefix.replace("\\", "/").strip("/")
    if not pref:
        return norm
    if norm.lower().startswith(pref.lower() + "/"):
        return norm[len(pref) + 1 :]
    return norm


def _collect_scene_jump_overlay(
    archives_by_rel: Dict[str, NC.PacArchive],
    prefix_to_arc_rel: Dict[str, str],
    entry_index: Dict[str, List[Tuple[str, str]]],
    sorted_prefixes: List[str],
    game_root_rel: str,
) -> Tuple[Dict[str, Dict[str, Tuple[str, bytes]]], List[str], int]:
    """Collect smoke-only NeXAS archive entry overrides from PAPERCUP_SCENE_JUMP_OVERLAY_DIR.

    Never auto-discovers workspace directories; only active when the env var is explicitly set.
    Returns `(overrides[arc_rel][entry_lower] = (entry_name, data), consumed_raw_rels, total_overlay_files)`.
    """
    raw_dir = os.environ.get("PAPERCUP_SCENE_JUMP_OVERLAY_DIR", "").strip()
    if not raw_dir:
        return {}, [], 0
    overlay_root = Path(raw_dir)
    if overlay_root.is_symlink() or not overlay_root.is_dir():
        return {}, [], 0

    real_root = overlay_root.resolve()
    overrides: Dict[str, Dict[str, Tuple[str, bytes]]] = {}
    consumed_rels: List[str] = []
    total_files = 0

    for dirpath, dirnames, filenames in os.walk(real_root):
        dirnames[:] = sorted(
            d
            for d in dirnames
            if not d.startswith(".") and d != "__pycache__" and not Path(dirpath, d).is_symlink()
        )
        for fname in sorted(filenames, key=lambda s: s.lower()):
            if fname.startswith("."):
                continue
            cand = Path(dirpath) / fname
            safe_file = _resolve_safe_file_inside(cand, real_root)
            if safe_file is None:
                continue
            total_files += 1
            raw_rel = safe_file.relative_to(real_root).as_posix()
            local_rel = _strip_rel_prefix(raw_rel, game_root_rel)
            matched_arc = _match_pac_entry(
                local_rel, archives_by_rel, prefix_to_arc_rel, entry_index, sorted_prefixes
            )
            if matched_arc is not None:
                arc_rel, entry_name = matched_arc
                overrides.setdefault(arc_rel, {})[entry_name.lower()] = (entry_name, safe_file.read_bytes())
                consumed_rels.append(raw_rel)

    return overrides, sorted(set(consumed_rels)), total_files


def build_nexas_patch(
    game_dir: Path,
    translated_jsonl: Path,
    out_patch_dir: Path,
) -> Dict[str, object]:
    game_dir = Path(game_dir).resolve()
    out_patch_dir = Path(out_patch_dir).resolve()

    per_file_updates, total_rows = _load_translations(translated_jsonl)

    pac_paths = NC.discover_pac_archives(game_dir)
    loose_files = NC.discover_loose_script_files(game_dir)

    archives_by_rel: Dict[str, NC.PacArchive] = {}
    prefix_to_arc_rel: Dict[str, str] = {}
    entry_index: Dict[str, List[Tuple[str, str]]] = {}

    for arc_rel, arc_abs in pac_paths:
        try:
            arc = NC.PacArchive(arc_abs)
        except Exception as exc:
            sys.stderr.write(f"[nexas-pacf:build_patch] skip {arc_rel}: {exc}\n")
            continue
        archives_by_rel[arc_rel] = arc
        prefix = NC.strip_pac_extension(arc_rel).lower()
        prefix_to_arc_rel[prefix] = arc_rel
        for ent in arc.entries:
            entry_index.setdefault(ent.name.lower(), []).append((arc_rel, ent.name))

    loose_by_lower: Dict[str, Tuple[str, Path]] = {rel.lower(): (rel, p) for rel, p in loose_files}

    # Partition edits into archive edits (`arc_rel -> {entry_lower -> (entry_name, updates)}`)
    # and loose file edits (`loose_rel -> (path, updates)`).
    archive_edits: Dict[str, Dict[str, Tuple[str, Dict[int, Tuple[str, str]]]]] = {}
    loose_edits: Dict[str, Tuple[Path, Dict[int, Tuple[str, str]]]] = {}

    # Sort archive prefixes longest-first for deterministic nested path matching
    sorted_prefixes = sorted(prefix_to_arc_rel.keys(), key=len, reverse=True)

    for file_rel, updates in sorted(per_file_updates.items(), key=lambda kv: kv[0].lower()):
        file_low = file_rel.lower()

        if file_low in loose_by_lower:
            l_rel, l_path = loose_by_lower[file_low]
            loose_edits[l_rel] = (l_path, updates)
            continue

        matched_arc: Optional[Tuple[str, str]] = None
        for prefix in sorted_prefixes:
            pref_slash = prefix + "/"
            if file_low.startswith(pref_slash):
                arc_rel = prefix_to_arc_rel[prefix]
                entry_part = file_rel[len(pref_slash) :]
                arc = archives_by_rel[arc_rel]
                ent = arc.by_lower.get(entry_part.lower())
                if ent is not None:
                    matched_arc = (arc_rel, ent.name)
                    break

        if matched_arc is None:
            # Fallback: unambiguous bare entry name lookup
            cands = entry_index.get(file_low, [])
            if len(cands) == 1:
                matched_arc = cands[0]

        if matched_arc is not None:
            arc_rel, entry_name = matched_arc
            archive_edits.setdefault(arc_rel, {})[entry_name.lower()] = (entry_name, updates)
        else:
            raise FileNotFoundError(f"Translated target file not found in any NeXAS .pac or loose path: {file_rel!r}")

    ws_env = os.environ.get("PAPERCUP_WORKSPACE", "").strip()
    workspace_dir = Path(ws_env).resolve() if ws_env else None
    game_root_rel = os.environ.get("PAPERCUP_GAME_ROOT_REL", "").replace("\\", "/").strip("/")
    char_remap = _load_char_remap()

    pac_ui_overrides, consumed_ui_rels, ui_consume_status = _collect_staged_ui_assets(
        workspace_dir,
        game_dir,
        archives_by_rel,
        prefix_to_arc_rel,
        entry_index,
        sorted_prefixes,
        game_root_rel,
    )
    pac_font_overrides, loose_font_specs, merged_font_rels = _collect_patched_fonts(
        workspace_dir,
        game_dir,
        archives_by_rel,
        prefix_to_arc_rel,
        entry_index,
        sorted_prefixes,
        game_root_rel,
    )
    scene_jump_overrides, consumed_scene_jump_rels, total_scene_jump_files = _collect_scene_jump_overlay(
        archives_by_rel,
        prefix_to_arc_rel,
        entry_index,
        sorted_prefixes,
        game_root_rel,
    )

    out_patch_dir.mkdir(parents=True, exist_ok=True)
    artifacts: List[Dict[str, object]] = []
    changed_files: List[str] = []
    changed_slots_total = 0
    patched_entries_total = 0
    pac_ui_total = 0
    pac_fonts_total = 0

    # Rebuild ONLY archives with real modifications (scripts, archive UI, archive fonts, or smoke scene-jump)
    target_arc_rels = sorted(
        set(archive_edits.keys())
        | set(pac_ui_overrides.keys())
        | set(pac_font_overrides.keys())
        | set(scene_jump_overrides.keys()),
        key=lambda s: s.lower(),
    )
    def _atomic_write_bytes(dst: Path, payload: bytes) -> None:
        dst.parent.mkdir(parents=True, exist_ok=True)
        tmp_dst = dst.with_name(f".{dst.name}.{os.getpid()}.tmp")
        try:
            tmp_dst.write_bytes(payload)
            os.replace(tmp_dst, dst)
        finally:
            if tmp_dst.exists():
                try:
                    tmp_dst.unlink()
                except OSError:
                    pass

    def _rebuild_script_payload(name_low: str, orig_bytes: bytes, updates: Dict[int, str]) -> Tuple[bytes, int]:
        if name_low.endswith(NC.BIN_SCRIPT_EXTS):
            is_binu8 = name_low.endswith(".binu8")
            eff_updates = updates if is_binu8 else _remap_updates(updates, char_remap)
            return NC.rebuild_bin_file(orig_bytes, eff_updates, is_binu8=is_binu8)
        return NC.rebuild_lngt_file(orig_bytes, _remap_updates(updates, char_remap))

    for arc_rel in target_arc_rels:
        ent_map = archive_edits.get(arc_rel, {})
        ui_map = pac_ui_overrides.get(arc_rel, {})
        font_map = pac_font_overrides.get(arc_rel, {})
        sj_map = scene_jump_overrides.get(arc_rel, {})
        arc = archives_by_rel[arc_rel]
        modified_payloads: Dict[str, bytes] = {}
        arc_ui_count = 0
        arc_font_count = 0
        for ent_low, (_ent_name, updates) in sorted(ent_map.items()):
            ent = arc.by_lower[ent_low]
            new_bytes, slots = _rebuild_script_payload(ent_low, arc.read_entry(ent), updates)
            if slots > 0:
                modified_payloads[ent_low] = new_bytes
                changed_slots_total += slots
                patched_entries_total += 1
        for ent_low, (_ent_name, ui_bytes) in sorted(ui_map.items()):
            if ent_low not in modified_payloads:
                patched_entries_total += 1
            modified_payloads[ent_low] = ui_bytes
            arc_ui_count += 1
            pac_ui_total += 1
        for ent_low, (_ent_name, font_bytes) in sorted(font_map.items()):
            if ent_low not in modified_payloads:
                patched_entries_total += 1
            modified_payloads[ent_low] = font_bytes
            arc_font_count += 1
            pac_fonts_total += 1
        for ent_low, (_ent_name, sj_bytes) in sorted(sj_map.items()):
            if ent_low not in modified_payloads:
                patched_entries_total += 1
            modified_payloads[ent_low] = sj_bytes

        if not modified_payloads:
            continue

        rebuilt_pac = NC.rebuild_pac_archive_bytes(arc, modified_payloads)
        patch_rel = f"files/{arc_rel}"
        _atomic_write_bytes(out_patch_dir / patch_rel, rebuilt_pac)

        artifacts.append(
            {
                "kind": "archive_replace",
                "patch_rel": patch_rel,
                "install_rel": arc_rel,
                "action": "replace",
                "sha256": _sha256_bytes(rebuilt_pac),
                "bytes": len(rebuilt_pac),
                "entries": len(arc.entries),
                "patched_entries": len(modified_payloads),
                **({"patched_ui_assets": arc_ui_count} if arc_ui_count else {}),
                **({"patched_fonts": arc_font_count} if arc_font_count else {}),
            }
        )
        changed_files.append(arc_rel)

    # Emit modified loose files if any
    for l_rel, (l_path, updates) in sorted(loose_edits.items(), key=lambda kv: kv[0].lower()):
        new_bytes, slots = _rebuild_script_payload(l_rel.lower(), l_path.read_bytes(), updates)
        if slots == 0:
            continue

        changed_slots_total += slots
        patched_entries_total += 1
        patch_rel = f"files/{l_rel}"
        _atomic_write_bytes(out_patch_dir / patch_rel, new_bytes)

        artifacts.append(
            {
                "kind": "replace_file",
                "patch_rel": patch_rel,
                "install_rel": l_rel,
                "action": "replace",
                "sha256": _sha256_bytes(new_bytes),
                "bytes": len(new_bytes),
            }
        )
        changed_files.append(l_rel)

    loose_fonts_emitted = _emit_loose_patched_fonts(
        game_dir,
        out_patch_dir,
        artifacts,
        loose_font_specs,
    )

    if not artifacts:
        raise ValueError(
            "No modified NeXAS .binu8/.bin/.lngt entries, staged UI assets, or fonts detected; refusing to emit empty patch"
        )

    created_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    manifest: Dict[str, object] = {
        "schema": 1,
        "format": "papercup-delta-patch",
        "engine": "nexas-pacf",
        "adapter": "nexas-pacf",
        "strategy": "delta-archive-replace",
        "created_at": created_at,
        "changed_files": changed_files,
        "summary": {
            "rows": total_rows,
            "changed_slots": changed_slots_total,
            "patched_entries": patched_entries_total,
            "pac_ui_assets": pac_ui_total,
            "pac_fonts": pac_fonts_total,
            "loose_fonts": loose_fonts_emitted,
            "merged_fonts": len(merged_font_rels),
            "artifact_count": len(artifacts),
        },
        "artifacts": artifacts,
    }
    if consumed_ui_rels:
        manifest["ui_localize_consumed"] = consumed_ui_rels
        if ui_consume_status > 0:
            manifest["ui_localize_handled"] = True
    if merged_font_rels:
        manifest["fonts_handled"] = True
        manifest["fonts_consumed"] = merged_font_rels
    if consumed_scene_jump_rels:
        manifest["scene_jump_overlay_consumed"] = consumed_scene_jump_rels
        if total_scene_jump_files > 0 and len(consumed_scene_jump_rels) >= total_scene_jump_files:
            manifest["scene_jump_overlay_handled"] = True

    _atomic_write_bytes(
        out_patch_dir / "patch_manifest.json",
        (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
    )

    return manifest


def main(argv: List[str]) -> int:
    if len(argv) < 4:
        sys.stderr.write("Usage: build_patch.py <game_dir> <translated.jsonl> <out_patch_dir>\n")
        return 2
    game_dir = Path(argv[1]).resolve()
    translated_jsonl = Path(argv[2]).resolve()
    out_patch_dir = Path(argv[3]).resolve()
    manifest = build_nexas_patch(game_dir, translated_jsonl, out_patch_dir)
    sys.stdout.write(json.dumps(manifest["summary"], ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

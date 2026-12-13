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
from typing import Dict, List, Optional, Set, Tuple

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

from ast_parser import apply_ast_translations
from pfs_codec import (
    collect_virtual_ast_files,
    compute_next_overlay_target,
    normalize_pfs_name,
    resolve_artemis_engine_root,
    write_pfs_archive,
)


def _prepend_engine_root(rel_path: str, engine_root_rel: str) -> str:
    norm = normalize_pfs_name(rel_path)
    if not engine_root_rel:
        return norm
    prefix_low = engine_root_rel.lower()
    norm_low = norm.lower()
    if norm_low == prefix_low or norm_low.startswith(prefix_low + "/"):
        return norm
    return f"{engine_root_rel}/{norm}"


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


def _strip_engine_root(rel_path: str, engine_root_rel: str) -> str:
    norm = normalize_pfs_name(rel_path)
    if not engine_root_rel:
        return norm
    prefix_low = engine_root_rel.lower()
    norm_low = norm.lower()
    if norm_low.startswith(prefix_low + "/"):
        return norm[len(engine_root_rel) + 1 :]
    return norm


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


def collect_staged_ui_assets(
    workspace_dir: Optional[Path],
    engine_root: Path,
    engine_root_rel: str,
    pfs_entry_map: Dict[str, str],
    has_pfs_archives: bool,
    game_root_rel: str = "",
) -> Tuple[List[Tuple[str, bytes]], List[Tuple[str, bytes, str]], List[str]]:
    """Load staged localized UI assets from PAPERCUP_UI_LOCALIZE_MANIFEST (or workspace default).

    Returns (pfs_ui_updates, loose_ui_updates[(engine_local_rel, payload, action)], consumed_rels).
    Respects Artemis loose-over-PFS load precedence so loose UI files on disk are never shadowed.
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
        return [], [], []

    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return [], [], []
    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list) or not entries:
        return [], [], []

    manifest_dir = manifest_path.parent
    pfs_ui_updates: List[Tuple[str, bytes]] = []
    loose_ui_updates: List[Tuple[str, bytes, str]] = []
    consumed_rels: Set[str] = set()

    for entry in entries:
        if not isinstance(entry, dict):
            continue
        raw_install_str = str(entry.get("install_rel", "")).strip()
        raw_rel_str = str(entry.get("rel", "")).strip()
        raw_staged_str = str(entry.get("staged_rel", "")).strip()
        if not raw_install_str or not raw_staged_str:
            continue
        try:
            raw_install_rel = normalize_pfs_name(raw_install_str)
            raw_rel = normalize_pfs_name(raw_rel_str) if raw_rel_str else ""
            raw_staged_rel = normalize_pfs_name(raw_staged_str)
        except ValueError:
            continue
        if not raw_install_rel or not raw_staged_rel:
            continue

        src_file: Optional[Path] = None
        candidates: List[Tuple[Path, Path]] = []
        if workspace_dir is not None:
            candidates.append((workspace_dir / raw_staged_rel, workspace_dir))
        candidates.append((manifest_base_root / raw_staged_rel, manifest_base_root))
        candidates.append((manifest_dir / raw_staged_rel, manifest_dir))
        for cand_path, cand_root in candidates:
            src_file = _resolve_safe_file_inside(cand_path, cand_root)
            if src_file is not None:
                break
        if src_file is None:
            continue

        payload = src_file.read_bytes()
        engine_local_rel = _strip_engine_root(_strip_engine_root(raw_install_rel, game_root_rel), engine_root_rel)
        stripped_rel = _strip_engine_root(_strip_engine_root(raw_rel, game_root_rel), engine_root_rel) if raw_rel else ""

        # Check loose disk file under engine_root FIRST: in Artemis Engine, loose files shadow .pfs overlays.
        loose_disk_target = engine_root / engine_local_rel
        if not loose_disk_target.is_symlink() and loose_disk_target.is_file():
            loose_ui_updates.append((engine_local_rel, payload, "replace"))
        elif engine_local_rel.lower() in pfs_entry_map:
            pfs_ui_updates.append((pfs_entry_map[engine_local_rel.lower()], payload))
        elif stripped_rel and stripped_rel.lower() in pfs_entry_map:
            pfs_ui_updates.append((pfs_entry_map[stripped_rel.lower()], payload))
        elif has_pfs_archives:
            pfs_ui_updates.append((engine_local_rel, payload))
        else:
            loose_ui_updates.append((engine_local_rel, payload, "add"))

        consumed_rels.add(raw_install_rel)
        if raw_rel:
            consumed_rels.add(raw_rel)

    return pfs_ui_updates, loose_ui_updates, sorted(consumed_rels)


def collect_patched_fonts(
    workspace_dir: Optional[Path],
    game_dir: Path,
    engine_root: Path,
    pfs_entry_map: Dict[str, str],
    engine_root_rel: str = "",
    game_root_rel: str = "",
) -> Tuple[List[Tuple[str, bytes]], List[Tuple[str, Path, bool]], List[str]]:
    """Collect workspace patched fonts and route archive-resident fonts into PFS overlays.

    Returns (pfs_font_updates[(pfs_name, payload)], loose_font_specs[(install_rel, src_font, requires_proxy_load)], merged_rels).
    - Fonts with requires_proxy_load=True always stay loose (for Win32 proxy AddFontResourceExW).
    - Fonts that already exist loose on disk stay loose (Artemis loose-over-PFS precedence).
    - Fonts whose target path exists inside base .pfs archives are packed into the incremental .pfs.NNN overlay.
    """
    if workspace_dir is None:
        return [], [], []
    fonts_dir = workspace_dir / ".papercup" / "data" / "vn" / "fonts"
    manifest_path = fonts_dir / "manifest.json"
    if not manifest_path.is_file() or manifest_path.is_symlink():
        return [], [], []
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return [], [], []
    entries = data.get("entries")
    if not isinstance(entries, list):
        return [], [], []

    pfs_font_updates: List[Tuple[str, bytes]] = []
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
            raw_install_rel = normalize_pfs_name(install_rel_raw)
            patched_rel = normalize_pfs_name(patched_rel_raw)
        except ValueError:
            continue
        if not raw_install_rel:
            continue

        engine_local_rel = _strip_engine_root(_strip_engine_root(raw_install_rel, game_root_rel), engine_root_rel)
        install_rel = _strip_engine_root(raw_install_rel, game_root_rel)
        if engine_root_rel and not (game_dir / install_rel).is_file():
            install_rel = _prepend_engine_root(engine_local_rel, engine_root_rel)

        mode = str(entry.get("mode", "")).strip().lower()
        if mode == "subset":
            # Skip subset fonts (intended for CSS/bridge fallback) unless explicitly replacing an existing game font path.
            targets_existing_font = (
                (game_dir / install_rel).is_file()
                or (engine_root / engine_local_rel).is_file()
                or (engine_local_rel.lower() in pfs_entry_map)
            )
            if not targets_existing_font:
                continue

        dedupe_key = install_rel.lower()
        if dedupe_key in seen_targets:
            continue
        src_font = _resolve_safe_file_inside(fonts_dir / patched_rel, fonts_dir)
        if src_font is None:
            continue

        requires_proxy_load = bool(entry.get("requires_proxy_load"))
        loose_disk_target = engine_root / engine_local_rel
        exists_loose_on_disk = not loose_disk_target.is_symlink() and loose_disk_target.is_file()

        if not requires_proxy_load and not exists_loose_on_disk and engine_local_rel.lower() in pfs_entry_map:
            pfs_name = pfs_entry_map[engine_local_rel.lower()]
            pfs_font_updates.append((pfs_name, src_font.read_bytes()))
        else:
            loose_font_specs.append((install_rel, src_font, requires_proxy_load))

        seen_targets.add(dedupe_key)
        merged_rels.append(install_rel)
        if raw_install_rel.lower() != install_rel.lower():
            merged_rels.append(raw_install_rel)

    return pfs_font_updates, loose_font_specs, sorted(set(merged_rels))


def _emit_loose_artifact(
    out_patch_dir: Path,
    artifacts: List[Dict[str, object]],
    kind: str,
    install_rel: str,
    action: str,
    *,
    payload: Optional[bytes] = None,
    src_path: Optional[Path] = None,
) -> None:
    patch_rel = f"files/{install_rel}"
    dst_path = out_patch_dir / patch_rel
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    if src_path is not None:
        shutil.copy2(src_path, dst_path)
    elif payload is not None:
        dst_path.write_bytes(payload)
    else:
        raise ValueError("Either payload or src_path is required")
    artifacts.append(
        {
            "kind": kind,
            "patch_rel": patch_rel,
            "install_rel": install_rel,
            "action": action,
            "sha256": sha256_file(dst_path),
            "bytes": dst_path.stat().st_size,
        }
    )


def emit_loose_patched_fonts(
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
        disk_target = game_dir / install_rel
        action = (
            "replace"
            if (not requires_proxy_load and not disk_target.is_symlink() and disk_target.is_file())
            else "add"
        )
        _emit_loose_artifact(out_patch_dir, artifacts, "font", install_rel, action, src_path=src_font)
        seen_installs.add(install_rel.lower())
        emitted += 1
    return emitted


def collect_scene_jump_overlay(
    engine_root_rel: str,
    game_root_rel: str,
    pfs_entry_map: Dict[str, str],
) -> Tuple[List[Tuple[str, bytes]], List[str]]:
    """Collect smoke-only scene-jump overlay files from PAPERCUP_SCENE_JUMP_OVERLAY_DIR.

    Never auto-discovers workspace directories; only active when the env var is explicitly set.
    Returns (pfs_scene_jump_updates[(pfs_name, payload)], consumed_raw_rels).
    """
    raw_dir = os.environ.get("PAPERCUP_SCENE_JUMP_OVERLAY_DIR", "").strip()
    if not raw_dir:
        return [], []
    overlay_root = Path(raw_dir)
    if overlay_root.is_symlink() or not overlay_root.is_dir():
        return [], []

    real_root = overlay_root.resolve()
    updates: List[Tuple[str, bytes]] = []
    consumed_rels: List[str] = []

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
            raw_rel = safe_file.relative_to(real_root).as_posix()
            try:
                norm_raw = normalize_pfs_name(raw_rel)
            except ValueError:
                continue
            if not norm_raw:
                continue
            local_rel = _strip_engine_root(_strip_engine_root(norm_raw, game_root_rel), engine_root_rel)
            if not local_rel:
                continue
            pfs_name = pfs_entry_map.get(local_rel.lower(), local_rel)
            updates.append((pfs_name, safe_file.read_bytes()))
            consumed_rels.append(raw_rel)

    return updates, sorted(set(consumed_rels))


def build_artemis_patch(game_dir: Path, translated_jsonl: Path, out_patch_dir: Path) -> Dict[str, object]:
    game_dir = Path(game_dir).resolve()
    engine_root, _ = resolve_artemis_engine_root(game_dir)
    engine_root_rel = "" if engine_root == game_dir else engine_root.relative_to(game_dir).as_posix()

    by_file, name_map = load_translated_jsonl(translated_jsonl)
    assets, archives = collect_virtual_ast_files(game_dir)
    if not assets:
        raise RuntimeError(f"No Artemis .ast or scenario/*.lua scripts found in {game_dir}")

    pfs_entry_map: Dict[str, str] = {}
    for arc in archives:
        for entry in arc.entries:
            pfs_entry_map[entry.name.lower()] = entry.name

    pfs_script_updates: List[Tuple[str, bytes]] = []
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
        if "ast" not in text and "scenario" not in text:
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
            pfs_script_updates.append((asset.rel_path, out_bytes))

    ws_env = os.environ.get("PAPERCUP_WORKSPACE", "").strip()
    workspace_dir = Path(ws_env).resolve() if ws_env else None
    game_root_rel_raw = os.environ.get("PAPERCUP_GAME_ROOT_REL", "").strip()
    try:
        game_root_rel = normalize_pfs_name(game_root_rel_raw) if game_root_rel_raw else ""
    except ValueError:
        game_root_rel = ""

    pfs_ui_updates, loose_ui_updates, consumed_ui_rels = collect_staged_ui_assets(
        workspace_dir,
        engine_root,
        engine_root_rel,
        pfs_entry_map,
        has_pfs_archives=bool(archives),
        game_root_rel=game_root_rel,
    )

    pfs_font_updates, loose_font_specs, merged_font_rels = collect_patched_fonts(
        workspace_dir,
        game_dir,
        engine_root,
        pfs_entry_map,
        engine_root_rel=engine_root_rel,
        game_root_rel=game_root_rel,
    )

    pfs_scene_jump_updates, consumed_scene_jump_rels = (
        collect_scene_jump_overlay(engine_root_rel, game_root_rel, pfs_entry_map)
        if archives
        else ([], [])
    )

    # Combine & deduplicate PFS overlay entries (scripts + staged UI + archive-resident fonts + smoke scene-jump; last write wins)
    pfs_by_key: Dict[str, Tuple[str, bytes]] = {}
    for batch in (pfs_script_updates, pfs_ui_updates, pfs_font_updates, pfs_scene_jump_updates):
        for name, payload in batch:
            pfs_by_key[normalize_pfs_name(name).lower()] = (name, payload)
    pfs_updates: List[Tuple[str, bytes]] = list(pfs_by_key.values())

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
                    "patched_scripts": len(pfs_script_updates),
                    **({"patched_ui_assets": len(pfs_ui_updates)} if pfs_ui_updates else {}),
                    **({"patched_fonts": len(pfs_font_updates)} if pfs_font_updates else {}),
                }
            )
        else:
            # No base archive present; emit loose files directly.
            loose_updates.extend(pfs_script_updates)
            for rel_path, payload in pfs_ui_updates:
                loose_ui_updates.append(
                    (
                        rel_path,
                        payload,
                        "replace" if (engine_root / rel_path).is_file() else "add",
                    )
                )

    # 2) Loose .ast overrides (never shadowed by PFS archives; prepend engine_root_rel when nested)
    for rel_path, payload in sorted(loose_updates, key=lambda x: x[0].lower()):
        install_rel = _prepend_engine_root(rel_path, engine_root_rel)
        action = "replace" if (game_dir / install_rel).is_file() else "add"
        _emit_loose_artifact(out_patch_dir, artifacts, "replace_file", install_rel, action, payload=payload)

    # 3) Loose UI overrides (for UI files that already exist loose on disk or loose-only games)
    seen_installs = {str(a.get("install_rel", "")).lower() for a in artifacts}
    for rel_path, payload, action_hint in sorted(loose_ui_updates, key=lambda x: x[0].lower()):
        install_rel = _prepend_engine_root(rel_path, engine_root_rel)
        if install_rel.lower() in seen_installs:
            continue
        disk_target = game_dir / install_rel
        action = "replace" if (not disk_target.is_symlink() and disk_target.is_file()) else action_hint
        _emit_loose_artifact(out_patch_dir, artifacts, "ui_asset", install_rel, action, payload=payload)
        seen_installs.add(install_rel.lower())

    # 4) Emit remaining loose patched fonts (proxy-loaded, disk-resident, or non-archive paths)
    loose_fonts_emitted = emit_loose_patched_fonts(
        game_dir,
        out_patch_dir,
        artifacts,
        loose_font_specs,
    )

    if not artifacts:
        raise RuntimeError(
            "No modified .ast slots, staged UI assets, or patched fonts detected; refusing to emit empty patch"
        )

    created_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    manifest: Dict[str, object] = {
        "schema": 1,
        "format": "papercup-delta-patch",
        "engine": "artemis",
        "adapter": "artemis-pfs",
        "created_at": created_at,
        "summary": {
            "changed_slots": total_changed_slots,
            "pfs_scripts": len(pfs_script_updates),
            "loose_scripts": len(loose_updates),
            "pfs_ui_assets": len(pfs_ui_updates),
            "loose_ui_assets": len(loose_ui_updates),
            "pfs_fonts": len(pfs_font_updates),
            "loose_fonts": loose_fonts_emitted,
            "merged_fonts": len(merged_font_rels),
            "artifact_count": len(artifacts),
        },
        "artifacts": artifacts,
    }
    if consumed_ui_rels:
        manifest["ui_localize_handled"] = True
        manifest["ui_localize_consumed"] = consumed_ui_rels
    if merged_font_rels:
        manifest["fonts_handled"] = True
        manifest["fonts_consumed"] = merged_font_rels
    if consumed_scene_jump_rels:
        manifest["scene_jump_overlay_handled"] = True
        manifest["scene_jump_overlay_consumed"] = consumed_scene_jump_rels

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

#!/usr/bin/env python3
"""Paper Cup v2 GameAdapter build_patch phase for TyranoScript (Electron app.asar & loose .ks).

Usage:
  build_patch.py <game_dir> <translated_jsonl> <out_patch_dir>

Delivery strategy:
  - Electron `resources/app.asar` mode: emits ONLY KB-level changed entry payloads under
    `files/asar/...` and declares `container_patches[]` (`format: "asar"`) so Paper Cup
    patches `app.asar` in-place with KB-level entry-only backup (zero multi-GB repack,
    zero full-archive `.bak` disk doubling).
  - Unpacked loose directory mode: emits minimal loose `artifacts[]` file replacements.
"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sys
from typing import Dict, List, Optional, Set, Tuple

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

from asar_codec import collect_tyrano_assets, normalize_rel_path, resolve_tyrano_source
from ks_parser import apply_config_tjs_translations, apply_ks_translations


def sha256_bytes(data: bytes) -> str:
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


def _strip_prefix(rel_path: str, prefix: str) -> str:
    norm = normalize_rel_path(rel_path)
    if not prefix:
        return norm
    pref = normalize_rel_path(prefix)
    if norm.lower().startswith(pref.lower() + "/"):
        return norm[len(pref) + 1 :]
    return norm


def _prepend_prefix(rel_path: str, prefix: str) -> str:
    norm = normalize_rel_path(rel_path)
    if not prefix:
        return norm
    pref = normalize_rel_path(prefix)
    if norm.lower() == pref.lower() or norm.lower().startswith(pref.lower() + "/"):
        return norm
    return f"{pref}/{norm}"


def load_translated_jsonl(jsonl_path: Path) -> Tuple[Dict[str, Dict[str, str]], Dict[str, str]]:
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
            file_rel = normalize_rel_path(str(row.get("file", "")).strip())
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
                if str(row.get("kind", "")).strip().lower() == "name":
                    name_map[source] = target
    return by_file, name_map


def decode_with_bom(raw: bytes) -> Tuple[str, bool]:
    has_bom = raw.startswith(b"\xef\xbb\xbf")
    try:
        return raw.decode("utf-8-sig"), has_bom
    except UnicodeDecodeError:
        return raw.decode("cp932"), False


def encode_utf8(text: str, has_bom: bool) -> bytes:
    return (b"\xef\xbb\xbf" if has_bom else b"") + text.encode("utf-8")


def collect_staged_ui(
    workspace_dir: Optional[Path],
    game_root_rel: str,
    app_prefix_rel: str,
) -> Tuple[List[Tuple[str, bytes]], List[str]]:
    env_manifest = os.environ.get("PAPERCUP_UI_LOCALIZE_MANIFEST", "").strip()
    manifest_path: Optional[Path] = None
    base_root: Optional[Path] = None
    if env_manifest:
        cand = Path(env_manifest)
        if cand.is_file() and not cand.is_symlink():
            manifest_path = cand.resolve()
            base_root = workspace_dir.resolve() if workspace_dir else manifest_path.parent
    elif workspace_dir is not None:
        default_manifest = workspace_dir / ".papercup" / "data" / "vn" / "ui-localize" / "manifest.json"
        if default_manifest.is_file() and not default_manifest.is_symlink():
            manifest_path = default_manifest.resolve()
            base_root = workspace_dir.resolve()

    if manifest_path is None or base_root is None:
        return [], []

    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return [], []
    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list) or not entries:
        return [], []

    updates: List[Tuple[str, bytes]] = []
    consumed: Set[str] = set()
    for ent in entries:
        if not isinstance(ent, dict):
            continue
        raw_install = str(ent.get("install_rel", "")).strip()
        raw_rel = str(ent.get("rel", "")).strip()
        raw_staged = str(ent.get("staged_rel", "")).strip()
        if not raw_install or not raw_staged:
            continue
        try:
            install_norm = normalize_rel_path(raw_install)
            rel_norm = normalize_rel_path(raw_rel) if raw_rel else ""
            staged_norm = normalize_rel_path(raw_staged)
        except ValueError:
            continue
        src_file = None
        for cand_path, root_dir in (
            (base_root / staged_norm, base_root),
            (manifest_path.parent / staged_norm, manifest_path.parent),
        ):
            src_file = _resolve_safe_file_inside(cand_path, root_dir)
            if src_file is not None:
                break
        if src_file is None:
            continue
        local_rel = _strip_prefix(_strip_prefix(install_norm, game_root_rel), app_prefix_rel)
        updates.append((local_rel, src_file.read_bytes()))
        consumed.add(install_norm)
        if rel_norm:
            consumed.add(rel_norm)
    return updates, sorted(consumed)


def collect_patched_fonts(
    workspace_dir: Optional[Path],
    source: object,
    game_root_rel: str,
    app_prefix_rel: str,
) -> Tuple[List[Tuple[str, bytes, Optional[str], Optional[str]]], List[str]]:
    """Collect workspace patched fonts from `.papercup/data/vn/fonts/manifest.json`.

    Routes fonts targeting paths inside `app.asar` (or Tyrano `data/` / `tyrano/` paths)
    into `container_patches[]` (format="asar") so Electron loads them from inside the ASAR,
    and returns `(font_updates[(app_rel, payload, css_family, mode)], consumed_rels)`.
    """
    if workspace_dir is None:
        return [], []
    fonts_dir = workspace_dir / ".papercup" / "data" / "vn" / "fonts"
    manifest_path = fonts_dir / "manifest.json"
    if not manifest_path.is_file() or manifest_path.is_symlink():
        return [], []
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return [], []
    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list) or not entries:
        return [], []

    updates: List[Tuple[str, bytes, Optional[str], Optional[str]]] = []
    consumed: Set[str] = set()
    seen_targets: Set[str] = set()
    asar_archive = getattr(source, "asar_archive", None)

    for ent in entries:
        if not isinstance(ent, dict):
            continue
        if bool(ent.get("requires_proxy_load")):
            continue
        raw_install = str(ent.get("install_rel", "")).strip()
        raw_patched = str(ent.get("patched_rel", "")).strip()
        if not raw_install or not raw_patched:
            continue
        try:
            install_norm = normalize_rel_path(raw_install)
            patched_norm = normalize_rel_path(raw_patched)
        except ValueError:
            continue
        src_font = _resolve_safe_file_inside(fonts_dir / Path(*patched_norm.split("/")), fonts_dir)
        if src_font is None:
            continue

        mode = str(ent.get("mode", "")).strip().lower() or None
        family_name = str(ent.get("family_name") or ent.get("private_family") or "").strip() or None
        local_rel = _strip_prefix(_strip_prefix(install_norm, game_root_rel), app_prefix_rel)
        # Strip leading `resources/app/` if manifest recorded unpacked-style path
        for extra_pref in ("resources/app", "app"):
            if local_rel.lower().startswith(extra_pref + "/"):
                local_rel = local_rel[len(extra_pref) + 1 :]
                break

        if asar_archive is not None:
            existing = asar_archive.get_entry(local_rel)
            if existing is not None:
                local_rel = existing.path
            elif mode == "subset" and "/" not in local_rel:
                local_rel = f"data/others/{local_rel}"

        if local_rel.lower() in seen_targets:
            continue
        seen_targets.add(local_rel.lower())
        updates.append((local_rel, src_font.read_bytes(), family_name, mode))
        consumed.add(install_norm)
        if local_rel.lower() != install_norm.lower():
            consumed.add(local_rel)

    return updates, sorted(consumed)


def _inject_subset_font_css(
    source: object,
    subset_fonts: List[Tuple[str, str]],
) -> Optional[Tuple[str, bytes]]:
    """Append `@font-face` rules for newly added subset fonts into Tyrano's font.css."""
    if not subset_fonts:
        return None
    css_candidates = ("tyrano/css/font.css", "tyrano/font.css")
    chosen_rel: Optional[str] = None
    existing_text = ""
    asar_archive = getattr(source, "asar_archive", None)
    loose_root = getattr(source, "loose_root", None)

    for cand in css_candidates:
        if asar_archive is not None:
            ent = asar_archive.get_entry(cand)
            if ent is not None:
                chosen_rel = ent.path
                existing_text = asar_archive.read_entry(ent).decode("utf-8-sig", errors="replace")
                break
        elif loose_root is not None:
            fp = loose_root / Path(*cand.split("/"))
            if fp.is_file() and not fp.is_symlink():
                chosen_rel = cand
                existing_text = fp.read_text(encoding="utf-8-sig", errors="replace")
                break

    if chosen_rel is None:
        return None

    # Compute CSS-relative prefix from css file directory back to app root
    depth = max(0, len(chosen_rel.split("/")) - 1)
    rel_root = "../" * depth
    appended: List[str] = []
    for app_rel, fam in subset_fonts:
        if f"font-family: '{fam}'" in existing_text or f'font-family: "{fam}"' in existing_text:
            continue
        ext = Path(app_rel).suffix.lower()
        fmt = "woff2" if ext == ".woff2" else ("opentype" if ext == ".otf" else "truetype")
        appended.append(
            f"\n@font-face {{\n"
            f"  font-family: '{fam}';\n"
            f"  src: url('{rel_root}{app_rel}') format('{fmt}');\n"
            f"}}\n"
        )
    if not appended:
        return None
    updated_css = existing_text.rstrip() + "\n" + "".join(appended)
    return chosen_rel, updated_css.encode("utf-8")


def collect_scene_jump(game_root_rel: str, app_prefix_rel: str) -> Tuple[List[Tuple[str, bytes]], List[str]]:
    raw_dir = os.environ.get("PAPERCUP_SCENE_JUMP_OVERLAY_DIR", "").strip()
    if not raw_dir:
        return [], []
    overlay_root = Path(raw_dir)
    if overlay_root.is_symlink() or not overlay_root.is_dir():
        return [], []
    real_root = overlay_root.resolve()
    updates: List[Tuple[str, bytes]] = []
    consumed: List[str] = []
    for dirpath, dirnames, filenames in os.walk(real_root):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith(".") and not Path(dirpath, d).is_symlink())
        for fname in sorted(filenames, key=lambda s: s.lower()):
            if fname.startswith("."):
                continue
            safe = _resolve_safe_file_inside(Path(dirpath) / fname, real_root)
            if safe is None:
                continue
            raw_rel = safe.relative_to(real_root).as_posix()
            local_rel = _strip_prefix(_strip_prefix(raw_rel, game_root_rel), app_prefix_rel)
            if not local_rel:
                continue
            updates.append((local_rel, safe.read_bytes()))
            consumed.append(raw_rel)
    return updates, sorted(set(consumed))


def build_tyrano_patch(game_dir: Path, translated_jsonl: Path, out_patch_dir: Path) -> Dict[str, object]:
    game_dir = Path(game_dir).resolve()
    source = resolve_tyrano_source(game_dir)
    assets = collect_tyrano_assets(source)
    if not assets:
        raise RuntimeError(f"No TyranoScript assets found in {game_dir}")

    by_file, name_map = load_translated_jsonl(translated_jsonl)
    font_family = os.environ.get("PAPERCUP_FONT_FAMILY", "").strip() or None
    ws_env = os.environ.get("PAPERCUP_WORKSPACE", "").strip()
    workspace_dir = Path(ws_env).resolve() if ws_env else None
    game_root_rel_raw = os.environ.get("PAPERCUP_GAME_ROOT_REL", "").strip()
    game_root_rel = normalize_rel_path(game_root_rel_raw) if game_root_rel_raw else ""

    # Collect modified internal app-relative files
    changed_entries: Dict[str, Tuple[bytes, bool]] = {}  # lower_rel -> (bytes, is_unpacked_on_disk)
    canonical_names: Dict[str, str] = {}
    total_changed_slots = 0

    for asset in assets:
        file_edits = by_file.get(asset.rel_path.lower(), {})
        if not file_edits and not (asset.kind == "ks" and name_map) and not (asset.kind == "config" and font_family):
            continue
        raw = asset.read_bytes()
        if not raw or b"\x00" in raw:
            continue
        text, has_bom = decode_with_bom(raw)
        if asset.kind == "ks":
            updated_text, changed = apply_ks_translations(asset.rel_path, text, file_edits, name_map=name_map)
        else:
            updated_text, changed = apply_config_tjs_translations(
                asset.rel_path, text, file_edits, font_family=font_family
            )
        if changed <= 0:
            continue
        total_changed_slots += changed
        key = asset.rel_path.lower()
        canonical_names[key] = asset.rel_path
        changed_entries[key] = (encode_utf8(updated_text, has_bom), asset.unpacked_on_disk)

    app_prefix = source.loose_root_rel if source.mode == "loose" else ""
    ui_updates, consumed_ui = collect_staged_ui(workspace_dir, game_root_rel, app_prefix)
    font_updates, consumed_fonts = collect_patched_fonts(workspace_dir, source, game_root_rel, app_prefix)
    jump_updates, consumed_jump = collect_scene_jump(game_root_rel, app_prefix)

    subset_css_specs: List[Tuple[str, str]] = []
    extra_blobs: List[Tuple[str, bytes]] = list(ui_updates)
    for f_rel, f_bytes, f_family, f_mode in font_updates:
        extra_blobs.append((f_rel, f_bytes))
        if f_mode == "subset" and f_family:
            exists_in_asar = (
                source.mode == "asar"
                and source.asar_archive is not None
                and source.asar_archive.get_entry(f_rel) is not None
            )
            if not exists_in_asar:
                subset_css_specs.append((f_rel, f_family))
    css_patch = _inject_subset_font_css(source, subset_css_specs)
    if css_patch is not None:
        extra_blobs.append(css_patch)
    extra_blobs.extend(jump_updates)

    for rel, payload in extra_blobs:
        key = rel.lower()
        unpacked_flag = source.mode == "loose"
        if source.mode == "asar" and source.asar_archive is not None:
            existing = source.asar_archive.get_entry(rel)
            if existing is not None:
                canonical_names[key] = existing.path
                unpacked_flag = existing.unpacked
            else:
                canonical_names[key] = rel
        else:
            canonical_names[key] = rel
        changed_entries[key] = (payload, unpacked_flag)

    if not changed_entries:
        raise RuntimeError(
            "No modified TyranoScript slots, patched fonts, staged UI assets, or scene-jump files detected"
        )

    out_patch_dir.mkdir(parents=True, exist_ok=True)
    artifacts: List[Dict[str, object]] = []
    container_entries: List[Dict[str, object]] = []

    for key in sorted(changed_entries.keys()):
        rel = canonical_names[key]
        payload, unpacked_flag = changed_entries[key]
        if source.mode == "asar" and source.asar_archive is not None and not unpacked_flag:
            patch_rel = f"files/asar/{rel}"
            dst = out_patch_dir / Path(*patch_rel.split("/"))
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(payload)
            exists_in_asar = source.asar_archive.get_entry(rel) is not None
            container_entries.append(
                {
                    "patch_rel": patch_rel,
                    "entry_path": rel,
                    "action": "replace" if exists_in_asar else "add",
                    "sha256": sha256_bytes(payload),
                    "bytes": len(payload),
                }
            )
        else:
            if source.mode == "asar" and unpacked_flag:
                install_rel = f"{source.asar_rel}.unpacked/{rel}"
            else:
                install_rel = _prepend_prefix(rel, source.loose_root_rel)
            patch_rel = f"files/{install_rel}"
            dst = out_patch_dir / Path(*patch_rel.split("/"))
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(payload)
            orig_exists = (game_dir / Path(*install_rel.split("/"))).is_file()
            artifacts.append(
                {
                    "kind": "replace_file",
                    "patch_rel": patch_rel,
                    "install_rel": install_rel,
                    "action": "replace" if orig_exists else "add",
                    "sha256": sha256_bytes(payload),
                    "bytes": len(payload),
                }
            )

    container_patches: List[Dict[str, object]] = []
    if container_entries:
        container_patches.append(
            {
                "target_rel": source.asar_rel,
                "format": "asar",
                "entries": container_entries,
            }
        )

    created_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    manifest: Dict[str, object] = {
        "schema": 1,
        "format": "papercup-delta-patch",
        "engine": "tyrano",
        "adapter": "tyranoscript-asar",
        "created_at": created_at,
        "summary": {
            "mode": source.mode,
            "changed_slots": total_changed_slots,
            "container_entries": len(container_entries),
            "loose_artifacts": len(artifacts),
        },
        "artifacts": artifacts,
    }
    if container_patches:
        manifest["container_patches"] = container_patches
    if consumed_ui:
        manifest["ui_localize_handled"] = True
        manifest["ui_localize_consumed"] = consumed_ui
    if consumed_fonts:
        manifest["fonts_handled"] = True
        manifest["fonts_consumed"] = consumed_fonts
    if consumed_jump:
        manifest["scene_jump_overlay_handled"] = True
        manifest["scene_jump_overlay_consumed"] = consumed_jump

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
    manifest = build_tyrano_patch(game_dir, translated_jsonl, out_patch_dir)
    sys.stdout.write(json.dumps(manifest["summary"], ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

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
import posixpath
import re
import sys
from typing import Dict, List, Optional, Set, Tuple

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

from asar_codec import collect_tyrano_assets, normalize_rel_path, resolve_tyrano_source
from ks_parser import apply_config_tjs_translations, apply_ks_translations, build_chara_registry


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
        family_name = str(
            ent.get("css_family")
            or ent.get("family_name")
            or ent.get("private_family")
            or ent.get("base_family")
            or ""
        ).strip() or None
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


CSS_COMMENT_RE = re.compile(r"/\*.*?\*/", re.DOTALL)
CSS_FONT_FACE_BLOCK_RE = re.compile(r"@font-face\s*\{([^}]*)\}", re.IGNORECASE | re.DOTALL)
CSS_DECL_FAMILY_RE = re.compile(r"\bfont-family\s*:\s*([^;]+)", re.IGNORECASE)
CSS_DECL_WEIGHT_RE = re.compile(r"\bfont-weight\s*:\s*([^;]+)", re.IGNORECASE)
CSS_DECL_STYLE_RE = re.compile(r"\bfont-style\s*:\s*([^;]+)", re.IGNORECASE)
CSS_DECL_STRETCH_RE = re.compile(r"\bfont-stretch\s*:\s*([^;]+)", re.IGNORECASE)
CSS_URL_RE = re.compile(r"""url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)""", re.IGNORECASE)


def _read_tyrano_font_css(source: object) -> Tuple[Optional[str], str]:
    css_candidates = ("tyrano/css/font.css", "tyrano/font.css")
    asar_archive = getattr(source, "asar_archive", None)
    loose_root = getattr(source, "loose_root", None)
    for cand in css_candidates:
        if asar_archive is not None:
            ent = asar_archive.get_entry(cand)
            if ent is not None:
                return ent.path, asar_archive.read_entry(ent).decode("utf-8-sig", errors="replace")
        elif loose_root is not None:
            fp = loose_root / Path(*cand.split("/"))
            if fp.is_file() and not fp.is_symlink():
                return cand, fp.read_text(encoding="utf-8-sig", errors="replace")
    return None, ""


def _parse_active_font_faces(css_text: str, css_rel: str) -> List[Dict[str, object]]:
    """Parse active (non-commented) `@font-face` blocks from Tyrano's font.css."""
    uncommented = CSS_COMMENT_RE.sub("", css_text)
    css_dir = posixpath.dirname(normalize_rel_path(css_rel))
    faces: List[Dict[str, object]] = []
    for match in CSS_FONT_FACE_BLOCK_RE.finditer(uncommented):
        block = match.group(1)
        fam_m = CSS_DECL_FAMILY_RE.search(block)
        if not fam_m:
            continue
        raw_fam = fam_m.group(1).strip()
        if "," in raw_fam:
            raw_fam = raw_fam.split(",", 1)[0].strip()
        family = raw_fam.strip("'\"").strip()
        if not family:
            continue
        weight = (CSS_DECL_WEIGHT_RE.search(block).group(1).strip() if CSS_DECL_WEIGHT_RE.search(block) else "")
        style = (CSS_DECL_STYLE_RE.search(block).group(1).strip() if CSS_DECL_STYLE_RE.search(block) else "")
        stretch = (CSS_DECL_STRETCH_RE.search(block).group(1).strip() if CSS_DECL_STRETCH_RE.search(block) else "")

        src_rels: List[str] = []
        for url_m in CSS_URL_RE.finditer(block):
            raw_url = (url_m.group(1) or url_m.group(2) or url_m.group(3) or "").strip()
            if not raw_url or raw_url.lower().startswith(("data:", "http://", "https://")):
                continue
            clean_url = raw_url.split("?", 1)[0].split("#", 1)[0].strip()
            if not clean_url:
                continue
            joined = posixpath.normpath(posixpath.join(css_dir, clean_url)) if css_dir else posixpath.normpath(clean_url)
            joined = joined.lstrip("./")
            if joined and not joined.startswith(".."):
                src_rels.append(joined)
        faces.append(
            {
                "family": family,
                "weight": weight,
                "style": style,
                "stretch": stretch,
                "src_rels": src_rels,
            }
        )
    return faces


def _escape_css_single_quoted(value: str) -> str:
    return re.sub(r"([\\'])", lambda m: chr(92) + m.group(1), value)


def _inject_subset_font_css(
    source: object,
    subset_fonts: List[Tuple[str, str]],
    replaced_font_rels: Optional[Set[str]] = None,
) -> Optional[Tuple[str, bytes]]:
    """Wire subset fonts into Tyrano's font.css with native CSS composite `@font-face` fallback.

    For each active `@font-face` whose underlying font file is NOT already replaced in-place,
    prepends a same-family `@font-face` pointing to the subset font BEFORE the original rule.
    Per CSS Fonts reverse-order matching, Chromium renders all glyphs present in the original
    bundled font first and seamlessly falls back to the subset font only for missing glyphs
    (including hardcoded `[deffont face="..."]` / `[font face="..."]` tags).
    Also appends the standalone `@font-face` for the subset family itself (`userFace` fallback).
    """
    if not subset_fonts:
        return None
    chosen_rel, existing_text = _read_tyrano_font_css(source)
    if chosen_rel is None:
        return None

    # Compute CSS-relative prefix from css file directory back to app root
    depth = max(0, len(chosen_rel.split("/")) - 1)
    rel_root = "../" * depth
    replaced_lower = {normalize_rel_path(r).lower() for r in (replaced_font_rels or set()) if r}
    active_faces = _parse_active_font_faces(existing_text, chosen_rel)
    existing_fam_lowers = {str(face["family"]).lower() for face in active_faces}
    subset_fam_lowers = {fam.lower() for _, fam in subset_fonts}

    prepended: List[str] = []
    seen_composite: Set[Tuple[str, str, str, str, str]] = set()
    for app_rel, _sub_fam in subset_fonts:
        ext = Path(app_rel).suffix.lower()
        fmt = "woff2" if ext == ".woff2" else ("opentype" if ext == ".otf" else "truetype")
        target_app_lower = normalize_rel_path(app_rel).lower()
        for face in active_faces:
            fam = str(face["family"])
            fam_low = fam.lower()
            if fam_low in subset_fam_lowers:
                continue
            src_rels = [str(r).lower() for r in (face.get("src_rels") or [])]
            if any(r in replaced_lower for r in src_rels):
                continue
            if target_app_lower in src_rels:
                continue
            weight = str(face.get("weight") or "")
            style = str(face.get("style") or "")
            stretch = str(face.get("stretch") or "")
            dedupe_key = (fam_low, weight.lower(), style.lower(), stretch.lower(), target_app_lower)
            if dedupe_key in seen_composite:
                continue
            seen_composite.add(dedupe_key)
            lines = [
                "@font-face {",
                f"  font-family: '{_escape_css_single_quoted(fam)}';",
                f"  src: url('{rel_root}{app_rel}') format('{fmt}');",
            ]
            if weight:
                lines.append(f"  font-weight: {weight};")
            if style:
                lines.append(f"  font-style: {style};")
            if stretch:
                lines.append(f"  font-stretch: {stretch};")
            lines.append("}\n")
            prepended.append("\n".join(lines))

    appended: List[str] = []
    for app_rel, fam in subset_fonts:
        if fam.lower() in existing_fam_lowers:
            continue
        existing_fam_lowers.add(fam.lower())
        ext = Path(app_rel).suffix.lower()
        fmt = "woff2" if ext == ".woff2" else ("opentype" if ext == ".otf" else "truetype")
        appended.append(
            f"\n@font-face {{\n"
            f"  font-family: '{_escape_css_single_quoted(fam)}';\n"
            f"  src: url('{rel_root}{app_rel}') format('{fmt}');\n"
            f"}}\n"
        )

    if not prepended and not appended:
        return None
    parts: List[str] = []
    if prepended:
        parts.append("\n".join(p.rstrip() for p in prepended) + "\n\n")
    parts.append(existing_text.rstrip() + "\n")
    if appended:
        parts.append("".join(appended))
    updated_css = "".join(parts)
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

    # Discover active custom `@font-face` families declared in Tyrano's font.css so Config.tjs
    # `userFace` keeps leading custom webfonts ahead of the subset fallback family.
    font_css_rel, font_css_text = _read_tyrano_font_css(source)
    active_css_families: Set[str] = (
        {str(face["family"]) for face in _parse_active_font_faces(font_css_text, font_css_rel)}
        if font_css_rel is not None
        else set()
    )

    # Decode all .ks scripts once to build the cross-file [chara_new] / dynamic-jname registry
    decoded_assets: List[Tuple[object, str, bool]] = []
    ks_texts: List[Tuple[str, str]] = []
    for asset in assets:
        raw = asset.read_bytes()
        if not raw or b"\x00" in raw:
            continue
        text, has_bom = decode_with_bom(raw)
        decoded_assets.append((asset, text, has_bom))
        if asset.kind == "ks":
            ks_texts.append((asset.rel_path, text))
    chara_registry = build_chara_registry(ks_texts)

    # Collect modified internal app-relative files
    changed_entries: Dict[str, Tuple[bytes, bool]] = {}  # lower_rel -> (bytes, is_unpacked_on_disk)
    canonical_names: Dict[str, str] = {}
    total_changed_slots = 0

    for asset, text, has_bom in decoded_assets:
        file_edits = by_file.get(asset.rel_path.lower(), {})
        if not file_edits and not (asset.kind == "ks" and name_map) and not (asset.kind == "config" and font_family):
            continue
        if asset.kind == "ks":
            updated_text, changed = apply_ks_translations(
                asset.rel_path,
                text,
                file_edits,
                name_map=name_map,
                chara_registry=chara_registry,
            )
        else:
            updated_text, changed = apply_config_tjs_translations(
                asset.rel_path,
                text,
                file_edits,
                font_family=font_family,
                protected_families=active_css_families,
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
    replaced_font_rels: Set[str] = set()
    extra_blobs: List[Tuple[str, bytes]] = list(ui_updates)
    for f_rel, f_bytes, f_family, f_mode in font_updates:
        extra_blobs.append((f_rel, f_bytes))
        exists_in_game = (
            (source.mode == "asar" and source.asar_archive is not None and source.asar_archive.get_entry(f_rel) is not None)
            or (source.mode == "loose" and source.loose_root is not None and (source.loose_root / Path(*f_rel.split("/"))).is_file())
        )
        if f_mode == "subset" and f_family and not exists_in_game:
            subset_css_specs.append((f_rel, f_family))
        else:
            replaced_font_rels.add(f_rel)
    css_patch = _inject_subset_font_css(source, subset_css_specs, replaced_font_rels=replaced_font_rels)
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

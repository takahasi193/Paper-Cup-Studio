#!/usr/bin/env python3
"""CatSystem2 (.int KIF + .cst CatScene + .fes UI + .hg3 UI art + startup.xml font) delta patch builder.

Usage:
  python build_patch.py <game_dir> <translated.jsonl> <out_patch_dir>

Delivers minimal delta replacement archives (only modified script `.int` archives such as
`scene.int` / `fes.int`, plus any `.int` image archives whose `.hg3` entries have staged
localized UI PNG frames, preserving original KIF encryption & `vcode` via fast raw-copy repack),
updates `config/startup.xml` font face when present, and emits Win32 proxy DLL hook metadata
(`codepage=54936`, `charset=134`) for Path A GB18030 or switches cleanly to Path B CP932 when
`PAPERCUP_CHAR_REMAP_PATH` is present.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from typing import Dict, List, Optional, Set, Tuple

import cst_codec
import fes_codec
import hg3_codec
import kif_codec

DEFAULT_ZH_FONT = "Microsoft YaHei"
_HG3_FRAME_PNG_RE = re.compile(r"^(.+)#(\d+)\.png$", re.IGNORECASE)
_HG3_BARE_PNG_RE = re.compile(r"^([^#]+)\.png$", re.IGNORECASE)
_AUDIO_VIDEO_ARCHIVE_RE = re.compile(r"^(?:pcm|bgm|se|voice|movie|mot|ptcl|tag)(?:$|[0-9_])", re.IGNORECASE)
_IMAGE_ARCHIVE_RE = re.compile(r"^(?:image|img|psz)(?:$|[0-9_])", re.IGNORECASE)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _is_safe_file_inside(file_path: str, allowed_root: str) -> Optional[str]:
    """Return realpath if `file_path` is a non-symlink regular file staying inside `allowed_root`."""
    try:
        if os.path.islink(file_path) or not os.path.isfile(file_path):
            return None
        real_root = os.path.realpath(allowed_root)
        real_file = os.path.realpath(file_path)
        if os.path.commonpath([real_root, real_file]) != real_root:
            return None
        return real_file
    except (OSError, ValueError):
        return None


def _parse_hg3_png_name(filename: str) -> Optional[Tuple[str, int, bool]]:
    """Parse `<stem>#<idx>.png` or `<stem>.png` -> `(stem_lower, frame_idx, is_explicit_frame)`."""
    base = os.path.basename(filename)
    m = _HG3_FRAME_PNG_RE.match(base)
    if m:
        return m.group(1).lower(), int(m.group(2)), True
    m2 = _HG3_BARE_PNG_RE.match(base)
    if m2:
        return m2.group(1).lower(), 0, False
    return None


def _collect_staged_ui_pngs(
    game_dir: str,
) -> Dict[str, Dict[int, Tuple[str, Set[str], bool]]]:
    """Discover staged localized UI PNGs for CatSystem2 `.hg3` auto-merge.

    Honors:
      1. `PAPERCUP_UI_LOCALIZE_MANIFEST` (or `<workspace>/.papercup/data/vn/ui-localize/manifest.json`)
      2. `PAPERCUP_UI_STAGED_DIR` (optional manifest.json inside it + recursive `.png` scan)
      3. `<workspace>/.papercup/data/vn/ui-localize/staged/` fallback directory if present.

    Returns `{hg3_stem_lower: {frame_idx: (png_abs_path, dedupe_install_rels, is_explicit)}}`.
    """
    ws_env = (os.environ.get("PAPERCUP_WORKSPACE") or "").strip()
    workspace = os.path.abspath(ws_env) if ws_env else os.path.abspath(game_dir)

    by_stem: Dict[str, Dict[int, Tuple[str, Set[str], bool]]] = {}

    def register_png(png_abs: str, install_rels: Set[str], name_hint: Optional[str] = None) -> None:
        parsed = _parse_hg3_png_name(name_hint) if name_hint else None
        if parsed is None:
            parsed = _parse_hg3_png_name(png_abs)
        if parsed is None:
            return
        stem_low, f_idx, is_explicit = parsed
        frame_map = by_stem.setdefault(stem_low, {})
        existing = frame_map.get(f_idx)
        if existing is not None:
            # Explicit `<stem>#0000.png` overrides bare `<stem>.png`; otherwise preserve first manifest hit
            if existing[2] and not is_explicit:
                return
            if existing[2] == is_explicit:
                existing[1].update(install_rels)
                return
        frame_map[f_idx] = (png_abs, set(install_rels), is_explicit)

    def load_manifest_file(manifest_path: str, base_root: str) -> None:
        safe_manifest = _is_safe_file_inside(manifest_path, base_root)
        if not safe_manifest:
            return
        try:
            data = json.loads(open(safe_manifest, "r", encoding="utf-8-sig").read())
        except Exception:
            return
        entries = None
        if isinstance(data, dict):
            if isinstance(data.get("entries"), list):
                entries = data["entries"]
            elif isinstance(data.get("files"), list):
                entries = data["files"]
        if not isinstance(entries, list):
            return
        manifest_dir = os.path.dirname(safe_manifest)
        for item in entries:
            if not isinstance(item, dict):
                continue
            rel = str(item.get("rel") or "").replace("\\", "/").lstrip("/").strip()
            install_rel = str(item.get("install_rel") or "").replace("\\", "/").lstrip("/").strip()
            staged_rel = str(item.get("staged_rel") or "").replace("\\", "/").lstrip("/").strip()
            candidates: List[Tuple[str, str]] = []
            if staged_rel:
                candidates.append((os.path.join(workspace, *staged_rel.split("/")), workspace))
                candidates.append((os.path.join(manifest_dir, *staged_rel.split("/")), base_root))
            if rel:
                candidates.append((os.path.join(manifest_dir, *rel.split("/")), base_root))
                candidates.append((os.path.join(manifest_dir, "files", *rel.split("/")), base_root))
            if install_rel and install_rel != rel:
                candidates.append((os.path.join(manifest_dir, *install_rel.split("/")), base_root))
                candidates.append((os.path.join(manifest_dir, "files", *install_rel.split("/")), base_root))
            resolved: Optional[str] = None
            for cand_path, cand_root in candidates:
                resolved = _is_safe_file_inside(cand_path, cand_root)
                if resolved:
                    break
            if not resolved or not resolved.lower().endswith(".png"):
                continue
            rels: Set[str] = set()
            if install_rel:
                rels.add(install_rel)
            if rel:
                rels.add(rel)
            register_png(resolved, rels, name_hint=install_rel or rel or None)

    def walk_staged_dir(root_dir: str) -> None:
        if not root_dir or os.path.islink(root_dir) or not os.path.isdir(root_dir):
            return
        real_root = os.path.realpath(root_dir)
        manifest_inside = os.path.join(real_root, "manifest.json")
        if os.path.isfile(manifest_inside):
            load_manifest_file(manifest_inside, real_root)
        for dirpath, dirnames, filenames in os.walk(real_root):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith(".") and not os.path.islink(os.path.join(dirpath, d)))
            for fname in sorted(filenames, key=lambda s: s.lower()):
                if not fname.lower().endswith(".png"):
                    continue
                fpath = os.path.join(dirpath, fname)
                safe_p = _is_safe_file_inside(fpath, real_root)
                if not safe_p:
                    continue
                rel = os.path.relpath(safe_p, real_root).replace("\\", "/")
                register_png(safe_p, {rel})

    # 1. Paper Cup persistent UI-localize manifest
    env_manifest = (os.environ.get("PAPERCUP_UI_LOCALIZE_MANIFEST") or "").strip()
    if env_manifest and os.path.isfile(env_manifest):
        real_ws = os.path.realpath(workspace)
        real_mf = os.path.realpath(env_manifest)
        try:
            in_ws = os.path.commonpath([real_ws, real_mf]) == real_ws
        except ValueError:
            in_ws = False
        m_root = real_ws if in_ws else os.path.dirname(real_mf)
        load_manifest_file(env_manifest, m_root)
    else:
        default_manifest = os.path.join(workspace, ".papercup", "data", "vn", "ui-localize", "manifest.json")
        if os.path.isfile(default_manifest):
            load_manifest_file(default_manifest, workspace)

    # 2. Explicit PAPERCUP_UI_STAGED_DIR override (if set)
    env_staged_dir = (os.environ.get("PAPERCUP_UI_STAGED_DIR") or "").strip()
    if env_staged_dir and os.path.isdir(env_staged_dir):
        walk_staged_dir(env_staged_dir)

    # 3. Workspace `.papercup/data/vn/ui-localize/staged/` fallback directory
    default_staged_dir = os.path.join(workspace, ".papercup", "data", "vn", "ui-localize", "staged")
    if os.path.isdir(default_staged_dir):
        walk_staged_dir(default_staged_dir)

    return by_stem


def _load_char_remap() -> Optional[Dict[str, str]]:
    remap_path = (os.environ.get("PAPERCUP_CHAR_REMAP_PATH") or "").strip()
    if not remap_path or not os.path.isfile(remap_path):
        return None
    try:
        data = json.loads(open(remap_path, "r", encoding="utf-8").read())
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


def _load_translations(jsonl_path: str) -> Tuple[Dict[str, str], Dict[str, str]]:
    by_id: Dict[str, str] = {}
    name_map: Dict[str, str] = {}
    with open(jsonl_path, "r", encoding="utf-8-sig") as fh:
        for line in fh:
            s = line.strip()
            if not s:
                continue
            row = json.loads(s)
            if not isinstance(row, dict):
                continue
            rid = str(row.get("id") or "").strip()
            src = str(row.get("source") or "")
            raw_tgt = row.get("target")
            if raw_tgt is None or raw_tgt == "":
                raw_tgt = row.get("translation")
            if raw_tgt is None or raw_tgt == "":
                continue
            tgt = str(raw_tgt)
            if rid:
                by_id[rid] = tgt
            if row.get("kind") == "name" and src and tgt != src:
                name_map[src] = tgt
    return by_id, name_map


def _detect_xml_encoding(xml_bytes: bytes) -> Optional[Tuple[str, str]]:
    """Decode XML bytes respecting UTF-8 BOM, XML encoding declaration, UTF-8, and CP932."""
    candidates: List[str] = []
    if xml_bytes.startswith(b"\xef\xbb\xbf"):
        candidates.append("utf-8-sig")
    else:
        m = re.search(rb'encoding\s*=\s*["\']([A-Za-z0-9._-]+)["\']', xml_bytes[:256], re.IGNORECASE)
        if m:
            declared = m.group(1).decode("ascii", errors="ignore").strip().lower()
            alias_map = {
                "shift_jis": "cp932",
                "shift-jis": "cp932",
                "sjis": "cp932",
                "x-sjis": "cp932",
                "ms932": "cp932",
                "windows-31j": "cp932",
                "cp932": "cp932",
                "utf-8": "utf-8",
                "utf8": "utf-8",
                "gbk": "gbk",
                "cp936": "gbk",
                "gb2312": "gbk",
                "gb18030": "gb18030",
            }
            candidates.append(alias_map.get(declared, declared))
    for fb in ("utf-8", "cp932"):
        if fb not in candidates:
            candidates.append(fb)

    for enc in candidates:
        try:
            return xml_bytes.decode(enc, errors="strict"), enc
        except (UnicodeDecodeError, LookupError):
            continue
    return None


_NUMERIC_XML_VALUE_RE = re.compile(r"^[+-]?\d+(?:\.\d+)?$")


def _patch_startup_xml_font(xml_bytes: bytes, font_face: str) -> Optional[bytes]:
    """Update <FONT> face declarations in CatSystem2 config/startup.xml for CJK coverage."""
    decoded = _detect_xml_encoding(xml_bytes)
    if decoded is None:
        return None
    text, detected_enc = decoded

    def _replace_non_numeric_tag(m: re.Match[str]) -> str:
        val = m.group(2).strip()
        if not val or _NUMERIC_XML_VALUE_RE.match(val):
            return m.group(0)
        return f"{m.group(1)}{font_face}{m.group(3)}"

    def _patch_font_block(block_match: re.Match[str]) -> str:
        block = block_match.group(0)
        return re.sub(
            r"(<(f\d+)\b[^>]*>)([^<]+)(</\2>)",
            lambda m: (
                m.group(0)
                if not m.group(3).strip() or _NUMERIC_XML_VALUE_RE.match(m.group(3).strip())
                else f"{m.group(1)}{font_face}{m.group(4)}"
            ),
            block,
            flags=re.IGNORECASE,
        )

    # 1. Patch <f00>/<f01>/... face tags inside <FONT>...</FONT> blocks
    updated = re.sub(
        r"<FONT\b[^>]*>.*?</FONT>",
        _patch_font_block,
        text,
        flags=re.IGNORECASE | re.DOTALL,
    )
    # 2. Patch non-numeric <font>...</font> values (never corrupt numeric indices like <font>0</font>)
    updated = re.sub(
        r"(<font\b[^>]*>)([^<]+)(</font>)",
        _replace_non_numeric_tag,
        updated,
        flags=re.IGNORECASE,
    )
    # 3. Patch explicit Japanese font face <name> tags (e.g. <FONT><name>MS Gothic</name></FONT>)
    updated = re.sub(
        r"(<name\b[^>]*>)([^<]*(?:ゴシック|明朝|Gothic|Mincho|Meiryo|Yu |MS )[^<]*)(</name>)",
        lambda m: f"{m.group(1)}{font_face}{m.group(3)}",
        updated,
        flags=re.IGNORECASE,
    )
    if updated == text:
        return None
    try:
        return updated.encode(detected_enc, errors="strict")
    except UnicodeEncodeError:
        return None


def _build_papercup_patch_ini(codepage: int, charset: int, font_face: str) -> bytes:
    lines = [
        "[patch]",
        f"codepage={codepage}",
        f"charset={charset}",
        f"font_name={font_face}",
        "force_font_name=1",
        "enable_width_compat=1",
        "",
    ]
    return "\r\n".join(lines).encode("ascii")


def build_patch(game_dir: str, translated_jsonl: str, out_patch_dir: str) -> Dict[str, object]:
    game_dir = os.path.abspath(game_dir)
    out_patch_dir = os.path.abspath(out_patch_dir)
    os.makedirs(out_patch_dir, exist_ok=True)

    by_id, name_map = _load_translations(translated_jsonl)
    staged_ui_by_stem = _collect_staged_ui_pngs(game_dir)
    if not by_id and not name_map and not staged_ui_by_stem:
        raise ValueError("No translated rows found in translated JSONL")

    char_remap = _load_char_remap()
    explicit_enc = (os.environ.get("PAPERCUP_TARGET_ENCODING") or "").strip().lower()
    if char_remap:
        target_encoding = "cp932"
        use_path_a = False
    elif explicit_enc:
        target_encoding = explicit_enc
        use_path_a = target_encoding in ("gb18030", "gbk", "cp936")
    else:
        target_encoding = "gb18030"
        use_path_a = True

    engine_root, vcode, exe_rel = kif_codec.find_game_engine_root_and_vcode(game_dir)
    artifacts: List[Dict[str, object]] = []
    changed_files: List[str] = []
    total_changed_slots = 0
    total_merged_ui_hg3 = 0
    merged_ui_install_rels: Set[str] = set()

    def emit_artifact(install_rel: str, data: bytes, kind: str, action: str) -> None:
        install_rel = install_rel.replace("\\", "/").lstrip("/")
        patch_rel = f"files/{install_rel}"
        dst_abs = os.path.join(out_patch_dir, *patch_rel.split("/"))
        os.makedirs(os.path.dirname(dst_abs), exist_ok=True)
        with open(dst_abs, "wb") as fh:
            fh.write(data)
        artifacts.append(
            {
                "kind": kind,
                "patch_rel": patch_rel,
                "install_rel": install_rel,
                "action": action,
                "sha256": _sha256_bytes(data),
                "bytes": len(data),
            }
        )
        changed_files.append(install_rel)

    # 1. Patch KIF (.int) archives: scripts (.cst / .fes) AND staged localized UI images (.png -> .hg3 -> *.int)
    if os.path.isdir(engine_root):
        for fname in sorted(os.listdir(engine_root), key=lambda s: s.lower()):
            if not fname.lower().endswith(".int"):
                continue
            stem = os.path.splitext(fname)[0].lower()
            is_audio_video = bool(_AUDIO_VIDEO_ARCHIVE_RE.match(stem))
            is_image_archive = bool(_IMAGE_ARCHIVE_RE.match(stem))
            is_script_candidate = not is_audio_video and not is_image_archive
            # Never scan pure audio/video archives
            if is_audio_video:
                continue
            # Skip image archives completely when no staged UI PNGs exist (fast path)
            if is_image_archive and not staged_ui_by_stem:
                continue
            arc_abs = os.path.join(engine_root, fname)
            if not os.path.isfile(arc_abs):
                continue
            try:
                arc = kif_codec.KifArchive(arc_abs, vcode=vcode)
            except Exception:
                continue

            has_cst = is_script_candidate and any(e.name.lower().endswith(".cst") for e in arc.entries)
            has_fes = is_script_candidate and any(e.name.lower().endswith(".fes") for e in arc.entries)
            matching_hg3_entries = (
                [
                    e
                    for e in arc.entries
                    if e.name.lower().endswith(".hg3")
                    and os.path.splitext(e.name)[0].lower() in staged_ui_by_stem
                ]
                if staged_ui_by_stem
                else []
            )
            if not has_cst and not has_fes and not matching_hg3_entries:
                continue

            arc_replacements: Dict[str, bytes] = {}
            arc_changed_slots = 0
            arc_changed_hg3 = 0

            # Pass 1a: apply script translations (.cst / .fes)
            if (has_cst or has_fes) and (by_id or name_map):
                for ent in arc.entries:
                    low = ent.name.lower()
                    if low.endswith(".cst"):
                        raw = arc.read_entry(ent)
                        file_rel = f"{stem}/{ent.name}"
                        try:
                            patched_raw, chg = cst_codec.patch_cst_bytes(
                                file_rel,
                                raw,
                                by_id,
                                name_map,
                                source_encoding="cp932",
                                target_encoding=target_encoding,
                                char_remap=char_remap,
                                reencode_untouched=use_path_a,
                            )
                            if chg > 0:
                                arc_changed_slots += chg
                            if patched_raw != raw:
                                arc_replacements[ent.name] = patched_raw
                        except Exception:
                            pass
                    elif low.endswith(".fes"):
                        raw = arc.read_entry(ent)
                        file_rel = f"{stem}/{ent.name}"
                        try:
                            patched_raw, chg = fes_codec.patch_fes_bytes(
                                file_rel,
                                raw,
                                by_id,
                                target_encoding=target_encoding,
                            )
                            if chg > 0:
                                arc_changed_slots += chg
                            if patched_raw != raw:
                                arc_replacements[ent.name] = patched_raw
                        except Exception:
                            pass

            # Pass 1b: auto-merge staged localized UI PNG frames into matching .hg3 entries
            for ent in matching_hg3_entries:
                hg3_stem_low = os.path.splitext(ent.name)[0].lower()
                staged_frames = staged_ui_by_stem.get(hg3_stem_low)
                if not staged_frames:
                    continue
                try:
                    orig_hg3 = arc.read_entry(ent)
                    _ver, frames = hg3_codec.parse_hg3_frames(orig_hg3)
                except Exception:
                    continue
                frame_count = len(frames)
                frame_replacements: Dict[int, Tuple[int, int, bytes]] = {}
                consumed_rels: Set[str] = set()
                for f_idx, (png_abs, rels, _is_explicit) in sorted(staged_frames.items()):
                    if f_idx < 0 or f_idx >= frame_count:
                        continue
                    try:
                        w, h, rgba = hg3_codec.decode_rgba_png(open(png_abs, "rb").read())
                    except Exception:
                        continue
                    frame_replacements[f_idx] = (w, h, rgba)
                    consumed_rels.update(rels)
                if not frame_replacements:
                    continue
                rebuilt_hg3 = hg3_codec.rebuild_hg3_bytes(orig_hg3, frame_replacements)
                arc_replacements[ent.name] = rebuilt_hg3
                arc_changed_hg3 += 1
                merged_ui_install_rels.update(consumed_rels)

            if arc_changed_slots <= 0 and arc_changed_hg3 <= 0:
                continue

            total_changed_slots += arc_changed_slots
            total_merged_ui_hg3 += arc_changed_hg3
            install_rel = os.path.relpath(arc_abs, game_dir).replace("\\", "/")
            patch_rel = f"files/{install_rel}"
            dst_abs = os.path.join(out_patch_dir, *patch_rel.split("/"))
            # Fast stream raw-copy repack (copies untouched encrypted entries verbatim without decrypt/re-encrypt)
            out_size, out_sha256 = kif_codec.repack_kif_archive(
                arc,
                dst_abs,
                arc_replacements,
                vcode=vcode,
            )
            artifacts.append(
                {
                    "kind": "replace_archive",
                    "patch_rel": patch_rel,
                    "install_rel": install_rel,
                    "action": "replace",
                    "sha256": out_sha256,
                    "bytes": out_size,
                    "changed_files": len(arc_replacements),
                }
            )
            changed_files.append(install_rel)

    # 2. Patch loose disk scripts if present
    for subdir, ext in (("scene", ".cst"), ("fes", ".fes")):
        dpath = os.path.join(engine_root, subdir)
        if not os.path.isdir(dpath):
            continue
        for fname in sorted(os.listdir(dpath), key=lambda s: s.lower()):
            if not fname.lower().endswith(ext):
                continue
            fpath = os.path.join(dpath, fname)
            if not os.path.isfile(fpath):
                continue
            raw = open(fpath, "rb").read()
            file_rel = f"{subdir}/{fname}"
            if ext == ".cst":
                patched_raw, chg = cst_codec.patch_cst_bytes(
                    file_rel,
                    raw,
                    by_id,
                    name_map,
                    source_encoding="cp932",
                    target_encoding=target_encoding,
                    char_remap=char_remap,
                    reencode_untouched=use_path_a,
                )
            else:
                patched_raw, chg = fes_codec.patch_fes_bytes(
                    file_rel, raw, by_id, target_encoding=target_encoding
                )
            if chg > 0:
                total_changed_slots += chg
                install_rel = os.path.relpath(fpath, game_dir).replace("\\", "/")
                emit_artifact(install_rel, patched_raw, "replace_file", "replace")

    if total_changed_slots == 0 and total_merged_ui_hg3 == 0:
        raise ValueError("No CatSystem2 script or UI HG-3 entries were modified by translated JSONL or staged UI assets")

    # 3. Optional config/startup.xml font face update for CJK display
    startup_xml = os.path.join(engine_root, "config", "startup.xml")
    if use_path_a and os.path.isfile(startup_xml):
        patched_xml = _patch_startup_xml_font(open(startup_xml, "rb").read(), DEFAULT_ZH_FONT)
        if patched_xml is not None:
            xml_rel = os.path.relpath(startup_xml, game_dir).replace("\\", "/")
            emit_artifact(xml_rel, patched_xml, "replace_file", "replace")

    # 4. Emit papercup_patch.ini (and prebuilt Win32 proxy DLL when available) alongside target EXE for Path A GB18030
    hook_meta: Dict[str, object]
    if use_path_a:
        exe_dir_rel = os.path.dirname(exe_rel).replace("\\", "/") if exe_rel else os.path.relpath(engine_root, game_dir).replace("\\", "/")
        if exe_dir_rel in ("", "."):
            ini_install_rel = "papercup_patch.ini"
        else:
            ini_install_rel = f"{exe_dir_rel}/papercup_patch.ini"
        ini_bytes = _build_papercup_patch_ini(54936, 134, DEFAULT_ZH_FONT)
        emit_artifact(ini_install_rel, ini_bytes, "hook_config", "add")

        exe_arch = "x86"
        if exe_rel:
            exe_abs = os.path.join(game_dir, *exe_rel.split("/"))
            if os.path.isfile(exe_abs):
                exe_arch = kif_codec.detect_pe_arch(exe_abs)

        proxy_bundled = False
        proxy_dir = (os.environ.get("PAPERCUP_WIN32_PROXY_DIR") or "").strip()
        if proxy_dir and os.path.isdir(proxy_dir):
            dll_src = os.path.join(proxy_dir, exe_arch, "version.dll")
            if os.path.isfile(dll_src):
                dll_install_rel = "version.dll" if exe_dir_rel in ("", ".") else f"{exe_dir_rel}/version.dll"
                emit_artifact(dll_install_rel, open(dll_src, "rb").read(), "hook_proxy", "add")
                proxy_bundled = True

        hook_meta = {
            "needed": True,
            "mode": "win32_proxy",
            "phase": "phase2_proxy_bundled" if proxy_bundled else "phase1_config_ready",
            "codepage": 54936,
            "charset": 134,
            "font_name": DEFAULT_ZH_FONT,
            "force_font_name": True,
            "enable_width_compat": True,
            "config_file": ini_install_rel,
            "target_exe": exe_rel,
            "target_arch": exe_arch,
            **({"proxy_dll": "version.dll"} if proxy_bundled else {}),
            "note": "CatSystem2 Path A: GB18030 script encoding with Win32 proxy codepage=54936 & Microsoft YaHei.",
        }
    else:
        hook_meta = {
            "needed": False,
            "mode": "none",
            "phase": "phase1_config_ready",
            "target_exe": exe_rel,
            "note": "CatSystem2 Path B: CP932 with sjis_fullwidth_slots font remapping.",
        }

    manifest: Dict[str, object] = {
        "schema": 1,
        "format": "papercup-delta-patch",
        "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "engine": "catsystem2",
        "strategy": "replace_archive_delta",
        "encoding": {
            "source_detected": "cp932",
            "target": target_encoding,
        },
        "hook": hook_meta,
        "changed_files": changed_files,
        "artifacts": artifacts,
    }
    if merged_ui_install_rels:
        consumed_ui = sorted(merged_ui_install_rels)
        manifest["ui_localize_handled"] = True
        manifest["ui_localize_consumed"] = consumed_ui
        manifest["merged_ui_install_rels"] = consumed_ui
    manifest_path = os.path.join(out_patch_dir, "patch_manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
        fh.write("\n")

    return {
        "ok": True,
        "engine": "catsystem2",
        "changed_slots": total_changed_slots,
        "merged_ui_hg3": total_merged_ui_hg3,
        "merged_ui_pngs": len(merged_ui_install_rels),
        "artifacts": len(artifacts),
        "manifest_path": manifest_path,
    }


def main(argv: List[str]) -> int:
    if len(argv) != 4:
        sys.stderr.write("Usage: build_patch.py <game_dir> <translated.jsonl> <out_patch_dir>\n")
        return 2
    res = build_patch(argv[1], argv[2], argv[3])
    print(json.dumps(res, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

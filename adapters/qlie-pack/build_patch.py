#!/usr/bin/env python3
"""Paper Cup v2 GameAdapter build_patch phase for QLIE / IMOSURUME (.pack FilePackVer3.1).

Usage:
  build_patch.py <game_dir> <translated.jsonl> <out_patch_dir>

Builds an isolated additive overlay patch without mutating original archives or executables:
- Modified scripts, font list, and staged localized UI assets -> packed as plain entries into
  the next non-colliding numeric overlay pack (e.g. GameData/data8.pack) with rebuilt HashVer1.4.
- `System/etc/Game.txt` -> emitted as a loose file preserving BOTH translated KV captions AND
  Chinese font directives (read via CreateFileW before archive lookup at runtime).
- Optional workspace patched fonts (`.papercup/data/vn/fonts/manifest.json`) are merged cleanly.
"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
from typing import Callable, Dict, List, Optional, Set, Tuple

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

import qlie_pack as QP  # noqa: E402
import qlie_text as QT  # noqa: E402

GAME_CFG_LOWER = "system/etc/game.txt"
FONT_LIST_LOWER = "avg/imoscripter_fontlist.txt"


def _resolve_target_font() -> str:
    return (
        os.environ.get("PAPERCUP_QLIE_FONT", "").strip()
        or os.environ.get("PAPERCUP_FONT_FAMILY", "").strip()
        or "Microsoft YaHei"
    )


def _prepend_rel(rel_path: str, prefix: str) -> str:
    norm = QP.normalize_rel_path(rel_path)
    if not prefix:
        return norm
    pref_low = prefix.lower()
    norm_low = norm.lower()
    if norm_low == pref_low or norm_low.startswith(pref_low + "/"):
        return norm
    return f"{prefix}/{norm}"


def _strip_prefix(rel_path: str, prefix: str) -> str:
    norm = QP.normalize_rel_path(rel_path)
    if not prefix:
        return norm
    pref_low = prefix.lower()
    norm_low = norm.lower()
    if norm_low.startswith(pref_low + "/"):
        return norm[len(prefix) + 1 :]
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


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class PackStore:
    """Read-only view of QLIE packs (higher numeric packs first, matching runtime priority)."""

    def __init__(self, engine_root: Path, pack_dir: Path):
        self.engine_root = engine_root
        self.pack_dir = pack_dir
        self.files: Dict[str, Callable[[], bytes]] = {}
        self.lower_map: Dict[str, str] = {}
        self.packs: List[Path] = []

        disk_packs = [
            p
            for p in pack_dir.iterdir()
            if p.name.lower().endswith(".pack") and QP.looks_like_qlie_pack(p)
        ]
        for p in sorted(disk_packs, key=lambda x: QP.pack_order_key(x.name), reverse=True):
            try:
                _meta, entries = QP.load_entries(p)
            except Exception as exc:  # pragma: no cover
                sys.stderr.write(f"[qlie:build_patch] skip {p.name}: {exc}\n")
                continue
            self.packs.append(p)
            for name, getter in entries.items():
                low = name.lower()
                if low not in self.lower_map:
                    self.lower_map[low] = name
                    self.files[name] = getter

    def canonical_name(self, name: str) -> Optional[str]:
        return self.lower_map.get(name.replace("\\", "/").lower())

    def read(self, name: str) -> Optional[bytes]:
        low = name.replace("\\", "/").lower()
        if low == GAME_CFG_LOWER:
            for cand in (name, "System/etc/Game.txt", "system/etc/game.txt"):
                loose = self.engine_root / cand
                if loose.is_file() and not loose.is_symlink():
                    return loose.read_bytes()
        canon = self.lower_map.get(low)
        if canon is not None:
            return self.files[canon]()
        loose = self.engine_root / name.replace("\\", "/")
        if loose.is_file() and not loose.is_symlink():
            return loose.read_bytes()
        return None

    def exists(self, name: str) -> bool:
        low = name.replace("\\", "/").lower()
        if low in self.lower_map:
            return True
        loose = self.engine_root / name.replace("\\", "/")
        return loose.is_file() and not loose.is_symlink()


def apply_rows(text: str, mode: str, edits: Dict[int, Dict[int, str]]) -> Tuple[str, int]:
    lines, eol = QT.split_lines_with_eol(text)
    changed_slots = 0
    for line_no, per_ord in edits.items():
        idx = line_no - 1
        if idx < 0 or idx >= len(lines):
            continue
        raw = lines[idx]
        toks = QT.iter_kv_tokens(raw) if mode == "kv" else QT.iter_tokens(raw)
        if not toks:
            continue
        new_line = raw
        for ord_ in sorted(per_ord, reverse=True):
            if ord_ >= len(toks):
                continue
            tok = toks[ord_]
            start = int(tok["start"])  # type: ignore[arg-type]
            end = int(tok["end"])  # type: ignore[arg-type]
            new_line = new_line[:start] + per_ord[ord_] + new_line[end:]
            changed_slots += 1
        lines[idx] = new_line
    return eol.join(lines), changed_slots


def patch_name_lines(text: str, name_map: Dict[str, str]) -> Tuple[str, int]:
    lines, eol = QT.split_lines_with_eol(text)
    changed = 0
    for i, raw in enumerate(lines):
        s = raw.strip()
        if not (s.startswith("\u3010") and s.endswith("\u3011") and len(s) > 2):
            continue
        inner = s[1:-1]
        if inner in name_map:
            lead = len(raw) - len(raw.lstrip())
            lines[i] = raw[:lead] + "\u3010" + name_map[inner] + "\u3011"
            changed += 1
    return eol.join(lines), changed


def force_font_lines(text: str, font: str) -> str:
    lines, eol = QT.split_lines_with_eol(text)
    for i, raw in enumerate(lines):
        if "=" not in raw:
            continue
        left, right = raw.split("=", 1)
        key = left.strip().lower()
        if (key == "defaultfont" or (key.startswith("font[") and key.endswith(".name"))) and right.strip():
            lines[i] = f"{left}={font}"
    return eol.join(lines)


def _strip_pack_asset_prefix(rel: str) -> str:
    norm = QP.normalize_rel_path(rel)
    for prefix in ("GameData/", "data/"):
        if norm.lower().startswith(prefix.lower()) and norm[len(prefix) :]:
            return norm[len(prefix) :]
    return norm


def collect_staged_ui_assets(
    workspace_dir: Optional[Path],
    store: PackStore,
    engine_root_rel: str,
    game_root_rel: str,
) -> Tuple[Dict[str, bytes], List[str]]:
    """Collect staged localized UI images for packing into the QLIE overlay archive."""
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
        return {}, []

    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return {}, []

    items = (
        data.get("entries")
        or data.get("files")
        or data.get("artifacts")
        if isinstance(data, dict)
        else None
    )
    if not isinstance(items, list) or not items:
        return {}, []

    manifest_dir = manifest_path.parent
    out: Dict[str, bytes] = {}
    consumed_rels: Set[str] = set()

    for ent in items:
        if not isinstance(ent, dict):
            continue
        raw_install_str = str(
            ent.get("install_rel") or ent.get("installRel") or ent.get("target") or ""
        ).strip()
        raw_rel_str = str(ent.get("rel") or "").strip()
        raw_staged_str = str(
            ent.get("staged_rel")
            or ent.get("patched_rel")
            or ent.get("patch_rel")
            or ent.get("source")
            or ""
        ).strip()
        if not raw_install_str or not raw_staged_str:
            continue
        try:
            raw_install = QP.normalize_rel_path(raw_install_str)
            raw_rel = QP.normalize_rel_path(raw_rel_str) if raw_rel_str else ""
            raw_staged = QP.normalize_rel_path(raw_staged_str)
        except ValueError:
            continue
        if not raw_install or not raw_staged:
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

        local_install = _strip_pack_asset_prefix(
            _strip_prefix(_strip_prefix(raw_install, game_root_rel), engine_root_rel)
        )
        local_rel = (
            _strip_pack_asset_prefix(
                _strip_prefix(_strip_prefix(raw_rel, game_root_rel), engine_root_rel)
            )
            if raw_rel
            else ""
        )
        if local_install.lower() == GAME_CFG_LOWER:
            continue

        target_name = (
            store.canonical_name(local_install)
            or (store.canonical_name(local_rel) if local_rel else None)
            or local_install
        )
        out[target_name] = src_file.read_bytes()
        consumed_rels.add(raw_install)
        if raw_rel:
            consumed_rels.add(raw_rel)

    return out, sorted(consumed_rels)


def collect_patched_fonts(
    workspace_dir: Optional[Path],
    game_dir: Path,
    engine_root: Path,
    store: PackStore,
    engine_root_rel: str,
    game_root_rel: str,
) -> Tuple[Dict[str, bytes], List[Tuple[str, Path, bool]], List[str]]:
    """Collect workspace patched fonts and route archive-resident fonts into the overlay .pack.

    Returns (pack_font_payloads, loose_font_specs[(install_rel, src_font, requires_proxy_load)], merged_rels).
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

    pack_font_payloads: Dict[str, bytes] = {}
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
            raw_install = QP.normalize_rel_path(install_rel_raw)
            patched_rel = QP.normalize_rel_path(patched_rel_raw)
        except ValueError:
            continue
        if not raw_install:
            continue

        engine_local_rel = _strip_prefix(_strip_prefix(raw_install, game_root_rel), engine_root_rel)
        install_rel = _strip_prefix(raw_install, game_root_rel)
        if engine_root_rel and not (game_dir / install_rel).is_file():
            install_rel = _prepend_rel(engine_local_rel, engine_root_rel)

        canon_in_pack = store.canonical_name(engine_local_rel)
        mode = str(entry.get("mode", "")).strip().lower()
        if mode == "subset":
            targets_existing = (
                (game_dir / install_rel).is_file()
                or (engine_root / engine_local_rel).is_file()
                or (canon_in_pack is not None)
            )
            if not targets_existing:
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

        if not requires_proxy_load and not exists_loose_on_disk and canon_in_pack is not None:
            pack_font_payloads[canon_in_pack] = src_font.read_bytes()
        else:
            loose_font_specs.append((install_rel, src_font, requires_proxy_load))

        seen_targets.add(dedupe_key)
        merged_rels.append(install_rel)
        if raw_install.lower() != install_rel.lower():
            merged_rels.append(raw_install)

    return pack_font_payloads, loose_font_specs, sorted(set(merged_rels))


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


def collect_scene_jump_overlay(
    store: PackStore,
    engine_root_rel: str,
    game_root_rel: str,
) -> Tuple[Dict[str, bytes], Optional[bytes], List[str]]:
    """Collect smoke-only scene-jump overlay files from PAPERCUP_SCENE_JUMP_OVERLAY_DIR.

    Never auto-discovers workspace directories; only active when the env var is explicitly set.
    Returns `(pack_payloads{entry_name: bytes}, loose_game_cfg_bytes_or_none, consumed_raw_rels)`.
    Because QLIE reads loose `System/etc/Game.txt` via CreateFileW before `.pack` archives,
    any staged `System/etc/Game.txt` is routed to the loose config artifact instead of being
    shadowed inside `dataN.pack`.
    """
    raw_dir = os.environ.get("PAPERCUP_SCENE_JUMP_OVERLAY_DIR", "").strip()
    if not raw_dir:
        return {}, None, []
    overlay_root = Path(raw_dir)
    if overlay_root.is_symlink() or not overlay_root.is_dir():
        return {}, None, []

    real_root = overlay_root.resolve()
    out: Dict[str, bytes] = {}
    loose_game_cfg: Optional[bytes] = None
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
                norm_raw = QP.normalize_rel_path(raw_rel)
            except ValueError:
                continue
            if not norm_raw:
                continue
            local_rel = _strip_pack_asset_prefix(
                _strip_prefix(_strip_prefix(norm_raw, game_root_rel), engine_root_rel)
            )
            if not local_rel:
                continue
            payload = safe_file.read_bytes()
            if local_rel.lower() == GAME_CFG_LOWER:
                loose_game_cfg = payload
            else:
                target_name = store.canonical_name(local_rel) or local_rel
                out[target_name] = payload
            consumed_rels.append(raw_rel)

    return out, loose_game_cfg, sorted(set(consumed_rels))


def build_qlie_patch(
    game_dir: Path,
    translated_jsonl: Path,
    out_patch_dir: Path,
) -> Dict[str, object]:
    game_dir = Path(game_dir).resolve()
    engine_root, pack_dir = QP.resolve_qlie_game_root(game_dir)
    engine_root_rel = "" if engine_root == game_dir else engine_root.relative_to(game_dir).as_posix()
    pack_dir_rel = "" if pack_dir == engine_root else pack_dir.relative_to(engine_root).as_posix()
    target_font = _resolve_target_font()

    store = PackStore(engine_root, pack_dir)
    if not store.packs:
        raise RuntimeError(f"No readable QLIE FilePackVer3.1 archives found under {pack_dir}")

    per_file: Dict[str, Dict[int, Dict[int, str]]] = {}
    name_map: Dict[str, str] = {}
    total_rows = 0

    with translated_jsonl.open("r", encoding="utf-8-sig") as fh:
        for line_no_jsonl, raw_line in enumerate(fh, start=1):
            ln = raw_line.strip()
            if not ln:
                continue
            row = json.loads(ln)
            if not isinstance(row, dict):
                raise ValueError(f"Line {line_no_jsonl} in translated JSONL is not an object")
            source = row.get("source")
            raw_target = row.get("target")
            raw_trans = row.get("translation")
            if isinstance(raw_target, str) and raw_target != "":
                target = raw_target
            elif isinstance(raw_trans, str) and raw_trans != "":
                target = raw_trans
            else:
                continue
            if isinstance(source, str) and target == source:
                continue

            name = str(row.get("file") or "").replace("\\", "/")
            if not name:
                continue
            if str(row.get("kind", "")).strip().lower() == "name":
                if isinstance(source, str) and source:
                    name_map[source] = target
                continue
            try:
                line_no = int(row.get("line") or 0)
                ord_ = int(str(row.get("id", "#0#0")).rsplit("#", 1)[-1])
            except ValueError:
                continue
            canon = store.canonical_name(name) or name
            per_file.setdefault(canon, {}).setdefault(line_no, {})[ord_] = target
            total_rows += 1

    produced_text: Dict[str, Tuple[str, str, bool]] = {}
    changed_slots = 0

    for name, edits in sorted(per_file.items(), key=lambda kv: kv[0].lower()):
        mode = QT.file_mode(name)
        if not mode:
            continue
        raw_bytes = store.read(name)
        if raw_bytes is None:
            sys.stderr.write(f"[qlie:build_patch] missing source {name}\n")
            continue
        decoded = QT.decode_text(raw_bytes)
        if decoded is None:
            continue
        text, enc, bom = decoded
        updated_text, slots = apply_rows(text, mode, edits)
        if slots > 0:
            produced_text[name] = (updated_text, enc, bom)
            changed_slots += slots

    if name_map:
        for name in sorted(store.files, key=lambda s: s.lower()):
            if QT.file_mode(name) != "script":
                continue
            if name in produced_text:
                text, enc, bom = produced_text[name]
            else:
                raw_bytes = store.read(name)
                if raw_bytes is None:
                    continue
                decoded = QT.decode_text(raw_bytes)
                if decoded is None:
                    continue
                text, enc, bom = decoded
            if not any(f"\u3010{k}\u3011" in text for k in name_map):
                continue
            new_text, count = patch_name_lines(text, name_map)
            if count > 0:
                produced_text[name] = (new_text, enc, bom)
                changed_slots += count

    # Preserve BOTH translated KV rows (e.g. window caption) AND CJK font directive on Game.txt
    cfg_payload: Optional[bytes] = None
    cfg_canon = store.canonical_name(GAME_CFG_LOWER)
    if cfg_canon is not None or store.exists("System/etc/Game.txt"):
        cfg_key = cfg_canon or "System/etc/Game.txt"
        if cfg_key in produced_text:
            cfg_text, cfg_enc, cfg_bom = produced_text.pop(cfg_key)
        else:
            raw_cfg = store.read(cfg_key)
            decoded_cfg = QT.decode_text(raw_cfg) if raw_cfg is not None else None
            cfg_text, cfg_enc, cfg_bom = decoded_cfg if decoded_cfg else ("", "utf-16-le", True)
        if cfg_text:
            patched_cfg_text = force_font_lines(cfg_text, target_font)
            if patched_cfg_text != cfg_text or cfg_key in per_file:
                cfg_payload = QT.encode_text(patched_cfg_text, cfg_enc, cfg_bom)

    font_list_canon = store.canonical_name(FONT_LIST_LOWER)
    if font_list_canon is not None:
        raw_fl = store.read(font_list_canon)
        decoded_fl = QT.decode_text(raw_fl) if raw_fl is not None else None
        if decoded_fl is not None:
            fl_text, fl_enc, fl_bom = decoded_fl
            patched_fl = force_font_lines(fl_text, target_font)
            if patched_fl != fl_text:
                produced_text[font_list_canon] = (patched_fl, fl_enc, fl_bom)

    pack_payloads: Dict[str, bytes] = {}
    for name, (txt, enc, bom) in produced_text.items():
        if name.lower() == GAME_CFG_LOWER:
            cfg_payload = QT.encode_text(force_font_lines(txt, target_font), enc, bom)
            continue
        pack_payloads[name] = QT.encode_text(txt, enc, bom)

    ws_env = os.environ.get("PAPERCUP_WORKSPACE", "").strip()
    workspace_dir = Path(ws_env).resolve() if ws_env else None
    game_root_rel_raw = os.environ.get("PAPERCUP_GAME_ROOT_REL", "").strip()
    try:
        game_root_rel = QP.normalize_rel_path(game_root_rel_raw) if game_root_rel_raw else ""
    except ValueError:
        game_root_rel = ""

    ui_payloads, consumed_ui_rels = collect_staged_ui_assets(
        workspace_dir, store, engine_root_rel, game_root_rel
    )
    pack_payloads.update(ui_payloads)

    pack_font_payloads, loose_font_specs, merged_font_rels = collect_patched_fonts(
        workspace_dir,
        game_dir,
        engine_root,
        store,
        engine_root_rel=engine_root_rel,
        game_root_rel=game_root_rel,
    )
    pack_payloads.update(pack_font_payloads)

    scene_jump_payloads, scene_jump_game_cfg, consumed_scene_jump_rels = collect_scene_jump_overlay(
        store, engine_root_rel, game_root_rel
    )
    pack_payloads.update(scene_jump_payloads)
    if scene_jump_game_cfg is not None:
        decoded_sj_cfg = QT.decode_text(scene_jump_game_cfg)
        if decoded_sj_cfg is not None:
            sj_txt, sj_enc, sj_bom = decoded_sj_cfg
            cfg_payload = QT.encode_text(force_font_lines(sj_txt, target_font), sj_enc, sj_bom)
        else:
            cfg_payload = scene_jump_game_cfg

    out_patch_dir.mkdir(parents=True, exist_ok=True)
    artifacts: List[Dict[str, object]] = []
    overlay_pack_rel = ""

    if pack_payloads:
        entries = [
            QP.make_entry(name, payload)
            for name, payload in sorted(pack_payloads.items(), key=lambda kv: kv[0].lower())
        ]
        patch_pack_name = QP.compute_next_overlay_pack_name(
            pack_dir,
            explicit_name=os.environ.get("PAPERCUP_QLIE_PATCH_PACK", ""),
        )
        local_pack_rel = f"{pack_dir_rel}/{patch_pack_name}" if pack_dir_rel else patch_pack_name
        overlay_pack_rel = _prepend_rel(local_pack_rel, engine_root_rel)
        patch_rel = f"files/{overlay_pack_rel}"
        dest = out_patch_dir / patch_rel
        info = QP.build_pack(store.packs[0], entries, dest)
        pack_bytes = dest.read_bytes()
        disk_target = game_dir / overlay_pack_rel
        artifacts.append(
            {
                "kind": "archive_overlay",
                "patch_rel": patch_rel,
                "install_rel": overlay_pack_rel,
                "action": "replace" if (not disk_target.is_symlink() and disk_target.is_file()) else "add",
                "sha256": _sha256_bytes(pack_bytes),
                "bytes": len(pack_bytes),
                "entries": info["entries"],
                **({"patched_ui_assets": len(ui_payloads)} if ui_payloads else {}),
                **({"patched_fonts": len(pack_font_payloads)} if pack_font_payloads else {}),
            }
        )

    if cfg_payload is not None:
        cfg_install_rel = _prepend_rel("System/etc/Game.txt", engine_root_rel)
        patch_rel = f"files/{cfg_install_rel}"
        dest = out_patch_dir / patch_rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(cfg_payload)
        disk_target = game_dir / cfg_install_rel
        artifacts.append(
            {
                "kind": "file",
                "patch_rel": patch_rel,
                "install_rel": cfg_install_rel,
                "action": "replace" if (not disk_target.is_symlink() and disk_target.is_file()) else "add",
                "sha256": _sha256_bytes(cfg_payload),
                "bytes": len(cfg_payload),
            }
        )

    loose_fonts_emitted = emit_loose_patched_fonts(
        game_dir,
        out_patch_dir,
        artifacts,
        loose_font_specs,
    )

    if not artifacts:
        raise RuntimeError(
            "No modified QLIE scripts, config entries, UI assets, or fonts detected; refusing to emit empty patch"
        )

    created_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    manifest: Dict[str, object] = {
        "schema": 1,
        "format": "papercup-delta-patch",
        "engine": "qlie",
        "adapter": "qlie-pack",
        "strategy": "additive-archive-override",
        "created_at": created_at,
        "summary": {
            "rows": total_rows,
            "changed_slots": changed_slots,
            "patched_scripts": len(produced_text),
            "patched_ui_assets": len(ui_payloads),
            "pack_fonts": len(pack_font_payloads),
            "loose_fonts": loose_fonts_emitted,
            "merged_fonts": len(merged_font_rels),
            "names": len(name_map),
            "overlay_pack": overlay_pack_rel,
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
        tmp_manifest.write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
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
        sys.stderr.write("Usage: build_patch.py <game_dir> <translated.jsonl> <out_patch_dir>\n")
        return 2
    game_dir = Path(argv[1]).resolve()
    translated_jsonl = Path(argv[2]).resolve()
    out_patch_dir = Path(argv[3]).resolve()
    manifest = build_qlie_patch(game_dir, translated_jsonl, out_patch_dir)
    sys.stdout.write(json.dumps(manifest["summary"], ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

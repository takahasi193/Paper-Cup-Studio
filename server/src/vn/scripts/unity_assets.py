#!/usr/bin/env python3
"""Isolated headless UnityPy bridge for Paper Cup (#162 Phase 1).

Subcommands:
  inspect <input_path>
  extract-text <input_path> <out_dir> [--filter <substring>]
  patch-text <input_file> <patch_map_json> <out_file>
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
from typing import Any, Dict, List

sys.dont_write_bytecode = True


def emit_json(payload: Dict[str, Any], exit_code: int = 0) -> int:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    return exit_code


def _err(code: str, message: str, exit_code: int = 1) -> int:
    return emit_json({"ok": False, "code": code, "message": message}, exit_code)


def _obj_name(data: Any) -> str:
    return str(getattr(data, "m_Name", "") or getattr(data, "name", ""))


def require_unitypy():
    try:
        import UnityPy  # type: ignore

        return UnityPy
    except ImportError:
        _err("UNITYPY_NOT_INSTALLED", "Python UnityPy package is not installed. Install with: pip install UnityPy", 3)
        raise SystemExit(3)


def safe_filename(name: str, path_id: int) -> str:
    cleaned = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in (name or "unnamed")).strip("._")
    return f"{cleaned or 'textasset'}_{path_id}.txt"


def decode_text_asset(data_obj: Any) -> str | None:
    raw = getattr(data_obj, "m_Script", None)
    if raw is None:
        raw = getattr(data_obj, "script", None)
    if isinstance(raw, bytes):
        if b"\x00" in raw:
            return None
        try:
            return raw.decode("utf-8")
        except UnicodeDecodeError:
            return None
    if isinstance(raw, str):
        return None if "\x00" in raw else raw
    return None


def cmd_inspect(args: argparse.Namespace) -> int:
    UnityPy = require_unitypy()
    target = Path(args.input_path).resolve()
    if not target.exists():
        return _err("NOT_FOUND", f"Input path not found: {target}")

    env = UnityPy.load(str(target))
    counts: Dict[str, int] = {}
    text_assets: List[Dict[str, Any]] = []
    fonts: List[Dict[str, Any]] = []
    tmp_fonts: List[Dict[str, Any]] = []
    mono_count = 0

    for obj in env.objects:
        tname = obj.type.name
        counts[tname] = counts.get(tname, 0) + 1
        if tname == "MonoBehaviour":
            mono_count += 1
        try:
            if tname == "TextAsset":
                data = obj.read()
                txt = decode_text_asset(data)
                if len(text_assets) < 200:
                    text_assets.append({
                        "path_id": int(obj.path_id),
                        "name": _obj_name(data),
                        "is_utf8_text": txt is not None,
                        "chars": len(txt) if txt is not None else 0,
                    })
            elif tname == "Font" and len(fonts) < 64:
                fonts.append({"path_id": int(obj.path_id), "name": _obj_name(obj.read())})
            elif tname == "MonoBehaviour" and len(tmp_fonts) < 64 and obj.serialized_type and obj.serialized_type.nodes:
                tree = obj.read_typetree()
                if any(k in tree for k in ("m_AtlasPopulationMode", "m_FaceInfo", "m_GlyphTable")):
                    tmp_fonts.append({
                        "path_id": int(obj.path_id),
                        "name": str(tree.get("m_Name", "")),
                        "atlas_population_mode": tree.get("m_AtlasPopulationMode"),
                    })
        except Exception:
            continue

    return emit_json({
        "ok": True,
        "action": "inspect",
        "input": str(target),
        "unitypy_version": getattr(UnityPy, "__version__", "unknown"),
        "object_counts": counts,
        "mono_behaviour_count": mono_count,
        "text_assets": text_assets,
        "legacy_fonts": fonts,
        "tmp_font_assets": tmp_fonts,
    })


def cmd_extract_text(args: argparse.Namespace) -> int:
    UnityPy = require_unitypy()
    target = Path(args.input_path).resolve()
    out_dir = Path(args.out_dir).resolve()
    if not target.exists():
        return _err("NOT_FOUND", f"Input path not found: {target}")
    if target == out_dir:
        return _err("UNSAFE_OUTPUT", "out_dir must differ from input_path", 2)

    out_dir.mkdir(parents=True, exist_ok=True)
    env = UnityPy.load(str(target))
    name_filter = (args.filter or "").strip().lower()
    exported: List[Dict[str, Any]] = []

    for obj in env.objects:
        if obj.type.name != "TextAsset":
            continue
        try:
            data = obj.read()
        except Exception:
            continue
        name = _obj_name(data)
        if name_filter and name_filter not in name.lower():
            continue
        txt = decode_text_asset(data)
        if txt is None or not txt.strip():
            continue
        fname = safe_filename(name, int(obj.path_id))
        (out_dir / fname).write_text(txt, encoding="utf-8", newline="\n")
        exported.append({
            "path_id": int(obj.path_id),
            "name": name,
            "file": fname,
            "chars": len(txt),
            "sha256": hashlib.sha256(txt.encode("utf-8")).hexdigest(),
        })

    manifest = {"schema": 1, "input": str(target), "exported_count": len(exported), "entries": exported}
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return emit_json({"ok": True, "action": "extract-text", "out_dir": str(out_dir), "exported_count": len(exported)})


def cmd_patch_text(args: argparse.Namespace) -> int:
    UnityPy = require_unitypy()
    in_file = Path(args.input_file).resolve()
    patch_json = Path(args.patch_map_json).resolve()
    out_file = Path(args.out_file).resolve()

    if not in_file.is_file():
        return _err("NOT_FOUND", f"Input file not found: {in_file}")
    if in_file == out_file:
        return _err("IN_PLACE_FORBIDDEN", "Refusing to overwrite original Unity asset in place", 2)
    if not patch_json.is_file():
        return _err("NOT_FOUND", f"Patch JSON not found: {patch_json}")

    patch_map = json.loads(patch_json.read_text(encoding="utf-8-sig"))
    if not isinstance(patch_map, dict):
        return _err("INVALID_PATCH_MAP", "patch_map_json must be a JSON object", 2)

    env = UnityPy.load(str(in_file))
    patched_ids: List[int] = []
    for obj in env.objects:
        if obj.type.name != "TextAsset":
            continue
        pid = int(obj.path_id)
        data = obj.read()
        name = _obj_name(data)
        new_text = patch_map.get(str(pid))
        if new_text is None and name:
            new_text = patch_map.get(name)
        if not isinstance(new_text, str):
            continue
        if hasattr(data, "m_Script"):
            data.m_Script = new_text
        else:
            data.script = new_text.encode("utf-8")
        data.save()
        patched_ids.append(pid)

    if not patched_ids:
        return _err("NO_MATCHING_TEXTASSETS", "No TextAsset entries matched patch_map_json")

    out_file.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_file.with_name(f".{out_file.name}.{os.getpid()}.tmp")
    try:
        saved_bytes = env.file.save(packer="original")
        tmp_path.write_bytes(saved_bytes)
        os.replace(tmp_path, out_file)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass

    return emit_json({
        "ok": True,
        "action": "patch-text",
        "out_file": str(out_file),
        "patched_count": len(patched_ids),
        "patched_path_ids": patched_ids,
        "bytes": len(saved_bytes),
        "sha256": hashlib.sha256(saved_bytes).hexdigest(),
    })


def main(argv: List[str]) -> int:
    parser = argparse.ArgumentParser(description="Paper Cup isolated UnityPy asset helper")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("inspect").add_argument("input_path")

    p_ext = sub.add_parser("extract-text")
    p_ext.add_argument("input_path")
    p_ext.add_argument("out_dir")
    p_ext.add_argument("--filter", default="")

    p_pat = sub.add_parser("patch-text")
    p_pat.add_argument("input_file")
    p_pat.add_argument("patch_map_json")
    p_pat.add_argument("out_file")

    ns = parser.parse_args(argv)
    handlers = {"inspect": cmd_inspect, "extract-text": cmd_extract_text, "patch-text": cmd_patch_text}
    return handlers[ns.cmd](ns)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

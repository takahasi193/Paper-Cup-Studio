#!/usr/bin/env python3
"""Isolated headless UnityPy bridge for Paper Cup (#162 Phase 1).

Subcommands:
  inspect <input_path>
      Lists TextAsset, MonoBehaviour, Font, and TMP_FontAsset entries inside a
      Unity AssetBundle / .assets file or directory without modifying anything.
  extract-text <input_path> <out_dir> [--filter <substring>]
      Exports plaintext TextAsset entries + manifest.json into an isolated <out_dir>.
  patch-text <input_file> <patch_map_json> <out_file>
      Applies TextAsset replacements from <patch_map_json> ({ "<path_id>": "<new_text>" }
      or { "<name>": "<new_text>" }) and writes the repacked bundle/assets atomically
      to <out_file> (NEVER modifies <input_file> in place).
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


def require_unitypy():
    try:
        import UnityPy  # type: ignore

        return UnityPy
    except ImportError:
        emit_json(
            {
                "ok": False,
                "code": "UNITYPY_NOT_INSTALLED",
                "message": "Python UnityPy package is not installed. Install with: pip install UnityPy",
            },
            exit_code=3,
        )
        raise SystemExit(3)


def safe_filename(name: str, path_id: int) -> str:
    cleaned = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in (name or "unnamed")).strip("._")
    if not cleaned:
        cleaned = "textasset"
    return f"{cleaned}_{path_id}.txt"


def decode_text_asset(data_obj: Any) -> str | None:
    raw = getattr(data_obj, "m_Script", None)
    if raw is None:
        raw = getattr(data_obj, "script", None)
    if raw is None:
        return None
    if isinstance(raw, bytes):
        if b"\x00" in raw:
            return None
        try:
            return raw.decode("utf-8")
        except UnicodeDecodeError:
            return None
    if isinstance(raw, str):
        if "\x00" in raw:
            return None
        return raw
    return None


def cmd_inspect(args: argparse.Namespace) -> int:
    UnityPy = require_unitypy()
    target = Path(args.input_path).resolve()
    if not target.exists():
        return emit_json({"ok": False, "code": "NOT_FOUND", "message": f"Input path not found: {target}"}, 1)

    env = UnityPy.load(str(target))
    counts: Dict[str, int] = {}
    text_assets: List[Dict[str, Any]] = []
    fonts: List[Dict[str, Any]] = []
    tmp_fonts: List[Dict[str, Any]] = []
    mono_count = 0

    for obj in env.objects:
        tname = obj.type.name
        counts[tname] = counts.get(tname, 0) + 1
        if tname == "TextAsset":
            try:
                data = obj.read()
                name = getattr(data, "m_Name", "") or getattr(data, "name", "")
                txt = decode_text_asset(data)
                if len(text_assets) < 200:
                    text_assets.append(
                        {
                            "path_id": int(obj.path_id),
                            "name": str(name),
                            "is_utf8_text": txt is not None,
                            "chars": len(txt) if txt is not None else 0,
                        }
                    )
            except Exception:
                continue
        elif tname == "Font":
            try:
                data = obj.read()
                name = getattr(data, "m_Name", "") or getattr(data, "name", "")
                if len(fonts) < 64:
                    fonts.append({"path_id": int(obj.path_id), "name": str(name)})
            except Exception:
                continue
        elif tname == "MonoBehaviour":
            mono_count += 1
            try:
                if obj.serialized_type and obj.serialized_type.nodes:
                    tree = obj.read_typetree()
                    m_name = str(tree.get("m_Name", ""))
                    if "m_AtlasPopulationMode" in tree or "m_FaceInfo" in tree or "m_GlyphTable" in tree:
                        if len(tmp_fonts) < 64:
                            tmp_fonts.append(
                                {
                                    "path_id": int(obj.path_id),
                                    "name": m_name,
                                    "atlas_population_mode": tree.get("m_AtlasPopulationMode"),
                                }
                            )
            except Exception:
                continue

    return emit_json(
        {
            "ok": True,
            "action": "inspect",
            "input": str(target),
            "unitypy_version": getattr(UnityPy, "__version__", "unknown"),
            "object_counts": counts,
            "mono_behaviour_count": mono_count,
            "text_assets": text_assets,
            "legacy_fonts": fonts,
            "tmp_font_assets": tmp_fonts,
        }
    )


def cmd_extract_text(args: argparse.Namespace) -> int:
    UnityPy = require_unitypy()
    target = Path(args.input_path).resolve()
    out_dir = Path(args.out_dir).resolve()
    if not target.exists():
        return emit_json({"ok": False, "code": "NOT_FOUND", "message": f"Input path not found: {target}"}, 1)
    if target == out_dir:
        return emit_json({"ok": False, "code": "UNSAFE_OUTPUT", "message": "out_dir must differ from input_path"}, 2)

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
        name = str(getattr(data, "m_Name", "") or getattr(data, "name", ""))
        if name_filter and name_filter not in name.lower():
            continue
        txt = decode_text_asset(data)
        if txt is None or not txt.strip():
            continue
        fname = safe_filename(name, int(obj.path_id))
        dest = out_dir / fname
        dest.write_text(txt, encoding="utf-8", newline="\n")
        exported.append(
            {
                "path_id": int(obj.path_id),
                "name": name,
                "file": fname,
                "chars": len(txt),
                "sha256": hashlib.sha256(txt.encode("utf-8")).hexdigest(),
            }
        )

    manifest = {"schema": 1, "input": str(target), "exported_count": len(exported), "entries": exported}
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return emit_json({"ok": True, "action": "extract-text", "out_dir": str(out_dir), "exported_count": len(exported)})


def cmd_patch_text(args: argparse.Namespace) -> int:
    UnityPy = require_unitypy()
    in_file = Path(args.input_file).resolve()
    patch_json = Path(args.patch_map_json).resolve()
    out_file = Path(args.out_file).resolve()

    if not in_file.is_file():
        return emit_json({"ok": False, "code": "NOT_FOUND", "message": f"Input file not found: {in_file}"}, 1)
    if in_file == out_file:
        return emit_json(
            {"ok": False, "code": "IN_PLACE_FORBIDDEN", "message": "Refusing to overwrite original Unity asset in place"},
            2,
        )
    if not patch_json.is_file():
        return emit_json({"ok": False, "code": "NOT_FOUND", "message": f"Patch JSON not found: {patch_json}"}, 1)

    patch_map = json.loads(patch_json.read_text(encoding="utf-8-sig"))
    if not isinstance(patch_map, dict):
        return emit_json({"ok": False, "code": "INVALID_PATCH_MAP", "message": "patch_map_json must be a JSON object"}, 2)

    env = UnityPy.load(str(in_file))
    patched_ids: List[int] = []

    for obj in env.objects:
        if obj.type.name != "TextAsset":
            continue
        pid_key = str(int(obj.path_id))
        data = obj.read()
        name = str(getattr(data, "m_Name", "") or getattr(data, "name", ""))
        new_text = patch_map.get(pid_key)
        if new_text is None and name:
            new_text = patch_map.get(name)
        if not isinstance(new_text, str):
            continue

        if hasattr(data, "m_Script"):
            data.m_Script = new_text
        else:
            data.script = new_text.encode("utf-8")
        data.save()
        patched_ids.append(int(obj.path_id))

    if not patched_ids:
        return emit_json(
            {"ok": False, "code": "NO_MATCHING_TEXTASSETS", "message": "No TextAsset entries matched patch_map_json"},
            1,
        )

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

    return emit_json(
        {
            "ok": True,
            "action": "patch-text",
            "out_file": str(out_file),
            "patched_count": len(patched_ids),
            "patched_path_ids": patched_ids,
            "bytes": out_file.stat().st_size,
            "sha256": hashlib.sha256(out_file.read_bytes()).hexdigest(),
        }
    )


def main(argv: List[str]) -> int:
    parser = argparse.ArgumentParser(description="Paper Cup isolated UnityPy asset helper")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_ins = sub.add_parser("inspect")
    p_ins.add_argument("input_path")

    p_ext = sub.add_parser("extract-text")
    p_ext.add_argument("input_path")
    p_ext.add_argument("out_dir")
    p_ext.add_argument("--filter", default="")

    p_pat = sub.add_parser("patch-text")
    p_pat.add_argument("input_file")
    p_pat.add_argument("patch_map_json")
    p_pat.add_argument("out_file")

    ns = parser.parse_args(argv)
    if ns.cmd == "inspect":
        return cmd_inspect(ns)
    if ns.cmd == "extract-text":
        return cmd_extract_text(ns)
    if ns.cmd == "patch-text":
        return cmd_patch_text(ns)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

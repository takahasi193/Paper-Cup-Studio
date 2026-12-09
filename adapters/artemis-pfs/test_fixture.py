#!/usr/bin/env python3
"""Zero-copyright synthetic self-test for the artemis-pfs v2 GameAdapter.

Verifies:
  1) pf8 multi-volume overlay precedence (root.pfs < root.pfs.000 < loose .ast)
  2) pf6 unencrypted archive streaming extraction & pf6 incremental overlay writeback
  3) Lossless .ast v2.0 + v1 parsing (say, rt2 linebreaks, ruby tags, choices, savetitle, deduplicated names)
  4) Incremental delta build_patch -> overlay installation -> clean readback verification
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

from build_patch import build_artemis_patch
from extract import extract_game_to_jsonl
from pfs_codec import PfsArchive, write_pfs_archive

SAMPLE_V2_BASE = """astver = 2.0
astname = "ast"
ast = {
\tblock_00000 = {
\t\t{"savetitle", text = "第一章・テスト"},
\t\t{"bg", file = "bg01"},
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\tname = {"美咲"},
\t\t\t\t\t"古いテキストです。",
\t\t\t\t},
\t\t\t},
\t\t},
\t},
}
"""

SAMPLE_V2_OVERLAY = """astver = 2.0
astname = "ast"
ast = {
\tblock_00000 = {
\t\t{"savetitle", text = "第一章・夜明け"},
\t\t{"bg", file = "bg01"},
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\tname = {"美咲"},
\t\t\t\t\t"おはようございます。",
\t\t\t\t\t{"rt2"},
\t\t\t\t\t{"ruby", text = "あさ"},
\t\t\t\t\t"朝",
\t\t\t\t\t{"/ruby"},
\t\t\t\t\t"の風が心地よいですね。",
\t\t\t\t},
\t\t\t},
\t\t},
\t},
\tblock_00001 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\tname = {"美咲"},
\t\t\t\t\t"今日はどこへ行きますか？",
\t\t\t\t},
\t\t\t},
\t\t},
\t\tselect = {
\t\t\tja = {
\t\t\t\t"商店街へ向かう",
\t\t\t\t"学校で待つ",
\t\t\t},
\t\t},
\t},
}
"""

SAMPLE_V1_LOOSE = """ast = {
\ttext = {
\t\t[1] = {
\t\t\tname = { name = "健太" },
\t\t\t{
\t\t\t\t"放課後にまた話そう。",
\t\t\t},
\t\t},
\t},
}
"""


def run_pf8_overlay_roundtrip(tmp_root: Path) -> None:
    game_dir = tmp_root / "pf8_game"
    game_dir.mkdir(parents=True, exist_ok=True)

    # root.pfs has outdated script/001.ast + dummy binary asset (must not be repacked)
    write_pfs_archive(
        game_dir / "root.pfs",
        [
            ("script/001.ast", SAMPLE_V2_BASE.encode("utf-8")),
            ("cg/dummy.bin", b"\x89PNG\r\n\x1a\n" + b"\x00" * 64),
        ],
        version=8,
    )
    # root.pfs.000 overrides script/001.ast
    write_pfs_archive(
        game_dir / "root.pfs.000",
        [
            ("script/001.ast", SAMPLE_V2_OVERLAY.encode("utf-8")),
        ],
        version=8,
    )
    # Loose script/002.ast (v1 format)
    loose_ast = game_dir / "script" / "002.ast"
    loose_ast.parent.mkdir(parents=True, exist_ok=True)
    loose_ast.write_text(SAMPLE_V1_LOOSE, encoding="utf-8")

    corpus_path = tmp_root / "corpus.jsonl"
    stats = extract_game_to_jsonl(game_dir, corpus_path)
    assert stats["ast_files"] == 2, f"Expected 2 .ast files, got {stats}"

    rows = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    # Verify root.pfs.000 won over root.pfs and speaker "美咲" was deduplicated to 1 name row
    name_rows = [r for r in rows if r["kind"] == "name"]
    assert [r["source"] for r in name_rows] == ["美咲", "健太"], f"Unexpected name rows: {name_rows}"
    say_rows = [r for r in rows if r["kind"] == "say"]
    assert len(say_rows) == 3, f"Expected 3 say rows, got {len(say_rows)}"
    assert '[ruby text="あさ"]' in say_rows[0]["source"], f"Missing ruby tag: {say_rows[0]}"
    assert "\\n" in say_rows[0]["source"], f"Missing rt2 linebreak: {say_rows[0]}"

    # Translate selected rows using Paper Cup's canonical "target" field
    translated_path = tmp_root / "translated.jsonl"
    out_rows = []
    for r in rows:
        item = dict(r)
        if r["kind"] == "name" and r["source"] == "美咲":
            item["target"] = "美咲（中文）"
        elif r["kind"] == "say" and "おはようございます" in r["source"]:
            item["target"] = '早上好，今天天气真不错！\\n[ruby text="清晨"]朝[/ruby]风吹拂让人心旷神怡。'
        elif r["kind"] == "choice" and r["source"] == "商店街へ向かう":
            item["target"] = "前往商店街逛逛"
        elif r["kind"] == "say" and "放課後" in r["source"]:
            item["target"] = "放学后再好好聊一聊吧。"
        out_rows.append(item)
    translated_path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in out_rows) + "\n", encoding="utf-8")

    patch_dir = tmp_root / "patch_out"
    manifest = build_artemis_patch(game_dir, translated_path, patch_dir)
    artifacts = manifest["artifacts"]
    assert isinstance(artifacts, list) and len(artifacts) == 2, f"Expected 2 artifacts (overlay + loose), got {artifacts}"

    overlay_art = next(a for a in artifacts if a["kind"] == "archive_overlay")
    assert overlay_art["install_rel"] == "root.pfs.001", f"Expected root.pfs.001, got {overlay_art}"
    assert overlay_art["pfs_version"] == "pf8"

    # Verify incremental overlay contains ONLY script/001.ast (not cg/dummy.bin)
    arc = PfsArchive(patch_dir / overlay_art["patch_rel"])
    assert [e.name for e in arc.entries] == ["script/001.ast"]

    # Overlay patch onto a clean sandbox copy and re-extract to verify readback
    sandbox = tmp_root / "pf8_sandbox"
    shutil.copytree(game_dir, sandbox)
    for art in artifacts:
        dst = sandbox / art["install_rel"]
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(patch_dir / art["patch_rel"], dst)

    verify_corpus = tmp_root / "verify.jsonl"
    extract_game_to_jsonl(sandbox, verify_corpus)
    v_rows = {
        r["id"]: r
        for r in (json.loads(line) for line in verify_corpus.read_text(encoding="utf-8").splitlines() if line.strip())
    }
    for orig in out_rows:
        expected = orig.get("target") or orig["source"]
        actual = v_rows[orig["id"]]["source"]
        assert actual == expected, f"Roundtrip mismatch for {orig['id']}: expected={expected!r}, actual={actual!r}"
    # Verify both blocks referencing speaker "美咲" updated consistently
    say_b1 = next(r for r in v_rows.values() if r["kind"] == "say" and "今日はどこへ" in r["source"])
    assert say_b1["speaker"] == "美咲（中文）", f"Untouched block speaker not updated: {say_b1}"


def run_pf6_roundtrip(tmp_root: Path) -> None:
    game_dir = tmp_root / "pf6_game"
    game_dir.mkdir(parents=True, exist_ok=True)
    write_pfs_archive(
        game_dir / "root.pfs",
        [("script/intro.ast", SAMPLE_V2_OVERLAY.encode("utf-8"))],
        version=6,
    )
    corpus_path = tmp_root / "pf6_corpus.jsonl"
    extract_game_to_jsonl(game_dir, corpus_path)
    rows = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    for r in rows:
        if r["kind"] == "system":
            r["target"] = "第一章·黎明"
    tr_path = tmp_root / "pf6_tr.jsonl"
    tr_path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")

    patch_dir = tmp_root / "pf6_patch"
    manifest = build_artemis_patch(game_dir, tr_path, patch_dir)
    art = manifest["artifacts"][0]
    assert art["install_rel"] == "root.pfs.000", f"Expected root.pfs.000, got {art}"
    assert art["pfs_version"] == "pf6", f"Expected pf6 match, got {art}"
    arc = PfsArchive(patch_dir / art["patch_rel"])
    assert arc.version == 6 and arc.key == b""

    # Verify smoke-only PAPERCUP_SCENE_JUMP_OVERLAY_DIR packs jump trigger into .pfs.000
    sj_dir = tmp_root / "pf6_scene_jump"
    (sj_dir / "script").mkdir(parents=True, exist_ok=True)
    sj_payload = b'ast = { scene_jump = true }\n'
    (sj_dir / "script" / "jump_entry.ast").write_bytes(sj_payload)
    sj_patch_dir = tmp_root / "pf6_sj_patch"
    prev_sj = os.environ.get("PAPERCUP_SCENE_JUMP_OVERLAY_DIR")
    os.environ["PAPERCUP_SCENE_JUMP_OVERLAY_DIR"] = str(sj_dir)
    try:
        sj_manifest = build_artemis_patch(game_dir, tr_path, sj_patch_dir)
    finally:
        if prev_sj is None:
            os.environ.pop("PAPERCUP_SCENE_JUMP_OVERLAY_DIR", None)
        else:
            os.environ["PAPERCUP_SCENE_JUMP_OVERLAY_DIR"] = prev_sj
    assert sj_manifest.get("scene_jump_overlay_handled") is True
    assert sj_manifest.get("scene_jump_overlay_consumed") == ["script/jump_entry.ast"]
    sj_art = sj_manifest["artifacts"][0]
    sj_arc = PfsArchive(sj_patch_dir / sj_art["patch_rel"])
    sj_entries = {e.name: sj_arc.read_entry(e) for e in sj_arc.entries}
    assert sj_entries.get("script/jump_entry.ast") == sj_payload
    assert "script/intro.ast" in sj_entries


def run_archive_font_overlay_roundtrip(tmp_root: Path) -> None:
    game_dir = tmp_root / "pf8_font_game"
    game_dir.mkdir(parents=True, exist_ok=True)

    write_pfs_archive(
        game_dir / "root.pfs",
        [
            ("script/001.ast", SAMPLE_V2_OVERLAY.encode("utf-8")),
            ("font/game_base.ttf", b"\x00\x01\x00\x00ORIG_ARCHIVE_TTF"),
            ("font/proxy_only.ttf", b"\x00\x01\x00\x00ORIG_PROXY_TTF"),
            ("font/loose_on_disk.ttf", b"\x00\x01\x00\x00ORIG_DISK_TTF"),
        ],
        version=8,
    )
    # Loose font on disk shadows .pfs in Artemis load precedence -> must stay loose
    loose_disk_font = game_dir / "font" / "loose_on_disk.ttf"
    loose_disk_font.parent.mkdir(parents=True, exist_ok=True)
    loose_disk_font.write_bytes(b"\x00\x01\x00\x00DISK_EXISTING_TTF")

    corpus_path = tmp_root / "font_corpus.jsonl"
    ext_stats = extract_game_to_jsonl(game_dir, corpus_path)
    assert ext_stats.get("archive_fonts") == [
        "font/game_base.ttf",
        "font/loose_on_disk.ttf",
        "font/proxy_only.ttf",
    ], f"Expected zero-I/O archive_fonts list from extract.py, got {ext_stats}"

    rows = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    for r in rows:
        if r["kind"] == "system":
            r["target"] = "第一章·字体封包测试"
    tr_path = tmp_root / "font_tr.jsonl"
    tr_path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")

    # Stage patched fonts in workspace .papercup/data/vn/fonts/manifest.json
    fonts_dir = game_dir / ".papercup" / "data" / "vn" / "fonts"
    staged_dir = fonts_dir / "files" / "font"
    staged_dir.mkdir(parents=True, exist_ok=True)
    archive_font_bytes = b"\x00\x01\x00\x00PATCHED_ARCHIVE_FONT_BYTES"
    proxy_font_bytes = b"\x00\x01\x00\x00PATCHED_PROXY_FONT_BYTES"
    loose_font_bytes = b"\x00\x01\x00\x00PATCHED_LOOSE_DISK_FONT_BYTES"
    extra_font_bytes = b"\x00\x01\x00\x00PATCHED_EXTRA_FONT_BYTES"
    (staged_dir / "game_base.ttf").write_bytes(archive_font_bytes)
    (staged_dir / "proxy_only.ttf").write_bytes(proxy_font_bytes)
    (staged_dir / "loose_on_disk.ttf").write_bytes(loose_font_bytes)
    (staged_dir / "extra_new.ttf").write_bytes(extra_font_bytes)

    (fonts_dir / "manifest.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "entries": [
                    {
                        "install_rel": "font/game_base.ttf",
                        "patched_rel": "files/font/game_base.ttf",
                        "requires_proxy_load": False,
                    },
                    {
                        "install_rel": "font/proxy_only.ttf",
                        "patched_rel": "files/font/proxy_only.ttf",
                        "requires_proxy_load": True,
                    },
                    {
                        "install_rel": "font/loose_on_disk.ttf",
                        "patched_rel": "files/font/loose_on_disk.ttf",
                        "requires_proxy_load": False,
                    },
                    {
                        "install_rel": "font/extra_new.ttf",
                        "patched_rel": "files/font/extra_new.ttf",
                        "requires_proxy_load": False,
                    },
                ],
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    patch_dir = tmp_root / "pf8_font_patch"
    prev_ws = os.environ.get("PAPERCUP_WORKSPACE")
    os.environ["PAPERCUP_WORKSPACE"] = str(game_dir)
    try:
        manifest = build_artemis_patch(game_dir, tr_path, patch_dir)
    finally:
        if prev_ws is None:
            os.environ.pop("PAPERCUP_WORKSPACE", None)
        else:
            os.environ["PAPERCUP_WORKSPACE"] = prev_ws

    assert manifest.get("fonts_handled") is True, manifest
    assert set(manifest.get("fonts_consumed") or []) == {
        "font/game_base.ttf",
        "font/proxy_only.ttf",
        "font/loose_on_disk.ttf",
        "font/extra_new.ttf",
    }, manifest
    assert manifest["summary"]["pfs_fonts"] == 1, manifest["summary"]
    assert manifest["summary"]["loose_fonts"] == 3, manifest["summary"]

    artifacts = manifest["artifacts"]
    overlay_art = next(a for a in artifacts if a["kind"] == "archive_overlay")
    assert overlay_art.get("patched_fonts") == 1, overlay_art
    arc = PfsArchive(patch_dir / overlay_art["patch_rel"])
    arc_entries = {e.name: arc.read_entry(e) for e in arc.entries}
    assert arc_entries.get("font/game_base.ttf") == archive_font_bytes
    assert "font/proxy_only.ttf" not in arc_entries
    assert "font/loose_on_disk.ttf" not in arc_entries
    assert "font/extra_new.ttf" not in arc_entries

    loose_fonts = {a["install_rel"]: a for a in artifacts if a["kind"] == "font"}
    assert set(loose_fonts.keys()) == {
        "font/proxy_only.ttf",
        "font/loose_on_disk.ttf",
        "font/extra_new.ttf",
    }, loose_fonts
    assert loose_fonts["font/proxy_only.ttf"]["action"] == "add"
    assert (patch_dir / loose_fonts["font/proxy_only.ttf"]["patch_rel"]).read_bytes() == proxy_font_bytes
    assert loose_fonts["font/loose_on_disk.ttf"]["action"] == "replace"
    assert (patch_dir / loose_fonts["font/loose_on_disk.ttf"]["patch_rel"]).read_bytes() == loose_font_bytes
    assert loose_fonts["font/extra_new.ttf"]["action"] == "add"
    assert (patch_dir / loose_fonts["font/extra_new.ttf"]["patch_rel"]).read_bytes() == extra_font_bytes


def main() -> int:
    tmp_root = Path(tempfile.mkdtemp(prefix="papercup-artemis-fixture-"))
    try:
        run_pf8_overlay_roundtrip(tmp_root)
        run_pf6_roundtrip(tmp_root)
        run_archive_font_overlay_roundtrip(tmp_root)
        print("[artemis-pfs] synthetic pf8 overlay + pf6 + archive font overlay roundtrip PASSED")
        return 0
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())

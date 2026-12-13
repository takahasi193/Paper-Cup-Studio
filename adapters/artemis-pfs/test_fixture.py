#!/usr/bin/env python3
"""Zero-copyright synthetic self-test for the artemis-pfs v2 GameAdapter.

Verifies:
  1) pf8 multi-volume overlay precedence (root.pfs < root.pfs.000 < loose .ast)
  2) pf6 unencrypted archive streaming extraction & pf6 incremental overlay writeback
  3) Lossless .ast v2.0 + v1 parsing (say, rt2 linebreaks, ruby tags, choices, savetitle, deduplicated names)
  4) Incremental delta build_patch -> overlay installation -> clean readback verification
  5) Trailing {"rt2"} omission on extract, empty/whitespace filtering, exact count restoration (0/1/2) & duplicate-rt2 prevention
  6) Artemis v2 speaker display-name extraction, internal ID preservation (1-elem & 2-elem & empty override) & 2nd-pass idempotency
  7) Artemis v1 multilingual (name.name / name.ja / select.ja / positional savetitle) & legacy single-language speaker name roundtrips
  8) Artemis scenario/**/*.lua dialect (pf6, read-only name tags, title/sel_text, escape_lua_long_string, label.lua exclusion, .rft bitmap font reporting) & .ast precedence over scenario/*.lua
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

from ast_parser import (
    LuaString,
    LuaTable,
    apply_ast_translations,
    extract_ast_slots,
    parse_ast_document,
)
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


def _count_trailing_rt2(msg_table: LuaTable) -> int:
    pos = msg_table.positional_items()
    count = 0
    for item in reversed(pos):
        if (
            isinstance(item, LuaTable)
            and not item.attr_items()
            and len(item.positional_items()) == 1
            and isinstance(item.positional_items()[0], LuaString)
            and item.positional_items()[0].value == "rt2"
        ):
            count += 1
        else:
            break
    return count


def _get_v2_msg_table(src: str, block_name: str, msg_idx: int = 0) -> LuaTable:
    _, ast_table = parse_ast_document(src)
    assert isinstance(ast_table, LuaTable), "Failed to parse v2 ast table"
    block = ast_table.get_attr(block_name)
    assert isinstance(block, LuaTable), f"Missing block {block_name}"
    text_tbl = block.get_attr("text")
    assert isinstance(text_tbl, LuaTable), f"Missing text table in {block_name}"
    ja_tbl = text_tbl.get_attr("ja")
    assert isinstance(ja_tbl, LuaTable), f"Missing ja table in {block_name}"
    msg = ja_tbl.positional_items()[msg_idx]
    assert isinstance(msg, LuaTable), f"Missing msg[{msg_idx}] in {block_name}"
    return msg


def _get_v2_name_strings(msg_table: LuaTable) -> list[str]:
    name_tbl = msg_table.get_attr("name")
    assert isinstance(name_tbl, LuaTable), f"Missing name table in {msg_table}"
    return [item.value for item in name_tbl.positional_items() if isinstance(item, LuaString)]


def _get_v1_entry_table(src: str, key: str) -> LuaTable:
    _, ast_table = parse_ast_document(src)
    assert isinstance(ast_table, LuaTable), "Failed to parse v1 ast table"
    texts = ast_table.get_attr("text")
    assert isinstance(texts, LuaTable), "Missing ast.text table"
    entry = texts.get_attr(key)
    assert isinstance(entry, LuaTable), f"Missing ast.text[{key}]"
    return entry


SAMPLE_V2_RT2 = """astver = 2.0
astname = "ast"
ast = {
\tblock_00000 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\tname = {"美咲"},
\t\t\t\t\t"こんにちは。",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t},
\tblock_00001 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\tname = {"美咲"},
\t\t\t\t\t"一行目の台詞です。",
\t\t\t\t\t{"rt2"},
\t\t\t\t\t{"ruby", text = "ふりがな"},
\t\t\t\t\t"漢字",
\t\t\t\t\t{"/ruby"},
\t\t\t\t\t"を含む二行目。",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t},
\tblock_00002 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\t"段落区切りの文章です。",
\t\t\t\t\t{"rt2"},
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t},
\tblock_00003 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\t"末尾改行なしの台詞。",
\t\t\t\t},
\t\t\t},
\t\t},
\t},
\tblock_00004 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\t"重複改行防止の確認。",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t},
\tblock_00005 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\t"　",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t\t{
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t\t{
\t\t\t\t\t{"rt2"},
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t\t{
\t\t\t\t\t"   ",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t},
}
"""


def run_v2_trailing_rt2_roundtrip(tmp_root: Path) -> None:
    # 1) Direct ast_parser checks for trailing {"rt2"} omission, empty-row filtering, and exact count restoration
    slots = extract_ast_slots("script/rt2.ast", SAMPLE_V2_RT2)
    say_by_scene = {s.scene: s for s in slots if s.kind == "say"}
    assert set(say_by_scene.keys()) == {
        "block_00000",
        "block_00001",
        "block_00002",
        "block_00003",
        "block_00004",
    }, f"Empty/whitespace rt2-only messages must not produce say rows, got: {say_by_scene}"

    assert say_by_scene["block_00000"].source == "こんにちは。", say_by_scene["block_00000"]
    assert not say_by_scene["block_00000"].source.endswith("\\n")
    assert (
        say_by_scene["block_00001"].source
        == '一行目の台詞です。\\n[ruby text="ふりがな"]漢字[/ruby]を含む二行目。'
    ), say_by_scene["block_00001"]
    assert not say_by_scene["block_00001"].source.endswith("\\n")
    assert say_by_scene["block_00002"].source == "段落区切りの文章です。", say_by_scene["block_00002"]
    assert say_by_scene["block_00003"].source == "末尾改行なしの台詞。", say_by_scene["block_00003"]
    assert say_by_scene["block_00004"].source == "重複改行防止の確認。", say_by_scene["block_00004"]

    # Apply translations directly: 1 trailing rt2, mid+1 trailing rt2, 2 trailing rt2, 0 trailing rt2,
    # and caller target that ALREADY ends with \n for trailing_rt2_count == 1 (must not duplicate {"rt2"})
    direct_translations = {
        say_by_scene["block_00000"].slot_id: "你好！",
        say_by_scene["block_00001"].slot_id: '第一行台词。\\n包含[ruby text="注音"]汉字[/ruby]的第二行。',
        say_by_scene["block_00002"].slot_id: "段落分隔后的中文句子。",
        say_by_scene["block_00003"].slot_id: "没有末尾换行的台词。",
        say_by_scene["block_00004"].slot_id: "自带末尾换行的译文。\\n",
    }
    patched_src, changed = apply_ast_translations("script/rt2.ast", SAMPLE_V2_RT2, direct_translations)
    assert changed == 5, f"Expected 5 changed say slots, got {changed}"

    assert _count_trailing_rt2(_get_v2_msg_table(patched_src, "block_00000")) == 1
    msg_b1 = _get_v2_msg_table(patched_src, "block_00001")
    assert _count_trailing_rt2(msg_b1) == 1
    # Mid-dialogue {"rt2"} must remain inside block_00001 body (not only trailing)
    b1_pos = msg_b1.positional_items()
    assert any(
        isinstance(item, LuaTable)
        and not item.attr_items()
        and len(item.positional_items()) == 1
        and isinstance(item.positional_items()[0], LuaString)
        and item.positional_items()[0].value == "rt2"
        for item in b1_pos[:-1]
    ), f"Mid-dialogue rt2 lost in block_00001: {b1_pos}"
    assert _count_trailing_rt2(_get_v2_msg_table(patched_src, "block_00002")) == 2
    assert _count_trailing_rt2(_get_v2_msg_table(patched_src, "block_00003")) == 0
    assert (
        _count_trailing_rt2(_get_v2_msg_table(patched_src, "block_00004")) == 1
    ), "Target ending with \\n for trailing_rt2_count==1 must not emit duplicate trailing {'rt2'}"

    # Also verify trailing_rt2_count == 2 with caller target ending with single \n keeps exact count == 2 (not 3)
    patched_double, _ = apply_ast_translations(
        "script/rt2.ast",
        SAMPLE_V2_RT2,
        {say_by_scene["block_00002"].slot_id: "自带单个换行的双换行句子。\\n"},
    )
    assert (
        _count_trailing_rt2(_get_v2_msg_table(patched_double, "block_00002")) == 2
    ), "Target ending with single \\n for trailing_rt2_count==2 must restore exact count 2 (not 3)"

    # 2) Full extract -> build_patch -> sandbox overlay -> re-extract (Oracle 1 readback)
    game_dir = tmp_root / "rt2_game"
    game_dir.mkdir(parents=True, exist_ok=True)
    write_pfs_archive(
        game_dir / "root.pfs",
        [("script/rt2.ast", SAMPLE_V2_RT2.encode("utf-8"))],
        version=8,
    )
    corpus_path = tmp_root / "rt2_corpus.jsonl"
    extract_game_to_jsonl(game_dir, corpus_path)
    rows = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    say_rows = [r for r in rows if r["kind"] == "say"]
    assert len(say_rows) == 5, f"Expected 5 say rows (no bogus '\\n' rows), got {say_rows}"
    assert all(r["source"] != "\\n" and not r["source"].endswith("\\n") for r in say_rows), say_rows

    out_rows = []
    for r in rows:
        item = dict(r)
        if r["kind"] == "say":
            if r["scene"] == "block_00000":
                item["target"] = "你好！"
            elif r["scene"] == "block_00001":
                item["target"] = '第一行台词。\\n包含[ruby text="注音"]汉字[/ruby]的第二行。'
            elif r["scene"] == "block_00002":
                item["target"] = "段落分隔后的中文句子。"
            elif r["scene"] == "block_00003":
                item["target"] = "没有末尾换行的台词。"
            elif r["scene"] == "block_00004":
                item["target"] = "正常译文无多余换行。"
        out_rows.append(item)

    tr_path = tmp_root / "rt2_tr.jsonl"
    tr_path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in out_rows) + "\n", encoding="utf-8")
    patch_dir = tmp_root / "rt2_patch"
    manifest = build_artemis_patch(game_dir, tr_path, patch_dir)

    overlay_art = next(a for a in manifest["artifacts"] if a["kind"] == "archive_overlay")
    arc = PfsArchive(patch_dir / overlay_art["patch_rel"])
    patched_ast_text = arc.read_entry(arc.entries[0]).decode("utf-8")
    assert _count_trailing_rt2(_get_v2_msg_table(patched_ast_text, "block_00000")) == 1
    assert _count_trailing_rt2(_get_v2_msg_table(patched_ast_text, "block_00001")) == 1
    assert _count_trailing_rt2(_get_v2_msg_table(patched_ast_text, "block_00002")) == 2
    assert _count_trailing_rt2(_get_v2_msg_table(patched_ast_text, "block_00003")) == 0
    assert _count_trailing_rt2(_get_v2_msg_table(patched_ast_text, "block_00004")) == 1

    sandbox = tmp_root / "rt2_sandbox"
    shutil.copytree(game_dir, sandbox)
    dst = sandbox / overlay_art["install_rel"]
    shutil.copy2(patch_dir / overlay_art["patch_rel"], dst)

    verify_corpus = tmp_root / "rt2_verify.jsonl"
    extract_game_to_jsonl(sandbox, verify_corpus)
    v_rows = {
        r["id"]: r
        for r in (json.loads(line) for line in verify_corpus.read_text(encoding="utf-8").splitlines() if line.strip())
    }
    for orig in out_rows:
        expected = orig.get("target") or orig["source"]
        assert v_rows[orig["id"]]["source"] == expected, (
            f"rt2 readback mismatch for {orig['id']}: expected={expected!r}, actual={v_rows[orig['id']]['source']!r}"
        )


SAMPLE_V2_SPEAKER_IDS = """astver = 2.0
astname = "ast"
ast = {
\tblock_00000 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\tvo = {
\t\t\t\t\t\t{"vo", file = "vo_001", ch = "umi"},
\t\t\t\t\t},
\t\t\t\t\tname = {"宇美", "声"},
\t\t\t\t\t"誰かそこにいますか？",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t},
\tblock_00001 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\tname = {"モブ男B", "警察"},
\t\t\t\t\t"こちらへどうぞ。",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t},
\tblock_00002 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\tname = {"美咲"},
\t\t\t\t\t"一緒に確認しましょう。",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t},
\tblock_00003 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\tname = {"美咲"},
\t\t\t\t\t"この行は未翻訳のまま残します。",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t},
\tblock_00004 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\tname = {"宇美"},
\t\t\t\t\t"私の名前は宇美です。",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t},
\tblock_00005 = {
\t\ttext = {
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\tname = {"宇美", ""},
\t\t\t\t\t"（心の声は名前非表示）",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t},
}
"""


def run_v2_speaker_name_preservation_roundtrip(tmp_root: Path) -> None:
    game_dir = tmp_root / "v2_names_game"
    game_dir.mkdir(parents=True, exist_ok=True)
    write_pfs_archive(
        game_dir / "root.pfs",
        [("script/names.ast", SAMPLE_V2_SPEAKER_IDS.encode("utf-8"))],
        version=8,
    )

    corpus_path = tmp_root / "v2_names_corpus.jsonl"
    extract_game_to_jsonl(game_dir, corpus_path)
    rows = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]

    name_rows = [r for r in rows if r["kind"] == "name"]
    assert [r["source"] for r in name_rows] == ["声", "警察", "美咲", "宇美"], (
        f"Expected only display names (never internal ID モブ男B or empty override), got: {name_rows}"
    )
    assert all(r["source"] != "モブ男B" for r in rows), "Internal-only speaker ID モブ男B must never be extracted"

    say_by_scene = {r["scene"]: r for r in rows if r["kind"] == "say"}
    assert say_by_scene["block_00000"]["speaker"] == "声"
    assert say_by_scene["block_00001"]["speaker"] == "警察"
    assert say_by_scene["block_00002"]["speaker"] == "美咲"
    assert say_by_scene["block_00003"]["speaker"] == "美咲"
    assert say_by_scene["block_00004"]["speaker"] == "宇美"
    assert say_by_scene["block_00005"]["speaker"] == ""
    assert not any(r["kind"] == "name" and r["scene"] == "block_00005" for r in rows), (
        "Empty display override name={'宇美', ''} must emit no kind='name' row"
    )

    misaki_name_id = next(r["id"] for r in name_rows if r["source"] == "美咲")

    # Pass 1: translate all display names + modify block_00000/00002/00005 say lines,
    # while leaving block_00001/00003/00004 say lines untouched (verifies both simultaneous and fan-out name updates)
    pass1_rows = []
    for r in rows:
        item = dict(r)
        if r["kind"] == "name":
            item["target"] = {
                "声": "声音",
                "警察": "警官",
                "美咲": "美咲（中文）",
                "宇美": "宇美（中文）",
            }[r["source"]]
        elif r["kind"] == "say" and r["scene"] == "block_00000":
            item["target"] = "有人在那边吗？"
        elif r["kind"] == "say" and r["scene"] == "block_00002":
            item["target"] = "我们一起确认一下吧。"
        elif r["kind"] == "say" and r["scene"] == "block_00005":
            item["target"] = "（内心独白不显示名字）"
        pass1_rows.append(item)

    pass1_tr = tmp_root / "v2_names_pass1.jsonl"
    pass1_tr.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in pass1_rows) + "\n", encoding="utf-8")
    pass1_patch = tmp_root / "v2_names_patch1"
    manifest1 = build_artemis_patch(game_dir, pass1_tr, pass1_patch)
    art1 = next(a for a in manifest1["artifacts"] if a["kind"] == "archive_overlay")
    arc1 = PfsArchive(pass1_patch / art1["patch_rel"])
    patched1_src = arc1.read_entry(arc1.entries[0]).decode("utf-8")

    # Verify exact Lua AST name tables in Pass 1 output
    msg0 = _get_v2_msg_table(patched1_src, "block_00000")
    assert _get_v2_name_strings(msg0) == ["宇美", "声音"], _get_v2_name_strings(msg0)
    assert msg0.get_attr("vo") is not None, "Sibling vo attribute must be preserved"
    assert _get_v2_name_strings(_get_v2_msg_table(patched1_src, "block_00001")) == ["モブ男B", "警官"]
    assert _get_v2_name_strings(_get_v2_msg_table(patched1_src, "block_00002")) == ["美咲", "美咲（中文）"]
    assert _get_v2_name_strings(_get_v2_msg_table(patched1_src, "block_00003")) == ["美咲", "美咲（中文）"]
    assert _get_v2_name_strings(_get_v2_msg_table(patched1_src, "block_00004")) == ["宇美", "宇美（中文）"]
    assert _get_v2_name_strings(_get_v2_msg_table(patched1_src, "block_00005")) == ["宇美", ""]

    # Overlay Pass 1 onto sandbox and verify Oracle 1 readback
    sandbox = tmp_root / "v2_names_sandbox"
    shutil.copytree(game_dir, sandbox)
    shutil.copy2(pass1_patch / art1["patch_rel"], sandbox / art1["install_rel"])

    readback1_path = tmp_root / "v2_names_readback1.jsonl"
    extract_game_to_jsonl(sandbox, readback1_path)
    rb1_list = [json.loads(line) for line in readback1_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    rb1_by_id = {r["id"]: r for r in rb1_list}
    for orig in pass1_rows:
        expected = orig.get("target") or orig["source"]
        assert rb1_by_id[orig["id"]]["source"] == expected, (
            f"Pass 1 readback mismatch for {orig['id']}: expected={expected!r}, actual={rb1_by_id[orig['id']]['source']!r}"
        )
    assert rb1_by_id[misaki_name_id]["source"] == "美咲（中文）"
    rb1_say = {r["scene"]: r for r in rb1_list if r["kind"] == "say"}
    assert rb1_say["block_00000"]["speaker"] == "声音"
    assert rb1_say["block_00001"]["speaker"] == "警官"
    assert rb1_say["block_00002"]["speaker"] == "美咲（中文）"
    assert rb1_say["block_00003"]["speaker"] == "美咲（中文）"
    assert rb1_say["block_00004"]["speaker"] == "宇美（中文）"
    assert rb1_say["block_00005"]["speaker"] == ""

    # Pass 2: update "美咲（中文）" -> "小美" on the already-patched sandbox; name[1] must stay "美咲"
    pass2_rows = []
    for r in rb1_list:
        item = dict(r)
        if r["kind"] == "name" and r["source"] == "美咲（中文）":
            item["target"] = "小美"
        pass2_rows.append(item)
    pass2_tr = tmp_root / "v2_names_pass2.jsonl"
    pass2_tr.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in pass2_rows) + "\n", encoding="utf-8")
    pass2_patch = tmp_root / "v2_names_patch2"
    manifest2 = build_artemis_patch(sandbox, pass2_tr, pass2_patch)
    art2 = next(a for a in manifest2["artifacts"] if a["kind"] == "archive_overlay")
    assert art2["install_rel"] == "root.pfs.001", art2
    arc2 = PfsArchive(pass2_patch / art2["patch_rel"])
    patched2_src = arc2.read_entry(arc2.entries[0]).decode("utf-8")

    assert _get_v2_name_strings(_get_v2_msg_table(patched2_src, "block_00002")) == ["美咲", "小美"]
    assert _get_v2_name_strings(_get_v2_msg_table(patched2_src, "block_00003")) == ["美咲", "小美"]

    shutil.copy2(pass2_patch / art2["patch_rel"], sandbox / art2["install_rel"])
    readback2_path = tmp_root / "v2_names_readback2.jsonl"
    extract_game_to_jsonl(sandbox, readback2_path)
    rb2_list = [json.loads(line) for line in readback2_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    rb2_by_id = {r["id"]: r for r in rb2_list}
    assert rb2_by_id[misaki_name_id]["source"] == "小美"
    rb2_say = {r["scene"]: r for r in rb2_list if r["kind"] == "say"}
    assert rb2_say["block_00002"]["speaker"] == "小美"
    assert rb2_say["block_00003"]["speaker"] == "小美"


SAMPLE_V1_MULTILINGUAL = """ast = {
\t{
\t\t{"savetitle", text = "序章・多言語テスト"},
\t\t{"bg", file = "bg01"},
\t},
\ttext = {
\t\t[1] = {
\t\t\tname = { name = "智宏" },
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\t"初めまして、よろしくお願いします。",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t\t[2] = {
\t\t\tname = { name = "妃愛", ja = "武田信玄" },
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\t"我こそは戦国の武将なり。",
\t\t\t\t\t{"rt2"},
\t\t\t\t\t"いざ尋常に勝負せよ。",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t\t[3] = {
\t\t\tname = { name = "智宏", en = "Tomohiro" },
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\t"二度目の登場です。",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t\t[4] = {
\t\t\tname = { name = "妃愛", ja = "" },
\t\t\tja = {
\t\t\t\t{
\t\t\t\t\t"（名前表示なしのモノローグ）",
\t\t\t\t\t{"rt2"},
\t\t\t\t},
\t\t\t},
\t\t},
\t\t[5] = {
\t\t\tselect = {
\t\t\t\tja = {
\t\t\t\t\t"北の道へ進む",
\t\t\t\t\t"南の道へ進む",
\t\t\t\t},
\t\t\t},
\t\t},
\t},
}
"""

SAMPLE_V1_LEGACY_NAMES = """ast = {
\ttext = {
\t\t[1] = {
\t\t\tname = { "name", name = "肇" },
\t\t\t{
\t\t\t\t"やあ、久しぶりだな。",
\t\t\t},
\t\t},
\t\t[2] = {
\t\t\tname = { name = "健太" },
\t\t\t{
\t\t\t\t"放課後にまた話そう。",
\t\t\t},
\t\t},
\t\t[3] = {
\t\t\tname = { "name", name = "肇", text = "謎の人物" },
\t\t\t{
\t\t\t\t"正体はまだ秘密だ。",
\t\t\t},
\t\t},
\t},
}
"""


def run_v1_multilingual_and_legacy_roundtrip(tmp_root: Path) -> None:
    game_dir = tmp_root / "v1_game"
    game_dir.mkdir(parents=True, exist_ok=True)
    write_pfs_archive(
        game_dir / "root.pfs",
        [("script/v1_multi.ast", SAMPLE_V1_MULTILINGUAL.encode("utf-8"))],
        version=8,
    )
    loose_legacy = game_dir / "script" / "v1_legacy.ast"
    loose_legacy.parent.mkdir(parents=True, exist_ok=True)
    loose_legacy.write_text(SAMPLE_V1_LEGACY_NAMES, encoding="utf-8")

    corpus_path = tmp_root / "v1_corpus.jsonl"
    extract_game_to_jsonl(game_dir, corpus_path)
    rows = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]

    # Verify extracted names: never extract hidden internal ID "妃愛", respect legacy text="謎の人物" override
    # (virtual .ast files are processed in sorted path order: script/v1_legacy.ast before script/v1_multi.ast)
    name_rows = [r for r in rows if r["kind"] == "name"]
    assert [r["source"] for r in name_rows] == ["肇", "健太", "謎の人物", "智宏", "武田信玄"], (
        f"Unexpected v1 name rows: {name_rows}"
    )
    assert all(r["source"] != "妃愛" for r in rows), "Multilingual v1 internal name='妃愛' must not be extracted"

    multi_sys = [r for r in rows if r["file"] == "script/v1_multi.ast" and r["kind"] == "system"]
    assert [r["source"] for r in multi_sys] == ["序章・多言語テスト"], multi_sys
    multi_choices = [r for r in rows if r["file"] == "script/v1_multi.ast" and r["kind"] == "choice"]
    assert [r["source"] for r in multi_choices] == ["北の道へ進む", "南の道へ進む"], multi_choices

    multi_say = {r["scene"]: r for r in rows if r["file"] == "script/v1_multi.ast" and r["kind"] == "say"}
    assert multi_say["1"]["speaker"] == "智宏"
    assert multi_say["1"]["source"] == "初めまして、よろしくお願いします。"
    assert multi_say["2"]["speaker"] == "武田信玄"
    assert multi_say["2"]["source"] == "我こそは戦国の武将なり。\\nいざ尋常に勝負せよ。"
    assert multi_say["3"]["speaker"] == "智宏"
    assert multi_say["4"]["speaker"] == ""

    legacy_say = {r["scene"]: r for r in rows if r["file"] == "script/v1_legacy.ast" and r["kind"] == "say"}
    assert legacy_say["1"]["speaker"] == "肇"
    assert legacy_say["2"]["speaker"] == "健太"
    assert legacy_say["3"]["speaker"] == "謎の人物"

    tomohiro_name_id = next(r["id"] for r in name_rows if r["source"] == "智宏")

    # Pass 1 translations across both multilingual v1 and legacy v1
    pass1_rows = []
    for r in rows:
        item = dict(r)
        if r["kind"] == "name":
            item["target"] = {
                "智宏": "智宏中文",
                "武田信玄": "武田信玄（中文）",
                "肇": "阿肇",
                "健太": "小健",
                "謎の人物": "神秘人",
            }[r["source"]]
        elif r["kind"] == "system" and r["source"] == "序章・多言語テスト":
            item["target"] = "序章·多语言测试"
        elif r["kind"] == "choice" and r["source"] == "北の道へ進む":
            item["target"] = "走北边的路"
        elif r["file"] == "script/v1_multi.ast" and r["kind"] == "say" and r["scene"] == "1":
            item["target"] = "初次见面，请多关照。"
        elif r["file"] == "script/v1_multi.ast" and r["kind"] == "say" and r["scene"] == "2":
            item["target"] = "吾乃战国武将。\\n堂堂正正一决胜负吧。"
        elif r["file"] == "script/v1_legacy.ast" and r["kind"] == "say" and r["scene"] == "1":
            item["target"] = "哟，好久不见啊。"
        elif r["file"] == "script/v1_legacy.ast" and r["kind"] == "say" and r["scene"] == "3":
            item["target"] = "真实身份还是秘密。"
        pass1_rows.append(item)

    pass1_tr = tmp_root / "v1_pass1.jsonl"
    pass1_tr.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in pass1_rows) + "\n", encoding="utf-8")
    pass1_patch = tmp_root / "v1_patch1"
    manifest1 = build_artemis_patch(game_dir, pass1_tr, pass1_patch)

    overlay_art = next(a for a in manifest1["artifacts"] if a["kind"] == "archive_overlay")
    loose_art = next(a for a in manifest1["artifacts"] if a["kind"] == "replace_file")
    arc1 = PfsArchive(pass1_patch / overlay_art["patch_rel"])
    patched_multi_src = arc1.read_entry(arc1.entries[0]).decode("utf-8")
    patched_legacy_src = (pass1_patch / loose_art["patch_rel"]).read_text(encoding="utf-8")

    # Inspect multilingual v1 AST: name.name preserved, ja inserted/replaced, trailing {"rt2"} preserved
    m1_name = _get_v1_entry_table(patched_multi_src, "1").get_attr("name")
    assert isinstance(m1_name, LuaTable)
    assert isinstance(m1_name.get_attr("name"), LuaString) and m1_name.get_attr("name").value == "智宏"
    assert isinstance(m1_name.get_attr("ja"), LuaString) and m1_name.get_attr("ja").value == "智宏中文"

    m2_name = _get_v1_entry_table(patched_multi_src, "2").get_attr("name")
    assert isinstance(m2_name, LuaTable)
    assert isinstance(m2_name.get_attr("name"), LuaString) and m2_name.get_attr("name").value == "妃愛"
    assert isinstance(m2_name.get_attr("ja"), LuaString) and m2_name.get_attr("ja").value == "武田信玄（中文）"

    m3_name = _get_v1_entry_table(patched_multi_src, "3").get_attr("name")
    assert isinstance(m3_name, LuaTable)
    assert isinstance(m3_name.get_attr("name"), LuaString) and m3_name.get_attr("name").value == "智宏"
    assert isinstance(m3_name.get_attr("ja"), LuaString) and m3_name.get_attr("ja").value == "智宏中文"
    assert isinstance(m3_name.get_attr("en"), LuaString) and m3_name.get_attr("en").value == "Tomohiro"

    m4_name = _get_v1_entry_table(patched_multi_src, "4").get_attr("name")
    assert isinstance(m4_name, LuaTable)
    assert isinstance(m4_name.get_attr("name"), LuaString) and m4_name.get_attr("name").value == "妃愛"
    assert isinstance(m4_name.get_attr("ja"), LuaString) and m4_name.get_attr("ja").value == ""

    m1_ja = _get_v1_entry_table(patched_multi_src, "1").get_attr("ja")
    assert isinstance(m1_ja, LuaTable) and _count_trailing_rt2(m1_ja.positional_items()[0]) == 1
    m2_ja = _get_v1_entry_table(patched_multi_src, "2").get_attr("ja")
    assert isinstance(m2_ja, LuaTable) and _count_trailing_rt2(m2_ja.positional_items()[0]) == 1

    # Inspect legacy single-language v1 AST: {"name", name="..."} & {name="..."} & text="..." override
    l1_name = _get_v1_entry_table(patched_legacy_src, "1").get_attr("name")
    assert isinstance(l1_name, LuaTable)
    assert [n.value for n in l1_name.positional_items() if isinstance(n, LuaString)] == ["name"]
    assert isinstance(l1_name.get_attr("name"), LuaString) and l1_name.get_attr("name").value == "阿肇"

    l2_name = _get_v1_entry_table(patched_legacy_src, "2").get_attr("name")
    assert isinstance(l2_name, LuaTable)
    assert isinstance(l2_name.get_attr("name"), LuaString) and l2_name.get_attr("name").value == "小健"

    l3_name = _get_v1_entry_table(patched_legacy_src, "3").get_attr("name")
    assert isinstance(l3_name, LuaTable)
    assert isinstance(l3_name.get_attr("name"), LuaString) and l3_name.get_attr("name").value == "肇"
    assert isinstance(l3_name.get_attr("text"), LuaString) and l3_name.get_attr("text").value == "神秘人"

    # Overlay Pass 1 onto sandbox and verify full readback
    sandbox = tmp_root / "v1_sandbox"
    shutil.copytree(game_dir, sandbox)
    for art in manifest1["artifacts"]:
        dst = sandbox / art["install_rel"]
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(pass1_patch / art["patch_rel"], dst)

    rb1_path = tmp_root / "v1_readback1.jsonl"
    extract_game_to_jsonl(sandbox, rb1_path)
    rb1_list = [json.loads(line) for line in rb1_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    rb1_by_id = {r["id"]: r for r in rb1_list}
    for orig in pass1_rows:
        expected = orig.get("target") or orig["source"]
        assert rb1_by_id[orig["id"]]["source"] == expected, (
            f"v1 Pass 1 readback mismatch for {orig['id']}: expected={expected!r}, actual={rb1_by_id[orig['id']]['source']!r}"
        )
    assert rb1_by_id[tomohiro_name_id]["source"] == "智宏中文"
    rb1_multi_say = {r["scene"]: r for r in rb1_list if r["file"] == "script/v1_multi.ast" and r["kind"] == "say"}
    assert rb1_multi_say["1"]["speaker"] == "智宏中文"
    assert rb1_multi_say["2"]["speaker"] == "武田信玄（中文）"
    assert rb1_multi_say["3"]["speaker"] == "智宏中文"
    assert rb1_multi_say["4"]["speaker"] == ""
    rb1_legacy_say = {r["scene"]: r for r in rb1_list if r["file"] == "script/v1_legacy.ast" and r["kind"] == "say"}
    assert rb1_legacy_say["1"]["speaker"] == "阿肇"
    assert rb1_legacy_say["2"]["speaker"] == "小健"
    assert rb1_legacy_say["3"]["speaker"] == "神秘人"

    # Pass 2: update multilingual v1 "智宏中文" -> "智宏（新）" without mutating name="智宏" or duplicating ja
    pass2_rows = []
    for r in rb1_list:
        item = dict(r)
        if r["kind"] == "name" and r["source"] == "智宏中文":
            item["target"] = "智宏（新）"
        pass2_rows.append(item)
    pass2_tr = tmp_root / "v1_pass2.jsonl"
    pass2_tr.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in pass2_rows) + "\n", encoding="utf-8")
    pass2_patch = tmp_root / "v1_patch2"
    manifest2 = build_artemis_patch(sandbox, pass2_tr, pass2_patch)
    art2 = next(a for a in manifest2["artifacts"] if a["kind"] == "archive_overlay")
    arc2 = PfsArchive(pass2_patch / art2["patch_rel"])
    patched_multi2_src = arc2.read_entry(arc2.entries[0]).decode("utf-8")
    for idx_key in ("1", "3"):
        nm = _get_v1_entry_table(patched_multi2_src, idx_key).get_attr("name")
        assert isinstance(nm, LuaTable)
        ja_attrs = [a for a in nm.attr_items() if a.key == "ja"]
        assert len(ja_attrs) == 1 and isinstance(ja_attrs[0].value, LuaString) and ja_attrs[0].value.value == "智宏（新）"
        assert isinstance(nm.get_attr("name"), LuaString) and nm.get_attr("name").value == "智宏"


SAMPLE_SCENARIO_LUA_INTRO = r'''scenario["01_intro"] = {
	[1] = {
		["tag"] = {
			[1] = { [1] = "title", ["text"] = [[第一章　序幕]] },
			[2] = { [1] = "name", ["0"] = [[司]] },
		},
		["text"] = {
			[[「こんにちは\n[ruby text="せかい"]世界[/ruby]」]],
			[[　]],
			[[   ]],
		},
	},
	[2] = {
		["tag"] = {
			[1] = { [1] = "name", ["0"] = [[司]] },
		},
		["text"] = {
			[[「末尾ブラケットの確認です。」]],
		},
	},
	[3] = {
		["tag"] = {
			[1] = { [1] = "name", ["0"] = [[司]] },
		},
		["text"] = {
			[[「変更しない隣の行です。」]],
		},
	},
	[4] = {
		["tag"] = {
			[1] = { [1] = "sel_text", ["text"] = [[図書館へ向かう]] },
			[2] = { [1] = "sel_text", ["text"] = [[中庭で待つ]] },
		},
	},
}
'''

SAMPLE_SCENARIO_LUA_LABEL = r'''scenario["label"] = {
	[1] = {
		["text"] = {
			[[LABEL_LUA_EXCLUDED_SENTINEL]],
		},
	},
}
'''

SAMPLE_SCENARIO_LUA_LEGACY = r'''scenario["01_legacy"] = {
	[1] = {
		["tag"] = {
			[1] = { [1] = "name", ["0"] = [[旧話者]] },
		},
		["text"] = {
			[[LEGACY_LUA_PRECEDENCE_SENTINEL]],
		},
	},
}
'''


def run_scenario_lua_dialect_and_rft_roundtrip(tmp_root: Path) -> None:
    # 1) pf6 archive with 0 .ast files + scenario/01_intro.lua + scenario/label.lua + .rft & .ttf fonts
    game_dir = tmp_root / "pf6_scenario_lua_game"
    game_dir.mkdir(parents=True, exist_ok=True)
    write_pfs_archive(
        game_dir / "root.pfs",
        [
            ("scenario/01_intro.lua", SAMPLE_SCENARIO_LUA_INTRO.encode("utf-8")),
            ("scenario/label.lua", SAMPLE_SCENARIO_LUA_LABEL.encode("utf-8")),
            ("image/font/demo_16.rft", b"RFT0\x00\x00\x00\x10DUMMY_BITMAP_FONT"),
            ("image/font/demo.ttf", b"\x00\x01\x00\x00DUMMY_TRUETYPE_FONT"),
            ("cg/untouched.bin", b"\x89PNG\r\n\x1a\n" + b"\x00" * 32),
        ],
        version=6,
    )

    corpus_path = tmp_root / "scenario_lua_corpus.jsonl"
    stats = extract_game_to_jsonl(game_dir, corpus_path)
    assert stats["script_dialect"] == "scenario_lua", f"Expected script_dialect=scenario_lua, got {stats}"
    assert stats["ast_files"] == 1, f"Expected 1 scenario lua file (label.lua excluded), got {stats}"
    assert stats.get("archive_bitmap_fonts") == ["image/font/demo_16.rft"], f"Missing .rft bitmap font report: {stats}"
    assert stats.get("archive_fonts") == ["image/font/demo.ttf"], f"Missing .ttf font report: {stats}"

    rows = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]

    # Verify scenario/label.lua skipped & whitespace/fullwidth-space text skipped & zero kind="name" rows
    assert all(r["file"] == "scenario/01_intro.lua" for r in rows), f"Unexpected files in corpus: {rows}"
    assert all("LABEL_LUA_EXCLUDED_SENTINEL" not in r["source"] for r in rows), rows
    assert not any(r["kind"] == "name" for r in rows), (
        f"Read-only scenario_lua name tag must NOT emit kind='name' slots: {rows}"
    )

    sys_rows = [r for r in rows if r["kind"] == "system"]
    assert [(r["track"], r["source"]) for r in sys_rows] == [("ui", "第一章　序幕")], sys_rows

    choice_rows = [r for r in rows if r["kind"] == "choice"]
    assert [(r["track"], r["source"]) for r in choice_rows] == [
        ("ui", "図書館へ向かう"),
        ("ui", "中庭で待つ"),
    ], choice_rows

    say_rows = [r for r in rows if r["kind"] == "say"]
    assert [(r["track"], r["speaker"], r["source"]) for r in say_rows] == [
        ("scenario", "司", '「こんにちは\\n[ruby text="せかい"]世界[/ruby]」'),
        ("scenario", "司", "「末尾ブラケットの確認です。」"),
        ("scenario", "司", "「変更しない隣の行です。」"),
    ], f"Unexpected scenario_lua say rows (whitespace/fullwidth-space must be skipped): {say_rows}"

    # Translate dialogue with embedded `]]`, trailing `]`, and literal `\n`, plus title & first sel_text;
    # keep third dialogue and second choice untouched.
    translated_say_1 = "「你好，世界\\n欢迎来到[附注]]全新的舞台」"
    translated_say_2 = "这是一段以右方括号结尾的变长中文[注]"
    translated_title = "第一章　序幕（中文）"
    translated_choice_1 = "前往图书馆"

    tr_rows = []
    for r in rows:
        item = dict(r)
        if r["kind"] == "say" and "こんにちは" in r["source"]:
            item["target"] = translated_say_1
        elif r["kind"] == "say" and "末尾ブラケット" in r["source"]:
            item["target"] = translated_say_2
        elif r["kind"] == "system" and r["source"] == "第一章　序幕":
            item["target"] = translated_title
        elif r["kind"] == "choice" and r["source"] == "図書館へ向かう":
            item["target"] = translated_choice_1
        tr_rows.append(item)

    tr_path = tmp_root / "scenario_lua_tr.jsonl"
    tr_path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in tr_rows) + "\n", encoding="utf-8")

    patch_dir = tmp_root / "scenario_lua_patch"
    manifest = build_artemis_patch(game_dir, tr_path, patch_dir)
    artifacts = manifest["artifacts"]
    assert isinstance(artifacts, list) and len(artifacts) == 1, artifacts
    overlay_art = artifacts[0]
    assert overlay_art["kind"] == "archive_overlay", overlay_art
    assert overlay_art["install_rel"] == "root.pfs.000", overlay_art
    assert overlay_art["pfs_version"] == "pf6", overlay_art

    arc = PfsArchive(patch_dir / overlay_art["patch_rel"])
    assert arc.version == 6 and arc.key == b""
    assert [e.name for e in arc.entries] == ["scenario/01_intro.lua"], (
        f"Overlay must contain ONLY modified scenario/01_intro.lua, got: {[e.name for e in arc.entries]}"
    )

    patched_lua = arc.read_entry(arc.entries[0]).decode("utf-8")
    # Read-only name tag key MUST remain 100% verbatim
    assert patched_lua.count('["0"] = [[司]]') == 3, f"Read-only name tag was mutated:\n{patched_lua}"
    # escape_lua_long_string MUST select [=[...]=] when embedded `]]` or trailing `]` is present
    assert f"[=[{translated_say_1}]=]" in patched_lua, (
        f"Expected [=[...]=] escaping for embedded ']]':\n{patched_lua}"
    )
    assert f"[=[{translated_say_2}]=]" in patched_lua, (
        f"Expected [=[...]=] escaping for trailing ']':\n{patched_lua}"
    )
    assert f"[[{translated_title}]]" in patched_lua, patched_lua
    assert f"[[{translated_choice_1}]]" in patched_lua, patched_lua
    assert "[[「変更しない隣の行です。」]]" in patched_lua, patched_lua
    assert "[[中庭で待つ]]" in patched_lua, patched_lua

    # Overlay root.pfs.000 onto a clean sandbox copy and re-extract for full readback verification
    sandbox = tmp_root / "pf6_scenario_lua_sandbox"
    shutil.copytree(game_dir, sandbox)
    shutil.copy2(patch_dir / overlay_art["patch_rel"], sandbox / overlay_art["install_rel"])

    verify_corpus = tmp_root / "scenario_lua_verify.jsonl"
    v_stats = extract_game_to_jsonl(sandbox, verify_corpus)
    assert v_stats["script_dialect"] == "scenario_lua", v_stats
    v_list = [json.loads(line) for line in verify_corpus.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert [r["id"] for r in v_list] == [r["id"] for r in tr_rows], (
        f"Slot IDs drifted after scenario_lua writeback: before={[r['id'] for r in tr_rows]}, "
        f"after={[r['id'] for r in v_list]}"
    )
    v_by_id = {r["id"]: r for r in v_list}
    for orig in tr_rows:
        expected = orig.get("target") or orig["source"]
        actual = v_by_id[orig["id"]]["source"]
        assert actual == expected, (
            f"scenario_lua readback mismatch for {orig['id']}: expected={expected!r}, actual={actual!r}"
        )
    v_says = [r for r in v_list if r["kind"] == "say"]
    assert all(r["speaker"] == "司" for r in v_says), f"Speaker metadata lost on readback: {v_says}"

    # 2) Precedence test: .ast MUST win over scenario/*.lua when both exist in the archive
    prec_dir = tmp_root / "ast_precedence_game"
    prec_dir.mkdir(parents=True, exist_ok=True)
    write_pfs_archive(
        prec_dir / "root.pfs",
        [
            ("script/001.ast", SAMPLE_V2_OVERLAY.encode("utf-8")),
            ("scenario/01_legacy.lua", SAMPLE_SCENARIO_LUA_LEGACY.encode("utf-8")),
        ],
        version=8,
    )
    prec_corpus = tmp_root / "ast_precedence_corpus.jsonl"
    prec_stats = extract_game_to_jsonl(prec_dir, prec_corpus)
    assert prec_stats["script_dialect"] == "ast", f"Expected script_dialect=ast when .ast present, got {prec_stats}"
    assert prec_stats["ast_files"] == 1, f"Expected only script/001.ast (scenario/*.lua ignored), got {prec_stats}"
    prec_rows = [json.loads(line) for line in prec_corpus.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert all(r["file"] == "script/001.ast" for r in prec_rows), prec_rows
    assert all("LEGACY_LUA_PRECEDENCE_SENTINEL" not in r["source"] for r in prec_rows), prec_rows


def main() -> int:
    tmp_root = Path(tempfile.mkdtemp(prefix="papercup-artemis-fixture-"))
    try:
        run_pf8_overlay_roundtrip(tmp_root)
        run_pf6_roundtrip(tmp_root)
        run_archive_font_overlay_roundtrip(tmp_root)
        run_v2_trailing_rt2_roundtrip(tmp_root)
        run_v2_speaker_name_preservation_roundtrip(tmp_root)
        run_v1_multilingual_and_legacy_roundtrip(tmp_root)
        run_scenario_lua_dialect_and_rft_roundtrip(tmp_root)
        print(
            "[artemis-pfs] synthetic pf8 overlay + pf6 + archive font + trailing rt2 + "
            "v2/v1 speaker preservation + scenario_lua/rft/precedence PASSED"
        )
        return 0
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())

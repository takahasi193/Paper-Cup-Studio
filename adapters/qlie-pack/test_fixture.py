#!/usr/bin/env python3
"""Zero-copyright synthetic roundtrip self-test for the QLIE (qlie-pack) v2 GameAdapter."""

from __future__ import annotations

import contextlib
import hashlib
import io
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

import build_patch  # noqa: E402
import extract  # noqa: E402
import qlie_pack as QP  # noqa: E402
import qlie_text as QT  # noqa: E402


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _create_synthetic_game(game_root: Path) -> None:
    gd = game_root / "GameData"
    gd.mkdir(parents=True, exist_ok=True)
    (game_root / "EngineSetting.exe").write_bytes(b"MZ" + b"\x00" * 62)

    key_block, akey = QP.build_synthetic_key_block()
    common_keyfile = bytes(((i * 53 + 11) & 0xFF) for i in range(256))

    ch01 = "\r\n".join(
        [
            "@@start",
            "@^bgm,01",
            "％voice_0001",
            "【花音】",
            "おはよう、[rb,昨日,きのう]の件だけど。",
            "【花音】",
            "そのまま残す隣行テスト。",
            "^select,右へ進む,左へ進む",
            "^selectlabel,L_RIGHT,L_LEFT",
            '\\msgbox "[f,7][s,28,28][pc,セーブしますか？]"',
            '\\load "cg/bg01.png"',
            "",
        ]
    )
    ch02_old = "\r\n".join(["【花音】", "古いテキスト。", ""])
    ch02_new = "\r\n".join(["【花音】", "新しい台詞のテスト。", ""])
    game_cfg = "\r\n".join(
        [
            "GameTitle=テスト物語",
            "DefaultFont=MS Gothic",
            "Font[0].Name=MS UI Gothic",
            "",
        ]
    )
    font_list = "\r\n".join(
        [
            "Font[0].Name=MS Gothic",
            "",
        ]
    )
    fake_png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24

    pack0_entries = [
        QP.make_entry(
            QP.QLIE_V31_KEYFILE_NAME,
            common_keyfile,
            obfuscated=1,
            compressed=0,
            akey=akey,
        ),
        QP.make_entry(
            "scenario/ch01.s",
            QT.encode_text(ch01, "utf-16-le", True),
            obfuscated=2,
            compressed=1,
            akey=akey,
            common_source=common_keyfile,
        ),
        QP.make_entry(
            "scenario/ch02.s",
            QT.encode_text(ch02_old, "utf-16-le", True),
            obfuscated=1,
            compressed=0,
            akey=akey,
        ),
        QP.make_entry(
            "System/etc/Game.txt",
            QT.encode_text(game_cfg, "utf-16-le", True),
            obfuscated=0,
            compressed=0,
            akey=akey,
        ),
        QP.make_entry(
            "avg/imoscripter_fontlist.txt",
            QT.encode_text(font_list, "utf-16-le", True),
            obfuscated=0,
            compressed=0,
            akey=akey,
        ),
        QP.make_entry(
            "script/title/btn_start.png",
            fake_png,
            obfuscated=0,
            compressed=0,
            akey=akey,
        ),
        QP.make_entry(
            "font/game_ui.ttf",
            b"\x00\x01\x00\x00ORIG_QLIE_ARCHIVE_TTF",
            obfuscated=0,
            compressed=0,
            akey=akey,
        ),
        QP.make_entry(
            "font/proxy_font.ttf",
            b"\x00\x01\x00\x00ORIG_QLIE_PROXY_TTF",
            obfuscated=0,
            compressed=0,
            akey=akey,
        ),
        QP.make_entry(
            "font/disk_font.ttf",
            b"\x00\x01\x00\x00ORIG_QLIE_DISK_TTF",
            obfuscated=0,
            compressed=0,
            akey=akey,
        ),
    ]
    QP.write_pack_from_key_block(key_block, akey, pack0_entries, gd / "data0.pack")

    # data1.pack shadows scenario/ch02.s with newer content
    pack1_entries = [
        QP.make_entry(
            "scenario/ch02.s",
            QT.encode_text(ch02_new, "utf-16-le", True),
            obfuscated=1,
            compressed=1,
            akey=akey,
        ),
    ]
    QP.write_pack_from_key_block(key_block, akey, pack1_entries, gd / "data1.pack")


def run_flat_roundtrip(tmp_root: Path) -> None:
    game_dir = tmp_root / "flat_game"
    _create_synthetic_game(game_dir)

    pack0_before = _sha256(game_dir / "GameData" / "data0.pack")
    pack1_before = _sha256(game_dir / "GameData" / "data1.pack")

    # Stage a synthetic localized UI PNG in workspace ui-localize manifest
    ui_dir = game_dir / ".papercup" / "data" / "vn" / "ui-localize"
    (ui_dir / "staged").mkdir(parents=True, exist_ok=True)
    staged_png_bytes = b"\x89PNG\r\n\x1a\nLOCALIZED_UI_PNG"
    (ui_dir / "staged" / "btn_start.png").write_bytes(staged_png_bytes)
    ui_manifest = {
        "entries": [
            {
                "rel": "script/title/btn_start.png",
                "install_rel": "GameData/script/title/btn_start.png",
                "staged_rel": ".papercup/data/vn/ui-localize/staged/btn_start.png",
            }
        ]
    }
    (ui_dir / "manifest.json").write_text(json.dumps(ui_manifest, indent=2), encoding="utf-8")

    corpus_path = tmp_root / "corpus.jsonl"
    ext_summary = extract.extract_qlie_corpus(game_dir, corpus_path)
    assert ext_summary["rows"] >= 7, f"Unexpected extracted row count: {ext_summary}"
    expected_archive_fonts = [
        "font/disk_font.ttf",
        "font/game_ui.ttf",
        "font/proxy_font.ttf",
    ]
    assert ext_summary.get("archive_fonts") == expected_archive_fonts, f"Missing archive_fonts: {ext_summary}"

    # Verify extract.main() emits parseable JSON stdout containing archive_fonts (in-process, zero subprocess)
    cli_corpus_path = tmp_root / "cli_corpus.jsonl"
    stdout_buf = io.StringIO()
    with contextlib.redirect_stdout(stdout_buf):
        rc = extract.main(["extract.py", str(game_dir), str(cli_corpus_path)])
    assert rc == 0, f"extract.main failed with rc={rc}"
    cli_summary = json.loads(stdout_buf.getvalue())
    assert cli_summary.get("archive_fonts") == expected_archive_fonts, f"extract.main stdout missing archive_fonts: {cli_summary}"
    assert cli_summary.get("rows") == ext_summary["rows"]

    rows = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    sources = [r["source"] for r in rows]

    # Verify higher-numbered pack precedence (data1 > data0)
    assert "新しい台詞のテスト。" in sources, f"data1 shadow missing: {sources}"
    assert "古いテキスト。" not in sources, f"stale data0 leaked: {sources}"
    # Verify ruby stripping & [pc,...] narrowing without leading comma
    assert "おはよう、昨日の件だけど。" in sources, f"ruby strip failed: {sources}"
    assert "セーブしますか？" in sources, f"[pc,...] narrowing failed: {sources}"
    assert not any(s.startswith(",") for s in sources), f"leading comma leaked in [pc,...]: {sources}"
    # Verify speaker deduplication (only 1 name row for 花音 across both files)
    name_rows = [r for r in rows if r["kind"] == "name"]
    assert len(name_rows) == 1 and name_rows[0]["source"] == "花音", f"bad name dedupe: {name_rows}"
    # Verify non-translatable literals excluded
    assert not any("bg01.png" in s or "L_RIGHT" in s or "MS Gothic" in s for s in sources)

    translations = {
        "花音": "花音（中文）",
        "おはよう、昨日の件だけど。": "早上好，关于昨天的事情——这是一条更长的变长中文测试译文。",
        "右へ進む": "向右前进",
        "左へ進む": "向左前进",
        "セーブしますか？": "确认要保存进度吗？",
        "新しい台詞のテスト。": "第二章的新对白中文测试。",
        "テスト物語": "测试物语 中文版",
    }
    translated_path = tmp_root / "translated.jsonl"
    with translated_path.open("w", encoding="utf-8", newline="\n") as fh:
        for r in rows:
            out = dict(r)
            if r["source"] in translations:
                out["target"] = translations[r["source"]]
            fh.write(json.dumps(out, ensure_ascii=False) + "\n")

    patch_dir = tmp_root / "patch_out"
    prev_ws = os.environ.get("PAPERCUP_WORKSPACE")
    prev_font = os.environ.get("PAPERCUP_QLIE_FONT")
    os.environ["PAPERCUP_WORKSPACE"] = str(game_dir)
    os.environ["PAPERCUP_QLIE_FONT"] = "Microsoft YaHei"
    try:
        manifest = build_patch.build_qlie_patch(game_dir, translated_path, patch_dir)
    finally:
        if prev_ws is None:
            os.environ.pop("PAPERCUP_WORKSPACE", None)
        else:
            os.environ["PAPERCUP_WORKSPACE"] = prev_ws
        if prev_font is None:
            os.environ.pop("PAPERCUP_QLIE_FONT", None)
        else:
            os.environ["PAPERCUP_QLIE_FONT"] = prev_font

    assert manifest["format"] == "papercup-delta-patch"
    assert manifest["engine"] == "qlie"
    assert manifest.get("ui_localize_handled") is True
    assert manifest["summary"]["overlay_pack"] == "GameData/data2.pack", manifest["summary"]

    # Originals must remain completely untouched
    assert _sha256(game_dir / "GameData" / "data0.pack") == pack0_before
    assert _sha256(game_dir / "GameData" / "data1.pack") == pack1_before

    # Verify overlay pack contents & staged UI asset
    overlay_pack = patch_dir / "files" / "GameData" / "data2.pack"
    assert overlay_pack.is_file()
    _meta, overlay_entries = QP.load_entries(overlay_pack)
    assert overlay_entries["script/title/btn_start.png"]() == staged_png_bytes
    fl_decoded = QT.decode_text(overlay_entries["avg/imoscripter_fontlist.txt"]())
    assert fl_decoded is not None and "Font[0].Name=Microsoft YaHei" in fl_decoded[0]

    # Verify Game.txt retains BOTH translated GameTitle AND Chinese font overrides
    loose_cfg = patch_dir / "files" / "System" / "etc" / "Game.txt"
    assert loose_cfg.is_file()
    cfg_decoded = QT.decode_text(loose_cfg.read_bytes())
    assert cfg_decoded is not None
    assert "GameTitle=测试物语 中文版" in cfg_decoded[0]
    assert "DefaultFont=Microsoft YaHei" in cfg_decoded[0]
    assert "Font[0].Name=Microsoft YaHei" in cfg_decoded[0]

    # Simulate Oracle-1 verify_readback in an isolated sandbox copy
    sandbox = tmp_root / "sandbox"
    shutil.copytree(game_dir / "GameData", sandbox / "GameData")
    shutil.copy2(overlay_pack, sandbox / "GameData" / "data2.pack")
    (sandbox / "System" / "etc").mkdir(parents=True, exist_ok=True)
    shutil.copy2(loose_cfg, sandbox / "System" / "etc" / "Game.txt")

    readback_path = tmp_root / "readback.jsonl"
    os.environ["PAPERCUP_EXTRACT_MODE"] = "verify_readback"
    os.environ["PAPERCUP_VERIFY_PATCHED_FILES"] = json.dumps(
        ["GameData/data2.pack", "System/etc/Game.txt"]
    )
    try:
        extract.extract_qlie_corpus(sandbox, readback_path)
    finally:
        os.environ.pop("PAPERCUP_EXTRACT_MODE", None)
        os.environ.pop("PAPERCUP_VERIFY_PATCHED_FILES", None)

    rb_rows = [
        json.loads(line)
        for line in readback_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    rb_by_id = {r["id"]: r for r in rb_rows}
    for orig in rows:
        expected = translations.get(orig["source"], orig["source"])
        actual = rb_by_id[orig["id"]]["source"]
        assert actual == expected, f"Readback mismatch for {orig['id']}: {actual!r} != {expected!r}"

    # Verify cross-file speaker name fan-out in ch02.s
    ch02_say = [r for r in rb_rows if r["file"] == "scenario/ch02.s" and r["kind"] == "say"]
    assert len(ch02_say) == 1 and ch02_say[0]["speaker"] == "花音（中文）", ch02_say
    # Verify untouched neighbor line stayed exact
    assert "そのまま残す隣行テスト。" in [r["source"] for r in rb_rows]


def run_nested_roundtrip(tmp_root: Path) -> None:
    ws_dir = tmp_root / "nested_ws"
    nested_game = ws_dir / "SubGame"
    _create_synthetic_game(nested_game)

    corpus_path = tmp_root / "nested_corpus.jsonl"
    extract.extract_qlie_corpus(ws_dir, corpus_path)
    rows = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    translated_path = tmp_root / "nested_translated.jsonl"
    with translated_path.open("w", encoding="utf-8", newline="\n") as fh:
        for r in rows:
            out = dict(r)
            if r["source"] == "右へ進む":
                out["target"] = "嵌套目录测试：向右走"
            fh.write(json.dumps(out, ensure_ascii=False) + "\n")

    patch_dir = tmp_root / "nested_patch"
    manifest = build_patch.build_qlie_patch(ws_dir, translated_path, patch_dir)
    install_rels = {a["install_rel"] for a in manifest["artifacts"]}
    assert "SubGame/GameData/data2.pack" in install_rels, install_rels
    assert "SubGame/System/etc/Game.txt" in install_rels, install_rels

    # Verify smoke-only PAPERCUP_SCENE_JUMP_OVERLAY_DIR packs jump script into data2.pack
    sj_dir = tmp_root / "qlie_scene_jump"
    (sj_dir / "scenario").mkdir(parents=True, exist_ok=True)
    sj_payload = QT.encode_text("@@jump\r\n^jump,scenario/ch02.s\r\n", "utf-16-le", True)
    (sj_dir / "scenario" / "start_jump.s").write_bytes(sj_payload)
    sj_patch_dir = tmp_root / "nested_sj_patch"
    prev_sj = os.environ.get("PAPERCUP_SCENE_JUMP_OVERLAY_DIR")
    os.environ["PAPERCUP_SCENE_JUMP_OVERLAY_DIR"] = str(sj_dir)
    try:
        sj_manifest = build_patch.build_qlie_patch(ws_dir, translated_path, sj_patch_dir)
    finally:
        if prev_sj is None:
            os.environ.pop("PAPERCUP_SCENE_JUMP_OVERLAY_DIR", None)
        else:
            os.environ["PAPERCUP_SCENE_JUMP_OVERLAY_DIR"] = prev_sj
    assert sj_manifest.get("scene_jump_overlay_handled") is True
    assert sj_manifest.get("scene_jump_overlay_consumed") == ["scenario/start_jump.s"]
    sj_pack = sj_patch_dir / "files" / "SubGame" / "GameData" / "data2.pack"
    _sj_meta, sj_entries = QP.load_entries(sj_pack)
    assert sj_entries["scenario/start_jump.s"]() == sj_payload


def run_archive_font_overlay_roundtrip(tmp_root: Path) -> None:
    game_dir = tmp_root / "font_overlay_game"
    _create_synthetic_game(game_dir)

    # Loose disk font shadows archive entry -> must remain loose
    disk_font = game_dir / "font" / "disk_font.ttf"
    disk_font.parent.mkdir(parents=True, exist_ok=True)
    disk_font.write_bytes(b"\x00\x01\x00\x00DISK_EXISTING_QLIE_TTF")

    corpus_path = tmp_root / "qlie_font_corpus.jsonl"
    extract.extract_qlie_corpus(game_dir, corpus_path)
    rows = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    translated_path = tmp_root / "qlie_font_translated.jsonl"
    with translated_path.open("w", encoding="utf-8", newline="\n") as fh:
        for r in rows:
            out = dict(r)
            if r["source"] == "右へ進む":
                out["target"] = "字体封包测试：向右前进"
            fh.write(json.dumps(out, ensure_ascii=False) + "\n")

    fonts_dir = game_dir / ".papercup" / "data" / "vn" / "fonts"
    staged_dir = fonts_dir / "files" / "font"
    staged_dir.mkdir(parents=True, exist_ok=True)
    archive_font_bytes = b"\x00\x01\x00\x00PATCHED_QLIE_ARCHIVE_FONT"
    proxy_font_bytes = b"\x00\x01\x00\x00PATCHED_QLIE_PROXY_FONT"
    loose_font_bytes = b"\x00\x01\x00\x00PATCHED_QLIE_DISK_FONT"
    extra_font_bytes = b"\x00\x01\x00\x00PATCHED_QLIE_EXTRA_FONT"
    (staged_dir / "game_ui.ttf").write_bytes(archive_font_bytes)
    (staged_dir / "proxy_font.ttf").write_bytes(proxy_font_bytes)
    (staged_dir / "disk_font.ttf").write_bytes(loose_font_bytes)
    (staged_dir / "new_extra.ttf").write_bytes(extra_font_bytes)

    (fonts_dir / "manifest.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "entries": [
                    {
                        "install_rel": "font/game_ui.ttf",
                        "patched_rel": "files/font/game_ui.ttf",
                        "requires_proxy_load": False,
                    },
                    {
                        "install_rel": "font/proxy_font.ttf",
                        "patched_rel": "files/font/proxy_font.ttf",
                        "requires_proxy_load": True,
                    },
                    {
                        "install_rel": "font/disk_font.ttf",
                        "patched_rel": "files/font/disk_font.ttf",
                        "requires_proxy_load": False,
                    },
                    {
                        "install_rel": "font/new_extra.ttf",
                        "patched_rel": "files/font/new_extra.ttf",
                        "requires_proxy_load": False,
                    },
                ],
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    patch_dir = tmp_root / "qlie_font_patch"
    prev_ws = os.environ.get("PAPERCUP_WORKSPACE")
    os.environ["PAPERCUP_WORKSPACE"] = str(game_dir)
    try:
        manifest = build_patch.build_qlie_patch(game_dir, translated_path, patch_dir)
    finally:
        if prev_ws is None:
            os.environ.pop("PAPERCUP_WORKSPACE", None)
        else:
            os.environ["PAPERCUP_WORKSPACE"] = prev_ws

    assert manifest.get("fonts_handled") is True, manifest
    assert set(manifest.get("fonts_consumed") or []) == {
        "font/game_ui.ttf",
        "font/proxy_font.ttf",
        "font/disk_font.ttf",
        "font/new_extra.ttf",
    }, manifest
    assert manifest["summary"]["pack_fonts"] == 1, manifest["summary"]
    assert manifest["summary"]["loose_fonts"] == 3, manifest["summary"]

    artifacts = manifest["artifacts"]
    overlay_art = next(a for a in artifacts if a["kind"] == "archive_overlay")
    assert overlay_art.get("patched_fonts") == 1, overlay_art
    overlay_pack = patch_dir / overlay_art["patch_rel"]
    _meta, overlay_entries = QP.load_entries(overlay_pack)
    assert overlay_entries["font/game_ui.ttf"]() == archive_font_bytes
    assert "font/proxy_font.ttf" not in overlay_entries
    assert "font/disk_font.ttf" not in overlay_entries
    assert "font/new_extra.ttf" not in overlay_entries

    loose_fonts = {a["install_rel"]: a for a in artifacts if a["kind"] == "font"}
    assert set(loose_fonts.keys()) == {
        "font/proxy_font.ttf",
        "font/disk_font.ttf",
        "font/new_extra.ttf",
    }, loose_fonts
    assert loose_fonts["font/proxy_font.ttf"]["action"] == "add"
    assert (patch_dir / loose_fonts["font/proxy_font.ttf"]["patch_rel"]).read_bytes() == proxy_font_bytes
    assert loose_fonts["font/disk_font.ttf"]["action"] == "replace"
    assert (patch_dir / loose_fonts["font/disk_font.ttf"]["patch_rel"]).read_bytes() == loose_font_bytes
    assert loose_fonts["font/new_extra.ttf"]["action"] == "add"
    assert (patch_dir / loose_fonts["font/new_extra.ttf"]["patch_rel"]).read_bytes() == extra_font_bytes


def run_font_env_and_scene_jump_cfg_roundtrip(tmp_root: Path) -> None:
    game_dir = tmp_root / "font_env_game"
    _create_synthetic_game(game_dir)

    corpus_path = tmp_root / "font_env_corpus.jsonl"
    extract.extract_qlie_corpus(game_dir, corpus_path)
    rows = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    translated_path = tmp_root / "font_env_translated.jsonl"
    with translated_path.open("w", encoding="utf-8", newline="\n") as fh:
        for r in rows:
            out = dict(r)
            if r["source"] == "右へ進む":
                out["target"] = "字体环境变量测试：向右前进"
            fh.write(json.dumps(out, ensure_ascii=False) + "\n")

    prev_qlie_font = os.environ.get("PAPERCUP_QLIE_FONT")
    prev_font_family = os.environ.get("PAPERCUP_FONT_FAMILY")
    prev_sj = os.environ.get("PAPERCUP_SCENE_JUMP_OVERLAY_DIR")
    prev_ws = os.environ.get("PAPERCUP_WORKSPACE")

    try:
        os.environ.pop("PAPERCUP_WORKSPACE", None)
        os.environ.pop("PAPERCUP_SCENE_JUMP_OVERLAY_DIR", None)

        # 1) PAPERCUP_FONT_FAMILY honored when PAPERCUP_QLIE_FONT is unset
        os.environ.pop("PAPERCUP_QLIE_FONT", None)
        os.environ["PAPERCUP_FONT_FAMILY"] = "Source Han Sans SC"
        patch_family = tmp_root / "patch_font_family"
        build_patch.build_qlie_patch(game_dir, translated_path, patch_family)

        cfg_family = QT.decode_text((patch_family / "files" / "System" / "etc" / "Game.txt").read_bytes())
        assert cfg_family is not None
        assert "DefaultFont=Source Han Sans SC" in cfg_family[0], cfg_family[0]
        assert "Font[0].Name=Source Han Sans SC" in cfg_family[0], cfg_family[0]
        _m1, entries_family = QP.load_entries(patch_family / "files" / "GameData" / "data2.pack")
        fl_family = QT.decode_text(entries_family["avg/imoscripter_fontlist.txt"]())
        assert fl_family is not None and "Font[0].Name=Source Han Sans SC" in fl_family[0], fl_family

        # 2) PAPERCUP_QLIE_FONT overrides PAPERCUP_FONT_FAMILY when both are set
        os.environ["PAPERCUP_FONT_FAMILY"] = "Source Han Sans SC"
        os.environ["PAPERCUP_QLIE_FONT"] = "SimHei"
        patch_override = tmp_root / "patch_font_override"
        build_patch.build_qlie_patch(game_dir, translated_path, patch_override)

        cfg_override = QT.decode_text((patch_override / "files" / "System" / "etc" / "Game.txt").read_bytes())
        assert cfg_override is not None
        assert "DefaultFont=SimHei" in cfg_override[0], cfg_override[0]
        assert "Font[0].Name=SimHei" in cfg_override[0], cfg_override[0]
        assert "Source Han Sans SC" not in cfg_override[0]
        _m2, entries_override = QP.load_entries(patch_override / "files" / "GameData" / "data2.pack")
        fl_override = QT.decode_text(entries_override["avg/imoscripter_fontlist.txt"]())
        assert fl_override is not None and "Font[0].Name=SimHei" in fl_override[0], fl_override

        # 3) PAPERCUP_SCENE_JUMP_OVERLAY_DIR with System/etc/Game.txt + .s jump script:
        #    Game.txt routes to loose files/.../System/etc/Game.txt (preserving jump directive + font overrides,
        #    NOT inside dataN.pack), while .s script packs into dataN.pack.
        sj_dir = tmp_root / "qlie_sj_cfg_and_script"
        (sj_dir / "System" / "etc").mkdir(parents=True, exist_ok=True)
        (sj_dir / "scenario").mkdir(parents=True, exist_ok=True)
        sj_cfg_text = "\r\n".join(
            [
                "GameTitle=テスト物語",
                "StartScript=scenario/boot_jump.s",
                "DefaultFont=MS Gothic",
                "Font[0].Name=MS UI Gothic",
                "",
            ]
        )
        (sj_dir / "System" / "etc" / "Game.txt").write_bytes(QT.encode_text(sj_cfg_text, "utf-16-le", True))
        sj_script_payload = QT.encode_text("@@boot\r\n^jump,scenario/ch02.s\r\n", "utf-16-le", True)
        (sj_dir / "scenario" / "boot_jump.s").write_bytes(sj_script_payload)

        os.environ.pop("PAPERCUP_QLIE_FONT", None)
        os.environ["PAPERCUP_FONT_FAMILY"] = "Noto Sans SC"
        os.environ["PAPERCUP_SCENE_JUMP_OVERLAY_DIR"] = str(sj_dir)
        patch_sj_cfg = tmp_root / "patch_sj_cfg"
        sj_manifest = build_patch.build_qlie_patch(game_dir, translated_path, patch_sj_cfg)

        assert sj_manifest.get("scene_jump_overlay_handled") is True, sj_manifest
        assert sj_manifest.get("scene_jump_overlay_consumed") == [
            "System/etc/Game.txt",
            "scenario/boot_jump.s",
        ], sj_manifest

        loose_sj_cfg = patch_sj_cfg / "files" / "System" / "etc" / "Game.txt"
        assert loose_sj_cfg.is_file()
        decoded_sj_cfg = QT.decode_text(loose_sj_cfg.read_bytes())
        assert decoded_sj_cfg is not None
        assert "StartScript=scenario/boot_jump.s" in decoded_sj_cfg[0], decoded_sj_cfg[0]
        assert "DefaultFont=Noto Sans SC" in decoded_sj_cfg[0], decoded_sj_cfg[0]
        assert "Font[0].Name=Noto Sans SC" in decoded_sj_cfg[0], decoded_sj_cfg[0]

        _m3, sj_pack_entries = QP.load_entries(patch_sj_cfg / "files" / "GameData" / "data2.pack")
        assert sj_pack_entries["scenario/boot_jump.s"]() == sj_script_payload
        assert all(k.lower() != "system/etc/game.txt" for k in sj_pack_entries), list(sj_pack_entries.keys())
    finally:
        for key, prev in (
            ("PAPERCUP_QLIE_FONT", prev_qlie_font),
            ("PAPERCUP_FONT_FAMILY", prev_font_family),
            ("PAPERCUP_SCENE_JUMP_OVERLAY_DIR", prev_sj),
            ("PAPERCUP_WORKSPACE", prev_ws),
        ):
            if prev is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = prev


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="papercup-qlie-fixture-") as td:
        tmp_root = Path(td)
        run_flat_roundtrip(tmp_root)
        run_nested_roundtrip(tmp_root)
        run_archive_font_overlay_roundtrip(tmp_root)
        run_font_env_and_scene_jump_cfg_roundtrip(tmp_root)
    sys.stdout.write("[qlie-pack:test_fixture] PASS (flat + nested obf0/1/2 + BPE + UI + Game.txt + archive fonts + font env + scene-jump cfg roundtrip)\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

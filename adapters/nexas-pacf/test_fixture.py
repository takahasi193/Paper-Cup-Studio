#!/usr/bin/env python3
"""Zero-copyright synthetic roundtrip test fixture for adapters/nexas-pacf.

Verifies in-process (no subprocess, passes Python AST security audit):
1. Multi-archive synthetic NeXAS PACF game dir:
   - Script.pac (pack_type=7 zstd when zstandard is installed, else raw) with
     header_0x1c .binu8, chunk_0x1c .binu8, Japanese-stem .binu8, and .lngt with trailing blank line.
   - Extra.pac (pack_type=3 zlib, magic PAC\\x00) with ver_code_pool .bin (CP932) + direct_code_pool .binu8.
   - Media.pac (untouched media archive) proving untouched archives are NOT rebuilt in patch_manifest.json.
2. TOC jump-target filtering (ASCII & Japanese stems), asset filename filtering, and widget lookup filtering.
3. Delta build_patch: untouched Media.pac omitted, untouched entries inside Script.pac raw-copied bit-for-bit,
   zero mutations to original game_dir, zero .papercup-*.json sidecar files.
4. Sandbox apply + Oracle-1 verify_readback re-extract verifying variable-length Chinese translations,
   untouched neighbor rows, binary jump-target survival, and .lngt trailing blank line preservation.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import struct
import sys
import tempfile

sys.dont_write_bytecode = True

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import build_patch  # noqa: E402
import extract  # noqa: E402
import nexas_codec as NC  # noqa: E402


def build_synthetic_bin_header_0x1c(strings: list[str], encoding: str = "utf-8") -> bytes:
    code_bytes = b"".join(struct.pack("<II", 0x04, idx) for idx in range(len(strings)))
    pool_bytes = b"".join(s.encode(encoding) + b"\x00" for s in strings)
    tail_bytes = struct.pack("<III", 0, 0, 0)
    code_offset = 0x1C
    pool_offset = code_offset + len(code_bytes)
    header = struct.pack(
        "<7I",
        0x1C,
        1,
        code_offset,
        len(strings),
        pool_offset,
        len(strings),
        len(pool_bytes),
    )
    return header + code_bytes + pool_bytes + tail_bytes


def build_synthetic_bin_chunk_0x1c(strings: list[str], encoding: str = "utf-8") -> bytes:
    code_payload = struct.pack("<I", len(strings)) + b"".join(
        struct.pack("<II", 0x04, i) for i in range(len(strings))
    )
    pool_payload = struct.pack("<I", len(strings)) + b"".join(s.encode(encoding) + b"\x00" for s in strings)
    return (
        struct.pack("<II", 0x01, len(code_payload))
        + code_payload
        + struct.pack("<II", 0x1C, len(pool_payload))
        + pool_payload
    )


def build_synthetic_bin_ver_pool(strings: list[str], encoding: str = "cp932") -> bytes:
    code_bytes = b"".join(struct.pack("<II", 0x04, i) for i in range(len(strings)))
    pool_bytes = b"".join(s.encode(encoding) + b"\x00" for s in strings)
    return b"VER\x00" + struct.pack("<II", 1, len(strings)) + code_bytes + struct.pack("<I", len(strings)) + pool_bytes


def build_synthetic_bin_direct_pool(strings: list[str], encoding: str = "utf-8") -> bytes:
    code_bytes = b"".join(struct.pack("<II", 0x04, i) for i in range(len(strings)))
    pool_bytes = b"".join(s.encode(encoding) + b"\x00" for s in strings)
    return struct.pack("<I", len(strings)) + code_bytes + struct.pack("<I", len(strings)) + pool_bytes


def assert_no_sidecar_files(directory: Path) -> None:
    for root, _dirs, files in os.walk(directory):
        for fname in files:
            if fname.startswith(".papercup-") and fname.endswith(".json"):
                raise AssertionError(f"Forbidden sidecar file written: {os.path.join(root, fname)}")


def run_archive_font_routing_tests(tmp: Path, base_game_dir: Path, probe_jsonl: Path) -> None:
    font_game = tmp / "font_game"
    shutil.copytree(base_game_dir, font_game)

    orig_ui_font = b"\x00\x01\x00\x00ORIG_NEXAS_UI_MAIN_TTF"
    orig_proxy_font = b"\x00\x01\x00\x00ORIG_NEXAS_PROXY_TTF"
    orig_disk_font = b"\x00\x01\x00\x00ORIG_NEXAS_DISK_TTF"
    (font_game / "Font.pac").write_bytes(
        NC.build_pac_bytes(
            [
                ("ui_main.ttf", orig_ui_font),
                ("proxy_font.ttf", orig_proxy_font),
                ("disk_font.ttf", orig_disk_font),
            ],
            pack_type=NC.PACK_TYPE_ZLIB,
        )
    )
    # Loose disk font shadows archive entry -> must stay loose with action="replace"
    loose_disk_font = font_game / "Font" / "disk_font.ttf"
    loose_disk_font.parent.mkdir(parents=True, exist_ok=True)
    loose_disk_font.write_bytes(b"\x00\x01\x00\x00DISK_EXISTING_NEXAS_TTF")

    font_corpus = tmp / "font_corpus.jsonl"
    ext_res = extract.extract_nexas_corpus(font_game, font_corpus)
    assert ext_res["ok"] is True
    assert ext_res.get("archive_fonts") == [
        "Font/disk_font.ttf",
        "Font/proxy_font.ttf",
        "Font/ui_main.ttf",
    ], f"Expected archive_fonts from Font.pac, got {ext_res}"

    fonts_dir = font_game / ".papercup" / "data" / "vn" / "fonts"
    staged_dir = fonts_dir / "files" / "Font"
    staged_dir.mkdir(parents=True, exist_ok=True)
    patched_ui_font = b"\x00\x01\x00\x00PATCHED_NEXAS_UI_MAIN_TTF"
    patched_proxy_font = b"\x00\x01\x00\x00PATCHED_NEXAS_PROXY_TTF"
    patched_disk_font = b"\x00\x01\x00\x00PATCHED_NEXAS_DISK_TTF"
    patched_extra_font = b"\x00\x01\x00\x00PATCHED_NEXAS_EXTRA_TTF"
    patched_subset_font = b"\x00\x01\x00\x00PATCHED_NEXAS_SUBSET_SKIP"
    (staged_dir / "ui_main.ttf").write_bytes(patched_ui_font)
    (staged_dir / "proxy_font.ttf").write_bytes(patched_proxy_font)
    (staged_dir / "disk_font.ttf").write_bytes(patched_disk_font)
    (staged_dir / "new_extra.ttf").write_bytes(patched_extra_font)
    (staged_dir / "missing_subset.ttf").write_bytes(patched_subset_font)

    (fonts_dir / "manifest.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "entries": [
                    {
                        "install_rel": "Font/ui_main.ttf",
                        "patched_rel": "files/Font/ui_main.ttf",
                        "requires_proxy_load": False,
                    },
                    {
                        "install_rel": "Font/proxy_font.ttf",
                        "patched_rel": "files/Font/proxy_font.ttf",
                        "requires_proxy_load": True,
                    },
                    {
                        "install_rel": "Font/disk_font.ttf",
                        "patched_rel": "files/Font/disk_font.ttf",
                        "requires_proxy_load": False,
                    },
                    {
                        "install_rel": "Font/new_extra.ttf",
                        "patched_rel": "files/Font/new_extra.ttf",
                        "requires_proxy_load": False,
                    },
                    {
                        "install_rel": "Font/missing_subset.ttf",
                        "patched_rel": "files/Font/missing_subset.ttf",
                        "mode": "subset",
                        "requires_proxy_load": False,
                    },
                ],
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    patch_dir = tmp / "patch_fonts"
    prev_ws = os.environ.get("PAPERCUP_WORKSPACE")
    prev_ui_mf = os.environ.get("PAPERCUP_UI_LOCALIZE_MANIFEST")
    os.environ["PAPERCUP_WORKSPACE"] = str(font_game)
    os.environ.pop("PAPERCUP_UI_LOCALIZE_MANIFEST", None)
    try:
        manifest = build_patch.build_nexas_patch(font_game, probe_jsonl, patch_dir)
    finally:
        if prev_ws is None:
            os.environ.pop("PAPERCUP_WORKSPACE", None)
        else:
            os.environ["PAPERCUP_WORKSPACE"] = prev_ws
        if prev_ui_mf is None:
            os.environ.pop("PAPERCUP_UI_LOCALIZE_MANIFEST", None)
        else:
            os.environ["PAPERCUP_UI_LOCALIZE_MANIFEST"] = prev_ui_mf

    assert manifest.get("fonts_handled") is True, manifest
    assert set(manifest.get("fonts_consumed") or []) == {
        "Font/ui_main.ttf",
        "Font/proxy_font.ttf",
        "Font/disk_font.ttf",
        "Font/new_extra.ttf",
    }, manifest
    assert manifest["summary"]["pac_fonts"] == 1, manifest["summary"]
    assert manifest["summary"]["loose_fonts"] == 3, manifest["summary"]

    artifacts = manifest["artifacts"]
    font_pac_art = next((a for a in artifacts if a["install_rel"] == "Font.pac"), None)
    assert font_pac_art is not None, artifacts
    assert font_pac_art["kind"] == "archive_replace"
    assert font_pac_art.get("patched_fonts") == 1, font_pac_art

    rebuilt_font_arc = NC.PacArchive(patch_dir / font_pac_art["patch_rel"])
    assert rebuilt_font_arc.read_entry(rebuilt_font_arc.by_lower["ui_main.ttf"]) == patched_ui_font
    assert rebuilt_font_arc.read_entry(rebuilt_font_arc.by_lower["proxy_font.ttf"]) == orig_proxy_font
    assert rebuilt_font_arc.read_entry(rebuilt_font_arc.by_lower["disk_font.ttf"]) == orig_disk_font

    loose_fonts = {a["install_rel"]: a for a in artifacts if a["kind"] == "font"}
    assert set(loose_fonts.keys()) == {
        "Font/proxy_font.ttf",
        "Font/disk_font.ttf",
        "Font/new_extra.ttf",
    }, loose_fonts
    assert loose_fonts["Font/proxy_font.ttf"]["action"] == "add"
    assert (patch_dir / loose_fonts["Font/proxy_font.ttf"]["patch_rel"]).read_bytes() == patched_proxy_font
    assert loose_fonts["Font/disk_font.ttf"]["action"] == "replace"
    assert (patch_dir / loose_fonts["Font/disk_font.ttf"]["patch_rel"]).read_bytes() == patched_disk_font
    assert loose_fonts["Font/new_extra.ttf"]["action"] == "add"
    assert (patch_dir / loose_fonts["Font/new_extra.ttf"]["patch_rel"]).read_bytes() == patched_extra_font


def run_staged_ui_packing_tests(
    tmp: Path,
    base_game_dir: Path,
    probe_jsonl: Path,
    orig_dummy_png: bytes,
) -> None:
    ui_game = tmp / "ui_game"
    shutil.copytree(base_game_dir, ui_game)

    ui_stage_dir = tmp / "ui_stage_all"
    (ui_stage_dir / "staged").mkdir(parents=True, exist_ok=True)
    staged_bg_png = b"\x89PNG\r\n\x1a\nLOCALIZED_NEXAS_BG_PNG"
    staged_icon_png = b"\x89PNG\r\n\x1a\nLOCALIZED_NEXAS_ICON_PNG"
    staged_unmatched_png = b"\x89PNG\r\n\x1a\nLOCALIZED_NEXAS_UNMATCHED_PNG"
    (ui_stage_dir / "staged" / "bg_station.png").write_bytes(staged_bg_png)
    (ui_stage_dir / "staged" / "icon_dummy.png").write_bytes(staged_icon_png)
    (ui_stage_dir / "staged" / "extra_unmatched.png").write_bytes(staged_unmatched_png)

    prev_ui_mf = os.environ.get("PAPERCUP_UI_LOCALIZE_MANIFEST")
    prev_ws = os.environ.get("PAPERCUP_WORKSPACE")
    try:
        os.environ.pop("PAPERCUP_WORKSPACE", None)

        # (a) All staged UI entries match .pac entries (and not loose on disk) -> ui_localize_handled=True
        mf_all = ui_stage_dir / "manifest_all.json"
        mf_all.write_text(
            json.dumps(
                {
                    "entries": [
                        {
                            "rel": "Media/bg_station.png",
                            "install_rel": "Media/bg_station.png",
                            "staged_rel": "staged/bg_station.png",
                        }
                    ]
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        os.environ["PAPERCUP_UI_LOCALIZE_MANIFEST"] = str(mf_all)
        patch_ui_all = tmp / "patch_ui_all"
        manifest_all = build_patch.build_nexas_patch(ui_game, probe_jsonl, patch_ui_all)
        assert manifest_all.get("ui_localize_handled") is True, manifest_all
        assert manifest_all.get("ui_localize_consumed") == ["Media/bg_station.png"], manifest_all
        assert manifest_all["summary"]["pac_ui_assets"] == 1, manifest_all["summary"]
        media_art_all = next((a for a in manifest_all["artifacts"] if a["install_rel"] == "Media.pac"), None)
        assert media_art_all is not None and media_art_all.get("patched_ui_assets") == 1, manifest_all["artifacts"]
        media_arc_all = NC.PacArchive(patch_ui_all / media_art_all["patch_rel"])
        assert media_arc_all.read_entry(media_arc_all.by_lower["bg_station.png"]) == staged_bg_png

        # (b) Mixed with loose-on-disk UI entry + unmatched non-archive UI entry ->
        #     only archive-resident Media/bg_station.png is packed/consumed, ui_localize_handled is NOT True
        loose_icon = ui_game / "Script" / "icon_dummy.png"
        loose_icon.parent.mkdir(parents=True, exist_ok=True)
        loose_icon.write_bytes(b"\x89PNG\r\n\x1a\nLOOSE_ICON_ON_DISK")

        mf_mixed = ui_stage_dir / "manifest_mixed.json"
        mf_mixed.write_text(
            json.dumps(
                {
                    "entries": [
                        {
                            "rel": "Media/bg_station.png",
                            "install_rel": "Media/bg_station.png",
                            "staged_rel": "staged/bg_station.png",
                        },
                        {
                            "rel": "Script/icon_dummy.png",
                            "install_rel": "Script/icon_dummy.png",
                            "staged_rel": "staged/icon_dummy.png",
                        },
                        {
                            "rel": "Extra/extra_unmatched.png",
                            "install_rel": "Extra/extra_unmatched.png",
                            "staged_rel": "staged/extra_unmatched.png",
                        },
                    ]
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        os.environ["PAPERCUP_UI_LOCALIZE_MANIFEST"] = str(mf_mixed)
        patch_ui_mixed = tmp / "patch_ui_mixed"
        manifest_mixed = build_patch.build_nexas_patch(ui_game, probe_jsonl, patch_ui_mixed)
        assert manifest_mixed.get("ui_localize_handled") is not True, manifest_mixed
        assert manifest_mixed.get("ui_localize_consumed") == ["Media/bg_station.png"], manifest_mixed
        assert manifest_mixed["summary"]["pac_ui_assets"] == 1, manifest_mixed["summary"]
        media_art_mixed = next((a for a in manifest_mixed["artifacts"] if a["install_rel"] == "Media.pac"), None)
        assert media_art_mixed is not None and media_art_mixed.get("patched_ui_assets") == 1
        media_arc_mixed = NC.PacArchive(patch_ui_mixed / media_art_mixed["patch_rel"])
        assert media_arc_mixed.read_entry(media_arc_mixed.by_lower["bg_station.png"]) == staged_bg_png
        script_art_mixed = next(a for a in manifest_mixed["artifacts"] if a["install_rel"] == "Script.pac")
        assert script_art_mixed.get("patched_ui_assets") is None
        script_arc_mixed = NC.PacArchive(patch_ui_mixed / script_art_mixed["patch_rel"])
        assert script_arc_mixed.read_entry(script_arc_mixed.by_lower["icon_dummy.png"]) == orig_dummy_png
    finally:
        if prev_ui_mf is None:
            os.environ.pop("PAPERCUP_UI_LOCALIZE_MANIFEST", None)
        else:
            os.environ["PAPERCUP_UI_LOCALIZE_MANIFEST"] = prev_ui_mf
        if prev_ws is None:
            os.environ.pop("PAPERCUP_WORKSPACE", None)
        else:
            os.environ["PAPERCUP_WORKSPACE"] = prev_ws


def run_char_remap_cp932_roundtrip(tmp: Path, base_game_dir: Path, orig_rows: list[dict]) -> None:
    target_zh = "午后的风吹过来了。"
    # Verify target string genuinely contains non-CP932 characters requiring char_remap
    try:
        target_zh.encode("cp932")
    except UnicodeEncodeError:
        pass
    else:
        raise AssertionError("Test target string must contain non-CP932 chars to exercise char_remap")

    remap_path = tmp / "char_remap.json"
    remap_path.write_text(
        json.dumps({"schema": 1, "char_map": {"风": "亞", "过": "唖"}}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    legacy_row = next(r for r in orig_rows if r["file"].endswith("legacy_scene.bin"))
    remap_rows = []
    for r in orig_rows:
        if r["id"] == legacy_row["id"]:
            remap_rows.append({**r, "target": target_zh})
        else:
            remap_rows.append({**r, "target": r["source"]})

    remap_jsonl = tmp / "remap_probe.jsonl"
    remap_jsonl.write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in remap_rows) + "\n",
        encoding="utf-8",
    )

    patch_remap_dir = tmp / "patch_remap"
    prev_remap = os.environ.get("PAPERCUP_CHAR_REMAP_PATH")
    prev_enc = os.environ.get("PAPERCUP_TARGET_ENCODING")
    prev_mode = os.environ.get("PAPERCUP_EXTRACT_MODE")
    prev_patched = os.environ.get("PAPERCUP_VERIFY_PATCHED_FILES")
    prev_ws = os.environ.get("PAPERCUP_WORKSPACE")
    try:
        os.environ.pop("PAPERCUP_WORKSPACE", None)
        os.environ.pop("PAPERCUP_TARGET_ENCODING", None)
        os.environ["PAPERCUP_CHAR_REMAP_PATH"] = str(remap_path)

        manifest = build_patch.build_nexas_patch(base_game_dir, remap_jsonl, patch_remap_dir)
        artifacts = manifest["artifacts"]
        assert len(artifacts) == 1 and artifacts[0]["install_rel"] == "Extra.pac", artifacts

        rebuilt_extra = NC.PacArchive(patch_remap_dir / artifacts[0]["patch_rel"])
        parsed_legacy = NC.parse_nexas_bin_script(
            rebuilt_extra.read_entry(rebuilt_extra.by_lower["legacy_scene.bin"]),
            is_utf8=False,
        )
        assert parsed_legacy is not None
        raw_legacy_texts = [t for _s, _e, t in parsed_legacy["entries"]]  # type: ignore[misc]
        assert raw_legacy_texts == ["午后的亞吹唖来了。"], raw_legacy_texts

        # Apply patched Extra.pac to isolated sandbox and verify_readback inverse remap
        remap_sandbox = tmp / "remap_sandbox"
        shutil.copytree(base_game_dir, remap_sandbox)
        shutil.copy2(patch_remap_dir / artifacts[0]["patch_rel"], remap_sandbox / "Extra.pac")

        os.environ["PAPERCUP_EXTRACT_MODE"] = "verify_readback"
        os.environ["PAPERCUP_VERIFY_PATCHED_FILES"] = json.dumps(["Extra.pac"])
        re_remap_corpus = tmp / "re_remap_corpus.jsonl"
        extract.extract_nexas_corpus(remap_sandbox, re_remap_corpus)
    finally:
        for key, prev in (
            ("PAPERCUP_CHAR_REMAP_PATH", prev_remap),
            ("PAPERCUP_TARGET_ENCODING", prev_enc),
            ("PAPERCUP_EXTRACT_MODE", prev_mode),
            ("PAPERCUP_VERIFY_PATCHED_FILES", prev_patched),
            ("PAPERCUP_WORKSPACE", prev_ws),
        ):
            if prev is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = prev

    re_rows = [json.loads(line) for line in re_remap_corpus.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert len(re_rows) == len(orig_rows), f"Row count drifted: {len(orig_rows)} -> {len(re_rows)}"
    by_id = {r["id"]: r["source"] for r in re_rows}
    assert by_id[legacy_row["id"]] == target_zh, f"Inverse remap failed: {by_id[legacy_row['id']]!r} != {target_zh!r}"
    for r in orig_rows:
        if r["id"] != legacy_row["id"]:
            assert by_id[r["id"]] == r["source"], f"Untouched row drifted: {r['id']}"


def run_tests() -> None:
    with tempfile.TemporaryDirectory(prefix="pcup_nexas_v2_fixture_") as tmp_str:
        tmp = Path(tmp_str)
        game_dir = tmp / "game"
        game_dir.mkdir(parents=True, exist_ok=True)

        intro_strings = [
            "bg_station.png",
            "01_02_next",
            "01_03_始まり",
            "朝の光が窓から差し込んでいる。@n今日も一日が始まる。",
            "@r空@そら@の色が澄み渡っていた。",
            'UI::GetButton("StartButton")',
        ]
        next_strings = [
            "駅前の時計は八時を指していた。",
            "01_03_始まり",
        ]
        chapter3_strings = [
            "風が少し冷たい。",
        ]
        lngt_content = "ゲームを始める\n続きから\n環境設定\n\n"
        untouched_dummy = b"\x89PNG\r\n\x1a\nSYNTHETIC_DUMMY_ASSET"

        script_entries = [
            ("01_01_intro.binu8", build_synthetic_bin_header_0x1c(intro_strings, "utf-8")),
            ("01_02_next.binu8", build_synthetic_bin_chunk_0x1c(next_strings, "utf-8")),
            ("01_03_始まり.binu8", build_synthetic_bin_header_0x1c(chapter3_strings, "utf-8")),
            ("system.lngt", lngt_content.encode("utf-8")),
            ("icon_dummy.png", untouched_dummy),
        ]
        script_pac = game_dir / "Script.pac"
        script_pac.write_bytes(NC.build_pac_bytes(script_entries))

        extra_entries = [
            ("legacy_scene.bin", build_synthetic_bin_ver_pool(["午後の風が吹いた。"], "cp932")),
            ("epilogue.binu8", build_synthetic_bin_direct_pool(["また明日ここで会おう。"], "utf-8")),
        ]
        extra_pac = game_dir / "Extra.pac"
        extra_pac.write_bytes(NC.build_pac_bytes(extra_entries, pack_type=NC.PACK_TYPE_ZLIB, magic=b"PAC\x00"))

        media_pac = game_dir / "Media.pac"
        media_pac.write_bytes(NC.build_pac_bytes([("bg_station.png", untouched_dummy)], pack_type=NC.PACK_TYPE_RAW))

        orig_script_bytes = script_pac.read_bytes()
        orig_extra_bytes = extra_pac.read_bytes()
        orig_media_bytes = media_pac.read_bytes()

        # 1) Extract directly from game_dir
        corpus_path = tmp / "corpus.jsonl"
        ext_summary = extract.extract_nexas_corpus(game_dir, corpus_path)
        assert ext_summary["ok"] is True
        assert ext_summary["archives"] == 3
        rows = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]
        sources = [r["source"] for r in rows]

        assert "01_02_next" not in sources, "ASCII TOC jump target leaked"
        assert "01_03_始まり" not in sources, "Japanese TOC jump target leaked"
        assert "bg_station.png" not in sources, "Asset filename leaked"
        assert 'UI::GetButton("StartButton")' not in sources, "Widget lookup leaked"
        assert "朝の光が窓から差し込んでいる。@n今日も一日が始まる。" in sources
        assert "@r空@そら@の色が澄み渡っていた。" in sources
        assert "ゲームを始める" in sources
        assert "午後の風が吹いた。" in sources
        assert "また明日ここで会おう。" in sources

        say_rows = [r for r in rows if r["track"] == "scenario"]
        ui_rows = [r for r in rows if r["track"] == "ui"]
        assert len(say_rows) == 6, f"Expected 6 scenario rows, got {len(say_rows)}: {say_rows}"
        assert len(ui_rows) == 3, f"Expected 3 ui rows, got {len(ui_rows)}: {ui_rows}"
        for r in rows:
            assert isinstance(r["line"], int) and r["line"] >= 1
            assert "\n" not in r["source"] and "\r" not in r["source"]

        # 2) Build delta patch mutating only Script.pac (one .binu8 line + one .lngt line)
        mut_bin_target = "清晨的阳光透过窗户洒了进来。@n今天崭新的一天又开始了（变长写回测试）。"
        mut_lngt_target = "开始游戏"
        probe_rows = []
        for r in rows:
            if r["source"] == "朝の光が窓から差し込んでいる。@n今日も一日が始まる。":
                probe_rows.append({**r, "target": mut_bin_target})
            elif r["source"] == "ゲームを始める":
                probe_rows.append({**r, "target": mut_lngt_target})
            else:
                probe_rows.append({**r, "target": r["source"]})

        probe_jsonl = tmp / "probe.jsonl"
        probe_jsonl.write_text(
            "\n".join(json.dumps(r, ensure_ascii=False) for r in probe_rows) + "\n",
            encoding="utf-8",
        )

        patch_dir = tmp / "patch"
        manifest = build_patch.build_nexas_patch(game_dir, probe_jsonl, patch_dir)
        assert manifest["format"] == "papercup-delta-patch"
        assert manifest["engine"] == "nexas-pacf"
        artifacts = manifest["artifacts"]
        assert isinstance(artifacts, list) and len(artifacts) == 1, f"Expected 1 delta archive artifact, got {artifacts}"
        assert artifacts[0]["install_rel"] == "Script.pac"
        assert artifacts[0]["kind"] == "archive_replace"
        assert artifacts[0]["patched_entries"] == 2

        # Original game_dir must remain bit-exact and free of sidecar files
        assert script_pac.read_bytes() == orig_script_bytes
        assert extra_pac.read_bytes() == orig_extra_bytes
        assert media_pac.read_bytes() == orig_media_bytes
        assert_no_sidecar_files(game_dir)

        # Verify raw-copy preservation of untouched entries inside rebuilt Script.pac
        orig_arc = NC.PacArchive(script_pac)
        patched_script_pac = patch_dir / artifacts[0]["patch_rel"]
        patched_arc = NC.PacArchive(patched_script_pac)
        assert patched_arc.magic == orig_arc.magic
        assert patched_arc.pack_type == orig_arc.pack_type
        assert patched_arc.read_entry_raw_slice(patched_arc.by_lower["icon_dummy.png"]) == orig_arc.read_entry_raw_slice(
            orig_arc.by_lower["icon_dummy.png"]
        )
        assert patched_arc.read_entry_raw_slice(patched_arc.by_lower["01_02_next.binu8"]) == orig_arc.read_entry_raw_slice(
            orig_arc.by_lower["01_02_next.binu8"]
        )

        # Verify .lngt trailing blank line preserved verbatim inside rebuilt Script.pac
        lngt_after = patched_arc.read_entry(patched_arc.by_lower["system.lngt"]).decode("utf-8")
        assert lngt_after == "开始游戏\n続きから\n環境設定\n\n", f"Unexpected .lngt content: {lngt_after!r}"

        # 3) Apply delta patch into isolated sandbox and run Oracle-1 verify_readback extract
        sandbox = tmp / "sandbox"
        shutil.copytree(game_dir, sandbox)
        for art in artifacts:
            src_art = patch_dir / art["patch_rel"]
            dst_art = sandbox / art["install_rel"]
            dst_art.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src_art, dst_art)

        prev_mode = os.environ.get("PAPERCUP_EXTRACT_MODE")
        prev_patched = os.environ.get("PAPERCUP_VERIFY_PATCHED_FILES")
        try:
            os.environ["PAPERCUP_EXTRACT_MODE"] = "verify_readback"
            os.environ["PAPERCUP_VERIFY_PATCHED_FILES"] = json.dumps([art["install_rel"] for art in artifacts])
            re_corpus = tmp / "re_corpus.jsonl"
            extract.extract_nexas_corpus(sandbox, re_corpus)
        finally:
            if prev_mode is None:
                os.environ.pop("PAPERCUP_EXTRACT_MODE", None)
            else:
                os.environ["PAPERCUP_EXTRACT_MODE"] = prev_mode
            if prev_patched is None:
                os.environ.pop("PAPERCUP_VERIFY_PATCHED_FILES", None)
            else:
                os.environ["PAPERCUP_VERIFY_PATCHED_FILES"] = prev_patched

        re_rows = [json.loads(line) for line in re_corpus.read_text(encoding="utf-8").splitlines() if line.strip()]
        assert len(re_rows) == len(rows), f"Row count drifted: {len(rows)} -> {len(re_rows)}"
        by_id = {r["id"]: r["source"] for r in re_rows}
        for r in probe_rows:
            assert by_id[r["id"]] == r["target"], f"Readback mismatch for {r['id']}"

        # Verify jump targets survived intact inside patched 01_01_intro.binu8
        parsed_after = NC.parse_nexas_bin_script(
            patched_arc.read_entry(patched_arc.by_lower["01_01_intro.binu8"]),
            is_utf8=True,
        )
        assert parsed_after is not None
        pool_texts = [t for _s, _e, t in parsed_after["entries"]]  # type: ignore[misc]
        assert "01_02_next" in pool_texts and "01_03_始まり" in pool_texts
        assert_no_sidecar_files(sandbox)

        # 4) Verify smoke-only PAPERCUP_SCENE_JUMP_OVERLAY_DIR packs matching .pac entry and tracks unconsumed loose files
        sj_dir = tmp / "nexas_scene_jump"
        (sj_dir / "Script").mkdir(parents=True, exist_ok=True)
        (sj_dir / "save").mkdir(parents=True, exist_ok=True)
        sj_bin = build_synthetic_bin_header_0x1c(["01_02_next", "直接跳转测试台词"], "utf-8")
        (sj_dir / "Script" / "01_01_intro.binu8").write_bytes(sj_bin)
        (sj_dir / "save" / "slot01.sav").write_bytes(b"SAV01")
        sj_patch_dir = tmp / "patch_sj"
        prev_sj = os.environ.get("PAPERCUP_SCENE_JUMP_OVERLAY_DIR")
        os.environ["PAPERCUP_SCENE_JUMP_OVERLAY_DIR"] = str(sj_dir)
        try:
            sj_manifest = build_patch.build_nexas_patch(game_dir, probe_jsonl, sj_patch_dir)
        finally:
            if prev_sj is None:
                os.environ.pop("PAPERCUP_SCENE_JUMP_OVERLAY_DIR", None)
            else:
                os.environ["PAPERCUP_SCENE_JUMP_OVERLAY_DIR"] = prev_sj
        assert sj_manifest.get("scene_jump_overlay_consumed") == ["Script/01_01_intro.binu8"]
        assert sj_manifest.get("scene_jump_overlay_handled") is not True
        sj_arc = NC.PacArchive(sj_patch_dir / "files" / "Script.pac")
        assert sj_arc.read_entry(sj_arc.by_lower["01_01_intro.binu8"]) == sj_bin

        # When ALL files in PAPERCUP_SCENE_JUMP_OVERLAY_DIR match archive entries, scene_jump_overlay_handled=True
        sj_all_dir = tmp / "nexas_scene_jump_all"
        (sj_all_dir / "Script").mkdir(parents=True, exist_ok=True)
        (sj_all_dir / "Script" / "01_01_intro.binu8").write_bytes(sj_bin)
        sj_all_patch_dir = tmp / "patch_sj_all"
        os.environ["PAPERCUP_SCENE_JUMP_OVERLAY_DIR"] = str(sj_all_dir)
        try:
            sj_all_manifest = build_patch.build_nexas_patch(game_dir, probe_jsonl, sj_all_patch_dir)
        finally:
            if prev_sj is None:
                os.environ.pop("PAPERCUP_SCENE_JUMP_OVERLAY_DIR", None)
            else:
                os.environ["PAPERCUP_SCENE_JUMP_OVERLAY_DIR"] = prev_sj
        assert sj_all_manifest.get("scene_jump_overlay_handled") is True
        assert sj_all_manifest.get("scene_jump_overlay_consumed") == ["Script/01_01_intro.binu8"]

        # 5) Verify archive_fonts enumeration + 4-way patched font routing + non-targeted subset skip
        run_archive_font_routing_tests(tmp, game_dir, probe_jsonl)

        # 6) Verify staged UI asset packing via PAPERCUP_UI_LOCALIZE_MANIFEST (full + mixed)
        run_staged_ui_packing_tests(tmp, game_dir, probe_jsonl, untouched_dummy)

        # 7) Verify PAPERCUP_CHAR_REMAP_PATH CP932 .bin writeback + verify_readback inverse decode
        run_char_remap_cp932_roundtrip(tmp, game_dir, rows)

    print("[test_fixture] nexas-pacf PASS (PACF + 4-way fonts + staged UI + CP932 char_remap + scene-jump)")


if __name__ == "__main__":
    run_tests()

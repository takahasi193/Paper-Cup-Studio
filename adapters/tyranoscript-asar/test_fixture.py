#!/usr/bin/env python3
"""Zero-copyright synthetic self-test for the tyranoscript-asar v2 GameAdapter.

Verifies:
  1) Electron resources/app.asar streaming extraction without unpacking large media blobs
  2) Quote- & nested-bracket-aware tag stripping (unquoted & quoted expressions like
     [image storage=&tf.arr[tf.i] folder="bgimage"], [cg_image_button x="&tf.cg_posx[0]"],
     [button graphic=&mp.tmp[0] preexp="sf.replay[mp.name]"]) never misclassified as say rows
  3) Skipping ; comments, *labels, [iscript]..[endscript], [macro]..[endmacro], and
     runtime expression speakers (#&f.first_name, [chara_ptext name="&..."])
  4) Consecutive [r]-continued multi-line dialogue merging into whole-sentence say rows with
     stable sequential slot IDs (:s{seq}:kind), variable line-count writeback (3->1 & 1->2),
     and neighbor ID stability across readback
  5) Zero-bloat container_patches[] (format="asar", artifacts=[]) with speaker fan-out,
     config.tjs title + PAPERCUP_FONT_FAMILY userFace update, existing in-ASAR font replacement,
     and new mode="subset" font + tyrano/css/font.css @font-face injection (fonts_handled=True)
  6) PAPERCUP_SCENE_JUMP_OVERLAY_DIR packing into container_patches with scene_jump_overlay_handled=True
  7) Loose unpacked TyranoScript directory mode emitting loose artifacts[] + tyrano/font.css injection
  8) Non-Tyrano app.asar rejection raising RuntimeError
  9) _preview.ks exclusion (ASAR & loose), [tb_ptext_show]/[ptext]/[mtext] UI roundtrip, and
     cross-file [chara_new name/jname] + #Speaker/[chara_ptext] + dynamic JS .jname preservation
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import sys
import tempfile
from typing import Dict, List, Optional, Tuple

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

from asar_codec import AsarArchive
from build_patch import build_tyrano_patch
from extract import extract_game_to_jsonl
from ks_parser import apply_ks_translations, build_chara_registry, extract_ks_slots

SAMPLE_ISCRIPT_BODY = (
    "[iscript]\n"
    'f.debug_marker = "これは抽出してはいけないJS文字列";\n'
    "tf.counter = 42;\n"
    "[endscript]"
)

SAMPLE_MACRO_BODY = (
    '[macro name="custom_panel"]\n'
    "#マクロ話者\n"
    "マクロ内部のダミーテキスト（抽出禁止）[p]\n"
    '[glink text="マクロ選択肢" target="*next"]\n'
    "[endmacro]"
)

SAMPLE_NESTED_TAGS = (
    '[image storage=&tf.arr[tf.i] folder="bgimage"]\n'
    '[cg_image_button x="&tf.cg_posx[0]" y="&tf.cg_posy[1]"]\n'
    '[button graphic=&mp.tmp[0] preexp="sf.replay[mp.name]" target="*next"]\n'
    '[eval exp="f.items[0] = \'内部[仮]ラベル\'"]'
)

SAMPLE_SCENE1_KS = (
    "; テスト用シナリオコメント（抽出禁止）\n"
    "*start\n"
    "@bg storage=\"room.bin\" time=100\n"
    f"{SAMPLE_ISCRIPT_BODY}\n"
    f"{SAMPLE_MACRO_BODY}\n"
    f"{SAMPLE_NESTED_TAGS}\n"
    "#ハルカ\n"
    'おはよう、[ruby text="ふり"]漢字[r]続き[l][p]\n'
    "#&f.first_name\n"
    "今日はとても良い天気ですね。[r]\n"
    "一緒に丘の上まで歩いてみませんか？[r]\n"
    "きっと綺麗な景色が見えますよ。[p]\n"
    '[chara_ptext name="&f.hero_name"]\n'
    "静かな朝の風が吹き抜ける。[p]\n"
    "#ハルカ\n"
    "これからどうしようか？[l][p]\n"
    '[glink color="blue" text="進む" target="*next"]\n'
    '[glink color="gray" text="&f.dynamic_opt" target="*next"]\n'
    '[link target="*alt"]戻る[endlink]\n'
    "*next\n"
    "[s]\n"
)

SAMPLE_CONFIG_TJS = (
    "// Synthetic TyranoScript config\n"
    ";title = テスト物語\n"
    ";userFace = sans-serif\n"
    ";scWidth = 1280\n"
)

SAMPLE_FONT_CSS = (
    "@font-face {\n"
    "  font-family: 'CustomFont';\n"
    "  src: url('../../data/others/CustomFont.ttf') format('truetype');\n"
    "}\n"
)


def _with_env(overrides: Dict[str, Optional[str]]):
    class _EnvCtx:
        def __init__(self) -> None:
            self.saved: Dict[str, Optional[str]] = {}

        def __enter__(self) -> None:
            for k, v in overrides.items():
                self.saved[k] = os.environ.get(k)
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

        def __exit__(self, *_exc: object) -> None:
            for k, old in self.saved.items():
                if old is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = old

    return _EnvCtx()


def write_asar_archive(dst_path: Path, files: List[Tuple[str, bytes]]) -> None:
    """Write a standard Chromium-Pickle + UTF-8 JSON ASAR archive (pure stdlib)."""
    root: Dict[str, object] = {"files": {}}
    payload_chunks: List[bytes] = []
    cur_offset = 0

    for rel_path, content in files:
        parts = [seg for seg in rel_path.replace("\\", "/").split("/") if seg]
        node = root
        for folder in parts[:-1]:
            children = node.setdefault("files", {})
            assert isinstance(children, dict)
            next_node = children.get(folder)
            if not isinstance(next_node, dict):
                next_node = {"files": {}}
                children[folder] = next_node
            node = next_node
        leaf_children = node.setdefault("files", {})
        assert isinstance(leaf_children, dict)
        leaf_children[parts[-1]] = {
            "size": len(content),
            "offset": str(cur_offset),
        }
        payload_chunks.append(content)
        cur_offset += len(content)

    json_bytes = json.dumps(root, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    pad_len = (4 - (len(json_bytes) % 4)) % 4
    header_payload_size = 4 + len(json_bytes) + pad_len
    header_pickle_size = 4 + header_payload_size
    prefix = struct.pack("<IIII", 4, header_pickle_size, header_payload_size, len(json_bytes))

    dst_path.parent.mkdir(parents=True, exist_ok=True)
    with dst_path.open("wb") as fh:
        fh.write(prefix)
        fh.write(json_bytes)
        if pad_len:
            fh.write(b"\x00" * pad_len)
        for chunk in payload_chunks:
            fh.write(chunk)


def apply_asar_container_patch_to_sandbox(
    orig_asar_path: Path,
    patch_dir: Path,
    container_patch: Dict[str, object],
    out_asar_path: Path,
) -> None:
    """Apply container_patches[] entries onto a copy of orig_asar_path for readback testing."""
    arc = AsarArchive(orig_asar_path)
    merged: Dict[str, bytes] = {rel: arc.read_entry(entry) for rel, entry in arc.entries.items()}
    entries = container_patch["entries"]
    assert isinstance(entries, list)
    for item in entries:
        assert isinstance(item, dict)
        entry_path = str(item["entry_path"])
        patch_rel = str(item["patch_rel"])
        payload = (patch_dir / Path(*patch_rel.split("/"))).read_bytes()
        assert hashlib.sha256(payload).hexdigest() == item["sha256"], f"SHA-256 mismatch for {entry_path}"
        assert len(payload) == item["bytes"], f"Byte length mismatch for {entry_path}"
        merged[entry_path] = payload
    write_asar_archive(out_asar_path, [(k, merged[k]) for k in sorted(merged.keys())])


def _read_jsonl(path: Path) -> List[Dict[str, object]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _write_jsonl(path: Path, rows: List[Dict[str, object]]) -> None:
    path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")


def run_asar_roundtrip(tmp_root: Path) -> None:
    game_dir = tmp_root / "asar_game"
    asar_path = game_dir / "resources" / "app.asar"
    media_blob = bytes((i * 31 + 7) % 256 for i in range(256 * 1024))
    orig_custom_font = b"\x00\x01\x00\x00ORIG_CUSTOM_FONT"

    write_asar_archive(
        asar_path,
        [
            ("tyrano/tyrano.js", b"window.TYRANO = { version: 'synthetic' };\n"),
            ("tyrano/css/font.css", SAMPLE_FONT_CSS.encode("utf-8")),
            ("data/others/CustomFont.ttf", orig_custom_font),
            ("data/bgimage/room.bin", media_blob),
            ("data/scenario/scene1.ks", SAMPLE_SCENE1_KS.encode("utf-8")),
            ("data/system/config.tjs", SAMPLE_CONFIG_TJS.encode("utf-8")),
        ],
    )

    corpus_path = tmp_root / "asar_corpus.jsonl"
    stats = extract_game_to_jsonl(game_dir, corpus_path)
    assert stats["mode"] == "asar", f"Expected mode=asar, got {stats}"
    assert stats["assets"] == 2, f"Expected 2 text assets (scene1.ks + config.tjs), got {stats}"

    rows = _read_jsonl(corpus_path)
    all_sources = [str(r["source"]) for r in rows]

    # 1) Verify comments, labels, [iscript], [macro], nested-bracket tags, runtime expressions, and media were NOT extracted
    assert not any("抽出禁止" in s for s in all_sources), f"Comment or macro leaked into corpus: {all_sources}"
    assert not any("debug_marker" in s or "抽出してはいけない" in s for s in all_sources), (
        f"[iscript] leaked into corpus: {all_sources}"
    )
    assert not any("マクロ" in s for s in all_sources), f"[macro] block leaked into corpus: {all_sources}"
    assert not any(
        tok in s
        for s in all_sources
        for tok in ("tf.arr", "tf.cg_posx", "mp.tmp", "sf.replay", "f.items", "bgimage", "内部[仮]ラベル")
    ), f"Nested-bracket tag expression leaked into corpus: {all_sources}"
    assert not any(
        tok in s for s in all_sources for tok in ("f.first_name", "f.hero_name", "f.dynamic_opt")
    ), f"Runtime variable expression leaked into corpus: {all_sources}"
    assert not any("*start" in s or "room.bin" in s for s in all_sources), (
        f"Label or media token leaked into corpus: {all_sources}"
    )

    # 2) Verify sequential slot IDs (:s{seq}:kind)
    for r in rows:
        row_id = str(r["id"])
        assert ":s" in row_id, f"Expected sequential slot ID (:s{{seq}}:kind), got {row_id!r}"

    # 3) Verify deduplicated speaker name (runtime expressions #&f.first_name & name="&f.hero_name" skipped)
    name_rows = [r for r in rows if r["kind"] == "name"]
    assert [r["source"] for r in name_rows] == ["ハルカ"], f"Expected deduplicated speaker ハルカ, got {name_rows}"

    # 4) Verify multi-line [r]-continued dialogue merged into one whole-sentence say row joined by literal \n
    say_rows = [r for r in rows if r["kind"] == "say"]
    assert len(say_rows) == 4, f"Expected 4 say rows (3 single-line + 1 merged 3-line block), got {say_rows}"
    assert say_rows[0]["source"] == 'おはよう、[ruby text="ふり"]漢字[r]続き[l][p]'
    assert say_rows[0]["speaker"] == "ハルカ"
    assert say_rows[1]["source"] == (
        "今日はとても良い天気ですね。\\n"
        "一緒に丘の上まで歩いてみませんか？\\n"
        "きっと綺麗な景色が見えますよ。[p]"
    ), f"Multi-line [r] block not merged properly: {say_rows[1]}"
    assert say_rows[1]["speaker"] == "", f"Expected reset speaker after #&f.first_name, got {say_rows[1]}"
    assert say_rows[2]["source"] == "静かな朝の風が吹き抜ける。[p]"
    assert say_rows[2]["speaker"] == "", f"Expected reset speaker after chara_ptext var expr, got {say_rows[2]}"
    assert say_rows[3]["source"] == "これからどうしようか？[l][p]"
    assert say_rows[3]["speaker"] == "ハルカ"

    # Record untouched neighbor IDs BEFORE variable-line-count writeback to assert ID stability!
    untouched_say_id = str(say_rows[3]["id"])
    choice_rows = [r for r in rows if r["kind"] == "choice"]
    assert [r["source"] for r in choice_rows] == ["進む", "戻る"], f"Unexpected choice rows: {choice_rows}"
    choice_ids_before = [str(r["id"]) for r in choice_rows]

    sys_rows = [r for r in rows if r["kind"] == "system"]
    assert [r["source"] for r in sys_rows] == ["テスト物語"], f"Unexpected system rows: {sys_rows}"

    # 5) Stage patched fonts in workspace .papercup/data/vn/fonts/manifest.json:
    #    - Replace existing in-ASAR font: data/others/CustomFont.ttf
    #    - Add new mode="subset" font (bare filename -> auto data/others/PaperCupZh.ttf + @font-face CSS injection)
    fonts_dir = game_dir / ".papercup" / "data" / "vn" / "fonts"
    (fonts_dir / "files" / "data" / "others").mkdir(parents=True, exist_ok=True)
    patched_custom_font = b"\x00\x01\x00\x00PATCHED_CUSTOM_FONT_BYTES"
    subset_zh_font = b"\x00\x01\x00\x00SUBSET_ZH_FONT_BYTES"
    (fonts_dir / "files" / "data" / "others" / "CustomFont.ttf").write_bytes(patched_custom_font)
    (fonts_dir / "files" / "PaperCupZh.ttf").write_bytes(subset_zh_font)
    (fonts_dir / "manifest.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "entries": [
                    {
                        "install_rel": "data/others/CustomFont.ttf",
                        "patched_rel": "files/data/others/CustomFont.ttf",
                        "mode": "replace",
                        "family_name": "CustomFont",
                        "requires_proxy_load": False,
                    },
                    {
                        "install_rel": "PaperCupZh.ttf",
                        "patched_rel": "files/PaperCupZh.ttf",
                        "mode": "subset",
                        "family_name": "PaperCupZh",
                        "requires_proxy_load": False,
                    },
                ],
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    # 6) Prepare translations testing BOTH 3-line -> 1-line collapse AND 1-line -> 2-line expansion,
    #    while leaving say_rows[3] untouched to verify neighbor ID + text preservation!
    translated_rows: List[Dict[str, object]] = []
    for r in rows:
        item = dict(r)
        if r["kind"] == "name" and r["source"] == "ハルカ":
            item["target"] = "春香"
        elif r["kind"] == "say" and '[ruby text="ふり"]' in str(r["source"]):
            item["target"] = '早安，[ruby text="注音"]汉字[r]后续[l][p]'
        elif r["kind"] == "say" and "今日はとても良い天気ですね。" in str(r["source"]):
            # Variable line-count: 3 lines -> 1 line collapse
            item["target"] = "今天天气真好，我们一起散步到山丘上欣赏风景吧！[p]"
        elif r["kind"] == "say" and "静かな朝の風" in str(r["source"]):
            # Variable line-count: 1 line -> 2 lines expansion
            item["target"] = "宁静的晨风轻轻吹拂，\\n带来了远方花田的清香。[p]"
        elif r["kind"] == "choice" and r["source"] == "進む":
            item["target"] = "继续前进"
        elif r["kind"] == "choice" and r["source"] == "戻る":
            item["target"] = "返回原地"
        elif r["kind"] == "system" and r["source"] == "テスト物語":
            item["target"] = "测试物语"
        translated_rows.append(item)

    tr_path = tmp_root / "asar_translated.jsonl"
    _write_jsonl(tr_path, translated_rows)

    patch_dir = tmp_root / "asar_patch"
    with _with_env({
        "PAPERCUP_FONT_FAMILY": "PaperCupZh",
        "PAPERCUP_WORKSPACE": str(game_dir),
        "PAPERCUP_SCENE_JUMP_OVERLAY_DIR": None,
    }):
        manifest = build_tyrano_patch(game_dir, tr_path, patch_dir)

    # Verify disk manifest matches returned manifest and uses zero-bloat container_patches[]
    disk_manifest = json.loads((patch_dir / "patch_manifest.json").read_text(encoding="utf-8"))
    assert disk_manifest == manifest
    assert manifest["artifacts"] == [], f"Expected artifacts=[], got {manifest['artifacts']}"
    assert manifest.get("fonts_handled") is True, manifest
    assert set(manifest.get("fonts_consumed") or []) == {
        "data/others/CustomFont.ttf",
        "PaperCupZh.ttf",
        "data/others/PaperCupZh.ttf",
    }, manifest

    c_patches = manifest.get("container_patches")
    assert isinstance(c_patches, list) and len(c_patches) == 1, f"Expected 1 container patch, got {c_patches}"
    cp = c_patches[0]
    assert cp["target_rel"] == "resources/app.asar", cp
    assert cp["format"] == "asar", cp

    entries_by_path = {e["entry_path"]: e for e in cp["entries"]}
    assert set(entries_by_path.keys()) == {
        "data/scenario/scene1.ks",
        "data/system/config.tjs",
        "data/others/CustomFont.ttf",
        "data/others/PaperCupZh.ttf",
        "tyrano/css/font.css",
    }, entries_by_path
    assert entries_by_path["data/scenario/scene1.ks"]["action"] == "replace"
    assert entries_by_path["data/system/config.tjs"]["action"] == "replace"
    assert entries_by_path["data/others/CustomFont.ttf"]["action"] == "replace"
    assert entries_by_path["data/others/PaperCupZh.ttf"]["action"] == "add"
    assert entries_by_path["tyrano/css/font.css"]["action"] == "replace"

    # Verify staged font payloads inside container patch
    assert (
        patch_dir / Path(*entries_by_path["data/others/CustomFont.ttf"]["patch_rel"].split("/"))
    ).read_bytes() == patched_custom_font
    assert (
        patch_dir / Path(*entries_by_path["data/others/PaperCupZh.ttf"]["patch_rel"].split("/"))
    ).read_bytes() == subset_zh_font

    # Verify @font-face CSS injection in tyrano/css/font.css (depth=2 -> ../../data/others/PaperCupZh.ttf)
    patched_css = (
        patch_dir / Path(*entries_by_path["tyrano/css/font.css"]["patch_rel"].split("/"))
    ).read_text(encoding="utf-8")
    assert "font-family: 'CustomFont';" in patched_css, patched_css
    assert patched_css.count("font-family: 'CustomFont'") == 1, f"Duplicate CustomFont @font-face:\n{patched_css}"
    assert "font-family: 'PaperCupZh';" in patched_css, patched_css
    assert "src: url('../../data/others/PaperCupZh.ttf') format('truetype');" in patched_css, patched_css

    # Ensure 256 KB media blob was NOT repacked into patch output
    total_patch_bytes = sum(int(e["bytes"]) for e in entries_by_path.values())
    assert total_patch_bytes < 16 * 1024, f"Patch unexpectedly bloated ({total_patch_bytes} B)"

    # Inspect patched scene1.ks
    patched_ks = (patch_dir / Path(*entries_by_path["data/scenario/scene1.ks"]["patch_rel"].split("/"))).read_text(
        encoding="utf-8"
    )
    assert "#ハルカ" not in patched_ks, f"Speaker fan-out missed an occurrence:\n{patched_ks}"
    assert patched_ks.count("#春香") == 2, f"Expected 2 #春香 occurrences:\n{patched_ks}"
    assert "#&f.first_name\n" in patched_ks, f"Runtime speaker expression altered:\n{patched_ks}"
    assert '[chara_ptext name="&f.hero_name"]\n' in patched_ks, f"Runtime chara_ptext altered:\n{patched_ks}"
    assert '早安，[ruby text="注音"]汉字[r]后续[l][p]' in patched_ks, patched_ks
    assert "今天天气真好，我们一起散步到山丘上欣赏风景吧！[p]\n" in patched_ks, (
        f"3-line -> 1-line collapse failed:\n{patched_ks}"
    )
    assert "宁静的晨风轻轻吹拂，[r]\n带来了远方花田的清香。[p]\n" in patched_ks, (
        f"1-line -> 2-line expansion failed:\n{patched_ks}"
    )
    assert "これからどうしようか？[l][p]" in patched_ks, f"Untouched neighbor altered:\n{patched_ks}"
    assert '[glink color="blue" text="继续前进" target="*next"]' in patched_ks, patched_ks
    assert '[glink color="gray" text="&f.dynamic_opt" target="*next"]' in patched_ks, patched_ks
    assert '[link target="*alt"]返回原地[endlink]' in patched_ks, patched_ks
    assert SAMPLE_ISCRIPT_BODY in patched_ks, f"[iscript] block was mutated:\n{patched_ks}"
    assert SAMPLE_MACRO_BODY in patched_ks, f"[macro] block was mutated:\n{patched_ks}"
    assert SAMPLE_NESTED_TAGS in patched_ks, f"Nested-bracket tags were mutated:\n{patched_ks}"

    # Inspect patched config.tjs
    patched_cfg = (patch_dir / Path(*entries_by_path["data/system/config.tjs"]["patch_rel"].split("/"))).read_text(
        encoding="utf-8"
    )
    assert ";title = 测试物语" in patched_cfg, patched_cfg
    assert ";userFace = PaperCupZh,sans-serif" in patched_cfg, patched_cfg

    # Apply container patch into a clean sandbox ASAR and verify roundtrip readback + neighbor ID stability!
    sandbox_dir = tmp_root / "asar_sandbox"
    apply_asar_container_patch_to_sandbox(asar_path, patch_dir, cp, sandbox_dir / "resources" / "app.asar")
    sandbox_arc = AsarArchive(sandbox_dir / "resources" / "app.asar")
    assert sandbox_arc.read_entry(sandbox_arc.entries["data/bgimage/room.bin"]) == media_blob
    assert sandbox_arc.read_entry(sandbox_arc.entries["data/others/CustomFont.ttf"]) == patched_custom_font
    assert sandbox_arc.read_entry(sandbox_arc.entries["data/others/PaperCupZh.ttf"]) == subset_zh_font

    verify_corpus = tmp_root / "asar_verify.jsonl"
    extract_game_to_jsonl(sandbox_dir, verify_corpus)
    v_list = _read_jsonl(verify_corpus)
    v_rows = {str(r["id"]): r for r in v_list}

    # Every single slot ID (including untouched neighbors after variable line-count edits!) must remain stable
    assert untouched_say_id in v_rows, f"Untouched neighbor ID drifted after line-count edit: {v_rows.keys()}"
    assert [str(r["id"]) for r in v_list if r["kind"] == "choice"] == choice_ids_before, (
        f"Choice neighbor IDs drifted after line-count edit: before={choice_ids_before}, "
        f"after={[r['id'] for r in v_list if r['kind'] == 'choice']}"
    )
    for orig in translated_rows:
        expected = str(orig.get("target") or orig["source"])
        assert str(orig["id"]) in v_rows, f"Missing slot ID {orig['id']} in readback"
        actual = str(v_rows[str(orig["id"])]["source"])
        assert actual == expected, f"ASAR readback mismatch for {orig['id']}: expected={expected!r}, actual={actual!r}"
    # Verify untouched 4th say line now reports updated speaker "春香"
    assert v_rows[untouched_say_id]["speaker"] == "春香", (
        f"Speaker fan-out not reflected in readback: {v_rows[untouched_say_id]}"
    )

    # Verify PAPERCUP_SCENE_JUMP_OVERLAY_DIR packs smoke jump file into container_patches
    sj_dir = tmp_root / "asar_scene_jump"
    (sj_dir / "data" / "scenario").mkdir(parents=True, exist_ok=True)
    sj_payload = b'*start\n[jump storage="scene1.ks" target="*start"]\n'
    (sj_dir / "data" / "scenario" / "first.ks").write_bytes(sj_payload)

    sj_patch_dir = tmp_root / "asar_sj_patch"
    with _with_env({
        "PAPERCUP_SCENE_JUMP_OVERLAY_DIR": str(sj_dir),
        "PAPERCUP_WORKSPACE": None,
        "PAPERCUP_FONT_FAMILY": None,
    }):
        sj_manifest = build_tyrano_patch(game_dir, tr_path, sj_patch_dir)

    assert sj_manifest.get("scene_jump_overlay_handled") is True, sj_manifest
    assert sj_manifest.get("scene_jump_overlay_consumed") == ["data/scenario/first.ks"], sj_manifest
    assert sj_manifest["artifacts"] == [], sj_manifest
    sj_entries = {e["entry_path"]: e for e in sj_manifest["container_patches"][0]["entries"]}
    assert "data/scenario/first.ks" in sj_entries, sj_entries
    assert sj_entries["data/scenario/first.ks"]["action"] == "add"
    sj_written = (sj_patch_dir / Path(*sj_entries["data/scenario/first.ks"]["patch_rel"].split("/"))).read_bytes()
    assert sj_written == sj_payload


def run_loose_mode_roundtrip(tmp_root: Path) -> None:
    game_dir = tmp_root / "loose_game"
    (game_dir / "tyrano").mkdir(parents=True, exist_ok=True)
    (game_dir / "tyrano" / "tyrano.js").write_text("window.TYRANO = {};\n", encoding="utf-8")
    (game_dir / "tyrano" / "font.css").write_text("/* loose font css */\n", encoding="utf-8")
    (game_dir / "data" / "scenario").mkdir(parents=True, exist_ok=True)
    (game_dir / "data" / "scenario" / "scene1.ks").write_text(SAMPLE_SCENE1_KS, encoding="utf-8")
    (game_dir / "data" / "system").mkdir(parents=True, exist_ok=True)
    (game_dir / "data" / "system" / "config.tjs").write_text(SAMPLE_CONFIG_TJS, encoding="utf-8")

    # Stage a subset font in loose mode to verify tyrano/font.css (depth=1 -> ../data/others/...) fallback
    fonts_dir = game_dir / ".papercup" / "data" / "vn" / "fonts"
    (fonts_dir / "files").mkdir(parents=True, exist_ok=True)
    loose_font_bytes = b"\x00\x01\x00\x00LOOSE_SUBSET_FONT"
    (fonts_dir / "files" / "LooseZh.woff2").write_bytes(loose_font_bytes)
    (fonts_dir / "manifest.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "entries": [
                    {
                        "install_rel": "data/others/LooseZh.woff2",
                        "patched_rel": "files/LooseZh.woff2",
                        "mode": "subset",
                        "family_name": "LooseZh",
                        "requires_proxy_load": False,
                    }
                ],
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    corpus_path = tmp_root / "loose_corpus.jsonl"
    stats = extract_game_to_jsonl(game_dir, corpus_path)
    assert stats["mode"] == "loose", f"Expected mode=loose, got {stats}"

    rows = _read_jsonl(corpus_path)
    out_rows: List[Dict[str, object]] = []
    for r in rows:
        item = dict(r)
        if r["kind"] == "name" and r["source"] == "ハルカ":
            item["target"] = "遥"
        elif r["kind"] == "say" and "静かな朝" in str(r["source"]):
            item["target"] = "宁静的晨风轻轻吹拂。[p]"
        elif r["kind"] == "system" and r["source"] == "テスト物語":
            item["target"] = "松散模式测试"
        out_rows.append(item)

    tr_path = tmp_root / "loose_tr.jsonl"
    _write_jsonl(tr_path, out_rows)

    patch_dir = tmp_root / "loose_patch"
    with _with_env({
        "PAPERCUP_WORKSPACE": str(game_dir),
        "PAPERCUP_FONT_FAMILY": None,
        "PAPERCUP_SCENE_JUMP_OVERLAY_DIR": None,
    }):
        manifest = build_tyrano_patch(game_dir, tr_path, patch_dir)

    assert "container_patches" not in manifest, f"Loose mode must not emit container_patches: {manifest}"
    assert manifest.get("fonts_handled") is True, manifest
    assert manifest.get("fonts_consumed") == ["data/others/LooseZh.woff2"], manifest

    artifacts = manifest["artifacts"]
    assert isinstance(artifacts, list) and len(artifacts) == 4, artifacts
    by_install = {a["install_rel"]: a for a in artifacts}
    assert set(by_install.keys()) == {
        "data/scenario/scene1.ks",
        "data/system/config.tjs",
        "data/others/LooseZh.woff2",
        "tyrano/font.css",
    }, by_install
    assert by_install["data/scenario/scene1.ks"]["action"] == "replace"
    assert by_install["data/system/config.tjs"]["action"] == "replace"
    assert by_install["data/others/LooseZh.woff2"]["action"] == "add"
    assert by_install["tyrano/font.css"]["action"] == "replace"

    loose_css = (patch_dir / Path(*str(by_install["tyrano/font.css"]["patch_rel"]).split("/"))).read_text(
        encoding="utf-8"
    )
    assert "font-family: 'LooseZh';" in loose_css, loose_css
    assert "src: url('../data/others/LooseZh.woff2') format('woff2');" in loose_css, loose_css

    # Overlay loose artifacts into sandbox and verify readback
    sandbox = tmp_root / "loose_sandbox"
    shutil.copytree(game_dir, sandbox)
    for art in artifacts:
        dst = sandbox / Path(*str(art["install_rel"]).split("/"))
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(patch_dir / Path(*str(art["patch_rel"]).split("/")), dst)

    verify_corpus = tmp_root / "loose_verify.jsonl"
    extract_game_to_jsonl(sandbox, verify_corpus)
    v_rows = {str(r["id"]): r for r in _read_jsonl(verify_corpus)}
    for orig in out_rows:
        expected = str(orig.get("target") or orig["source"])
        actual = str(v_rows[str(orig["id"])]["source"])
        assert actual == expected, f"Loose readback mismatch for {orig['id']}: expected={expected!r}, actual={actual!r}"


def run_tag_only_r_continuation_symmetry() -> None:
    """Verify 2-line & 3-line tag-only [r] continuation writeback/re-extract symmetry and neighbor ID stability."""
    rel_path = "data/scenario/tag_only.ks"
    ks_text = (
        "*start\n"
        '[playse storage="intro.ogg"][p]\n'
        "#アリス\n"
        "一行目の台詞[r]\n"
        '二行目の台詞[playse storage="se.ogg"][chara_mod name="a" face="b"][pr]\n'
        "三行ブロックの一[r]\n"
        "三行ブロックの二[r]\n"
        "三行ブロックの三[pr]\n"
        "変わらない隣の行[p]\n"
        '[glink text="次へ" target="*end"]\n'
        "*end\n"
        "[s]\n"
    )

    slots_before = extract_ks_slots(rel_path, ks_text)
    say_before = [s for s in slots_before if s.kind == "say"]
    choice_before = [s for s in slots_before if s.kind == "choice"]
    assert len(say_before) == 3, f"Expected 3 say slots (standalone tag line must not leak), got {say_before}"
    assert [s.source for s in say_before] == [
        '一行目の台詞\\n二行目の台詞[playse storage="se.ogg"][chara_mod name="a" face="b"][pr]',
        "三行ブロックの一\\n三行ブロックの二\\n三行ブロックの三[pr]",
        "変わらない隣の行[p]",
    ], say_before
    assert len(choice_before) == 1 and choice_before[0].source == "次へ", choice_before

    two_line_target = '探针甲\\n[playse storage="se.ogg"][chara_mod name="a" face="b"][pr]'
    three_line_target = "探针乙\\n\\n[pr]"
    translations = {
        say_before[0].slot_id: two_line_target,
        say_before[1].slot_id: three_line_target,
    }
    patched_ks, changed = apply_ks_translations(rel_path, ks_text, translations)
    assert changed == 2, f"Expected 2 changed slots, got {changed}"
    assert (
        '探针甲[r]\n[playse storage="se.ogg"][chara_mod name="a" face="b"][pr]\n' in patched_ks
    ), f"2-line tag-only tail not rendered as expected:\n{patched_ks}"
    assert (
        "探针乙[r]\n[r]\n[pr]\n" in patched_ks
    ), f"3-line empty-middle + tag-only tail not rendered as expected:\n{patched_ks}"

    slots_after = extract_ks_slots(rel_path, patched_ks)
    assert [s.slot_id for s in slots_after] == [s.slot_id for s in slots_before], (
        f"Slot IDs drifted across tag-only [r] continuation writeback: "
        f"before={[s.slot_id for s in slots_before]}, after={[s.slot_id for s in slots_after]}"
    )
    by_id_after = {s.slot_id: s for s in slots_after}
    assert by_id_after[say_before[0].slot_id].source == two_line_target, (
        f"2-line tag-only tail readback mismatch: {by_id_after[say_before[0].slot_id]!r}"
    )
    assert by_id_after[say_before[1].slot_id].source == three_line_target, (
        f"3-line empty-middle + tag-only tail readback mismatch: {by_id_after[say_before[1].slot_id]!r}"
    )
    assert by_id_after[say_before[2].slot_id].source == "変わらない隣の行[p]"
    assert by_id_after[say_before[2].slot_id].speaker == "アリス"
    assert by_id_after[choice_before[0].slot_id].source == "次へ"


def run_tyranobuilder_v5_title_roundtrip(tmp_root: Path) -> None:
    """Verify TyranoBuilder v5 `;System.title=` and static `[title name="..."]` extraction & roundtrip."""
    game_dir = tmp_root / "tb_v5_title_game"
    asar_path = game_dir / "resources" / "app.asar"
    config_tjs = (
        "// TyranoBuilder v5 Config\n"
        ";System.title=サンプル作品\n"
        ";userFace=sans-serif\n"
    )
    first_ks = (
        "*start\n"
        '[title name="サンプル体験版"]\n'
        '[title name="&f.dyn_title"]\n'
        "プロローグの本文です。[p]\n"
        "[s]\n"
    )
    write_asar_archive(
        asar_path,
        [
            ("tyrano/tyrano.js", b"window.TYRANO = { version: 'tb-v5' };\n"),
            ("data/system/Config.tjs", config_tjs.encode("utf-8")),
            ("data/scenario/first.ks", first_ks.encode("utf-8")),
        ],
    )

    corpus_path = tmp_root / "tb_v5_corpus.jsonl"
    stats = extract_game_to_jsonl(game_dir, corpus_path)
    assert stats["mode"] == "asar", stats
    rows = _read_jsonl(corpus_path)

    assert not any("dyn_title" in str(r["source"]) for r in rows), (
        f"Dynamic [title name=\"&f.dyn_title\"] leaked into corpus: {rows}"
    )
    sys_rows = [r for r in rows if r["kind"] == "system"]
    assert len(sys_rows) == 2, f"Expected 2 system title rows, got {sys_rows}"
    for r in sys_rows:
        assert r["track"] == "ui", f"Title row must be on ui track: {r}"
    sys_by_file = {str(r["file"]): r for r in sys_rows}
    assert set(sys_by_file.keys()) == {"data/system/Config.tjs", "data/scenario/first.ks"}, sys_by_file
    assert sys_by_file["data/system/Config.tjs"]["source"] == "サンプル作品"
    assert sys_by_file["data/scenario/first.ks"]["source"] == "サンプル体験版"

    translated_rows: List[Dict[str, object]] = []
    for r in rows:
        item = dict(r)
        if r["source"] == "サンプル作品":
            item["target"] = "样本作品"
        elif r["source"] == "サンプル体験版":
            item["target"] = "样本体验版"
        elif r["source"] == "プロローグの本文です。[p]":
            item["target"] = "序章正文内容。[p]"
        translated_rows.append(item)

    tr_path = tmp_root / "tb_v5_translated.jsonl"
    _write_jsonl(tr_path, translated_rows)

    patch_dir = tmp_root / "tb_v5_patch"
    with _with_env({
        "PAPERCUP_FONT_FAMILY": None,
        "PAPERCUP_WORKSPACE": None,
        "PAPERCUP_SCENE_JUMP_OVERLAY_DIR": None,
    }):
        manifest = build_tyrano_patch(game_dir, tr_path, patch_dir)

    cp = manifest["container_patches"][0]
    entries_by_path = {e["entry_path"]: e for e in cp["entries"]}
    assert set(entries_by_path.keys()) == {"data/system/Config.tjs", "data/scenario/first.ks"}, entries_by_path

    patched_cfg = (
        patch_dir / Path(*entries_by_path["data/system/Config.tjs"]["patch_rel"].split("/"))
    ).read_text(encoding="utf-8")
    assert ";System.title=样本作品\n" in patched_cfg, patched_cfg

    patched_ks = (
        patch_dir / Path(*entries_by_path["data/scenario/first.ks"]["patch_rel"].split("/"))
    ).read_text(encoding="utf-8")
    assert '[title name="样本体验版"]\n' in patched_ks, patched_ks
    assert '[title name="&f.dyn_title"]\n' in patched_ks, f"Dynamic title tag mutated:\n{patched_ks}"

    sandbox_dir = tmp_root / "tb_v5_sandbox"
    apply_asar_container_patch_to_sandbox(asar_path, patch_dir, cp, sandbox_dir / "resources" / "app.asar")
    verify_corpus = tmp_root / "tb_v5_verify.jsonl"
    extract_game_to_jsonl(sandbox_dir, verify_corpus)
    v_rows = {str(r["id"]): r for r in _read_jsonl(verify_corpus)}
    assert set(v_rows.keys()) == {str(r["id"]) for r in translated_rows}
    for orig in translated_rows:
        expected = str(orig.get("target") or orig["source"])
        actual = str(v_rows[str(orig["id"])]["source"])
        assert actual == expected, f"TyranoBuilder v5 readback mismatch for {orig['id']}: {actual!r} != {expected!r}"


def run_subset_css_composite_and_userface_test(tmp_root: Path) -> None:
    """Verify real fonts.ts mode='subset' schema (css_family only), composite @font-face prepending & userFace order."""
    game_dir = tmp_root / "subset_composite_game"
    asar_path = game_dir / "resources" / "app.asar"
    orig_myfont_otf = b"OTTO\x00\x01ORIG_MYFONT_OTF_BYTES"
    font_css = (
        '/* @font-face {\n'
        '  font-family: "IgnoredCommentFont";\n'
        '  src: url("../../data/others/Ignored.ttf") format("truetype");\n'
        '} */\n'
        '@font-face {\n'
        '  font-family: "Myfont";\n'
        '  src: url("../../data/others/Myfont.otf") format("opentype");\n'
        '  font-weight: normal;\n'
        '  font-style: normal;\n'
        '}\n'
    )
    config_tjs = (
        "// Synthetic TyranoBuilder Config.tjs\n"
        ";System.title=カスタムフォント試験\n"
        ";userFace=Myfont, Quicksand, sans-serif\n"
    )
    scene_ks = "*start\nカスタムフォントの本文です。[p]\n[s]\n"

    write_asar_archive(
        asar_path,
        [
            ("tyrano/tyrano.js", b"window.TYRANO = { version: 'composite-test' };\n"),
            ("tyrano/css/font.css", font_css.encode("utf-8")),
            ("data/others/Myfont.otf", orig_myfont_otf),
            ("data/system/Config.tjs", config_tjs.encode("utf-8")),
            ("data/scenario/scene1.ks", scene_ks.encode("utf-8")),
        ],
    )

    # Stage `.papercup/data/vn/fonts/manifest.json` using the EXACT schema emitted by `fonts.ts` `subsetWorkspaceFont`
    # (uses `css_family`, NO `family_name` / `private_family`, and distinct `base_family` to prove `css_family` wins).
    fonts_dir = game_dir / ".papercup" / "data" / "vn" / "fonts"
    (fonts_dir / "files").mkdir(parents=True, exist_ok=True)
    subset_font_bytes = b"\x00\x01\x00\x00REAL_SUBSET_FONT_PAYLOAD"
    (fonts_dir / "files" / "PaperCupZh.ttf").write_bytes(subset_font_bytes)
    subset_sha = hashlib.sha256(subset_font_bytes).hexdigest()
    (fonts_dir / "manifest.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "updated_at": "2026-12-12T00:00:00Z",
                "entries": [
                    {
                        "install_rel": "fonts/PaperCupZh.ttf",
                        "patched_rel": "files/PaperCupZh.ttf",
                        "base_sha256": subset_sha,
                        "sha256": subset_sha,
                        "bytes": len(subset_font_bytes),
                        "base_family": "SourceFallbackDecoy",
                        "fallback_font": "SourceHanSans.otf",
                        "added_glyphs": 128,
                        "still_missing_count": 0,
                        "created_at": "2026-12-12T00:00:00Z",
                        "mode": "subset",
                        "css_family": "PaperCupZh",
                        "source_kind": "system_cjk",
                    }
                ],
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    corpus_path = tmp_root / "subset_composite_corpus.jsonl"
    extract_game_to_jsonl(game_dir, corpus_path)
    rows = _read_jsonl(corpus_path)
    tr_rows = []
    for r in rows:
        item = dict(r)
        if r["kind"] == "say":
            item["target"] = "自定义字体中文回退校验。[p]"
        tr_rows.append(item)
    tr_path = tmp_root / "subset_composite_tr.jsonl"
    _write_jsonl(tr_path, tr_rows)

    patch_dir = tmp_root / "subset_composite_patch"
    with _with_env({
        "PAPERCUP_FONT_FAMILY": "PaperCupZh",
        "PAPERCUP_WORKSPACE": str(game_dir),
        "PAPERCUP_SCENE_JUMP_OVERLAY_DIR": None,
    }):
        manifest = build_tyrano_patch(game_dir, tr_path, patch_dir)

    assert manifest["artifacts"] == [], manifest
    assert manifest.get("fonts_handled") is True, manifest
    assert manifest.get("fonts_consumed") == ["fonts/PaperCupZh.ttf"], manifest

    cp = manifest["container_patches"][0]
    entries_by_path = {e["entry_path"]: e for e in cp["entries"]}
    assert set(entries_by_path.keys()) == {
        "data/scenario/scene1.ks",
        "data/system/Config.tjs",
        "fonts/PaperCupZh.ttf",
        "tyrano/css/font.css",
    }, entries_by_path
    assert "data/others/Myfont.otf" not in entries_by_path, "Original Myfont.otf must NOT be replaced in-place"
    assert entries_by_path["fonts/PaperCupZh.ttf"]["action"] == "add"
    assert (
        patch_dir / Path(*entries_by_path["fonts/PaperCupZh.ttf"]["patch_rel"].split("/"))
    ).read_bytes() == subset_font_bytes

    patched_css = (
        patch_dir / Path(*entries_by_path["tyrano/css/font.css"]["patch_rel"].split("/"))
    ).read_text(encoding="utf-8")

    # Strip CSS comments to inspect ONLY active rules
    uncommented_css = re.sub(r"/\*.*?\*/", "", patched_css, flags=re.DOTALL)
    assert "IgnoredCommentFont" not in uncommented_css, (
        f"Commented-out @font-face must NOT generate an active rule:\n{patched_css}"
    )
    assert "SourceFallbackDecoy" not in uncommented_css, (
        f"css_family must take precedence over base_family:\n{patched_css}"
    )

    active_blocks = re.findall(r"@font-face\s*\{[^}]*\}", uncommented_css, flags=re.IGNORECASE | re.DOTALL)
    assert len(active_blocks) == 3, (
        f"Expected 3 active @font-face blocks (prepended composite Myfont, original Myfont, standalone PaperCupZh), "
        f"got {len(active_blocks)}:\n{patched_css}"
    )

    prepended_block, orig_block, standalone_block = active_blocks
    assert "font-family: 'Myfont';" in prepended_block, f"First block must be composite Myfont:\n{prepended_block}"
    assert "src: url('../../fonts/PaperCupZh.ttf') format('truetype');" in prepended_block, prepended_block
    assert "font-weight: normal;" in prepended_block, prepended_block
    assert "font-style: normal;" in prepended_block, prepended_block

    assert 'font-family: "Myfont";' in orig_block, f"Second block must be original Myfont:\n{orig_block}"
    assert '../../data/others/Myfont.otf' in orig_block, orig_block

    assert "font-family: 'PaperCupZh';" in standalone_block, f"Third block must be standalone PaperCupZh:\n{standalone_block}"
    assert "src: url('../../fonts/PaperCupZh.ttf') format('truetype');" in standalone_block, standalone_block

    assert patched_css.index("url('../../fonts/PaperCupZh.ttf')") < patched_css.index("../../data/others/Myfont.otf"), (
        f"Composite @font-face for Myfont must appear BEFORE original Myfont.otf rule:\n{patched_css}"
    )

    patched_cfg = (
        patch_dir / Path(*entries_by_path["data/system/Config.tjs"]["patch_rel"].split("/"))
    ).read_text(encoding="utf-8")
    assert ";userFace=Myfont, PaperCupZh, Quicksand, sans-serif\n" in patched_cfg, (
        f"Expected Myfont preserved first with PaperCupZh inserted immediately after:\n{patched_cfg}"
    )


def run_chat_talk_and_link_trailing_r_roundtrip(tmp_root: Path) -> None:
    """Verify [chat_talk]/@chat_talk extraction & [link]...[endlink][r]/[l][p] choice roundtrip."""
    game_dir = tmp_root / "chat_talk_link_game"
    asar_path = game_dir / "resources" / "app.asar"
    chat_ks = (
        "*start\n"
        "#ユウキ\n"
        '[chat_talk pos="left" text="財布、家に忘れてるぞ" bgcolor="0xffffff" time=800]\n'
        '@chat_talk pos="right" text="了解！"\n'
        '[chat_talk pos="left" text="&f.dynamic_chat"]\n'
        "[link target=*opt1]【１】進む[endlink][r]\n"
        "[link target=*opt2]【２】戻る[endlink][l][p]\n"
        "*opt1\n"
        "そのまま歩き出した。[p]\n"
        "*opt2\n"
        "[s]\n"
    )
    config_tjs = "// Synthetic chat_talk config\n;title = チャット試験\n;userFace = sans-serif\n"

    # Direct parser check for slot_type, kind, track, speaker & dynamic-expression exclusion
    ks_slots = extract_ks_slots("data/scenario/chat.ks", chat_ks)
    chat_slots = [s for s in ks_slots if s.slot_type == "chat_talk"]
    link_slots = [s for s in ks_slots if s.slot_type == "link_text"]
    assert [(s.kind, s.track, s.speaker, s.source) for s in chat_slots] == [
        ("say", "scenario", "ユウキ", "財布、家に忘れてるぞ"),
        ("say", "scenario", "ユウキ", "了解！"),
    ], f"Unexpected chat_talk slots: {chat_slots}"
    assert [(s.kind, s.track, s.source) for s in link_slots] == [
        ("choice", "scenario", "【１】進む"),
        ("choice", "scenario", "【２】戻る"),
    ], f"Unexpected trailing-[r]/[l][p] link_text slots: {link_slots}"

    write_asar_archive(
        asar_path,
        [
            ("tyrano/tyrano.js", b"window.TYRANO = { version: 'chat-talk-test' };\n"),
            ("data/system/Config.tjs", config_tjs.encode("utf-8")),
            ("data/scenario/chat.ks", chat_ks.encode("utf-8")),
        ],
    )

    corpus_path = tmp_root / "chat_talk_corpus.jsonl"
    stats = extract_game_to_jsonl(game_dir, corpus_path)
    assert stats["mode"] == "asar", stats
    rows = _read_jsonl(corpus_path)

    assert not any("dynamic_chat" in str(r["source"]) for r in rows), (
        f'Dynamic [chat_talk text="&f.dynamic_chat"] leaked into corpus: {rows}'
    )

    say_rows = [r for r in rows if r["kind"] == "say"]
    for r in say_rows:
        assert r["track"] == "scenario", f"say row must be on scenario track: {r}"
    assert [r["source"] for r in say_rows] == [
        "財布、家に忘れてるぞ",
        "了解！",
        "そのまま歩き出した。[p]",
    ], f"Unexpected say rows (trailing-[r] link must NOT be misclassified as say): {say_rows}"

    choice_rows = [r for r in rows if r["kind"] == "choice"]
    for r in choice_rows:
        assert r["track"] == "scenario", f"choice row must be on scenario track: {r}"
    assert [r["source"] for r in choice_rows] == ["【１】進む", "【２】戻る"], (
        f"Unexpected choice rows: {choice_rows}"
    )

    translations_by_source = {
        "財布、家に忘れてるぞ": "钱包忘在家里啦",
        "了解！": "收到！",
        "【１】進む": "【1】继续前进",
        "【２】戻る": "【2】转身返回",
    }
    translated_rows: List[Dict[str, object]] = []
    for r in rows:
        item = dict(r)
        src = str(r["source"])
        if src in translations_by_source:
            item["target"] = translations_by_source[src]
        translated_rows.append(item)

    tr_path = tmp_root / "chat_talk_translated.jsonl"
    _write_jsonl(tr_path, translated_rows)

    patch_dir = tmp_root / "chat_talk_patch"
    with _with_env({
        "PAPERCUP_FONT_FAMILY": None,
        "PAPERCUP_WORKSPACE": None,
        "PAPERCUP_SCENE_JUMP_OVERLAY_DIR": None,
    }):
        manifest = build_tyrano_patch(game_dir, tr_path, patch_dir)

    cp = manifest["container_patches"][0]
    entries_by_path = {e["entry_path"]: e for e in cp["entries"]}
    assert set(entries_by_path.keys()) == {"data/scenario/chat.ks"}, entries_by_path

    patched_ks = (
        patch_dir / Path(*entries_by_path["data/scenario/chat.ks"]["patch_rel"].split("/"))
    ).read_text(encoding="utf-8")
    assert (
        '[chat_talk pos="left" text="钱包忘在家里啦" bgcolor="0xffffff" time=800]\n' in patched_ks
    ), f"Bracketed [chat_talk] writeback corrupted attributes:\n{patched_ks}"
    assert '@chat_talk pos="right" text="收到！"\n' in patched_ks, (
        f"@chat_talk writeback failed:\n{patched_ks}"
    )
    assert '[chat_talk pos="left" text="&f.dynamic_chat"]\n' in patched_ks, (
        f"Dynamic [chat_talk] expression was mutated:\n{patched_ks}"
    )
    assert "[link target=*opt1]【1】继续前进[endlink][r]\n" in patched_ks, (
        f"[link]...[endlink][r] trailing [r] not preserved:\n{patched_ks}"
    )
    assert "[link target=*opt2]【2】转身返回[endlink][l][p]\n" in patched_ks, (
        f"[link]...[endlink][l][p] trailing [l][p] not preserved:\n{patched_ks}"
    )
    assert "そのまま歩き出した。[p]\n" in patched_ks, (
        f"Untouched neighbor dialogue line mutated:\n{patched_ks}"
    )

    sandbox_dir = tmp_root / "chat_talk_sandbox"
    apply_asar_container_patch_to_sandbox(asar_path, patch_dir, cp, sandbox_dir / "resources" / "app.asar")
    verify_corpus = tmp_root / "chat_talk_verify.jsonl"
    extract_game_to_jsonl(sandbox_dir, verify_corpus)
    v_list = _read_jsonl(verify_corpus)
    assert [str(r["id"]) for r in v_list] == [str(r["id"]) for r in translated_rows], (
        f"Slot IDs drifted on chat_talk/link readback: before={[r['id'] for r in translated_rows]}, "
        f"after={[r['id'] for r in v_list]}"
    )
    v_rows = {str(r["id"]): r for r in v_list}
    for orig in translated_rows:
        rid = str(orig["id"])
        expected = str(orig.get("target") or orig["source"])
        actual = str(v_rows[rid]["source"])
        assert actual == expected, f"chat_talk/link readback mismatch for {rid}: {actual!r} != {expected!r}"
        assert v_rows[rid]["kind"] == orig["kind"], f"kind drifted for {rid}: {v_rows[rid]} vs {orig}"
        assert v_rows[rid]["track"] == orig["track"], f"track drifted for {rid}: {v_rows[rid]} vs {orig}"


def run_preview_ptext_and_chara_new_roundtrip(tmp_root: Path) -> None:
    """Verify _preview.ks exclusion, [tb_ptext_show]/[ptext]/[mtext], and cross-file [chara_new] + dynamic .jname."""
    preview_root_ks = (
        "*start\n"
        "#プレビュー話者\n"
        "PREVIEW_SENTINEL_ROOT_DIALOGUE[p]\n"
        '[tb_ptext_show layer="1" text="PREVIEW_SENTINEL_ROOT_PTEXT"]\n'
        "[s]\n"
    )
    preview_sys_ks = (
        "*start\n"
        "#システムプレビュー話者\n"
        "PREVIEW_SENTINEL_SYSTEM_DIALOGUE[p]\n"
        "[s]\n"
    )
    chara_define_ks = (
        "; Character definitions\n"
        '[chara_new name="ペリドット" jname="ペリドット" storage="chara/1.png"]\n'
        '[chara_new name="emerald_key" jname="エメラルド" storage="chara/2.png"]\n'
        '[chara_new name="player_key" jname="player_key" storage="chara/p.png"]\n'
        '[chara_new name="hero_dot" jname="hero_dot" storage="chara/h.png"]\n'
        '[chara_new name="sprite_only" jname="sprite_only" storage="chara/s.png"]\n'
        '  \u3000[chara_new name="lead_key" jname="リード" storage="chara/lead.png"]\n'
        "[iscript]\n"
        "TYRANO.kag.stat.charas['player_key'].jname = f.name;\n"
        "TYRANO.kag.stat.charas.hero_dot.jname = f.h;\n"
        "[endscript]\n"
    )
    title_ks = (
        "*title\n"
        '[chara_new name="akina" jname="三鷹秋奈" storage="chara/akina.png"]\n'
        '[chara_new name="akinaup" jname="三鷹秋奈" storage="chara/akina_up.png"]\n'
        '[tb_ptext_show layer="1" x="100" y="200" text="第１章・旅立ち" size="28" color="0xffffff"]\n'
        "[tb_ptext_show layer=\"1\" x=\"100\" y=\"240\" size=\"24\"]\n"
        '[tb_ptext_show layer="1" text="&f.var" x="100"]\n'
        '[ptext layer="0" text="%macro_arg" x="10"]\n'
        "@ptext layer=0 text='保存完了' x=20 y=30\n"
        '[mtext layer="0" text=序幕 x="50" y="60" time="1000"]\n'
        "[ptext layer=0 text=案内 x=10 y=20]\n"
        "[s]\n"
    )
    prologue_ks = (
        "*prologue\n"
        "#三鷹秋奈\n"
        "はじめまして、秋奈です。[p]\n"
        "[s]\n"
    )
    scene1_ks = (
        "*scene1\n"
        "#ペリドット\n"
        "今日はいい天気だね。[p]\n"
        '[chara_ptext name="ペリドット"]\n'
        "また明日も会おう。[p]\n"
        "#emerald_key\n"
        "エメラルドの台詞。[p]\n"
        '[chara_ptext name="emerald_key"]\n'
        "二つ目の台詞。[p]\n"
        "#player_key\n"
        "主人公の独白。[p]\n"
        "#hero_dot\n"
        "ドット記法キャラの独白。[p]\n"
        "#  lead_key:angry\n"
        "怒りの一言。[p]\n"
        "  #  ミント:smile\n"
        "笑顔の挨拶。[p]\n"
        "[s]\n"
    )
    config_tjs = "// Synthetic multi-file chara_new config\n;title = キャラ試験\n;userFace = sans-serif\n"

    # 1) Direct ks_parser checks (cross-file registry + ptext + leading/trailing whitespace & :face spans)
    direct_files = [
        ("data/scenario/00_prologue.ks", prologue_ks),
        ("data/scenario/scene1.ks", scene1_ks),
        ("data/scenario/system/chara_define.ks", chara_define_ks),
        ("data/scenario/title.ks", title_ks),
    ]
    reg = build_chara_registry(direct_files)
    assert reg.dynamic_names == {"player_key", "hero_dot"}, f"Unexpected dynamic_names: {reg.dynamic_names}"
    assert "sprite_only" not in reg.referenced_speakers, reg.referenced_speakers
    assert reg.name_to_jname["ペリドット"] == "ペリドット"
    assert reg.name_to_jname["emerald_key"] == "エメラルド"
    assert reg.name_to_jname["lead_key"] == "リード"
    assert reg.jname_to_names["三鷹秋奈"] == ["akina", "akinaup"]

    title_slots = extract_ks_slots("data/scenario/title.ks", title_ks, chara_registry=reg)
    ptext_slots = [s for s in title_slots if s.slot_type == "ptext_text"]
    assert [(s.kind, s.track, s.source) for s in ptext_slots] == [
        ("system", "ui", "第１章・旅立ち"),
        ("system", "ui", "保存完了"),
        ("system", "ui", "序幕"),
        ("system", "ui", "案内"),
    ], f"Unexpected ptext_text slots: {ptext_slots}"
    assert not any(
        tok in s.source for s in title_slots for tok in ("f.var", "macro_arg")
    ), f"Dynamic ptext expression leaked: {title_slots}"

    define_slots = extract_ks_slots("data/scenario/system/chara_define.ks", chara_define_ks, chara_registry=reg)
    assert [(s.slot_type, s.kind, s.track, s.source) for s in define_slots] == [
        ("chara_new_jname", "name", "ui", "ペリドット"),
        ("chara_new_jname", "name", "ui", "エメラルド"),
        ("chara_new_jname", "name", "ui", "リード"),
    ], f"Unexpected chara_define slots (dynamic/unused must be excluded): {define_slots}"

    scene1_slots = extract_ks_slots("data/scenario/scene1.ks", scene1_ks, chara_registry=reg)
    scene1_names = [s for s in scene1_slots if s.kind == "name"]
    assert [(s.slot_type, s.source) for s in scene1_names] == [
        ("hash_speaker", "ミント"),
    ], f"Internal-key & dynamic speakers in scene1.ks must emit no name slots: {scene1_names}"
    scene1_says = [s for s in scene1_slots if s.kind == "say"]
    assert [(s.speaker, s.source) for s in scene1_says] == [
        ("ペリドット", "今日はいい天気だね。[p]"),
        ("ペリドット", "また明日も会おう。[p]"),
        ("エメラルド", "エメラルドの台詞。[p]"),
        ("エメラルド", "二つ目の台詞。[p]"),
        ("", "主人公の独白。[p]"),
        ("", "ドット記法キャラの独白。[p]"),
        ("リード", "怒りの一言。[p]"),
        ("ミント", "笑顔の挨拶。[p]"),
    ], f"Unexpected scene1 say speakers: {scene1_says}"

    # Verify exact direct span replacement on Case E leading/fullwidth whitespace + post-# spaces + :face
    patched_def_direct, def_changed = apply_ks_translations(
        "data/scenario/system/chara_define.ks",
        chara_define_ks,
        {},
        name_map={"リード": "领队"},
        chara_registry=reg,
    )
    assert def_changed == 1
    assert '  \u3000[chara_new name="lead_key" jname="领队" storage="chara/lead.png"]\n' in patched_def_direct, (
        f"Leading/fullwidth whitespace before [chara_new] corrupted:\n{patched_def_direct}"
    )
    patched_sc_direct, sc_changed = apply_ks_translations(
        "data/scenario/scene1.ks",
        scene1_ks,
        {},
        name_map={"リード": "领队", "ミント": "薄荷"},
        chara_registry=reg,
    )
    assert sc_changed == 1
    assert "#  lead_key:angry\n" in patched_sc_direct, patched_sc_direct
    assert "  #  薄荷:smile\n" in patched_sc_direct, (
        f"Spaces after # or :face suffix corrupted:\n{patched_sc_direct}"
    )

    # 2) Full ASAR extract -> build_tyrano_patch -> sandbox readback
    asar_game_dir = tmp_root / "chara_ptext_asar_game"
    asar_path = asar_game_dir / "resources" / "app.asar"
    write_asar_archive(
        asar_path,
        [
            ("tyrano/tyrano.js", b"window.TYRANO = { version: 'chara-ptext-test' };\n"),
            ("data/system/Config.tjs", config_tjs.encode("utf-8")),
            ("data/scenario/_preview.ks", preview_root_ks.encode("utf-8")),
            ("data/scenario/system/_preview.ks", preview_sys_ks.encode("utf-8")),
            ("data/scenario/system/chara_define.ks", chara_define_ks.encode("utf-8")),
            ("data/scenario/title.ks", title_ks.encode("utf-8")),
            ("data/scenario/00_prologue.ks", prologue_ks.encode("utf-8")),
            ("data/scenario/scene1.ks", scene1_ks.encode("utf-8")),
        ],
    )

    asar_corpus = tmp_root / "chara_ptext_asar_corpus.jsonl"
    asar_stats = extract_game_to_jsonl(asar_game_dir, asar_corpus)
    assert asar_stats["mode"] == "asar", asar_stats
    assert asar_stats["assets"] == 5, f"Expected 5 assets (4 .ks + Config.tjs, excluding both _preview.ks), got {asar_stats}"
    rows = _read_jsonl(asar_corpus)

    # Verify _preview.ks exclusion in ASAR
    assert all("_preview.ks" not in str(r["file"]).lower() for r in rows), (
        f"_preview.ks leaked into ASAR corpus files: {[r['file'] for r in rows]}"
    )
    assert all("PREVIEW_SENTINEL" not in str(r["source"]) for r in rows), (
        f"_preview.ks sentinel text leaked into ASAR corpus: {rows}"
    )

    # Verify extracted names (deduplicated; dynamic & unused excluded)
    name_rows = [r for r in rows if r["kind"] == "name"]
    for nr in name_rows:
        assert nr["track"] == "ui", nr
    name_sources = [str(r["source"]) for r in name_rows]
    assert name_sources.count("ペリドット") == 1, name_rows
    assert name_sources.count("エメラルド") == 1, name_rows
    assert name_sources.count("三鷹秋奈") == 1, name_rows
    assert name_sources.count("リード") == 1, name_rows
    assert name_sources.count("ミント") == 1, name_rows
    assert set(name_sources) == {"ペリドット", "エメラルド", "三鷹秋奈", "リード", "ミント"}, (
        f"Unexpected extracted names (dynamic/unused leaked?): {name_rows}"
    )
    peridot_row = next(r for r in name_rows if r["source"] == "ペリドット")
    assert peridot_row["file"] == "data/scenario/system/chara_define.ks", peridot_row
    emerald_row = next(r for r in name_rows if r["source"] == "エメラルド")
    assert emerald_row["file"] == "data/scenario/system/chara_define.ks", emerald_row

    # Verify ptext UI rows & zero dynamic leakage
    ptext_rows = [r for r in rows if r["kind"] == "system" and r["file"] == "data/scenario/title.ks"]
    assert [(r["track"], r["source"]) for r in ptext_rows] == [
        ("ui", "第１章・旅立ち"),
        ("ui", "保存完了"),
        ("ui", "序幕"),
        ("ui", "案内"),
    ], ptext_rows
    assert all("f.var" not in str(r["source"]) and "macro_arg" not in str(r["source"]) for r in rows), rows

    # Translate ptext slots (testing quotes & spaces for unquoted auto-quoting) and all 5 names
    translations_by_source = {
        "ペリドット": "橄榄石",
        "エメラルド": "祖母绿",
        "三鷹秋奈": "三鹰秋奈",
        "リード": "领队",
        "ミント": "薄荷",
        "第１章・旅立ち": '第一章 "启程"',
        "保存完了": "存档'完成'",
        "序幕": "第一幕 黎明",
        "案内": '系统 "提示" 栏',
    }
    expected_readback_by_source = {
        "ペリドット": "橄榄石",
        "エメラルド": "祖母绿",
        "三鷹秋奈": "三鹰秋奈",
        "リード": "领队",
        "ミント": "薄荷",
        "第１章・旅立ち": "第一章 '启程'",
        "保存完了": '存档"完成"',
        "序幕": "第一幕 黎明",
        "案内": "系统 '提示' 栏",
    }

    tr_rows: List[Dict[str, object]] = []
    for r in rows:
        item = dict(r)
        src = str(r["source"])
        if src in translations_by_source:
            item["target"] = translations_by_source[src]
        tr_rows.append(item)

    tr_path = tmp_root / "chara_ptext_translated.jsonl"
    _write_jsonl(tr_path, tr_rows)
    patch_dir = tmp_root / "chara_ptext_patch"
    with _with_env({
        "PAPERCUP_FONT_FAMILY": None,
        "PAPERCUP_WORKSPACE": None,
        "PAPERCUP_SCENE_JUMP_OVERLAY_DIR": None,
    }):
        manifest = build_tyrano_patch(asar_game_dir, tr_path, patch_dir)

    cp = manifest["container_patches"][0]
    entries_by_path = {e["entry_path"]: e for e in cp["entries"]}
    assert set(entries_by_path.keys()) == {
        "data/scenario/system/chara_define.ks",
        "data/scenario/title.ks",
        "data/scenario/00_prologue.ks",
        "data/scenario/scene1.ks",
    }, entries_by_path

    patched_def = (
        patch_dir / Path(*entries_by_path["data/scenario/system/chara_define.ks"]["patch_rel"].split("/"))
    ).read_text(encoding="utf-8")
    patched_title = (
        patch_dir / Path(*entries_by_path["data/scenario/title.ks"]["patch_rel"].split("/"))
    ).read_text(encoding="utf-8")
    patched_pro = (
        patch_dir / Path(*entries_by_path["data/scenario/00_prologue.ks"]["patch_rel"].split("/"))
    ).read_text(encoding="utf-8")
    patched_sc1 = (
        patch_dir / Path(*entries_by_path["data/scenario/scene1.ks"]["patch_rel"].split("/"))
    ).read_text(encoding="utf-8")

    # Case A: chara_define.ks keeps internal name unchanged and updates jname; scene1.ks keeps # and chara_ptext unchanged
    assert '[chara_new name="ペリドット" jname="橄榄石" storage="chara/1.png"]\n' in patched_def, patched_def
    assert '[chara_new name="emerald_key" jname="祖母绿" storage="chara/2.png"]\n' in patched_def, patched_def
    assert "#ペリドット\n" in patched_sc1, patched_sc1
    assert '[chara_ptext name="ペリドット"]\n' in patched_sc1, patched_sc1
    assert "#emerald_key\n" in patched_sc1, patched_sc1
    assert '[chara_ptext name="emerald_key"]\n' in patched_sc1, patched_sc1

    # Case B: BOTH akina & akinaup jnames in title.ks AND #三鷹秋奈 in 00_prologue.ks updated; internal names untouched
    assert '[chara_new name="akina" jname="三鹰秋奈" storage="chara/akina.png"]\n' in patched_title, patched_title
    assert '[chara_new name="akinaup" jname="三鹰秋奈" storage="chara/akina_up.png"]\n' in patched_title, patched_title
    assert "#三鹰秋奈\n" in patched_pro, patched_pro
    assert "#三鷹秋奈" not in patched_pro, patched_pro

    # Case C & D: dynamic JS .jname & unused sprite_only NEVER mutated
    assert '[chara_new name="player_key" jname="player_key" storage="chara/p.png"]\n' in patched_def, patched_def
    assert '[chara_new name="hero_dot" jname="hero_dot" storage="chara/h.png"]\n' in patched_def, patched_def
    assert '[chara_new name="sprite_only" jname="sprite_only" storage="chara/s.png"]\n' in patched_def, patched_def
    assert "#player_key\n" in patched_sc1, patched_sc1
    assert "#hero_dot\n" in patched_sc1, patched_sc1

    # Case E: leading/fullwidth whitespace before [chara_new], spaces after #, and :face suffix preserved
    assert '  \u3000[chara_new name="lead_key" jname="领队" storage="chara/lead.png"]\n' in patched_def, patched_def
    assert "#  lead_key:angry\n" in patched_sc1, patched_sc1
    assert "  #  薄荷:smile\n" in patched_sc1, patched_sc1

    # ptext syntax & surrounding attributes check
    assert (
        '[tb_ptext_show layer="1" x="100" y="200" text="第一章 \'启程\'" size="28" color="0xffffff"]\n'
        in patched_title
    ), patched_title
    assert '[tb_ptext_show layer="1" x="100" y="240" size="24"]\n' in patched_title, patched_title
    assert '[tb_ptext_show layer="1" text="&f.var" x="100"]\n' in patched_title, patched_title
    assert '[ptext layer="0" text="%macro_arg" x="10"]\n' in patched_title, patched_title
    assert "@ptext layer=0 text='存档\"完成\"' x=20 y=30\n" in patched_title, patched_title
    assert '[mtext layer="0" text="第一幕 黎明" x="50" y="60" time="1000"]\n' in patched_title, patched_title
    assert '[ptext layer=0 text="系统 \'提示\' 栏" x=10 y=20]\n' in patched_title, patched_title

    # Apply container patch to sandbox ASAR and verify full readback
    sandbox_dir = tmp_root / "chara_ptext_sandbox"
    apply_asar_container_patch_to_sandbox(asar_path, patch_dir, cp, sandbox_dir / "resources" / "app.asar")
    verify_corpus = tmp_root / "chara_ptext_verify.jsonl"
    extract_game_to_jsonl(sandbox_dir, verify_corpus)
    v_list = _read_jsonl(verify_corpus)
    v_by_id = {str(r["id"]): r for r in v_list}

    assert [str(r["id"]) for r in v_list] == [str(r["id"]) for r in tr_rows], (
        f"Slot IDs drifted after chara_new/ptext patch: before={[r['id'] for r in tr_rows]}, "
        f"after={[r['id'] for r in v_list]}"
    )
    for orig in tr_rows:
        rid = str(orig["id"])
        orig_src = str(orig["source"])
        expected_src = expected_readback_by_source.get(orig_src, orig_src)
        assert v_by_id[rid]["source"] == expected_src, (
            f"Readback mismatch for {rid}: expected={expected_src!r}, actual={v_by_id[rid]['source']!r}"
        )

    v_sc1_says = [r for r in v_list if r["file"] == "data/scenario/scene1.ks" and r["kind"] == "say"]
    assert [(r["speaker"], r["source"]) for r in v_sc1_says] == [
        ("橄榄石", "今日はいい天気だね。[p]"),
        ("橄榄石", "また明日も会おう。[p]"),
        ("祖母绿", "エメラルドの台詞。[p]"),
        ("祖母绿", "二つ目の台詞。[p]"),
        ("", "主人公の独白。[p]"),
        ("", "ドット記法キャラの独白。[p]"),
        ("领队", "怒りの一言。[p]"),
        ("薄荷", "笑顔の挨拶。[p]"),
    ], f"Patched sandbox scene1.ks speaker readback mismatch: {v_sc1_says}"
    v_pro_says = [r for r in v_list if r["file"] == "data/scenario/00_prologue.ks" and r["kind"] == "say"]
    assert [(r["speaker"], r["source"]) for r in v_pro_says] == [
        ("三鹰秋奈", "はじめまして、秋奈です。[p]"),
    ], f"Patched sandbox 00_prologue.ks speaker readback mismatch: {v_pro_says}"

    # 3) Loose directory fixture verifying _preview.ks exclusion in loose mode as well
    loose_game_dir = tmp_root / "preview_loose_game"
    (loose_game_dir / "tyrano").mkdir(parents=True, exist_ok=True)
    (loose_game_dir / "tyrano" / "tyrano.js").write_text("window.TYRANO = {};\n", encoding="utf-8")
    (loose_game_dir / "data" / "scenario" / "system").mkdir(parents=True, exist_ok=True)
    (loose_game_dir / "data" / "system").mkdir(parents=True, exist_ok=True)
    (loose_game_dir / "data" / "system" / "Config.tjs").write_text(config_tjs, encoding="utf-8")
    (loose_game_dir / "data" / "scenario" / "_preview.ks").write_text(preview_root_ks, encoding="utf-8")
    (loose_game_dir / "data" / "scenario" / "system" / "_preview.ks").write_text(preview_sys_ks, encoding="utf-8")
    (loose_game_dir / "data" / "scenario" / "00_prologue.ks").write_text(prologue_ks, encoding="utf-8")

    loose_corpus = tmp_root / "preview_loose_corpus.jsonl"
    loose_stats = extract_game_to_jsonl(loose_game_dir, loose_corpus)
    assert loose_stats["mode"] == "loose", loose_stats
    assert loose_stats["assets"] == 2, f"Expected 2 loose assets (00_prologue.ks + Config.tjs), got {loose_stats}"
    loose_rows = _read_jsonl(loose_corpus)
    assert all("_preview.ks" not in str(r["file"]).lower() for r in loose_rows), loose_rows
    assert all("PREVIEW_SENTINEL" not in str(r["source"]) for r in loose_rows), loose_rows
    assert any(r["source"] == "はじめまして、秋奈です。[p]" for r in loose_rows), loose_rows


def run_non_tyrano_asar_rejection(tmp_root: Path) -> None:
    game_dir = tmp_root / "non_tyrano_app"
    write_asar_archive(
        game_dir / "resources" / "app.asar",
        [
            ("package.json", b'{"name":"generic-electron-app","main":"main.js"}'),
            ("main.js", b"console.log('not tyrano');\n"),
        ],
    )
    corpus_path = tmp_root / "non_tyrano_corpus.jsonl"
    raised = False
    try:
        extract_game_to_jsonl(game_dir, corpus_path)
    except RuntimeError:
        raised = True
    assert raised, "Expected RuntimeError for non-Tyrano app.asar, but extraction succeeded"


def main() -> int:
    tmp_root = Path(tempfile.mkdtemp(prefix="papercup-tyrano-fixture-"))
    try:
        run_asar_roundtrip(tmp_root)
        run_tag_only_r_continuation_symmetry()
        run_tyranobuilder_v5_title_roundtrip(tmp_root)
        run_subset_css_composite_and_userface_test(tmp_root)
        run_chat_talk_and_link_trailing_r_roundtrip(tmp_root)
        run_preview_ptext_and_chara_new_roundtrip(tmp_root)
        run_loose_mode_roundtrip(tmp_root)
        run_non_tyrano_asar_rejection(tmp_root)
        print(
            "[tyranoscript-asar] synthetic ASAR container_patches + nested-tags/macro/var-speaker/"
            "multiline-r/tag-only-r/tb-v5-title/subset-composite-css-userface/chat-talk-link-r/"
            "preview-ptext-chara-new + scene-jump + loose + rejection PASSED"
        )
        return 0
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())

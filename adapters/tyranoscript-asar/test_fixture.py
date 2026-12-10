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
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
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
        run_loose_mode_roundtrip(tmp_root)
        run_non_tyrano_asar_rejection(tmp_root)
        print(
            "[tyranoscript-asar] synthetic ASAR container_patches + nested-tags/macro/var-speaker/"
            "multiline-r/fonts-css + scene-jump + loose + rejection PASSED"
        )
        return 0
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())

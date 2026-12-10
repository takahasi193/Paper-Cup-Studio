#!/usr/bin/env python3
"""Zero-copyright synthetic self-test for the nscripter-dat v2 GameAdapter.

Verifies:
  1) XOR-0x84 nscript.dat decoding & re-encoding without touching media archives
  2) Loose 00.txt extraction & writeback, plus loose-over-nscript.dat precedence when both exist
  3) Skipping ; comments, *define internals, and ASCII commands (bg, etc.) while extracting
     caption, dialogue with inline !w500/#ff0000 (preserving trailing @ and \\), and select choices
  4) Full verify_readback roundtrip under BOTH Path A (GBK + hook.needed=True, codepage=936,
     charset=134) and Path B (PAPERCUP_CHAR_REMAP_PATH CP932 slot remap, hook omitted),
     keeping untouched neighbor lines 100% intact
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
from typing import Dict, List, Optional

sys.dont_write_bytecode = True

ADAPTER_DIR = Path(__file__).resolve().parent
if str(ADAPTER_DIR) not in sys.path:
    sys.path.insert(0, str(ADAPTER_DIR))

from build_patch import build_nscr_patch
from extract import extract_game_to_jsonl
from nscr_codec import xor_nscript_dat

SAMPLE_NSCR_SCRIPT = (
    "*define\n"
    'caption "テスト作品"\n'
    "numalias FLAG_DEMO,10\n"
    'rmenu "セーブ",save,"ロード",load\n'
    "game\n"
    "*start\n"
    "; これはコメント行なので抽出禁止\n"
    'bg "room.jpg",1\n'
    "【ユキ】おはようございます！!w500#ff0000赤い朝焼けですね。@\n"
    "静かな風が窓から吹き込んでくる。\\\n"
    'select "右へ進む",*r,"左へ戻る",*l\n'
    "*r\n"
    "右の廊下へ足を踏み入れた。\\\n"
    "end\n"
    "*l\n"
    "左の階段を下りていった。\\\n"
    "end\n"
)

SAMPLE_OUTDATED_DAT = (
    "*define\n"
    'caption "古いアーカイブ作品"\n'
    "game\n"
    "*start\n"
    "古いデータなので読まれてはいけない。\\\n"
    "end\n"
)


def _build_cp932_char_map(texts: List[str], forbidden_chars: set[str]) -> Dict[str, str]:
    """Map every character not encodable in CP932 to a unique unused CP932 fullwidth kanji slot."""
    needed: List[str] = []
    for txt in texts:
        for ch in txt:
            if ch in needed:
                continue
            try:
                ch.encode("cp932")
            except UnicodeEncodeError:
                needed.append(ch)

    slots: List[str] = []
    for lead in range(0xE0, 0xE5):
        for trail in range(0x40, 0xFC):
            if trail == 0x7F:
                continue
            try:
                ch = bytes([lead, trail]).decode("cp932")
            except UnicodeDecodeError:
                continue
            if len(ch) == 1 and ch not in forbidden_chars and ch not in slots:
                slots.append(ch)
            if len(slots) >= len(needed):
                break
        if len(slots) >= len(needed):
            break

    assert len(slots) >= len(needed), f"Not enough CP932 slots ({len(slots)} < {len(needed)})"
    return dict(zip(needed, slots))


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


def _read_jsonl(path: Path) -> List[Dict[str, object]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _write_jsonl(path: Path, rows: List[Dict[str, object]]) -> None:
    path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")


def _run_mode_roundtrip(tmp_root: Path, *, mode: str) -> None:
    """Test either 'dat' (XOR 0x84 nscript.dat) or 'loose' (00.txt overriding nscript.dat)."""
    game_dir = tmp_root / f"nscr_{mode}_game"
    game_dir.mkdir(parents=True, exist_ok=True)

    if mode == "dat":
        expected_rel = "nscript.dat"
        (game_dir / "nscript.dat").write_bytes(xor_nscript_dat(SAMPLE_NSCR_SCRIPT.encode("cp932")))
    elif mode == "loose":
        expected_rel = "00.txt"
        # Place BOTH an outdated nscript.dat and a loose 00.txt to prove loose wins precedence!
        (game_dir / "nscript.dat").write_bytes(xor_nscript_dat(SAMPLE_OUTDATED_DAT.encode("cp932")))
        (game_dir / "00.txt").write_bytes(SAMPLE_NSCR_SCRIPT.encode("cp932"))
    else:
        raise ValueError(f"Unknown mode: {mode}")

    # 1) Extract in source mode (CP932)
    corpus_path = tmp_root / f"nscr_{mode}_corpus.jsonl"
    with _with_env({
        "PAPERCUP_EXTRACT_MODE": "source",
        "PAPERCUP_CHAR_REMAP_PATH": None,
        "PAPERCUP_VERIFY_PATCHED_FILES": None,
    }):
        stats = extract_game_to_jsonl(game_dir, corpus_path)

    assert stats["scripts"] == 1, f"Expected 1 script ({mode}), got {stats}"
    rows = _read_jsonl(corpus_path)
    sources = [str(r["source"]) for r in rows]

    # Verify file selection (00.txt overrode nscript.dat in loose mode)
    assert all(r["file"] == expected_rel for r in rows), f"Unexpected file field ({mode}): {rows}"
    assert not any("古いアーカイブ" in s or "読まれてはいけない" in s for s in sources), (
        f"Loose 00.txt did not override nscript.dat: {sources}"
    )

    # Verify comments, commands, and *define internals were skipped
    assert not any("抽出禁止" in s for s in sources), f"Comment leaked ({mode}): {sources}"
    assert not any("FLAG_DEMO" in s or "rmenu" in s or "セーブ" in s for s in sources), (
        f"*define internal leaked ({mode}): {sources}"
    )
    assert not any("room.jpg" in s or "bg " in s for s in sources), f"Command leaked ({mode}): {sources}"

    # Verify caption, dialogue (with inline !w500/#ff0000 and trailing @/\ stripped from span), and choices
    sys_rows = [r for r in rows if r["kind"] == "system"]
    assert [r["source"] for r in sys_rows] == ["テスト作品"], f"Unexpected caption rows ({mode}): {sys_rows}"

    say_rows = [r for r in rows if r["kind"] == "say"]
    assert [r["source"] for r in say_rows] == [
        "【ユキ】おはようございます！!w500#ff0000赤い朝焼けですね。",
        "静かな風が窓から吹き込んでくる。",
        "右の廊下へ足を踏み入れた。",
        "左の階段を下りていった。",
    ], f"Unexpected say rows ({mode}): {say_rows}"
    assert say_rows[0]["speaker"] == "ユキ", say_rows[0]

    choice_rows = [r for r in rows if r["kind"] == "choice"]
    assert [r["source"] for r in choice_rows] == ["右へ進む", "左へ戻る"], (
        f"Unexpected choice rows ({mode}): {choice_rows}"
    )

    # Prepare translations (leave 2nd, 3rd, 4th dialogue lines and 2nd choice untouched!)
    translated_rows: List[Dict[str, object]] = []
    for r in rows:
        item = dict(r)
        if r["kind"] == "system" and r["source"] == "テスト作品":
            item["target"] = "测试作品标题"
        elif r["kind"] == "say" and "!w500#ff0000" in str(r["source"]):
            item["target"] = "【雪】早上好呀！!w500#ff0000今天的红霞真灿烂呢。"
        elif r["kind"] == "choice" and r["source"] == "右へ進む":
            item["target"] = "向右前方迈进"
        translated_rows.append(item)

    tr_path = tmp_root / f"nscr_{mode}_translated.jsonl"
    _write_jsonl(tr_path, translated_rows)

    # 2) Path A: GBK + Win32 proxy hook
    patch_a_dir = tmp_root / f"nscr_{mode}_patch_a"
    with _with_env({
        "PAPERCUP_CHAR_REMAP_PATH": None,
        "PAPERCUP_TARGET_ENCODING": "gbk",
        "PAPERCUP_FONT_FAMILY": "SimHei",
    }):
        manifest_a = build_nscr_patch(game_dir, tr_path, patch_a_dir)

    hook_a = manifest_a.get("hook")
    assert isinstance(hook_a, dict) and hook_a.get("needed") is True, manifest_a
    assert hook_a.get("codepage") == 936 and hook_a.get("charset") == 134, hook_a
    assert manifest_a["encoding"]["target"] == "gbk", manifest_a

    art_a = manifest_a["artifacts"][0]
    assert art_a["install_rel"] == expected_rel and art_a["action"] == "replace", art_a
    patched_a_raw = (patch_a_dir / Path(*str(art_a["patch_rel"]).split("/"))).read_bytes()
    patched_a_plain = (xor_nscript_dat(patched_a_raw) if mode == "dat" else patched_a_raw).decode("gbk", errors="strict")

    # Verify trailing @ and \ markers, comments, commands, and untouched neighbor lines remain intact
    assert 'caption "测试作品标题"' in patched_a_plain, patched_a_plain
    assert "【雪】早上好呀！!w500#ff0000今天的红霞真灿烂呢。@\n" in patched_a_plain, patched_a_plain
    assert "静かな風が窓から吹き込んでくる。\\\n" in patched_a_plain, patched_a_plain
    assert 'select "向右前方迈进",*r,"左へ戻る",*l\n' in patched_a_plain, patched_a_plain
    assert 'bg "room.jpg",1\n' in patched_a_plain, patched_a_plain
    assert "; これはコメント行なので抽出禁止\n" in patched_a_plain, patched_a_plain

    # Overlay onto clean sandbox and verify_readback in Path A
    sandbox_a = tmp_root / f"nscr_{mode}_sandbox_a"
    shutil.copytree(game_dir, sandbox_a)
    shutil.copy2(patch_a_dir / Path(*str(art_a["patch_rel"]).split("/")), sandbox_a / expected_rel)

    verify_a_path = tmp_root / f"nscr_{mode}_verify_a.jsonl"
    with _with_env({
        "PAPERCUP_EXTRACT_MODE": "verify_readback",
        "PAPERCUP_TARGET_ENCODING": "gbk",
        "PAPERCUP_CHAR_REMAP_PATH": None,
        "PAPERCUP_VERIFY_PATCHED_FILES": json.dumps([expected_rel]),
    }):
        extract_game_to_jsonl(sandbox_a, verify_a_path)

    va_rows = {str(r["id"]): r for r in _read_jsonl(verify_a_path)}
    for orig in translated_rows:
        expected = str(orig.get("target") or orig["source"])
        assert str(orig["id"]) in va_rows, f"Path A ({mode}) readback dropped row {orig['id']}"
        actual = str(va_rows[str(orig["id"])]["source"])
        assert actual == expected, (
            f"Path A ({mode}) readback mismatch for {orig['id']}: expected={expected!r}, actual={actual!r}"
        )

    # 3) Path B: PAPERCUP_CHAR_REMAP_PATH (CP932 slot remap, hook omitted)
    all_used_chars = set(SAMPLE_NSCR_SCRIPT + "".join(str(r.get("target") or "") for r in translated_rows))
    zh_targets = [str(r["target"]) for r in translated_rows if r.get("target")]
    char_map = _build_cp932_char_map(zh_targets, all_used_chars)
    assert len(char_map) > 0, "Expected non-empty CP932 char_map for simplified Chinese targets"

    remap_file = tmp_root / f"nscr_{mode}_char_remap.json"
    remap_file.write_text(json.dumps({"schema": 1, "char_map": char_map}, ensure_ascii=False), encoding="utf-8")

    patch_b_dir = tmp_root / f"nscr_{mode}_patch_b"
    with _with_env({
        "PAPERCUP_CHAR_REMAP_PATH": str(remap_file),
        "PAPERCUP_TARGET_ENCODING": None,
    }):
        manifest_b = build_nscr_patch(game_dir, tr_path, patch_b_dir)

    assert "hook" not in manifest_b, f"Path B ({mode}) must omit hook, got {manifest_b.get('hook')}"
    assert manifest_b["encoding"]["target"] == "cp932", manifest_b
    assert manifest_b["encoding"]["override"] is True, manifest_b

    art_b = manifest_b["artifacts"][0]
    patched_b_raw = (patch_b_dir / Path(*str(art_b["patch_rel"]).split("/"))).read_bytes()
    # Must decode strictly as CP932 (pure Shift-JIS byte shell)
    patched_b_plain = (xor_nscript_dat(patched_b_raw) if mode == "dat" else patched_b_raw).decode("cp932", errors="strict")
    assert "静かな風が窓から吹き込んでくる。\\\n" in patched_b_plain, patched_b_plain
    assert 'bg "room.jpg",1\n' in patched_b_plain, patched_b_plain

    # Overlay onto clean sandbox and verify_readback in Path B
    sandbox_b = tmp_root / f"nscr_{mode}_sandbox_b"
    shutil.copytree(game_dir, sandbox_b)
    shutil.copy2(patch_b_dir / Path(*str(art_b["patch_rel"]).split("/")), sandbox_b / expected_rel)

    verify_b_path = tmp_root / f"nscr_{mode}_verify_b.jsonl"
    with _with_env({
        "PAPERCUP_EXTRACT_MODE": "verify_readback",
        "PAPERCUP_CHAR_REMAP_PATH": str(remap_file),
        "PAPERCUP_VERIFY_PATCHED_FILES": json.dumps([expected_rel]),
    }):
        extract_game_to_jsonl(sandbox_b, verify_b_path)

    vb_rows = {str(r["id"]): r for r in _read_jsonl(verify_b_path)}
    for orig in translated_rows:
        expected = str(orig.get("target") or orig["source"])
        assert str(orig["id"]) in vb_rows, f"Path B ({mode}) readback dropped row {orig['id']}"
        actual = str(vb_rows[str(orig["id"])]["source"])
        assert actual == expected, (
            f"Path B ({mode}) readback mismatch for {orig['id']}: expected={expected!r}, actual={actual!r}"
        )


def main() -> int:
    tmp_root = Path(tempfile.mkdtemp(prefix="papercup-nscr-fixture-"))
    try:
        _run_mode_roundtrip(tmp_root, mode="dat")
        _run_mode_roundtrip(tmp_root, mode="loose")
        print("[nscripter-dat] synthetic XOR-0x84 nscript.dat + loose 00.txt Path A & Path B roundtrip PASSED")
        return 0
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())

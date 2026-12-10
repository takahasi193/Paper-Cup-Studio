#!/usr/bin/env python3
"""Zero-copyright synthetic self-test for the bgi-arc v2 GameAdapter.

Verifies:
  1) PackFile v1 (32-byte entries) and BURIKO ARC20 v2 (128-byte entries) streaming index parsing
  2) Skipping dummy media assets (bg01.png) and OP_LINE_DEBUG (0x7F) debug filenames
  3) BurikoCompiledScriptVer1.00 bytecode extraction: OP_PUSH_STR (0x03) + OP_TEXT_FCN (0x140)
     dialogue + deduplicated speaker names + 0x141 choice strings
  4) Dir-A lossless tail-append writeback: variable-length longer Chinese strings appended to tail,
     original bytecode (outside patched u32 operands) & original string pool byte-identical
  5) Path A (GBK + hook.needed=True, codepage=936, charset=134) and Path B
     (PAPERCUP_CHAR_REMAP_PATH CP932 slot remap, hook omitted) with full verify_readback roundtrip
     and 100% preservation of untouched neighbor rows
"""

from __future__ import annotations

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

from arc_codec import BGI_SCRIPT_MAGIC, BgiArcArchive
from bgi_script import OP_LINE_DEBUG, OP_PUSH_STR, OP_TEXT_FCN
from build_patch import build_bgi_patch
from extract import extract_game_to_jsonl

OP_SELECT_141 = 0x00000141


def write_bgi_arc(dst_path: Path, entries: List[Tuple[str, bytes]], *, version: int) -> None:
    """Write a synthetic PackFile v1 (32B entry) or BURIKO ARC20 v2 (128B entry) .arc archive."""
    if version == 1:
        magic = b"PackFile    "
        entry_size = 32
        name_len = 16
    elif version == 2:
        magic = b"BURIKO ARC20"
        entry_size = 128
        name_len = 96
    else:
        raise ValueError(f"Unsupported BGI arc version: {version}")

    header = magic + struct.pack("<I", len(entries))
    index_parts: List[bytes] = []
    data_parts: List[bytes] = []
    rel_offset = 0

    for name, payload in entries:
        name_bytes = name.encode("cp932")
        if len(name_bytes) > name_len:
            raise ValueError(f"Entry name too long for v{version}: {name!r}")
        padded_name = name_bytes + b"\x00" * (name_len - len(name_bytes))
        if version == 1:
            rec = padded_name + struct.pack("<IIII", rel_offset, len(payload), 0, len(payload))
        else:
            rec = padded_name + struct.pack("<II6I", rel_offset, len(payload), 0, 0, 0, 0, 0, 0)
        assert len(rec) == entry_size
        index_parts.append(rec)
        data_parts.append(payload)
        rel_offset += len(payload)

    dst_path.parent.mkdir(parents=True, exist_ok=True)
    with dst_path.open("wb") as fh:
        fh.write(header)
        for rec in index_parts:
            fh.write(rec)
        for chunk in data_parts:
            fh.write(chunk)


def build_synthetic_bgi_script(encoding: str = "cp932") -> Tuple[bytes, int, int, List[int]]:
    """Construct a valid BurikoCompiledScriptVer1.00 bytecode binary.

    Returns (raw_bytes, code_start, code_end, push_str_operand_offsets).
    """
    extra_hdr_size = 4
    code_start = 0x1C + extra_hdr_size  # 0x20

    # Assemble instruction templates referencing string table indices
    strings = [
        "prologue_debug.bgi",            # 0: OP_LINE_DEBUG filename (must NOT be extracted)
        "おはようございます、先輩。",      # 1: dialogue 1 (will be translated to longer Chinese)
        "アリス",                         # 2: speaker (appears twice -> must deduplicate & fan out)
        "午後の図書室で待っています。",    # 3: dialogue 2 (untouched neighbor row)
        "中庭へ行く",                     # 4: choice 1 (will be translated to longer Chinese)
        "教室に残る",                     # 5: choice 2 (untouched neighbor row)
    ]

    # Pre-calculate bytecode length:
    # 1) OP_LINE_DEBUG(12)
    # 2) PUSH_STR(8) + PUSH_STR(8) + TEXT_FCN(4) = 20
    # 3) OP_LINE_DEBUG(12)
    # 4) PUSH_STR(8) + PUSH_STR(8) + TEXT_FCN(4) = 20
    # 5) PUSH_STR(8) + PUSH_STR(8) + SELECT_141(4) = 20
    # Total bytecode = 84 bytes
    code_len = 12 + 20 + 12 + 20 + 20
    code_end = code_start + code_len

    # Build string pool and compute relative offsets from code_start
    pool = bytearray()
    str_rel_offsets: List[int] = []
    for s in strings:
        str_rel_offsets.append(code_len + len(pool))
        pool.extend(s.encode(encoding) + b"\x00")

    code = bytearray()
    push_operand_positions: List[int] = []

    def emit_debug(str_idx: int, line_no: int) -> None:
        code.extend(struct.pack("<III", OP_LINE_DEBUG, str_rel_offsets[str_idx], line_no))

    def emit_push_str(str_idx: int) -> None:
        code.extend(struct.pack("<I", OP_PUSH_STR))
        push_operand_positions.append(code_start + len(code))
        code.extend(struct.pack("<I", str_rel_offsets[str_idx]))

    def emit_op(op: int) -> None:
        code.extend(struct.pack("<I", op))

    # Line 1: debug + (dialogue1, speaker アリス) -> TEXT_FCN
    emit_debug(0, 10)
    emit_push_str(1)
    emit_push_str(2)
    emit_op(OP_TEXT_FCN)

    # Line 2: debug + (dialogue2 untouched, speaker アリス repeated) -> TEXT_FCN
    emit_debug(0, 20)
    emit_push_str(3)
    emit_push_str(2)
    emit_op(OP_TEXT_FCN)

    # Choices: (choice1, choice2 untouched) -> 0x141
    emit_push_str(4)
    emit_push_str(5)
    emit_op(OP_SELECT_141)

    assert len(code) == code_len
    header = BGI_SCRIPT_MAGIC + struct.pack("<I", extra_hdr_size)
    assert len(header) == code_start
    raw = header + bytes(code) + bytes(pool)
    return raw, code_start, code_end, push_operand_positions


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

    # Harvest unused valid CP932 JIS Level-2 kanji slots from 0xE040..0xE4FC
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


def _assert_tail_append_integrity(
    orig_script: bytes,
    patched_script: bytes,
    code_start: int,
    code_end: int,
    all_push_operands: List[int],
    patched_operand_positions: set[int],
) -> None:
    """Verify original bytecode (outside patched u32 operands) and original string pool are byte-identical."""
    assert len(patched_script) > len(orig_script), "Expected tail-appended longer strings to grow script size"

    # Original string pool `[code_end : len(orig_script)]` must remain 100% byte-identical
    assert patched_script[code_end : len(orig_script)] == orig_script[code_end:], (
        "Original string pool was modified instead of tail-appended"
    )

    # Header `[0 : code_start]` must remain 100% byte-identical
    assert patched_script[:code_start] == orig_script[:code_start], "Script header was altered"

    # Bytecode `[code_start : code_end]` must be byte-identical EXCEPT at patched u32 operand slots
    patched_byte_indices: set[int] = set()
    for op_pos in patched_operand_positions:
        for delta in range(4):
            patched_byte_indices.add(op_pos + delta)

    for idx in range(code_start, code_end):
        if idx in patched_byte_indices:
            continue
        assert patched_script[idx] == orig_script[idx], (
            f"Unexpected bytecode mutation at offset 0x{idx:x}: orig=0x{orig_script[idx]:02x}, "
            f"patched=0x{patched_script[idx]:02x}"
        )

    # Patched u32 operands must point into the newly appended tail `[len(orig_script) : len(patched_script)]`
    for op_pos in patched_operand_positions:
        (new_rel,) = struct.unpack_from("<I", patched_script, op_pos)
        new_abs = code_start + new_rel
        assert len(orig_script) <= new_abs < len(patched_script), (
            f"Patched operand at 0x{op_pos:x} points outside tail (abs=0x{new_abs:x}, orig_len=0x{len(orig_script):x})"
        )

    # Unpatched operands must still hold their exact original u32 relative offsets
    for op_pos in all_push_operands:
        if op_pos not in patched_operand_positions:
            assert patched_script[op_pos : op_pos + 4] == orig_script[op_pos : op_pos + 4], (
                f"Untouched operand at 0x{op_pos:x} changed"
            )


def run_bgi_version_roundtrip(tmp_root: Path, *, version: int) -> None:
    tag = f"v{version}"
    game_dir = tmp_root / f"bgi_{tag}_game"
    script_bytes, code_start, code_end, push_operands = build_synthetic_bgi_script()
    dummy_png = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\x0dIHDR" + b"\xAB" * 256

    arc_path = game_dir / "data01000.arc"
    write_bgi_arc(
        arc_path,
        [
            ("bg01.png", dummy_png),
            ("01_prologue", script_bytes),
        ],
        version=version,
    )

    # Verify archive reader version detection directly
    arc = BgiArcArchive(arc_path)
    assert arc.version == version, f"Expected BGI arc version {version}, got {arc.version}"
    assert [e.name for e in arc.entries] == ["bg01.png", "01_prologue"]

    # 1) Extract in source mode (CP932)
    corpus_path = tmp_root / f"bgi_{tag}_corpus.jsonl"
    with _with_env({
        "PAPERCUP_EXTRACT_MODE": "source",
        "PAPERCUP_CHAR_REMAP_PATH": None,
        "PAPERCUP_VERIFY_PATCHED_FILES": None,
    }):
        stats = extract_game_to_jsonl(game_dir, corpus_path)

    assert stats["archives"] == 1 and stats["scripts"] == 1, f"Unexpected extract stats ({tag}): {stats}"
    rows = _read_jsonl(corpus_path)
    sources = [str(r["source"]) for r in rows]

    # Verify bg01.png and OP_LINE_DEBUG filename were NOT extracted
    assert not any("bg01" in s or "prologue_debug" in s for s in sources), (
        f"Media or debug filename leaked ({tag}): {sources}"
    )

    # Verify speaker deduplication (アリス appears twice in bytecode -> 1 name row)
    name_rows = [r for r in rows if r["kind"] == "name"]
    assert [r["source"] for r in name_rows] == ["アリス"], f"Expected deduplicated speaker アリス ({tag}): {name_rows}"

    say_rows = [r for r in rows if r["kind"] == "say"]
    assert [r["source"] for r in say_rows] == [
        "おはようございます、先輩。",
        "午後の図書室で待っています。",
    ], f"Unexpected say rows ({tag}): {say_rows}"
    assert all(r["speaker"] == "アリス" for r in say_rows), f"Missing speaker attribution ({tag}): {say_rows}"

    choice_rows = [r for r in rows if r["kind"] == "choice"]
    assert [r["source"] for r in choice_rows] == ["中庭へ行く", "教室に残る"], (
        f"Unexpected choice rows ({tag}): {choice_rows}"
    )

    # Prepare translations with LONGER variable-length Chinese strings (leaving dialogue 2 & choice 2 untouched!)
    translated_rows: List[Dict[str, object]] = []
    for r in rows:
        item = dict(r)
        if r["kind"] == "name" and r["source"] == "アリス":
            item["target"] = "爱丽丝"
        elif r["kind"] == "say" and "おはよう" in str(r["source"]):
            item["target"] = "早上好呀前辈，今天这间教室里的阳光真是格外温暖明亮呢！"
        elif r["kind"] == "choice" and r["source"] == "中庭へ行く":
            item["target"] = "立刻动身前往开满鲜花的中庭散步"
        translated_rows.append(item)

    tr_path = tmp_root / f"bgi_{tag}_translated.jsonl"
    _write_jsonl(tr_path, translated_rows)

    # Identify expected patched operand positions:
    # push_operands = [dlg1, spk1, dlg2(untouched), spk2(fan-out!), choice1, choice2(untouched)]
    expected_patched_ops = {push_operands[0], push_operands[1], push_operands[3], push_operands[4]}

    # 2) Path A: GBK + Win32 proxy hook (codepage=936, charset=134)
    patch_a_dir = tmp_root / f"bgi_{tag}_patch_a"
    with _with_env({
        "PAPERCUP_CHAR_REMAP_PATH": None,
        "PAPERCUP_TARGET_ENCODING": "gbk",
        "PAPERCUP_FONT_FAMILY": "SimHei",
    }):
        manifest_a = build_bgi_patch(game_dir, tr_path, patch_a_dir)

    hook_a = manifest_a.get("hook")
    assert isinstance(hook_a, dict), f"Expected hook dict in Path A ({tag}): {manifest_a}"
    assert hook_a.get("needed") is True, hook_a
    assert hook_a.get("codepage") == 936, hook_a
    assert hook_a.get("charset") == 134, hook_a
    assert manifest_a["encoding"]["target"] == "gbk", manifest_a

    arts_a = manifest_a["artifacts"]
    assert isinstance(arts_a, list) and len(arts_a) == 1, arts_a
    art_a = arts_a[0]
    assert art_a["install_rel"] == "01_prologue" and art_a["action"] == "add", art_a
    patched_a_bytes = (patch_a_dir / Path(*str(art_a["patch_rel"]).split("/"))).read_bytes()

    _assert_tail_append_integrity(
        script_bytes,
        patched_a_bytes,
        code_start,
        code_end,
        push_operands,
        expected_patched_ops,
    )

    # Overlay Path A loose script onto clean sandbox copy and run verify_readback
    sandbox_a = tmp_root / f"bgi_{tag}_sandbox_a"
    shutil.copytree(game_dir, sandbox_a)
    shutil.copy2(patch_a_dir / Path(*str(art_a["patch_rel"]).split("/")), sandbox_a / art_a["install_rel"])

    verify_a_path = tmp_root / f"bgi_{tag}_verify_a.jsonl"
    with _with_env({
        "PAPERCUP_EXTRACT_MODE": "verify_readback",
        "PAPERCUP_TARGET_ENCODING": "gbk",
        "PAPERCUP_CHAR_REMAP_PATH": None,
        "PAPERCUP_VERIFY_PATCHED_FILES": json.dumps(["01_prologue"]),
    }):
        extract_game_to_jsonl(sandbox_a, verify_a_path)

    va_rows = {str(r["id"]): r for r in _read_jsonl(verify_a_path)}
    for orig in translated_rows:
        expected = str(orig.get("target") or orig["source"])
        assert str(orig["id"]) in va_rows, (
            f"Path A ({tag}) verify_readback dropped row {orig['id']} (expected={expected!r}); "
            f"got keys={sorted(va_rows.keys())}"
        )
        actual = str(va_rows[str(orig["id"])]["source"])
        assert actual == expected, (
            f"Path A ({tag}) verify_readback mismatch for {orig['id']}: expected={expected!r}, actual={actual!r}"
        )
    # Verify untouched 2nd dialogue row also shows updated speaker "爱丽丝"
    dlg2_a = next(r for r in va_rows.values() if r["kind"] == "say" and r["source"] == "午後の図書室で待っています。")
    assert dlg2_a["speaker"] == "爱丽丝", f"Speaker fan-out not reflected in Path A ({tag}): {dlg2_a}"

    # 3) Path B: PAPERCUP_CHAR_REMAP_PATH (CP932 byte shell, hook omitted)
    all_used_chars = set("".join(sources + [str(r.get("target") or "") for r in translated_rows]))
    zh_targets = [str(r["target"]) for r in translated_rows if r.get("target")]
    char_map = _build_cp932_char_map(zh_targets, all_used_chars)
    assert len(char_map) > 0, "Expected non-empty CP932 char_map for simplified Chinese targets"

    remap_file = tmp_root / f"bgi_{tag}_char_remap.json"
    remap_file.write_text(json.dumps({"schema": 1, "char_map": char_map}, ensure_ascii=False), encoding="utf-8")

    patch_b_dir = tmp_root / f"bgi_{tag}_patch_b"
    with _with_env({
        "PAPERCUP_CHAR_REMAP_PATH": str(remap_file),
        "PAPERCUP_TARGET_ENCODING": None,
    }):
        manifest_b = build_bgi_patch(game_dir, tr_path, patch_b_dir)

    assert "hook" not in manifest_b, f"Path B ({tag}) must omit hook, got {manifest_b.get('hook')}"
    assert manifest_b["encoding"]["target"] == "cp932", manifest_b
    assert manifest_b["encoding"]["override"] is True, manifest_b

    art_b = manifest_b["artifacts"][0]
    patched_b_bytes = (patch_b_dir / Path(*str(art_b["patch_rel"]).split("/"))).read_bytes()
    _assert_tail_append_integrity(
        script_bytes,
        patched_b_bytes,
        code_start,
        code_end,
        push_operands,
        expected_patched_ops,
    )

    # Overlay Path B loose script onto clean sandbox copy and run verify_readback
    sandbox_b = tmp_root / f"bgi_{tag}_sandbox_b"
    shutil.copytree(game_dir, sandbox_b)
    shutil.copy2(patch_b_dir / Path(*str(art_b["patch_rel"]).split("/")), sandbox_b / art_b["install_rel"])

    verify_b_path = tmp_root / f"bgi_{tag}_verify_b.jsonl"
    with _with_env({
        "PAPERCUP_EXTRACT_MODE": "verify_readback",
        "PAPERCUP_CHAR_REMAP_PATH": str(remap_file),
        "PAPERCUP_VERIFY_PATCHED_FILES": json.dumps(["01_prologue"]),
    }):
        extract_game_to_jsonl(sandbox_b, verify_b_path)

    vb_rows = {str(r["id"]): r for r in _read_jsonl(verify_b_path)}
    for orig in translated_rows:
        expected = str(orig.get("target") or orig["source"])
        assert str(orig["id"]) in vb_rows, f"Path B ({tag}) verify_readback dropped row {orig['id']}"
        actual = str(vb_rows[str(orig["id"])]["source"])
        assert actual == expected, (
            f"Path B ({tag}) verify_readback mismatch for {orig['id']}: expected={expected!r}, actual={actual!r}"
        )


def main() -> int:
    tmp_root = Path(tempfile.mkdtemp(prefix="papercup-bgi-fixture-"))
    try:
        run_bgi_version_roundtrip(tmp_root, version=1)
        run_bgi_version_roundtrip(tmp_root, version=2)
        print("[bgi-arc] synthetic PackFile v1 + BURIKO ARC20 v2 Path A & Path B roundtrip PASSED")
        return 0
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())

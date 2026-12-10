"""Pure-stdlib BGI (`BurikoCompiledScriptVer1.00`) bytecode string parser and Dir-A tail-append writer.

Bytecode structure verified against `BGIKit`, `EthornellTools`, and `Bgi_script_tools`:
  - Header:
      [0x00..0x1C] b"BurikoCompiledScriptVer1.00\\x00" (28 bytes)
      [0x1C..0x20] extra_hdr_size (uint32 LE)
      code_start = 0x1C + extra_hdr_size
  - Bytecode section `[code_start .. code_end)`:
      32-bit aligned VM instructions:
        * `0x00000003` (`STR_TYPE` / PUSH_STRING): followed by `u32 rel_offset` pointing to
          a null-terminated string at `code_start + rel_offset` inside the trailing string pool.
        * `0x0000007F` (`FILE_TYPE` / LINE_DEBUG): followed by `u32 rel_offset` (source filename)
          and `u32 line_no` — strictly excluded from localization.
        * `0x00000140` (`TEXT_FCN`): dialogue display call consuming previously pushed string(s)
          (speaker name + dialogue body).
        * `0x00000141`..`0x00000143`: choice / ruby / text-aux calls.
  - Dir-A Method #2 Lossless Tail-Append Writeback:
      Preserves the entire instruction stream and original string pool untouched (zero jump-offset
      corruption), appends newly encoded null-terminated strings to the tail of the binary, and
      updates ONLY the 4-byte relative offsets after modified `0x00000003` opcodes.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re
import struct
from typing import Dict, List, Optional, Set, Tuple

BGI_SCRIPT_MAGIC = b"BurikoCompiledScriptVer1.00\x00"
OP_PUSH_INT = 0x00000001
OP_PUSH_STR = 0x00000003
OP_LINE_DEBUG = 0x0000007F
OP_TEXT_FCN = 0x00000140
OP_SELECT_FCNS = frozenset({0x00000141, 0x00000142, 0x00000143})

TECHNICAL_EXT_RE = re.compile(
    r"\.(?:ogg|wav|mp3|png|bmp|jpg|tga|mpg|wmv|mp4|arc|bss|txt|ini|cfg|ttf|otf|dll|exe|sys|gdb|bgi|_bp)$",
    re.IGNORECASE,
)
IDENT_ONLY_RE = re.compile(r"^[A-Za-z0-9_./:@#$-]+$")
HAS_NON_ASCII_RE = re.compile(r"[^\x00-\x7F]")


@dataclass(frozen=True)
class BgiStringSlot:
    slot_id: str
    file_rel: str
    line: int
    scene: str
    speaker: str
    kind: str  # "say" | "name" | "choice"
    track: str  # "scenario" | "ui"
    source: str
    operand_pos: int  # absolute file offset of the u32 rel_offset operand after OP_PUSH_STR
    str_abs_pos: int  # absolute file offset of the original null-terminated string


def _compute_code_start(data: bytes) -> int:
    if len(data) < 0x20 or not data.startswith(BGI_SCRIPT_MAGIC):
        raise ValueError("Not a BurikoCompiledScriptVer1.00 binary")
    (extra_hdr_size,) = struct.unpack_from("<I", data, 0x1C)
    code_start = 0x1C + extra_hdr_size
    if code_start < 0x20 or code_start >= len(data):
        raise ValueError(f"Invalid BGI extra_hdr_size={extra_hdr_size} (file_size={len(data)})")
    return code_start


def _read_cstr_bytes(data: bytes, abs_offset: int) -> Optional[bytes]:
    if abs_offset < 0 or abs_offset >= len(data):
        return None
    end = data.find(b"\x00", abs_offset)
    if end < 0:
        return None
    return data[abs_offset:end]


def _is_player_facing_text(text: str, *, from_text_fcn: bool) -> bool:
    s = text.strip()
    if not s:
        return False
    if TECHNICAL_EXT_RE.search(s):
        return False
    if s.startswith("_") and IDENT_ONLY_RE.match(s):
        return False
    if from_text_fcn:
        # Strings passed directly to TEXT_FCN (0x140) are genuine dialogue/speaker strings unless technical tokens
        if len(s) == 1 and ord(s) < 0x80:
            return False
        return True
    # Outside explicit 0x140 context, require non-ASCII CJK/kana text to avoid leaking engine symbol names
    if not HAS_NON_ASCII_RE.search(s):
        return False
    if IDENT_ONLY_RE.match(s):
        return False
    return True


def _decode_bgi_str(raw: bytes, encoding: str, reverse_char_map: Optional[Dict[str, str]] = None) -> Optional[str]:
    try:
        text = raw.decode(encoding)
    except UnicodeDecodeError:
        return None
    if reverse_char_map:
        text = "".join(reverse_char_map.get(ch, ch) for ch in text)
    # Normalize real CRLF/LF inside script strings to escaped `\n` for single-line JSONL rows
    return text.replace("\r\n", "\\n").replace("\n", "\\n").replace("\r", "\\n")


def _encode_bgi_str(text: str, encoding: str, char_map: Optional[Dict[str, str]] = None) -> bytes:
    restored = text.replace("\\n", "\n")
    if char_map:
        restored = "".join(char_map.get(ch, ch) for ch in restored)
    return restored.encode(encoding)


def extract_bgi_slots(
    rel_path: str,
    data: bytes,
    *,
    encoding: str = "cp932",
    reverse_char_map: Optional[Dict[str, str]] = None,
    tail_encoding: Optional[str] = None,
    tail_start_offset: Optional[int] = None,
) -> List[BgiStringSlot]:
    code_start = _compute_code_start(data)
    file_len = len(data)
    scene = Path(rel_path).stem

    def _decode_at(raw_bytes: bytes, str_abs_pos: int) -> Optional[str]:
        if tail_start_offset is not None and tail_encoding is not None and str_abs_pos >= tail_start_offset:
            return _decode_bgi_str(raw_bytes, tail_encoding, reverse_char_map=reverse_char_map)
        use_rev = reverse_char_map if tail_start_offset is None else None
        return _decode_bgi_str(raw_bytes, encoding, reverse_char_map=use_rev)

    # Pass 1: locate earliest referenced string pool offset to bound the bytecode region accurately
    code_end = file_len
    pos = code_start
    while pos + 8 <= code_end:
        (op,) = struct.unpack_from("<I", data, pos)
        if op == OP_PUSH_STR:
            (rel_off,) = struct.unpack_from("<I", data, pos + 4)
            abs_off = code_start + rel_off
            if pos + 8 <= abs_off < file_len:
                raw = _read_cstr_bytes(data, abs_off)
                if raw is not None and abs_off < code_end:
                    code_end = abs_off
            pos += 8
            continue
        if op == OP_LINE_DEBUG and pos + 12 <= code_end:
            (rel_off,) = struct.unpack_from("<I", data, pos + 4)
            abs_off = code_start + rel_off
            if pos + 12 <= abs_off < file_len:
                raw = _read_cstr_bytes(data, abs_off)
                if raw is not None and abs_off < code_end:
                    code_end = abs_off
            pos += 12
            continue
        pos += 4

    # Pass 2: walk bytecode in `[code_start, code_end)` and associate OP_PUSH_STR with TEXT_FCN / SELECT calls
    slots: List[BgiStringSlot] = []
    pending_pushes: List[Tuple[int, int, bytes]] = []  # (operand_pos, str_abs_pos, raw_bytes)
    emitted_operands: Set[int] = set()
    seq_line = 0

    def emit_push(operand_pos: int, str_abs_pos: int, raw: bytes, kind: str, speaker: str, from_text_fcn: bool) -> Optional[str]:
        nonlocal seq_line
        if operand_pos in emitted_operands:
            return None
        decoded = _decode_at(raw, str_abs_pos)
        if decoded is None or not _is_player_facing_text(decoded, from_text_fcn=from_text_fcn):
            return None
        seq_line += 1
        emitted_operands.add(operand_pos)
        track = "ui" if kind == "name" else "scenario"
        slots.append(
            BgiStringSlot(
                slot_id=f"{rel_path}:0x{operand_pos:x}:{kind}",
                file_rel=rel_path,
                line=seq_line,
                scene=scene,
                speaker=speaker if kind == "say" else "",
                kind=kind,
                track=track,
                source=decoded,
                operand_pos=operand_pos,
                str_abs_pos=str_abs_pos,
            )
        )
        return decoded

    pos = code_start
    while pos + 4 <= code_end:
        (op,) = struct.unpack_from("<I", data, pos)
        if op == OP_LINE_DEBUG and pos + 12 <= code_end:
            # Skip debug filename string + line number
            pending_pushes.clear()
            pos += 12
            continue
        if op == OP_PUSH_STR and pos + 8 <= code_end:
            (rel_off,) = struct.unpack_from("<I", data, pos + 4)
            abs_off = code_start + rel_off
            if code_end <= abs_off < file_len:
                raw = _read_cstr_bytes(data, abs_off)
                if raw is not None:
                    pending_pushes.append((pos + 4, abs_off, raw))
            pos += 8
            continue
        if op == OP_PUSH_INT and pos + 8 <= code_end:
            pos += 8
            continue
        if op == OP_TEXT_FCN:
            if len(pending_pushes) >= 2:
                # Convention in BGI 0x140: last two strings are either (dialogue, speaker) or (speaker, dialogue);
                # detect speaker as shorter non-punctuated name when both are non-empty.
                first_op, first_abs, first_raw = pending_pushes[-2]
                second_op, second_abs, second_raw = pending_pushes[-1]
                first_dec = _decode_at(first_raw, first_abs) or ""
                second_dec = _decode_at(second_raw, second_abs) or ""
                # Standard BGI 0x140 stack order pushes text first, then speaker (or speaker when <= 24 chars & no dialogue quotes)
                if (
                    second_dec
                    and len(second_dec) <= 24
                    and not any(ch in second_dec for ch in ("。", "！", "？", "「", "」", "\\n"))
                    and first_dec
                ):
                    spk = emit_push(second_op, second_abs, second_raw, "name", "", True) or second_dec
                    emit_push(first_op, first_abs, first_raw, "say", spk, True)
                elif (
                    first_dec
                    and len(first_dec) <= 24
                    and not any(ch in first_dec for ch in ("。", "！", "？", "「", "」", "\\n"))
                    and second_dec
                ):
                    spk = emit_push(first_op, first_abs, first_raw, "name", "", True) or first_dec
                    emit_push(second_op, second_abs, second_raw, "say", spk, True)
                else:
                    for op_pos, s_abs, s_raw in pending_pushes:
                        emit_push(op_pos, s_abs, s_raw, "say", "", True)
            elif len(pending_pushes) == 1:
                op_pos, s_abs, s_raw = pending_pushes[0]
                emit_push(op_pos, s_abs, s_raw, "say", "", True)
            pending_pushes.clear()
            pos += 4
            continue
        if op in OP_SELECT_FCNS:
            for op_pos, s_abs, s_raw in pending_pushes:
                emit_push(op_pos, s_abs, s_raw, "choice", "", True)
            pending_pushes.clear()
            pos += 4
            continue
        # Other opcodes: flush any remaining genuine CJK strings if pushed standalone
        if pending_pushes and op > 0x00000100:
            for op_pos, s_abs, s_raw in pending_pushes:
                emit_push(op_pos, s_abs, s_raw, "say", "", False)
            pending_pushes.clear()
        pos += 4

    for op_pos, s_abs, s_raw in pending_pushes:
        emit_push(op_pos, s_abs, s_raw, "say", "", False)

    return slots


def patch_bgi_script(
    rel_path: str,
    data: bytes,
    translations_by_id: Dict[str, str],
    *,
    name_map: Optional[Dict[str, str]] = None,
    source_encoding: str = "cp932",
    target_encoding: str = "gbk",
    char_map: Optional[Dict[str, str]] = None,
) -> Tuple[bytes, int]:
    """Apply lossless Dir-A tail-append string writeback to a BGI compiled script."""
    code_start = _compute_code_start(data)
    slots = extract_bgi_slots(rel_path, data, encoding=source_encoding)
    if not slots:
        return data, 0

    out = bytearray(data)
    appended_offsets: Dict[bytes, int] = {}
    changed = 0

    for slot in slots:
        target: Optional[str] = None
        if slot.slot_id in translations_by_id:
            target = translations_by_id[slot.slot_id]
        elif slot.kind == "name" and name_map and slot.source in name_map:
            target = name_map[slot.source]
        if target is None or target == slot.source:
            continue

        encoded = _encode_bgi_str(target, target_encoding, char_map=char_map) + b"\x00"
        new_abs = appended_offsets.get(encoded)
        if new_abs is None:
            new_abs = len(out)
            out.extend(encoded)
            appended_offsets[encoded] = new_abs
        new_rel = new_abs - code_start
        struct.pack_into("<I", out, slot.operand_pos, new_rel)
        changed += 1

    return bytes(out), changed

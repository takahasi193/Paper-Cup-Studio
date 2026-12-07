#!/usr/bin/env python3
"""Pure-Python CatSystem2 CatScene (.cst) script parser and lossless variable-length patcher.

Binary layout (verified against VNTranslationTools CatSystemScript.cs):
  Compressed envelope:
    [0..8)   b"CatScene"
    [8..12)  u32 compressed_length (0 => uncompressed raw payload)
    [12..16) u32 uncompressed_length
    [16..)   zlib stream (or raw bytes when compressed_length == 0)

  Uncompressed script payload:
    [0..4)   u32 data_length  (== len(payload) - 0x10)
    [4..8)   u32 clear_screen_count
    [8..12)  u32 string_addresses_rel (string_addresses_offset = 0x10 + rel)
    [12..16) u32 strings_rel          (strings_offset = 0x10 + rel)
    [0x10..string_addresses_offset)   screen table / metadata
    [string_addresses_offset..strings_offset)  u32[] offsets relative to strings_offset
    [strings_offset..)                sequence of entries: 0x01 + u8 type + null-terminated text

  String types:
    0x02 EmptyLine   0x03 Paragraph   0x20 Message   0x21 Character
    0x30 Command     0xF0 FileName    0xF1 LineNumber
"""

from __future__ import annotations

import re
import struct
import zlib
from typing import Dict, List, Optional, Tuple

CST_MAGIC = b"CatScene"

TYPE_EMPTY_LINE = 0x02
TYPE_PARAGRAPH = 0x03
TYPE_MESSAGE = 0x20
TYPE_CHARACTER = 0x21
TYPE_COMMAND = 0x30
TYPE_FILENAME = 0xF0
TYPE_LINENUMBER = 0xF1

KNOWN_CST_TYPES = {
    TYPE_EMPTY_LINE,
    TYPE_PARAGRAPH,
    TYPE_MESSAGE,
    TYPE_CHARACTER,
    TYPE_COMMAND,
    TYPE_FILENAME,
    TYPE_LINENUMBER,
}

# Choice command pattern: "<num> <label_or_script> <display_text>" (e.g. "1 next_scene 選択肢テキスト")
_CHOICE_CMD_RE = re.compile(r"^(\d+\s+[A-Za-z0-9_@.-]+\s+)(.+)$")
_HAS_NON_ASCII_RE = re.compile(r"[^\x00-\x7F]")
# CatSystem2 inline control escapes (\n, \r, \p, \pc, \@, \wf, \fn, \f...;, \w...;, \$...;, \[...])
_CST_CONTROL_TOKEN_RE = re.compile(
    r"(?:\\(?:pc|n|r|p|@|wf|f(?:n|l+|c|r|s|[0-9]+;)|w[0-9]+;|\$[0-9]+;)|\\\[[^\]]*\])"
)
# CatSystem2 runtime string/macro variable tokens (e.g. $str20, $str10, $name)
_CST_VAR_TOKEN_RE = re.compile(r"\$[A-Za-z_][A-Za-z0-9_]*")


def decompress_cst(raw: bytes) -> bytes:
    if len(raw) < 16 or raw[:8] != CST_MAGIC:
        raise ValueError("Invalid CatScene (.cst) magic")
    comp_len, uncomp_len = struct.unpack_from("<II", raw, 8)
    body = raw[16:]
    if comp_len == 0:
        if len(body) != uncomp_len:
            raise ValueError(f"Invalid uncompressed .cst size: expected {uncomp_len}, got {len(body)}")
        return body
    if comp_len != len(body):
        # Allow trailing padding if any, slice to comp_len
        if len(body) < comp_len:
            raise ValueError(f"Truncated .cst compressed body: expected {comp_len}, got {len(body)}")
        body = body[:comp_len]
    out = zlib.decompress(body)
    if len(out) != uncomp_len:
        raise ValueError(f"Decompressed .cst length mismatch: expected {uncomp_len}, got {len(out)}")
    return out


def compress_cst(script_bytes: bytes) -> bytes:
    comp = zlib.compress(script_bytes, level=6)
    return CST_MAGIC + struct.pack("<II", len(comp), len(script_bytes)) + comp


def _is_empty_message(text: str) -> bool:
    return text == "" or text == "\\n" or text == "\\p"


def _is_non_translatable_macro_or_control(text: str) -> bool:
    """Return True when `text` contains only CatSystem2 control escapes, `$var` macros, and whitespace.

    Examples returning True: "$str20", "$str10$str20", pure newline/wait escapes.
    Examples returning False: "$str20＆ちとせ", "「俺は$str10$str20だ」", "アリス", "START".
    """
    stripped = _CST_CONTROL_TOKEN_RE.sub("", text)
    stripped = _CST_VAR_TOKEN_RE.sub("", stripped)
    stripped = stripped.replace("\u3000", "").strip()
    return stripped == ""


def decode_bytes_strict(raw: bytes, encoding: str, char_remap_inv: Optional[Dict[str, str]] = None) -> str:
    text = raw.decode(encoding, errors="replace")
    if char_remap_inv:
        text = "".join(char_remap_inv.get(ch, ch) for ch in text)
    return text


def encode_cst_text(text: str, encoding: str, char_remap: Optional[Dict[str, str]] = None) -> bytes:
    if char_remap:
        text = "".join(char_remap.get(ch, ch) for ch in text)
    try:
        return text.encode(encoding, errors="strict")
    except UnicodeEncodeError:
        # Fallback per-character: escape unencodable chars via CatSystem2 \$<codepoint>; syntax
        # or safe fullwidth equivalents for common punctuation if strictly CP932
        buf = bytearray()
        for ch in text:
            try:
                buf.extend(ch.encode(encoding, errors="strict"))
            except UnicodeEncodeError:
                buf.extend(f"\\${ord(ch)};".encode("ascii"))
        return bytes(buf)


def parse_cst_entries(script: bytes) -> Tuple[int, int, List[Tuple[int, int, bytes]]]:
    """Return (string_addresses_offset, strings_offset, [(addr_rel, stype, raw_text_bytes), ...])."""
    if len(script) < 16:
        raise ValueError("CatScene payload too short")
    data_len, _clear_cnt, addr_rel_off, str_rel_off = struct.unpack_from("<IIII", script, 0)
    if 0x10 + data_len != len(script):
        raise ValueError(f"Invalid CatScene data_length: header={data_len} actual={len(script) - 0x10}")
    addr_off = 0x10 + addr_rel_off
    strings_off = 0x10 + str_rel_off
    if addr_off > strings_off or strings_off > len(script):
        raise ValueError("Invalid CatScene string table offsets")
    num_strings = (strings_off - addr_off) // 4

    entries: List[Tuple[int, int, bytes]] = []
    for i in range(num_strings):
        rel_addr = struct.unpack_from("<I", script, addr_off + i * 4)[0]
        pos = strings_off + rel_addr
        if pos + 2 > len(script):
            raise ValueError(f"CatScene entry #{i} out of bounds")
        marker = script[pos]
        stype = script[pos + 1]
        if marker != 0x01:
            raise ValueError(f"Unexpected CatScene marker 0x{marker:02X} at entry #{i}")
        nul = script.find(b"\x00", pos + 2)
        if nul < 0:
            raise ValueError(f"Unterminated CatScene string at entry #{i}")
        entries.append((rel_addr, stype, script[pos + 2 : nul]))
    return addr_off, strings_off, entries


def _split_voice_alias(raw_name: str) -> Tuple[str, str]:
    """Split CatSystem2 speaker `Display＠VoiceKey` into (display_name, suffix_with_sep)."""
    for sep in ("＠", "@"):
        if sep in raw_name:
            disp, alias = raw_name.split(sep, 1)
            return disp, f"{sep}{alias}"
    return raw_name, ""


def extract_cst_rows(
    file_rel: str,
    raw_cst: bytes,
    *,
    encoding: str = "cp932",
    char_remap_inv: Optional[Dict[str, str]] = None,
    seen_speakers: Optional[Dict[str, str]] = None,
) -> List[Dict[str, object]]:
    """Extract normalized Paper Cup corpus rows from a single .cst file.

    Speaker names (`0x21`) are deduplicated across the corpus via `seen_speakers`
    so each unique speaker emits one `kind="name"` UI row (anchored at its first occurrence)
    while dialogue rows carry `speaker` for context and build_patch fans translations out
    to every occurrence.
    """
    script = decompress_cst(raw_cst)
    _addr_off, _strings_off, entries = parse_cst_entries(script)

    rows: List[Dict[str, object]] = []
    cur_speaker = ""
    msg_parts: List[str] = []
    msg_start_idx: Optional[int] = None

    def flush_message() -> None:
        nonlocal msg_parts, msg_start_idx
        if not msg_parts or msg_start_idx is None:
            msg_parts = []
            msg_start_idx = None
            return
        combined = "".join(msg_parts)
        if not _is_non_translatable_macro_or_control(combined):
            rows.append(
                {
                    "id": f"{file_rel}:{msg_start_idx}",
                    "file": file_rel,
                    "scene": file_rel,
                    "line": msg_start_idx + 1,
                    "kind": "say",
                    "speaker": cur_speaker,
                    "source": combined,
                    "track": "scenario",
                }
            )
        msg_parts = []
        msg_start_idx = None

    for idx, (_rel_addr, stype, raw_bytes) in enumerate(entries):
        text = decode_bytes_strict(raw_bytes, encoding, char_remap_inv)
        if stype == TYPE_MESSAGE and not _is_empty_message(text):
            if msg_start_idx is None:
                msg_start_idx = idx
            msg_parts.append(text)
            continue

        flush_message()

        if stype == TYPE_CHARACTER:
            display_name, _voice_suffix = _split_voice_alias(text)
            cur_speaker = display_name
            if display_name.strip() and not _is_non_translatable_macro_or_control(display_name):
                if seen_speakers is None or display_name not in seen_speakers:
                    row_id = f"{file_rel}:{idx}"
                    if seen_speakers is not None:
                        seen_speakers[display_name] = row_id
                    rows.append(
                        {
                            "id": row_id,
                            "file": file_rel,
                            "scene": file_rel,
                            "line": idx + 1,
                            "kind": "name",
                            "speaker": "",
                            "source": display_name,
                            "track": "ui",
                        }
                    )
        elif stype == TYPE_COMMAND:
            m = _CHOICE_CMD_RE.match(text)
            if m and _HAS_NON_ASCII_RE.search(m.group(2)) and not _is_non_translatable_macro_or_control(m.group(2)):
                choice_text = m.group(2)
                rows.append(
                    {
                        "id": f"{file_rel}:{idx}",
                        "file": file_rel,
                        "scene": file_rel,
                        "line": idx + 1,
                        "kind": "choice",
                        "speaker": "",
                        "source": choice_text,
                        "track": "scenario",
                    }
                )
        elif stype in (TYPE_EMPTY_LINE, TYPE_PARAGRAPH):
            cur_speaker = ""

    flush_message()
    return rows


def _preserve_voice_alias_suffix(orig_name: str, new_name: str) -> str:
    """Preserve CatSystem2 speaker voice-alias suffix (`Display＠VoiceKey`) if translator dropped it."""
    for sep in ("＠", "@"):
        if sep in orig_name:
            _orig_disp, orig_alias = orig_name.split(sep, 1)
            if sep not in new_name:
                return f"{new_name}{sep}{orig_alias}"
            break
    return new_name


def patch_cst_bytes(
    file_rel: str,
    raw_cst: bytes,
    translations_by_id: Dict[str, str],
    name_map: Dict[str, str],
    *,
    source_encoding: str = "cp932",
    target_encoding: str = "gb18030",
    char_remap: Optional[Dict[str, str]] = None,
    reencode_untouched: bool = False,
) -> Tuple[bytes, int]:
    """Patch a .cst file losslessly with variable-length string support.

    Returns (new_compressed_cst_bytes, changed_slot_count).
    When `reencode_untouched=True` and `target_encoding != source_encoding` (e.g. Path A GB18030),
    untouched Japanese text entries are also transcoded from `source_encoding` to `target_encoding`
    so the entire patched archive decodes uniformly under `target_encoding` without mojibake.
    """
    script = decompress_cst(raw_cst)
    addr_off, strings_off, entries = parse_cst_entries(script)

    replacements: Dict[int, bytes] = {}
    changed_count = 0
    need_transcode = reencode_untouched and (target_encoding.lower() != source_encoding.lower())

    in_msg_continuation = False
    msg_active_replaced = False

    for idx, (_rel_addr, stype, raw_bytes) in enumerate(entries):
        orig_text = raw_bytes.decode(source_encoding, errors="replace")

        if stype == TYPE_MESSAGE and not _is_empty_message(orig_text):
            if not in_msg_continuation:
                row_id = f"{file_rel}:{idx}"
                if row_id in translations_by_id:
                    new_text = translations_by_id[row_id]
                    new_text = new_text.replace("\r\n", "\\n").replace("\r", "\\n").replace("\n", "\\n")
                    if orig_text.endswith("\\@") and not new_text.endswith("\\@"):
                        new_text += "\\@"
                    if new_text != orig_text:
                        replacements[idx] = encode_cst_text(new_text, target_encoding, char_remap)
                        changed_count += 1
                        msg_active_replaced = True
                    else:
                        msg_active_replaced = False
                        if need_transcode and raw_bytes:
                            replacements[idx] = encode_cst_text(orig_text, target_encoding, None)
                else:
                    msg_active_replaced = False
                    if need_transcode and raw_bytes:
                        replacements[idx] = encode_cst_text(orig_text, target_encoding, None)
                in_msg_continuation = True
            else:
                if msg_active_replaced:
                    replacements[idx] = b""
                elif need_transcode and raw_bytes:
                    replacements[idx] = encode_cst_text(orig_text, target_encoding, None)
            continue

        in_msg_continuation = False
        msg_active_replaced = False

        if stype == TYPE_CHARACTER:
            row_id = f"{file_rel}:{idx}"
            orig_disp, _orig_suffix = _split_voice_alias(orig_text)
            if _is_non_translatable_macro_or_control(orig_disp):
                if need_transcode and raw_bytes:
                    replacements[idx] = encode_cst_text(orig_text, target_encoding, None)
                continue
            new_name = translations_by_id.get(row_id)
            if new_name is None:
                new_name = name_map.get(orig_disp)
            if new_name is None:
                new_name = name_map.get(orig_text)
            if new_name is not None:
                new_name = _preserve_voice_alias_suffix(orig_text, new_name)
                if new_name != orig_text:
                    replacements[idx] = encode_cst_text(new_name, target_encoding, char_remap)
                    changed_count += 1
                elif need_transcode and raw_bytes:
                    replacements[idx] = encode_cst_text(orig_text, target_encoding, None)
            elif need_transcode and raw_bytes:
                replacements[idx] = encode_cst_text(orig_text, target_encoding, None)
        elif stype == TYPE_COMMAND:
            m = _CHOICE_CMD_RE.match(orig_text)
            if m and _HAS_NON_ASCII_RE.search(m.group(2)) and not _is_non_translatable_macro_or_control(m.group(2)):
                row_id = f"{file_rel}:{idx}"
                if row_id in translations_by_id:
                    new_choice = translations_by_id[row_id].replace(" ", "　")
                    if new_choice != m.group(2):
                        full_cmd = m.group(1) + new_choice
                        replacements[idx] = encode_cst_text(full_cmd, target_encoding, char_remap)
                        changed_count += 1
                    elif need_transcode and raw_bytes:
                        replacements[idx] = encode_cst_text(orig_text, target_encoding, None)
                elif need_transcode and raw_bytes:
                    replacements[idx] = encode_cst_text(orig_text, target_encoding, None)
            elif need_transcode and raw_bytes and _HAS_NON_ASCII_RE.search(orig_text):
                replacements[idx] = encode_cst_text(orig_text, target_encoding, None)

    if changed_count == 0 and not replacements:
        return raw_cst, 0

    # Rebuild string section and patch every offset in string_addresses
    prefix = bytearray(script[:addr_off])
    new_addrs = bytearray()
    new_strings = bytearray()
    for idx, (_rel_addr, stype, raw_bytes) in enumerate(entries):
        new_addrs.extend(struct.pack("<I", len(new_strings)))
        payload_bytes = replacements.get(idx, raw_bytes)
        new_strings.append(0x01)
        new_strings.append(stype)
        new_strings.extend(payload_bytes)
        new_strings.append(0x00)

    rebuilt = bytearray(prefix) + new_addrs + new_strings
    struct.pack_into("<I", rebuilt, 0, len(rebuilt) - 0x10)
    return compress_cst(bytes(rebuilt)), changed_count

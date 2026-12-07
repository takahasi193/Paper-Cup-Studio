#!/usr/bin/env python3
"""Pure-Python CatSystem2 FES (.fes) UI layout script extractor and patcher.

Binary envelope:
  [0..4)   b"FES\x00"
  [4..8)   u32 compressed_length
  [8..12)  u32 uncompressed_length
  [12..16) u32 reserved (0)
  [16..)   zlib stream of line-oriented script text (UTF-8 or CP932)

Only extracts real user-visible UI strings (e.g. `str[...] str <text>`, `messagebox`,
`input` prompts) and strictly skips `dbgstr`/`dbtstr` debug statements and internal commands.
"""

from __future__ import annotations

import re
import struct
import zlib
from typing import Dict, List, Optional, Tuple

FES_MAGIC = b"FES\x00"

_HAS_CJK_OR_KANA = re.compile(r"[\u3040-\u30FF\u3400-\u9FFF]")
_SKIP_DEBUG_RE = re.compile(r"^\s*(?://|;|#|dbgstr\b|dbtstr\b)", re.IGNORECASE)
# Match visible UI display directives in CatSystem2 FES scripts:
#   str[0] str <text>
#   str_spd str <text>
#   strvar <N> <text>
#   messagebox <title> <body...>
#   mes <text>
_FES_STR_DIRECTIVE_RE = re.compile(
    r"^(\s*(?:[A-Za-z_][A-Za-z0-9_]*(?:\[\d+\])?\s+str|strvar\s+\d+|strset\s+\S+|mes|text|caption)\s+)(.+?)\s*$",
    re.IGNORECASE,
)
_FES_MSGBOX_RE = re.compile(
    r'^(\s*messagebox\s+(?:"[^"]*"|\S+)\s+)(.+?)\s*$',
    re.IGNORECASE,
)


def decompress_fes(raw: bytes) -> Tuple[bytes, str]:
    if len(raw) < 16 or raw[:4] != FES_MAGIC:
        raise ValueError("Invalid FES magic")
    comp_len, uncomp_len = struct.unpack_from("<II", raw, 4)
    body = raw[16 : 16 + comp_len] if comp_len > 0 else raw[16:]
    data = zlib.decompress(body) if comp_len > 0 else body
    if uncomp_len > 0 and len(data) != uncomp_len:
        raise ValueError(f"FES uncompressed size mismatch: expected {uncomp_len}, got {len(data)}")
    # Detect UTF-8 vs CP932 cleanly
    try:
        data.decode("utf-8", errors="strict")
        enc = "utf-8"
    except UnicodeDecodeError:
        enc = "cp932"
    return data, enc


def compress_fes(raw_text_bytes: bytes) -> bytes:
    comp = zlib.compress(raw_text_bytes, level=6)
    return FES_MAGIC + struct.pack("<III", len(comp), len(raw_text_bytes), 0) + comp


def _match_fes_ui_line(line: str) -> Optional[Tuple[str, str, str]]:
    """Return (prefix, inner_text, quote_char) if line contains a visible UI display string."""
    if _SKIP_DEBUG_RE.match(line):
        return None
    for pat in (_FES_STR_DIRECTIVE_RE, _FES_MSGBOX_RE):
        m = pat.match(line)
        if not m:
            continue
        prefix, body = m.group(1), m.group(2)
        quote = ""
        inner = body
        if len(body) >= 2 and body[0] == '"' and body[-1] == '"':
            quote = '"'
            inner = body[1:-1]
        if not _HAS_CJK_OR_KANA.search(inner):
            return None
        return prefix, inner, quote
    return None


def extract_fes_rows(
    file_rel: str,
    raw_fes: bytes,
    *,
    override_encoding: Optional[str] = None,
) -> List[Dict[str, object]]:
    data, detected_enc = decompress_fes(raw_fes)
    enc = "utf-8" if detected_enc == "utf-8" else (override_encoding or detected_enc)
    text = data.decode(enc, errors="replace")
    rows: List[Dict[str, object]] = []
    for line_no, line in enumerate(text.splitlines(), start=1):
        hit = _match_fes_ui_line(line)
        if not hit:
            continue
        _prefix, inner, _quote = hit
        rows.append(
            {
                "id": f"{file_rel}:{line_no}",
                "file": file_rel,
                "scene": file_rel,
                "line": line_no,
                "kind": "system",
                "speaker": "",
                "source": inner,
                "track": "ui",
            }
        )
    return rows


def patch_fes_bytes(
    file_rel: str,
    raw_fes: bytes,
    translations_by_id: Dict[str, str],
    *,
    target_encoding: Optional[str] = None,
) -> Tuple[bytes, int]:
    data, detected_enc = decompress_fes(raw_fes)
    newline = "\r\n" if b"\r\n" in data else "\n"
    trailing_nl = data.endswith(b"\n")
    text = data.decode(detected_enc, errors="replace")
    lines = text.splitlines()
    changed = 0
    out_lines: List[str] = []
    for line_no, line in enumerate(lines, start=1):
        row_id = f"{file_rel}:{line_no}"
        if row_id in translations_by_id:
            hit = _match_fes_ui_line(line)
            if hit:
                prefix, inner, quote = hit
                new_val = translations_by_id[row_id].replace("\r", "").replace("\n", " ")
                if new_val != inner:
                    if quote:
                        new_val = new_val.replace('"', '\\"')
                        out_lines.append(f'{prefix}"{new_val}"')
                    else:
                        out_lines.append(f"{prefix}{new_val}")
                    changed += 1
                    continue
        out_lines.append(line)

    if changed == 0:
        return raw_fes, 0

    out_text = newline.join(out_lines) + (newline if trailing_nl else "")
    enc = "utf-8" if detected_enc == "utf-8" else (target_encoding or detected_enc)
    return compress_fes(out_text.encode(enc, errors="strict")), changed

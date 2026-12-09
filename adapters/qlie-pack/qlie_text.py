"""Shared QLIE / IMOSURUME script & KV text parser/rewriter for extract.py and build_patch.py.

Supports UTF-16LE (BOM, standard QLIE v3.1) plus safe fallback for UTF-8 BOM or CP932
scripts, preserving original encoding, BOM, and line endings faithfully on writeback.

Script line conventions:
  @@label | @^command | \\statement | ％voice | 【speaker】 | plain dialogue
"""

from __future__ import annotations

import re
import sys
from typing import Dict, List, Optional, Tuple

sys.dont_write_bytecode = True

JP_RE = re.compile(r"[\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff66-\uff9f]")
RB_RE = re.compile(r"\[rb,([^,\]]+)(?:,[^\]]*)?\]")
STR_RE = re.compile(r'"([^"]*)"')
PATHY_RE = re.compile(
    r"\.(?:s|txt|b|png|jpg|jpeg|bmp|ogg|wav|mpg|ogv|svd|dat|exe|dll|pso|key|hash|pack)$",
    re.IGNORECASE,
)

SCRIPT_DIRS = ("scenario/", "script/", "avg/", "misc/", "include/")
KV_FILES = frozenset(
    [
        "system/etc/message.u.txt",
        "system/etc/gui.u.txt",
        "system/etc/game.txt",
    ]
)
FONT_LIST = "avg/imoscripter_fontlist.txt"
SKIP_FILES = frozenset(
    [
        FONT_LIST,
        "system/voice/voicedata.txt",
        "system/font/fontdata.txt",
        "version.txt",
    ]
)


def has_jp(s: str) -> bool:
    return bool(JP_RE.search(s))


def strip_ruby(s: str) -> str:
    return RB_RE.sub(lambda m: m.group(1), s)


def file_mode(name: str) -> Optional[str]:
    low = name.replace("\\", "/").lower()
    if low in SKIP_FILES:
        return None
    if low in KV_FILES:
        return "kv"
    if low.endswith(".s") and (low.startswith(SCRIPT_DIRS) or "/" not in low):
        return "script"
    if low.startswith("include/") and low.endswith(".txt"):
        return "script"
    return None


def _quoted_span_ok(val: str) -> bool:
    if not has_jp(val):
        return False
    if "\\" in val or "/" in val:
        return False
    if PATHY_RE.search(val):
        return False
    return True


def _narrow_pc(inner: str, base_start: int) -> Optional[Tuple[int, int]]:
    """Extract only the display payload inside `[f,7][s,28,28][pc,本文]`."""
    marker = "[pc,"
    idx = inner.rfind(marker)
    if idx < 0:
        return None
    start = base_start + idx + len(marker)
    end = base_start + len(inner)
    if inner.endswith("]"):
        end -= 1
    if end <= start:
        return None
    return start, end


def iter_tokens(line: str) -> List[Dict[str, object]]:
    """Return translatable token spans for one raw line."""
    s = line.strip()
    if not s:
        return []
    c0 = s[0]
    if c0 in ("@", "\uff05", "%"):
        return []
    lead = len(line) - len(line.lstrip())
    base = lead

    if c0 == "\u3010" and s.endswith("\u3011") and len(s) > 2:
        return [
            {
                "kind": "name",
                "start": base + 1,
                "end": base + len(s) - 1,
                "text": s[1:-1],
            }
        ]

    if c0 in "^\\":
        tokens: List[Dict[str, object]] = []
        if s.startswith("^select,"):
            head = "^select,"
            off = base + len(head)
            rest = s[len(head) :]
            pos = 0
            for part in rest.split(","):
                if part and has_jp(part):
                    tokens.append(
                        {
                            "kind": "choice",
                            "start": off + pos,
                            "end": off + pos + len(part),
                            "text": part,
                        }
                    )
                pos += len(part) + 1
            return tokens
        if s.startswith("^selectlabel"):
            return []
        for m in STR_RE.finditer(line):
            inner = m.group(1)
            if not _quoted_span_ok(inner):
                continue
            inner_start = m.start(1)
            pc = _narrow_pc(inner, inner_start)
            if pc:
                start, end = pc
                text = line[start:end]
                if not has_jp(text):
                    continue
                tokens.append({"kind": "menu", "start": start, "end": end, "text": text})
            else:
                tokens.append(
                    {
                        "kind": "menu",
                        "start": inner_start,
                        "end": inner_start + len(inner),
                        "text": inner,
                    }
                )
        return tokens

    # Plain dialogue / narration line
    text = strip_ruby(s)
    if not has_jp(text):
        return []
    return [{"kind": "say", "start": base, "end": base + len(s), "text": text}]


def iter_kv_tokens(line: str) -> List[Dict[str, object]]:
    if "=" not in line:
        return []
    idx = line.index("=")
    val = line[idx + 1 :]
    if not has_jp(val):
        return []
    key = line.split("=", 1)[0].strip().lower()
    if key.endswith(".fontname") or key in (
        "defaultfont",
        "defaultcharset",
        "codekey",
        "systemcodekey",
    ):
        return []
    return [{"kind": "system", "start": idx + 1, "end": len(line), "text": val}]


def split_lines_with_eol(text: str) -> Tuple[List[str], str]:
    eol = "\r\n" if "\r\n" in text else "\n"
    return text.split(eol), eol


def decode_text(data: bytes) -> Optional[Tuple[str, str, bool]]:
    """Decode QLIE script/config text strictly; returns (text, encoding, had_bom) or None."""
    if data.startswith(b"\xff\xfe"):
        try:
            return data[2:].decode("utf-16-le"), "utf-16-le", True
        except UnicodeDecodeError:
            return None
    if data.startswith(b"\xef\xbb\xbf"):
        try:
            return data[3:].decode("utf-8"), "utf-8", True
        except UnicodeDecodeError:
            return None
    if b"\x00" in data:
        return None
    try:
        return data.decode("cp932"), "cp932", False
    except UnicodeDecodeError:
        return None


def encode_text(text: str, encoding: str = "utf-16-le", bom: bool = True) -> bytes:
    if encoding == "utf-16-le":
        return (b"\xff\xfe" if bom else b"") + text.encode("utf-16-le")
    if encoding == "utf-8":
        return (b"\xef\xbb\xbf" if bom else b"") + text.encode("utf-8")
    return text.encode(encoding)


def walk_file_lines(text: str, mode: str) -> List[Tuple[int, str, List[Dict[str, object]], str]]:
    """Return [(line_no_1based, raw_line, tokens, active_speaker)]."""
    lines, _eol = split_lines_with_eol(text)
    speaker = ""
    out: List[Tuple[int, str, List[Dict[str, object]], str]] = []
    for i, raw in enumerate(lines):
        if mode == "kv":
            toks = iter_kv_tokens(raw)
        else:
            st = raw.strip()
            if st.startswith("\u3010") and st.endswith("\u3011") and len(st) > 2:
                speaker = st[1:-1]
            toks = iter_tokens(raw)
        if toks:
            out.append((i + 1, raw, toks, speaker if mode == "script" else ""))
    return out

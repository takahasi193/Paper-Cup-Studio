"""Pure-stdlib NScripter / ONScripter script codec (`nscript.dat` XOR 0x84 & loose `0.txt`/`00.txt`).

Load precedence verified against ONScripter (`ScriptHandler.cpp`):
  1. Loose numbered scripts (`0.txt`..`99.txt` / `00.txt`..`99.txt`)
  2. `nscript.dat` (standard single-byte XOR 0x84 obfuscation)
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re
from typing import Dict, List, Optional, Tuple

NSCR_XOR_KEY = 0x84
LOOSE_TXT_RE = re.compile(r"^(\d{1,2})\.txt$", re.IGNORECASE)
HAS_NON_ASCII_RE = re.compile(r"[^\x00-\x7F]")
CAPTION_RE = re.compile(r"""^(?P<prefix>\s*caption\s+")(?P<val>[^"\r\n]+)(?P<suffix>".*)$""", re.IGNORECASE)
SELECT_CMD_RE = re.compile(r"^\s*(?:select|selgosub|selnum|csel)\b", re.IGNORECASE)
QUOTED_STR_RE = re.compile(r'"([^"\r\n]+)"')
SPEAKER_BRACKET_RE = re.compile(r"^【([^】\r\n]{1,28})】")
ASCII_CMD_LINE_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(\s|$|:|,|\()")

SKIP_SCAN_DIRS = frozenset({
    ".git",
    ".hg",
    ".svn",
    ".papercup",
    ".papercup_backup",
    "papercup_backup",
    "__pycache__",
    "node_modules",
    "patch",
    "backup",
    "backups",
    "build",
    "results",
    "work",
    "release",
    "unpacked",
})


def normalize_rel_name(raw: str) -> str:
    cleaned = raw.strip("\x00").replace("\\", "/").lstrip("/")
    parts = [seg for seg in cleaned.split("/") if seg and seg != "."]
    if any(seg == ".." for seg in parts):
        raise ValueError(f"Unsafe traversal path: {raw!r}")
    return "/".join(parts)


def xor_nscript_dat(data: bytes) -> bytes:
    return bytes(b ^ NSCR_XOR_KEY for b in data)


@dataclass(frozen=True)
class NscrScriptFile:
    rel_path: str  # relative to engine_root (e.g. "nscript.dat" or "00.txt")
    disk_path: Path
    is_xor_dat: bool

    def read_plain_bytes(self) -> bytes:
        raw = self.disk_path.read_bytes()
        return xor_nscript_dat(raw) if self.is_xor_dat else raw


@dataclass(frozen=True)
class NscrSlot:
    slot_id: str
    file_rel: str
    line: int
    scene: str
    speaker: str
    kind: str  # "say" | "choice" | "system"
    track: str  # "scenario" | "ui"
    source: str
    span_start: int
    span_end: int
    quoted: bool = False


def resolve_nscr_scripts(game_dir: Path) -> Tuple[Path, List[NscrScriptFile]]:
    root = Path(game_dir).resolve()
    candidate_dirs: List[Path] = []

    def scan(cur: Path, depth: int) -> None:
        if depth > 2:
            return
        try:
            items = sorted(cur.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            return
        has_marker = False
        for item in items:
            if item.is_symlink() or not item.is_file():
                continue
            low = item.name.lower()
            if low == "nscript.dat" or low in ("0.txt", "00.txt"):
                has_marker = True
                break
        if has_marker:
            candidate_dirs.append(cur)
        for item in items:
            if item.is_symlink() or not item.is_dir():
                continue
            low = item.name.lower()
            if low.startswith(".") or low in SKIP_SCAN_DIRS:
                continue
            scan(item, depth + 1)

    scan(root, 0)
    if not candidate_dirs:
        raise RuntimeError(f"No NScripter nscript.dat or 0.txt/00.txt found in {root}")

    candidate_dirs.sort(key=lambda d: (len(d.relative_to(root).parts), d.as_posix().lower()))
    engine_root = candidate_dirs[0]

    # Prefer loose numbered scripts if present (ONScripter/NScripter runtime precedence)
    loose_files: List[Tuple[int, str, Path]] = []
    for item in engine_root.iterdir():
        if item.is_symlink() or not item.is_file():
            continue
        m = LOOSE_TXT_RE.match(item.name)
        if m:
            loose_files.append((int(m.group(1)), item.name, item))
    if loose_files:
        loose_files.sort(key=lambda t: (t[0], t[1].lower()))
        return engine_root, [
            NscrScriptFile(rel_path=name, disk_path=p, is_xor_dat=False)
            for _, name, p in loose_files
        ]

    dat_path = engine_root / "nscript.dat"
    if not dat_path.is_file():
        for item in engine_root.iterdir():
            if item.is_file() and not item.is_symlink() and item.name.lower() == "nscript.dat":
                dat_path = item
                break
    if not dat_path.is_file() or dat_path.is_symlink():
        raise RuntimeError(f"NScripter script file missing in {engine_root}")
    return engine_root, [NscrScriptFile(rel_path=dat_path.name, disk_path=dat_path, is_xor_dat=True)]


def _split_lines_keepends(text: str) -> List[Tuple[str, str]]:
    out: List[Tuple[str, str]] = []
    for raw in text.splitlines(keepends=True):
        if raw.endswith("\r\n"):
            out.append((raw[:-2], "\r\n"))
        elif raw.endswith("\n"):
            out.append((raw[:-1], "\n"))
        elif raw.endswith("\r"):
            out.append((raw[:-1], "\r"))
        else:
            out.append((raw, ""))
    return out


def extract_nscr_slots(rel_path: str, text: str) -> List[NscrSlot]:
    slots: List[NscrSlot] = []
    current_scene = Path(rel_path).stem
    in_define_block = False

    for line_no, (body, _eol) in enumerate(_split_lines_keepends(text), start=1):
        stripped = body.strip()
        if not stripped:
            continue
        if stripped.startswith(";"):
            continue
        if stripped.startswith("*"):
            label = stripped[1:].split(";", 1)[0].strip()
            if label.lower() == "define":
                in_define_block = True
            elif label.lower() == "start":
                in_define_block = False
            if label:
                current_scene = label
            continue

        # Window caption (`caption "..."`) — may appear in `*define`
        cap_m = CAPTION_RE.match(body)
        if cap_m:
            val = cap_m.group("val").strip()
            if val:
                slots.append(
                    NscrSlot(
                        slot_id=f"{rel_path}:{line_no}:caption",
                        file_rel=rel_path,
                        line=line_no,
                        scene=current_scene,
                        speaker="",
                        kind="system",
                        track="ui",
                        source=val,
                        span_start=cap_m.start("val"),
                        span_end=cap_m.end("val"),
                        quoted=True,
                    )
                )
            continue

        if in_define_block:
            if stripped.lower() == "game":
                in_define_block = False
            continue

        # Choice commands (`select "Opt1",*lbl1,"Opt2",*lbl2`)
        if SELECT_CMD_RE.match(body):
            # Strip trailing inline comment outside quotes cautiously by scanning matches before `;`
            for idx, qm in enumerate(QUOTED_STR_RE.finditer(body)):
                val = qm.group(1)
                if not val.strip():
                    continue
                slots.append(
                    NscrSlot(
                        slot_id=f"{rel_path}:{line_no}:choice:{idx}",
                        file_rel=rel_path,
                        line=line_no,
                        scene=current_scene,
                        speaker="",
                        kind="choice",
                        track="scenario",
                        source=val,
                        span_start=qm.start(1),
                        span_end=qm.end(1),
                        quoted=True,
                    )
                )
            continue

        # Skip pure control symbols (`~`, `\`, `@`, `/`, `:`) and ASCII command statements
        if stripped in ("~", "\\", "@", "/", "_", "return", "game", "end"):
            continue
        if ASCII_CMD_LINE_RE.match(stripped):
            continue

        # Dialogue / narration line: either `^`-prefixed or containing non-ASCII text
        lead_ws = len(body) - len(body.lstrip(" \t"))
        start_idx = lead_ws
        if start_idx < len(body) and body[start_idx] == "^":
            start_idx += 1

        # Preserve trailing click/page/newline markers (`@`, `\`, `/`, `_`) outside editable span
        end_idx = len(body)
        while end_idx > start_idx and body[end_idx - 1] in (" ", "\t"):
            end_idx -= 1
        while end_idx > start_idx and body[end_idx - 1] in ("@", "\\", "/", "_"):
            end_idx -= 1

        segment = body[start_idx:end_idx]
        if not segment.strip():
            continue
        if not HAS_NON_ASCII_RE.search(segment) and body[lead_ws : lead_ws + 1] != "^":
            continue

        spk_m = SPEAKER_BRACKET_RE.match(segment)
        speaker = spk_m.group(1).strip() if spk_m else ""
        slots.append(
            NscrSlot(
                slot_id=f"{rel_path}:{line_no}:say",
                file_rel=rel_path,
                line=line_no,
                scene=current_scene,
                speaker=speaker,
                kind="say",
                track="scenario",
                source=segment,
                span_start=start_idx,
                span_end=end_idx,
                quoted=False,
            )
        )

    return slots


def apply_nscr_translations(
    rel_path: str,
    text: str,
    translations_by_id: Dict[str, str],
    char_map: Optional[Dict[str, str]] = None,
) -> Tuple[str, int]:
    slots = extract_nscr_slots(rel_path, text)
    if not slots:
        return text, 0

    by_line: Dict[int, List[NscrSlot]] = {}
    for slot in slots:
        by_line.setdefault(slot.line, []).append(slot)

    lines = _split_lines_keepends(text)
    changed = 0
    out_parts: List[str] = []

    for line_no, (body, eol) in enumerate(lines, start=1):
        line_slots = by_line.get(line_no)
        if not line_slots:
            out_parts.append(body + eol)
            continue
        updated = body
        for slot in sorted(line_slots, key=lambda s: s.span_start, reverse=True):
            rep = translations_by_id.get(slot.slot_id)
            if rep is None or rep == slot.source:
                continue
            safe_rep = rep.replace("\r\n", "").replace("\n", "").replace("\r", "")
            if slot.quoted:
                safe_rep = safe_rep.replace('"', "'")
            if char_map:
                safe_rep = "".join(char_map.get(ch, ch) for ch in safe_rep)
            updated = updated[: slot.span_start] + safe_rep + updated[slot.span_end :]
            changed += 1
        out_parts.append(updated + eol)

    return "".join(out_parts), changed

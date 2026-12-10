"""Pure-stdlib streaming reader for BGI / Ethornell `.arc` archives (`PackFile` v1 & `BURIKO ARC20` v2).

Binary layouts verified against GARbro (`ArcBGI.cs`) & `bgi_tools`:
  - v1 (`PackFile    `, 12-byte magic starting with `b"PackFile"`):
      header:  12s magic + u32 count (16 bytes)
      entries: count * 32 bytes: 16s name + u32 offset + u32 size + u32 unk1 + u32 datasize
      data_base = 16 + count * 32
  - v2 (`BURIKO ARC20`, 12-byte magic `b"BURIKO ARC20"`):
      header:  12s magic + u32 count (16 bytes)
      entries: count * 128 bytes: 96s name + u32 offset + u32 size + 6*u32 meta
      data_base = 16 + count * 128
  - Entry offsets are relative to `data_base`.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import struct
from typing import Dict, List, Optional, Tuple

BGI_SCRIPT_MAGIC = b"BurikoCompiledScriptVer1.00\x00"
V1_MAGIC_PREFIX = b"PackFile"
V2_MAGIC = b"BURIKO ARC20"

NON_SCRIPT_EXTS = frozenset({
    ".arc",
    ".exe",
    ".dll",
    ".ini",
    ".cfg",
    ".txt",
    ".log",
    ".json",
    ".toml",
    ".md",
    ".bat",
    ".ps1",
    ".ogg",
    ".wav",
    ".mp3",
    ".flac",
    ".mp4",
    ".wmv",
    ".mpg",
    ".avi",
    ".png",
    ".jpg",
    ".jpeg",
    ".bmp",
    ".tga",
    ".webp",
    ".psd",
    ".ttf",
    ".otf",
    ".ttc",
    ".sys",
    ".gdb",
    ".sav",
    ".bak",
})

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
        raise ValueError(f"Unsafe traversal path in BGI archive: {raw!r}")
    return "/".join(parts)


@dataclass(frozen=True)
class BgiArcEntry:
    name: str
    offset: int  # absolute file offset
    size: int
    archive_path: Path
    version: int


class BgiArcArchive:
    """Streaming index reader for BGI `.arc` containers (never unpacks media assets)."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.version: int = 0
        self.entries: List[BgiArcEntry] = []
        self._by_lower: Dict[str, BgiArcEntry] = {}
        self._load_index()

    def _load_index(self) -> None:
        file_size = self.path.stat().st_size
        if file_size < 16:
            raise ValueError(f"BGI archive too small ({file_size} B): {self.path}")
        with self.path.open("rb") as fh:
            header = fh.read(16)
            magic = header[:12]
            (count,) = struct.unpack("<I", header[12:16])
            if magic == V2_MAGIC:
                self.version = 2
                entry_size = 128
                name_len = 96
            elif magic.startswith(V1_MAGIC_PREFIX):
                self.version = 1
                entry_size = 32
                name_len = 16
            else:
                raise ValueError(f"Unsupported BGI archive magic {magic!r} in {self.path}")

            if count > 500_000:
                raise ValueError(f"Unreasonable BGI entry count {count} in {self.path}")
            index_bytes_len = count * entry_size
            data_base = 16 + index_bytes_len
            if data_base > file_size:
                raise ValueError(f"Truncated BGI index table in {self.path}")
            index_raw = fh.read(index_bytes_len)
            if len(index_raw) != index_bytes_len:
                raise ValueError(f"Short read on BGI index in {self.path}")

        entries: List[BgiArcEntry] = []
        for idx in range(count):
            rec = index_raw[idx * entry_size : (idx + 1) * entry_size]
            raw_name = rec[:name_len].split(b"\x00", 1)[0]
            try:
                name_str = raw_name.decode("cp932")
            except UnicodeDecodeError:
                name_str = raw_name.decode("latin1")
            norm = normalize_rel_name(name_str)
            if not norm:
                continue
            rel_offset, size = struct.unpack_from("<II", rec, name_len)
            abs_offset = data_base + rel_offset
            if abs_offset + size > file_size:
                continue
            entry = BgiArcEntry(
                name=norm,
                offset=abs_offset,
                size=size,
                archive_path=self.path,
                version=self.version,
            )
            entries.append(entry)
            self._by_lower[norm.lower()] = entry
        self.entries = entries

    def read_prefix(self, entry: BgiArcEntry, length: int = 32) -> bytes:
        with self.path.open("rb") as fh:
            fh.seek(entry.offset)
            return fh.read(min(length, entry.size))

    def read_entry(self, entry: BgiArcEntry) -> bytes:
        with self.path.open("rb") as fh:
            fh.seek(entry.offset)
            data = fh.read(entry.size)
        if len(data) != entry.size:
            raise ValueError(f"Short read for {entry.name} in {self.path}")
        return data


@dataclass(frozen=True)
class BgiVirtualScript:
    rel_path: str  # install path relative to engine root (e.g. "01_prologue" or "01_prologue.bss")
    source_kind: str  # "arc" | "loose"
    disk_path: Optional[Path] = None
    arc_archive: Optional[BgiArcArchive] = None
    arc_entry: Optional[BgiArcEntry] = None
    shadowed_arc_size: Optional[int] = None

    def read_bytes(self) -> bytes:
        if self.source_kind == "loose" and self.disk_path is not None:
            return self.disk_path.read_bytes()
        if self.source_kind == "arc" and self.arc_archive is not None and self.arc_entry is not None:
            return self.arc_archive.read_entry(self.arc_entry)
        raise ValueError(f"Unreadable BGI script: {self.rel_path}")


def is_bgi_arc_file(path: Path) -> bool:
    try:
        if not path.is_file() or path.is_symlink() or path.stat().st_size < 16:
            return False
        with path.open("rb") as fh:
            magic = fh.read(12)
        return magic == V2_MAGIC or magic.startswith(V1_MAGIC_PREFIX)
    except OSError:
        return False


def is_bgi_script_header(prefix: bytes) -> bool:
    return prefix.startswith(BGI_SCRIPT_MAGIC)


def resolve_bgi_engine_root(game_dir: Path) -> Tuple[Path, List[Path]]:
    root = Path(game_dir).resolve()
    found: List[Path] = []

    def scan(cur: Path, depth: int) -> None:
        if depth > 2:
            return
        try:
            items = sorted(cur.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            return
        for item in items:
            if item.is_symlink():
                continue
            low = item.name.lower()
            if item.is_dir():
                if low.startswith(".") or low in SKIP_SCAN_DIRS:
                    continue
                scan(item, depth + 1)
            elif item.is_file() and low.endswith(".arc") and is_bgi_arc_file(item):
                found.append(item)

    scan(root, 0)
    if not found:
        return root, []

    distinct_dirs = sorted({p.parent.resolve() for p in found}, key=lambda d: d.as_posix().lower())
    # Prefer the directory containing data*.arc if multiple exist
    engine_root = distinct_dirs[0]
    if len(distinct_dirs) > 1:
        for d in distinct_dirs:
            if any(p.parent.resolve() == d and p.name.lower().startswith("data") for p in found):
                engine_root = d
                break
    arcs = sorted(
        [p for p in found if p.parent.resolve() == engine_root],
        key=lambda p: p.name.lower(),
    )
    return engine_root, arcs


def collect_bgi_scripts(game_dir: Path) -> Tuple[Path, List[BgiVirtualScript], List[BgiArcArchive]]:
    """Collect all BGI compiled scripts across `.arc` archives + loose disk overrides (loose wins)."""
    engine_root, arc_paths = resolve_bgi_engine_root(game_dir)
    archives: List[BgiArcArchive] = []
    merged: Dict[str, BgiVirtualScript] = {}

    for arc_path in arc_paths:
        try:
            arc = BgiArcArchive(arc_path)
        except (OSError, ValueError):
            continue
        archives.append(arc)
        for entry in arc.entries:
            ext = Path(entry.name).suffix.lower()
            if ext in NON_SCRIPT_EXTS or entry.size < 36:
                continue
            prefix = arc.read_prefix(entry, 32)
            if not is_bgi_script_header(prefix):
                continue
            merged[entry.name.lower()] = BgiVirtualScript(
                rel_path=entry.name,
                source_kind="arc",
                arc_archive=arc,
                arc_entry=entry,
            )

    # BGI natively prioritizes loose script files in engine_root over `.arc` entries
    try:
        for item in sorted(engine_root.iterdir(), key=lambda p: p.name.lower()):
            if item.is_symlink() or not item.is_file():
                continue
            ext = item.suffix.lower()
            if ext in NON_SCRIPT_EXTS:
                continue
            try:
                if item.stat().st_size < 36:
                    continue
                with item.open("rb") as fh:
                    prefix = fh.read(32)
            except OSError:
                continue
            if not is_bgi_script_header(prefix):
                continue
            rel = item.relative_to(engine_root).as_posix()
            prev = merged.get(rel.lower())
            shadowed_size = prev.arc_entry.size if (prev is not None and prev.arc_entry is not None) else None
            merged[rel.lower()] = BgiVirtualScript(
                rel_path=rel,
                source_kind="loose",
                disk_path=item,
                shadowed_arc_size=shadowed_size,
            )
    except OSError:
        pass

    scripts = sorted(merged.values(), key=lambda s: s.rel_path.lower())
    return engine_root, scripts, archives

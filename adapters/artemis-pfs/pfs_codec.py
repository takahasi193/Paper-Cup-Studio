"""Pure-stdlib Artemis Engine .pfs (pf2/pf6/pf8) archive reader and incremental writer.

Binary layout verified against GARbro (ArcPFS.cs), GalgameReverse (artemis_pf8.py),
and pfs_unpacker (src/pack.rs):
  - Header:
      [0..2]  b"pf"
      [2]     ASCII version digit: b'2', b'4', b'5', b'6', b'8', b'9'
      [3..7]  index_size (uint32 LE): byte length starting at offset 7
  - Index bytes [7 .. 7 + index_size]:
      (pf2 has an extra 4-byte field before file_count and 12 reserved bytes per entry)
      pf6/pf8:
        file_count (uint32 LE)
        entries[file_count]:
          name_len (uint32 LE)
          name     (name_len bytes; UTF-8 for pf8, UTF-8/CP932 for pf6)
          reserved (uint32 LE, 0)
          offset   (uint32 LE, absolute file offset)
          size     (uint32 LE)
        trailing offset table (written in pf6/pf8):
          filesize_count (uint32 LE = file_count + 1)
          tail_entries[file_count]: (entry_meta_offset_from_0x7: uint32 LE, 0: uint32 LE)
          sentinel (uint64 LE = 0)
          table_pos (uint32 LE = offset of filesize_count from 0x7)
  - Payload XOR encryption:
      pf4/pf5/pf8/pf9 derive a 20-byte key = SHA-1(index_bytes) and XOR each entry's
      payload bytes from byte 0 with key[i % 20] (skipping raw .mp4/.flv streams).
      pf2/pf6 store entry payloads unencrypted.
"""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import re
import struct
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

ENCRYPTED_VERSIONS = frozenset({4, 5, 8, 9})
UNENCRYPTED_MEDIA_EXTS = frozenset({".mp4", ".flv"})
PFS_OVERLAY_RE = re.compile(r"^(.+\.pfs)\.(\d{3})$", re.IGNORECASE)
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


@dataclass(frozen=True)
class PfsEntry:
    name: str
    raw_name: str
    offset: int
    size: int
    archive_path: Path
    version: int


def normalize_pfs_name(raw_name: str) -> str:
    cleaned = raw_name.strip("\x00").replace("\\", "/").lstrip("/")
    parts = [seg for seg in cleaned.split("/") if seg and seg != "."]
    if any(seg == ".." for seg in parts):
        raise ValueError(f"Unsafe traversal entry name in PFS archive: {raw_name!r}")
    return "/".join(parts)


def _decode_entry_name(raw_bytes: bytes, version: int) -> str:
    if version == 8:
        try:
            return raw_bytes.decode("utf-8")
        except UnicodeDecodeError:
            return raw_bytes.decode("cp932", errors="replace")
    try:
        return raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return raw_bytes.decode("cp932", errors="replace")


def xor_bytes(data: bytes, key: bytes, start_pos: int = 0) -> bytes:
    if not key or not data:
        return data
    klen = len(key)
    out = bytearray(data)
    for i in range(len(out)):
        out[i] ^= key[(start_pos + i) % klen]
    return bytes(out)


class PfsArchive:
    """Streaming index reader for Artemis .pfs archives (never loads full payloads)."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.version: int = 0
        self.index_size: int = 0
        self.key: bytes = b""
        self.entries: List[PfsEntry] = []
        self._by_lower: Dict[str, PfsEntry] = {}
        self._load_index()

    def _load_index(self) -> None:
        file_size = self.path.stat().st_size
        if file_size < 11:
            raise ValueError(f"PFS file too small: {self.path}")
        with self.path.open("rb") as fh:
            header = fh.read(7)
            if len(header) < 7 or header[:2] != b"pf":
                raise ValueError(f"Invalid PFS magic in {self.path}")
            ver_byte = header[2]
            if not (ord("0") <= ver_byte <= ord("9")):
                raise ValueError(f"Unsupported PFS version byte {ver_byte!r} in {self.path}")
            self.version = ver_byte - ord("0")
            if self.version not in (2, 4, 5, 6, 8, 9):
                raise ValueError(f"Unsupported PFS version pf{self.version} in {self.path}")
            (self.index_size,) = struct.unpack("<I", header[3:7])
            if self.index_size < 4 or 7 + self.index_size > file_size:
                raise ValueError(
                    f"Invalid PFS index_size={self.index_size} for file_size={file_size} in {self.path}"
                )
            index_bytes = fh.read(self.index_size)
            if len(index_bytes) != self.index_size:
                raise ValueError(f"Truncated PFS index in {self.path}")

        if self.version == 2:
            if len(index_bytes) < 8:
                raise ValueError(f"Truncated pf2 index header in {self.path}")
            (count,) = struct.unpack_from("<I", index_bytes, 4)
            pos = 8
            reserved_bytes = 12
        else:
            (count,) = struct.unpack_from("<I", index_bytes, 0)
            pos = 4
            reserved_bytes = 4

        if count > 500_000:
            raise ValueError(f"Unreasonable PFS entry count={count} in {self.path}")

        entries: List[PfsEntry] = []
        for _ in range(count):
            if pos + 4 > len(index_bytes):
                raise ValueError(f"Truncated entry name_len in {self.path}")
            (name_len,) = struct.unpack_from("<I", index_bytes, pos)
            pos += 4
            meta_need = name_len + reserved_bytes + 8
            if pos + meta_need > len(index_bytes):
                raise ValueError(f"Truncated entry metadata in {self.path}")
            raw_name_bytes = index_bytes[pos : pos + name_len]
            pos += name_len + reserved_bytes
            offset, size = struct.unpack_from("<II", index_bytes, pos)
            pos += 8
            if offset + size > file_size:
                raise ValueError(
                    f"Entry placement out of bounds (offset={offset}, size={size}, file_size={file_size}) in {self.path}"
                )
            raw_name = _decode_entry_name(raw_name_bytes, self.version)
            norm_name = normalize_pfs_name(raw_name)
            if not norm_name:
                continue
            entry = PfsEntry(
                name=norm_name,
                raw_name=raw_name.strip("\x00"),
                offset=offset,
                size=size,
                archive_path=self.path,
                version=self.version,
            )
            entries.append(entry)
            self._by_lower[norm_name.lower()] = entry

        self.entries = entries
        if self.version in ENCRYPTED_VERSIONS:
            self.key = hashlib.sha1(index_bytes).digest()
        else:
            self.key = b""

    def read_entry(self, entry: PfsEntry) -> bytes:
        with self.path.open("rb") as fh:
            fh.seek(entry.offset)
            data = fh.read(entry.size)
        if len(data) != entry.size:
            raise ValueError(f"Short read for {entry.name} in {self.path}")
        if self.key and Path(entry.name).suffix.lower() not in UNENCRYPTED_MEDIA_EXTS:
            return xor_bytes(data, self.key, 0)
        return data


def is_pfs_file(path: Path) -> bool:
    try:
        if not path.is_file() or path.is_symlink():
            return False
        if path.stat().st_size < 11:
            return False
        with path.open("rb") as fh:
            head = fh.read(3)
        return len(head) == 3 and head[:2] == b"pf" and head[2] in b"245689"
    except OSError:
        return False


def resolve_artemis_engine_root(game_dir: Path) -> Tuple[Path, List[Path]]:
    """Resolve the single Artemis engine root directory and its .pfs/.pfs.NNN archives in load order.

    Fails loudly if more than one distinct directory contains Artemis .pfs archives (e.g. an outer
    wrapper folder holding multiple trial/QA copies) instead of silently merging them.
    """
    root = Path(game_dir).resolve()
    found: List[Tuple[int, str, int, Path]] = []

    def scan_dir(cur: Path, depth: int) -> None:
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
                scan_dir(item, depth + 1)
                continue
            if not item.is_file():
                continue
            m = PFS_OVERLAY_RE.match(item.name)
            if m:
                base_name = m.group(1).lower()
                seq = int(m.group(2)) + 1
            elif low.endswith(".pfs"):
                base_name = low
                seq = 0
            else:
                continue
            if not is_pfs_file(item):
                continue
            base_group = f"{item.parent.relative_to(root).as_posix().lower()}/{base_name}"
            is_root = 1 if base_name == "root.pfs" else 0
            found.append((is_root, base_group, seq, item))

    scan_dir(root, 0)
    if not found:
        return root, []

    distinct_dirs = sorted(
        {item.parent.resolve() for (_, _, _, item) in found},
        key=lambda d: d.as_posix().lower(),
    )
    if len(distinct_dirs) > 1:
        rel_dirs = [
            d.relative_to(root).as_posix() if d != root else "."
            for d in distinct_dirs
        ]
        raise RuntimeError(
            "Ambiguous Artemis workspace: found .pfs archives in multiple distinct directories "
            f"({', '.join(rel_dirs)}). Point the workspace directly to a single game root directory."
        )

    engine_root = distinct_dirs[0]
    found.sort(key=lambda t: (t[0], t[1], t[2], t[3].as_posix().lower()))
    return engine_root, [t[3] for t in found]


@dataclass(frozen=True)
class VirtualAsset:
    rel_path: str
    raw_name: str
    source_kind: str  # "pfs" | "loose"
    disk_path: Optional[Path] = None
    pfs_archive: Optional[PfsArchive] = None
    pfs_entry: Optional[PfsEntry] = None

    def read_bytes(self) -> bytes:
        if self.source_kind == "loose" and self.disk_path is not None:
            return self.disk_path.read_bytes()
        if self.source_kind == "pfs" and self.pfs_archive is not None and self.pfs_entry is not None:
            return self.pfs_archive.read_entry(self.pfs_entry)
        raise ValueError(f"Unreadable virtual asset: {self.rel_path}")


def collect_virtual_ast_files(game_dir: Path) -> Tuple[List[VirtualAsset], List[PfsArchive]]:
    """Build merged virtual view of all Artemis script files across PFS overlays + loose disk overrides.

    Prefers standard `.ast` scripts; when a PFS title contains zero `.ast` scripts, falls back
    automatically to Artemis `scenario/**/*.lua` script tables (`scenario["..."] = { ... }`).
    """
    engine_root, arc_paths = resolve_artemis_engine_root(game_dir)
    archives: List[PfsArchive] = []
    merged_ast: Dict[str, VirtualAsset] = {}
    merged_scen_lua: Dict[str, VirtualAsset] = {}

    def _is_scenario_lua_rel(rel_lower: str) -> bool:
        return (
            rel_lower.endswith(".lua")
            and (rel_lower.startswith("scenario/") or "/scenario/" in rel_lower)
            and not rel_lower.endswith("/label.lua")
            and rel_lower != "scenario/label.lua"
        )

    for arc_path in arc_paths:
        try:
            arc = PfsArchive(arc_path)
        except ValueError:
            continue
        archives.append(arc)
        for entry in arc.entries:
            low = entry.name.lower()
            if low.endswith(".ast"):
                merged_ast[low] = VirtualAsset(
                    rel_path=entry.name,
                    raw_name=entry.raw_name,
                    source_kind="pfs",
                    pfs_archive=arc,
                    pfs_entry=entry,
                )
            elif _is_scenario_lua_rel(low):
                merged_scen_lua[low] = VirtualAsset(
                    rel_path=entry.name,
                    raw_name=entry.raw_name,
                    source_kind="pfs",
                    pfs_archive=arc,
                    pfs_entry=entry,
                )

    # Loose script files on disk override PFS archive entries relative to engine_root in Artemis Engine.
    def scan_loose(cur: Path, depth: int) -> None:
        if depth > 6:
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
                scan_loose(item, depth + 1)
            elif item.is_file():
                if low.endswith(".ast"):
                    rel = item.relative_to(engine_root).as_posix()
                    merged_ast[rel.lower()] = VirtualAsset(
                        rel_path=rel,
                        raw_name=rel.replace("/", "\\"),
                        source_kind="loose",
                        disk_path=item,
                    )
                elif low.endswith(".lua"):
                    rel = item.relative_to(engine_root).as_posix()
                    if _is_scenario_lua_rel(rel.lower()):
                        merged_scen_lua[rel.lower()] = VirtualAsset(
                            rel_path=rel,
                            raw_name=rel.replace("/", "\\"),
                            source_kind="loose",
                            disk_path=item,
                        )

    scan_loose(engine_root, 0)
    chosen = merged_ast if merged_ast else merged_scen_lua
    assets = sorted(chosen.values(), key=lambda a: a.rel_path.lower())
    return assets, archives


def compute_next_overlay_target(game_dir: Path, archives: Sequence[PfsArchive]) -> Tuple[Optional[str], int]:
    """Compute the next incremental overlay filename (e.g. root.pfs.000 / root.pfs.001) and PFS version."""
    root = Path(game_dir).resolve()
    if not archives:
        return None, 8

    # Prefer root.pfs family; otherwise use the last base .pfs family.
    root_family: List[PfsArchive] = []
    for arc in archives:
        name_low = arc.path.name.lower()
        if name_low == "root.pfs" or name_low.startswith("root.pfs."):
            root_family.append(arc)

    family = root_family if root_family else list(archives)
    base_arc = family[0]
    base_name = base_arc.path.name
    m_base = PFS_OVERLAY_RE.match(base_name)
    if m_base:
        base_name = m_base.group(1)
    base_dir = base_arc.path.resolve().parent

    # Match version of the base archive (default pf8 for modern Artemis, pf6 for legacy pf6).
    target_version = base_arc.version if base_arc.version in (6, 8) else 8

    max_idx = -1
    for arc in family:
        m = PFS_OVERLAY_RE.match(arc.path.name)
        if m and m.group(1).lower() == base_name.lower():
            idx = int(m.group(2))
            if idx > max_idx:
                max_idx = idx

    next_idx = max_idx + 1
    while next_idx <= 999:
        cand_name = f"{base_name}.{next_idx:03d}"
        cand_path = base_dir / cand_name
        if not cand_path.exists():
            rel = cand_path.relative_to(root).as_posix()
            return rel, target_version
        next_idx += 1

    raise RuntimeError(f"No free overlay slot (.000-.999) available for {base_name}")


def write_pfs_archive(
    out_path: Path,
    entries: Iterable[Tuple[str, bytes]],
    version: int = 8,
) -> Tuple[int, bytes]:
    """Write a canonical pf6 or pf8 archive atomically.

    Returns (entry_count, xor_key).
    """
    if version not in (6, 8):
        raise ValueError(f"Unsupported output PFS version: pf{version} (only pf6 and pf8 supported)")

    prepared: List[Tuple[bytes, bytes, str]] = []
    for name, payload in sorted(entries, key=lambda item: normalize_pfs_name(item[0]).lower()):
        norm = normalize_pfs_name(name)
        win_name = norm.replace("/", "\\")
        name_bytes = win_name.encode("utf-8")
        prepared.append((name_bytes, payload, norm))

    file_count = len(prepared)
    # Compute index layout exactly matching Artemis pf6/pf8 specification:
    #   file_count (4)
    #   entries: [name_len(4) + name_bytes + reserved(4) + offset(4) + size(4)]
    #   filesize_count (4)
    #   tail_entries[file_count]: [tail_index(4) + reserved(4)]
    #   sentinel (8)
    #   table_pos (4)
    cursor = 4
    tail_indices: List[int] = []
    for name_bytes, _, _ in prepared:
        cursor += 4 + len(name_bytes)
        tail_indices.append(cursor)
        cursor += 12  # reserved(4) + offset(4) + size(4)
    table_pos = cursor
    index_size = table_pos + 4 + (file_count * 8) + 8 + 4

    index_buf = bytearray()
    index_buf.extend(struct.pack("<I", file_count))
    data_offset = 7 + index_size
    for name_bytes, payload, _ in prepared:
        index_buf.extend(struct.pack("<I", len(name_bytes)))
        index_buf.extend(name_bytes)
        index_buf.extend(struct.pack("<III", 0, data_offset, len(payload)))
        data_offset += len(payload)

    index_buf.extend(struct.pack("<I", file_count + 1))
    for tail_idx in tail_indices:
        index_buf.extend(struct.pack("<II", tail_idx, 0))
    index_buf.extend(struct.pack("<QI", 0, table_pos))

    if len(index_buf) != index_size:
        raise AssertionError(f"Internal PFS index_size mismatch: {len(index_buf)} != {index_size}")

    index_bytes = bytes(index_buf)
    xor_key = hashlib.sha1(index_bytes).digest() if version == 8 else b""

    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_name(f".{out_path.name}.{os.getpid()}.tmp")
    try:
        with tmp_path.open("wb") as fh:
            fh.write(b"pf" + bytes([ord("0") + version]))
            fh.write(struct.pack("<I", index_size))
            fh.write(index_bytes)
            for _, payload, norm in prepared:
                if xor_key and Path(norm).suffix.lower() not in UNENCRYPTED_MEDIA_EXTS:
                    fh.write(xor_bytes(payload, xor_key, 0))
                else:
                    fh.write(payload)
        os.replace(tmp_path, out_path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass

    return file_count, xor_key

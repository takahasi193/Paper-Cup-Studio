#!/usr/bin/env python3
"""NeXAS PACF (.pac) archive, .binu8/.bin script, and .lngt language table codec.

Pure Python standard library with optional `zstandard` support for pack_type=7 (zstd).
Supports:
- Streaming TOC inspection via seek() without loading multi-GB media .pac archives into RAM
- Fast raw-slice copy of untouched entries when rebuilding a modified .pac archive
- NeXAS pack_type 0 (raw), 3/4 (zlib), and 7 (zstd) with trailing XOR 0xFF MSB-first Huffman TOC
- All 4 NeXAS binary script text-pool layouts (header_0x1c, chunk_0x1c, ver_code_pool, direct_code_pool)
- .lngt line-based UI/system tables preserving BOM, line endings, blank lines, and trailing blank lines
"""

from __future__ import annotations

import heapq
import os
from pathlib import Path
import re
import struct
from typing import Dict, Iterable, List, Optional, Set, Tuple
import zlib

try:
    import zstandard as zstd
except ImportError:
    zstd = None

MAGIC_PACF = b"PACF"
MAGIC_VALID = (b"PACF", b"PAC\x00")
ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"

PACK_TYPE_RAW = 0
PACK_TYPE_ZLIB = 3
PACK_TYPE_ZSTD = 7

TOC_NAME_BYTES = 64
TOC_ENTRY_SIZE = 76
MAX_ENTRIES = 65536
MAX_TOC_BYTES = 16 * 1024 * 1024
MAX_ENTRY_BYTES = 256 * 1024 * 1024

BIN_SCRIPT_EXTS = (".binu8", ".bin")
LNGT_EXTS = (".lngt",)
TEXT_POOL_TAG = 0x1C
HEADER_0X1C_SIZE = 0x1C

SKIP_DIR_NAMES = frozenset({".papercup", "patch", "release", "__pycache__"})

ASSET_EXT_RE = re.compile(
    r"\.(?:png|jpg|jpeg|bmp|tga|dds|webp|psd|ogg|wav|mp3|flac|mpg|mpeg|wmv|mp4|avi|webm|pac|xp3|rpa|nsa|binu8|bin|lngt|ini|cfg|json|txt|csv|dll|exe|ttf|otf|fnt|cur|ico)$",
    re.IGNORECASE,
)
PURE_ASCII_IDENT_RE = re.compile(r"^[A-Za-z0-9_./:\\-]+$")
WIDGET_LOOKUP_RE = re.compile(
    r"(?:\b(?:GetPanel|GetButton|GetForm|GetControl|GetWindow|FindChild|LoadScene|CallScript)\s*\(|^[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_][A-Za-z0-9_]*)"
)
ONLY_CONTROL_OR_PUNCT_RE = re.compile(
    r"^(?:\s|@r[^@]+@[^@]+@|@[A-Za-z](?![A-Za-z])|<[^>]+>|[0-9A-Za-z_.,:;!?+\-*/=()\[\]{}\"'\\/|~`@#$%^&])+$"
)
HAS_CJK_OR_KANA_RE = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uff00-\uffef]")


def normalize_rel_path(raw: str) -> str:
    norm = str(raw or "").replace("\\", "/").strip()
    if not norm or "\x00" in norm or norm.startswith("/") or (len(norm) >= 2 and norm[1] == ":"):
        raise ValueError(f"Unsafe relative path: {raw!r}")
    parts = [p for p in norm.split("/") if p and p != "."]
    if not parts or any(p == ".." for p in parts):
        raise ValueError(f"Path traversal not allowed: {raw!r}")
    return "/".join(parts)


def strip_pac_extension(rel_path: str) -> str:
    if rel_path.lower().endswith(".pac"):
        return rel_path[:-4]
    return rel_path


class _MsbBitReader:
    __slots__ = ("data", "bit_pos", "total_bits")

    def __init__(self, data: bytes) -> None:
        self.data = data
        self.bit_pos = 0
        self.total_bits = len(data) * 8

    def read_bit(self) -> int:
        if self.bit_pos >= self.total_bits:
            raise ValueError("Unexpected EOF in Huffman bitstream")
        byte = self.data[self.bit_pos >> 3]
        bit = (byte >> (7 - (self.bit_pos & 7))) & 1
        self.bit_pos += 1
        return bit

    def read_byte(self) -> int:
        val = 0
        for _ in range(8):
            val = (val << 1) | self.read_bit()
        return val


class _MsbBitWriter:
    __slots__ = ("buf", "cur", "bits")

    def __init__(self) -> None:
        self.buf = bytearray()
        self.cur = 0
        self.bits = 0

    def write_bit(self, bit: int) -> None:
        self.cur = (self.cur << 1) | (bit & 1)
        self.bits += 1
        if self.bits == 8:
            self.buf.append(self.cur)
            self.cur = 0
            self.bits = 0

    def write_byte(self, val: int) -> None:
        for shift in range(7, -1, -1):
            self.write_bit((val >> shift) & 1)

    def finish(self) -> bytes:
        if self.bits > 0:
            self.buf.append(self.cur << (8 - self.bits))
            self.cur = 0
            self.bits = 0
        return bytes(self.buf)


def _read_huffman_tree(reader: _MsbBitReader, depth: int = 0):
    if depth > 64:
        raise ValueError("Huffman tree depth limit exceeded")
    if reader.read_bit() == 1:
        left = _read_huffman_tree(reader, depth + 1)
        right = _read_huffman_tree(reader, depth + 1)
        return (left, right)
    return reader.read_byte()


def _build_huffman_tree(data: bytes):
    counts: Dict[int, int] = {}
    for b in data:
        counts[b] = counts.get(b, 0) + 1
    if not counts:
        return 0
    if len(counts) == 1:
        sym = next(iter(counts))
        return (sym, sym ^ 1)
    heap: List[Tuple[int, int, object]] = []
    seq = 0
    for sym, freq in sorted(counts.items()):
        heapq.heappush(heap, (freq, seq, sym))
        seq += 1
    while len(heap) > 1:
        f1, _s1, n1 = heapq.heappop(heap)
        f2, _s2, n2 = heapq.heappop(heap)
        heapq.heappush(heap, (f1 + f2, seq, (n1, n2)))
        seq += 1
    return heap[0][2]


def _serialize_tree_and_codes(
    node,
    writer: _MsbBitWriter,
    prefix: List[int],
    codes: Dict[int, List[int]],
) -> None:
    if isinstance(node, int):
        writer.write_bit(0)
        writer.write_byte(node)
        codes[node] = list(prefix)
        return
    writer.write_bit(1)
    prefix.append(0)
    _serialize_tree_and_codes(node[0], writer, prefix, codes)
    prefix[-1] = 1
    _serialize_tree_and_codes(node[1], writer, prefix, codes)
    prefix.pop()


def decompress_nexas_huffman(encoded: bytes, expected_size: int) -> bytes:
    """Decompress a NeXAS trailing TOC buffer (XOR 0xFF + MSB-first static Huffman)."""
    if expected_size == 0:
        return b""
    if expected_size < 0 or expected_size > MAX_TOC_BYTES:
        raise ValueError(f"Invalid TOC unpacked size: {expected_size}")
    unmasked = bytes(b ^ 0xFF for b in encoded)
    reader = _MsbBitReader(unmasked)
    root = _read_huffman_tree(reader)
    out = bytearray(expected_size)
    if isinstance(root, int):
        out[:] = bytes([root]) * expected_size
        return bytes(out)
    for i in range(expected_size):
        node = root
        while not isinstance(node, int):
            node = node[1] if reader.read_bit() else node[0]
        out[i] = node
    return bytes(out)


def compress_nexas_huffman(raw_toc: bytes) -> bytes:
    """Compress raw TOC bytes using MSB-first static Huffman and mask with XOR 0xFF."""
    if not raw_toc:
        return b""
    tree = _build_huffman_tree(raw_toc)
    writer = _MsbBitWriter()
    codes: Dict[int, List[int]] = {}
    _serialize_tree_and_codes(tree, writer, [], codes)
    for b in raw_toc:
        for bit in codes[b]:
            writer.write_bit(bit)
    packed = writer.finish()
    return bytes(b ^ 0xFF for b in packed)


def decode_entry_name(raw_name: bytes) -> str:
    nul = raw_name.find(b"\x00")
    trimmed = raw_name[:nul] if nul >= 0 else raw_name
    if not trimmed:
        raise ValueError("Empty archive entry name in TOC")
    try:
        return trimmed.decode("utf-8")
    except UnicodeDecodeError:
        return trimmed.decode("cp932")


def encode_entry_name(rel_name: str) -> bytes:
    norm = rel_name.replace("\\", "/")
    try:
        raw = norm.encode("cp932")
    except UnicodeEncodeError:
        raw = norm.encode("utf-8")
    if len(raw) >= TOC_NAME_BYTES:
        raw_utf8 = norm.encode("utf-8")
        if len(raw_utf8) < TOC_NAME_BYTES:
            raw = raw_utf8
        else:
            raise ValueError(f"Entry name exceeds 63-byte NeXAS TOC slot: {rel_name!r}")
    return raw + b"\x00" * (TOC_NAME_BYTES - len(raw))


def decompress_payload(payload: bytes, pack_type: int, unpacked_size: int) -> bytes:
    if unpacked_size < 0 or unpacked_size > MAX_ENTRY_BYTES:
        raise ValueError(f"Entry unpacked size out of bounds: {unpacked_size}")
    if pack_type == PACK_TYPE_RAW:
        if len(payload) != unpacked_size:
            raise ValueError(f"Raw entry size mismatch: {len(payload)} != {unpacked_size}")
        return payload
    if pack_type in (3, 4):
        if len(payload) == unpacked_size and not payload.startswith((b"\x78\x9c", b"\x78\x01", b"\x78\xda")):
            return payload
        data = zlib.decompress(payload)
        if len(data) != unpacked_size:
            raise ValueError(f"Zlib unpacked size mismatch: {len(data)} != {unpacked_size}")
        return data
    if pack_type == PACK_TYPE_ZSTD:
        if len(payload) == unpacked_size and not payload.startswith(ZSTD_MAGIC):
            return payload
        if zstd is None:
            raise RuntimeError("zstandard library is required to unpack pack_type=7 (zstd) PACF archives")
        dctx = zstd.ZstdDecompressor()
        data = dctx.decompress(payload, max_output_size=max(unpacked_size, 1))
        if len(data) != unpacked_size:
            raise ValueError(f"Zstd unpacked size mismatch: {len(data)} != {unpacked_size}")
        return data
    raise ValueError(f"Unsupported NeXAS PAC pack_type: {pack_type}")


def compress_payload(raw_data: bytes, pack_type: int, zstd_compressor=None) -> bytes:
    if pack_type == PACK_TYPE_RAW:
        return raw_data
    if pack_type in (3, 4):
        return zlib.compress(raw_data)
    if pack_type == PACK_TYPE_ZSTD:
        if zstd is None:
            raise RuntimeError("zstandard library is required to compress pack_type=7 (zstd) PACF entries")
        comp = zstd_compressor if zstd_compressor is not None else zstd.ZstdCompressor(level=3)
        return comp.compress(raw_data)
    raise ValueError(f"Unsupported NeXAS PAC pack_type: {pack_type}")


class PacEntry:
    __slots__ = ("name", "raw_name_bytes", "offset", "unpacked_size", "packed_size")

    def __init__(
        self,
        name: str,
        raw_name_bytes: bytes,
        offset: int,
        unpacked_size: int,
        packed_size: int,
    ) -> None:
        self.name = name
        self.raw_name_bytes = raw_name_bytes
        self.offset = offset
        self.unpacked_size = unpacked_size
        self.packed_size = packed_size


class PacArchive:
    """Streaming NeXAS PACF reader that parses only the 12-byte header and trailing TOC."""

    def __init__(self, archive_path: Path) -> None:
        self.path = Path(archive_path)
        self.file_size = self.path.stat().st_size
        if self.file_size < 16:
            raise ValueError(f"Archive too small to be a valid NeXAS PACF file: {self.path.name}")
        with self.path.open("rb") as fh:
            header = fh.read(12)
            magic, count, pack_type = struct.unpack_from("<4sII", header, 0)
            if magic not in MAGIC_VALID:
                raise ValueError(f"Unsupported PAC magic {magic!r} in {self.path.name}")
            if count > MAX_ENTRIES:
                raise ValueError(f"Entry count exceeds safety limit ({count}) in {self.path.name}")
            if pack_type not in (0, 3, 4, 7):
                raise ValueError(f"Unsupported PAC pack_type {pack_type} in {self.path.name}")
            fh.seek(self.file_size - 4)
            toc_packed_size = struct.unpack_from("<I", fh.read(4), 0)[0]
            toc_start = self.file_size - 4 - toc_packed_size
            if toc_start < 12 or toc_packed_size > MAX_TOC_BYTES:
                raise ValueError(f"Corrupt trailing TOC size ({toc_packed_size}) in {self.path.name}")
            fh.seek(toc_start)
            toc_encoded = fh.read(toc_packed_size)

        toc_raw = decompress_nexas_huffman(toc_encoded, count * TOC_ENTRY_SIZE)
        entries: List[PacEntry] = []
        by_lower: Dict[str, PacEntry] = {}
        for idx in range(count):
            base = idx * TOC_ENTRY_SIZE
            raw_name = toc_raw[base : base + TOC_NAME_BYTES]
            name = decode_entry_name(raw_name).replace("\\", "/")
            offset, unpacked_size, packed_size = struct.unpack_from("<III", toc_raw, base + TOC_NAME_BYTES)
            if offset < 12 or offset + packed_size > toc_start:
                raise ValueError(
                    f"Entry {name!r} slice [{offset}:{offset + packed_size}] out of bounds in {self.path.name}"
                )
            ent = PacEntry(name, raw_name, offset, unpacked_size, packed_size)
            entries.append(ent)
            by_lower[name.lower()] = ent

        self.magic = magic
        self.pack_type = pack_type
        self.toc_start = toc_start
        self.entries = entries
        self.by_lower = by_lower

    def read_entry_raw_slice(self, entry: PacEntry) -> bytes:
        with self.path.open("rb") as fh:
            fh.seek(entry.offset)
            return fh.read(entry.packed_size)

    def read_entry(self, entry: PacEntry) -> bytes:
        payload = self.read_entry_raw_slice(entry)
        return decompress_payload(payload, self.pack_type, entry.unpacked_size)


def looks_like_nexas_pac(path: Path) -> bool:
    try:
        if path.is_symlink() or not path.is_file():
            return False
        size = path.stat().st_size
        if size < 16:
            return False
        with path.open("rb") as fh:
            magic, count, pack_type = struct.unpack_from("<4sII", fh.read(12), 0)
        return magic in MAGIC_VALID and count <= MAX_ENTRIES and pack_type in (0, 3, 4, 7)
    except OSError:
        return False


def discover_pac_archives(game_dir: Path) -> List[Tuple[str, Path]]:
    """Return sorted list of `(rel_path, abs_path)` for all valid NeXAS .pac files under `game_dir`."""
    base = game_dir.resolve()
    found: List[Tuple[str, Path]] = []
    for root, dirs, files in os.walk(base):
        dirs[:] = sorted(
            d
            for d in dirs
            if not d.startswith(".")
            and d.lower() not in SKIP_DIR_NAMES
            and not os.path.islink(os.path.join(root, d))
        )
        for fname in sorted(files, key=lambda s: s.lower()):
            if fname.startswith(".") or not fname.lower().endswith(".pac"):
                continue
            full = Path(root) / fname
            if not looks_like_nexas_pac(full):
                continue
            rel = full.relative_to(base).as_posix()
            found.append((rel, full))
    found.sort(key=lambda item: item[0].lower())
    return found


def discover_loose_script_files(game_dir: Path) -> List[Tuple[str, Path]]:
    """Return sorted list of `(rel_path, abs_path)` for loose .binu8/.bin/.lngt files under `game_dir`."""
    base = game_dir.resolve()
    found: List[Tuple[str, Path]] = []
    for root, dirs, files in os.walk(base):
        dirs[:] = sorted(
            d
            for d in dirs
            if not d.startswith(".")
            and d.lower() not in SKIP_DIR_NAMES
            and not os.path.islink(os.path.join(root, d))
        )
        for fname in sorted(files, key=lambda s: s.lower()):
            low = fname.lower()
            if fname.startswith(".") or low.endswith(".bak"):
                continue
            if not (low.endswith(BIN_SCRIPT_EXTS) or low.endswith(LNGT_EXTS)):
                continue
            full = Path(root) / fname
            if full.is_symlink() or not full.is_file():
                continue
            rel = full.relative_to(base).as_posix()
            found.append((rel, full))
    found.sort(key=lambda item: item[0].lower())
    return found


def build_pac_bytes(
    entries: List[Tuple[str, bytes]],
    pack_type: Optional[int] = None,
    magic: bytes = MAGIC_PACF,
) -> bytes:
    """Build a complete NeXAS PACF archive from `(entry_name, raw_bytes)` pairs."""
    if not entries:
        raise ValueError("Cannot build empty NeXAS PACF archive")
    if len(entries) > MAX_ENTRIES:
        raise ValueError(f"Entry count exceeds NeXAS safety limit: {len(entries)}")
    if pack_type is None:
        pack_type = PACK_TYPE_ZSTD if zstd is not None else PACK_TYPE_RAW
    if pack_type == PACK_TYPE_ZSTD and zstd is None:
        raise RuntimeError("zstandard library is required for pack_type=7 (zstd) packing")

    compressor = zstd.ZstdCompressor(level=3) if pack_type == PACK_TYPE_ZSTD else None
    out_chunks: List[bytes] = [struct.pack("<4sII", magic, len(entries), pack_type)]
    toc_parts: List[bytes] = []
    cursor = 12

    for name, raw_data in entries:
        packed_data = compress_payload(raw_data, pack_type, zstd_compressor=compressor)
        out_chunks.append(packed_data)
        toc_parts.append(encode_entry_name(name) + struct.pack("<III", cursor, len(raw_data), len(packed_data)))
        cursor += len(packed_data)

    raw_toc = b"".join(toc_parts)
    encoded_toc = compress_nexas_huffman(raw_toc)
    out_chunks.append(encoded_toc)
    out_chunks.append(struct.pack("<I", len(encoded_toc)))
    return b"".join(out_chunks)


def rebuild_pac_archive_bytes(
    orig: PacArchive,
    modified_entries: Dict[str, bytes],
) -> bytes:
    """Rebuild a modified PACF archive via fast raw-copy for untouched entries.

    `modified_entries` maps lowercase entry name -> new uncompressed entry bytes.
    Preserves original magic, pack_type, entry order, raw 64-byte TOC names, and
    bit-exact compressed slices for every untouched entry.
    """
    pack_type = orig.pack_type
    compressor = zstd.ZstdCompressor(level=3) if (pack_type == PACK_TYPE_ZSTD and zstd is not None) else None

    out_chunks: List[bytes] = [struct.pack("<4sII", orig.magic, len(orig.entries), pack_type)]
    toc_parts: List[bytes] = []
    cursor = 12

    with orig.path.open("rb") as src_fh:
        for ent in orig.entries:
            key = ent.name.lower()
            if key in modified_entries:
                new_raw = modified_entries[key]
                packed_data = compress_payload(new_raw, pack_type, zstd_compressor=compressor)
                unpacked_size = len(new_raw)
                packed_size = len(packed_data)
            else:
                src_fh.seek(ent.offset)
                packed_data = src_fh.read(ent.packed_size)
                unpacked_size = ent.unpacked_size
                packed_size = ent.packed_size

            out_chunks.append(packed_data)
            toc_parts.append(ent.raw_name_bytes + struct.pack("<III", cursor, unpacked_size, packed_size))
            cursor += packed_size

    raw_toc = b"".join(toc_parts)
    encoded_toc = compress_nexas_huffman(raw_toc)
    out_chunks.append(encoded_toc)
    out_chunks.append(struct.pack("<I", len(encoded_toc)))
    return b"".join(out_chunks)


# ============================================================================
# NeXAS .binu8 / .bin Compiled Script & .lngt Language Table Codec
# ============================================================================


def resolve_target_encoding(default_enc: str, is_binu8: bool) -> str:
    raw = (os.environ.get("PAPERCUP_TARGET_ENCODING") or "").strip().lower()
    if not raw or raw == "auto":
        return "utf-8" if is_binu8 else default_enc
    if raw in ("utf-8", "utf8"):
        return "utf-8"
    if raw in ("utf-8-bom", "utf8-bom", "utf-8-sig"):
        return "utf-8-bom"
    if raw in ("gbk", "cp936", "gb18030"):
        return "gb18030" if raw == "gb18030" else "gbk"
    if raw in ("cp932", "shift_jis", "shift-jis", "sjis"):
        return "cp932"
    if raw in ("utf-16le-bom", "utf-16le", "utf16le"):
        return "utf-16le-bom"
    return default_enc


def _encode_str(text: str, enc: str) -> bytes:
    if enc == "utf-8-bom":
        return text.encode("utf-8")
    if enc == "utf-16le-bom":
        return text.encode("utf-16le")
    return text.encode(enc)


def _decode_cstr(raw: bytes, encoding: str) -> Optional[str]:
    if encoding == "utf-8-bom":
        encoding = "utf-8"
    try:
        return raw.decode(encoding)
    except UnicodeDecodeError:
        if encoding == "utf-8":
            try:
                return raw.decode("cp932")
            except UnicodeDecodeError:
                return None
        if encoding in ("gbk", "gb18030"):
            try:
                return raw.decode("utf-8")
            except UnicodeDecodeError:
                try:
                    return raw.decode("cp932")
                except UnicodeDecodeError:
                    return None
        return None


def _read_cstr_pool(
    data: bytes,
    offset: int,
    count: int,
    limit: int,
    encoding: str,
) -> Optional[Tuple[List[Tuple[int, int, str]], int]]:
    if count < 0 or count > 200000 or offset < 0 or offset > limit:
        return None
    pos = offset
    entries: List[Tuple[int, int, str]] = []
    for _ in range(count):
        if pos >= limit:
            return None
        nul = data.find(b"\x00", pos, limit)
        if nul < 0:
            return None
        text = _decode_cstr(data[pos:nul], encoding)
        if text is None:
            return None
        entries.append((pos, nul, text))
        pos = nul + 1
    return entries, pos


def _read_cstr_pool_raw(
    data: bytes,
    offset: int,
    count: int,
    limit: int,
) -> Optional[Tuple[List[bytes], int]]:
    if count < 0 or count > 200000 or offset < 0 or offset > limit:
        return None
    pos = offset
    raws: List[bytes] = []
    for _ in range(count):
        if pos >= limit:
            return None
        nul = data.find(b"\x00", pos, limit)
        if nul < 0:
            return None
        raws.append(data[pos:nul])
        pos = nul + 1
    return raws, pos


def parse_nexas_bin_script(
    data: bytes,
    is_utf8: bool = True,
    encoding_override: Optional[str] = None,
) -> Optional[Dict[str, object]]:
    """Parse a NeXAS .binu8/.bin file and locate its string pool deterministically."""
    encoding = encoding_override or ("utf-8" if is_utf8 else "cp932")
    total = len(data)
    if total < 8:
        return None

    # Layout 1: 0x1C-byte headered text pool (header_size == 0x1C)
    if total >= HEADER_0X1C_SIZE:
        hdr_size, _ver, code_off, code_cnt, pool_off, pool_cnt, pool_size = struct.unpack_from("<7I", data, 0)
        if (
            hdr_size == HEADER_0X1C_SIZE
            and code_off >= HEADER_0X1C_SIZE
            and code_off + code_cnt * 8 <= total
            and pool_off >= HEADER_0X1C_SIZE
            and pool_off + pool_size <= total
        ):
            parsed = _read_cstr_pool(data, pool_off, pool_cnt, pool_off + pool_size, encoding)
            if parsed is not None and parsed[1] == pool_off + pool_size:
                return {
                    "layout": "header_0x1c",
                    "encoding": encoding,
                    "pool_offset": pool_off,
                    "pool_end": parsed[1],
                    "entries": parsed[0],
                }

    # Layout 2: Chunk-tagged container containing chunk tag 0x1C (tag: u32, size: u32, payload)
    if total >= 12:
        pos = 0
        chunk_ok = True
        found_chunk = None
        chunks_seen = 0
        while pos + 8 <= total and chunks_seen < 64:
            tag, size = struct.unpack_from("<II", data, pos)
            if pos + 8 + size > total or tag == 0 or tag > 0xFFFF:
                chunk_ok = False
                break
            if tag == TEXT_POOL_TAG and size >= 4:
                cnt = struct.unpack_from("<I", data, pos + 8)[0]
                parsed = _read_cstr_pool(data, pos + 12, cnt, pos + 8 + size, encoding)
                if parsed is not None and parsed[1] == pos + 8 + size:
                    found_chunk = {
                        "layout": "chunk_0x1c",
                        "encoding": encoding,
                        "chunk_offset": pos,
                        "pool_offset": pos + 12,
                        "pool_end": pos + 8 + size,
                        "entries": parsed[0],
                    }
            pos += 8 + size
            chunks_seen += 1
        if chunk_ok and pos == total and found_chunk is not None:
            return found_chunk

    # Layout 3: VER\x00 + uint32 version + code_count + code_count*8 + str_count + cstr pool
    if data[:4] == b"VER\x00" and total >= 16:
        code_cnt = struct.unpack_from("<I", data, 8)[0]
        pool_hdr = 12 + code_cnt * 8
        if pool_hdr + 4 <= total:
            str_cnt = struct.unpack_from("<I", data, pool_hdr)[0]
            parsed = _read_cstr_pool(data, pool_hdr + 4, str_cnt, total, encoding)
            if parsed is not None:
                return {
                    "layout": "ver_code_pool",
                    "encoding": encoding,
                    "pool_offset": pool_hdr + 4,
                    "pool_end": parsed[1],
                    "entries": parsed[0],
                }

    # Layout 4: Direct code_count + code_count*8 + str_count + cstr pool
    code_cnt = struct.unpack_from("<I", data, 0)[0]
    pool_hdr = 4 + code_cnt * 8
    if pool_hdr + 4 <= total:
        str_cnt = struct.unpack_from("<I", data, pool_hdr)[0]
        parsed = _read_cstr_pool(data, pool_hdr + 4, str_cnt, total, encoding)
        if parsed is not None:
            return {
                "layout": "direct_code_pool",
                "encoding": encoding,
                "pool_offset": pool_hdr + 4,
                "pool_end": parsed[1],
                "entries": parsed[0],
            }

    return None


def _locate_bin_pool_raw(data: bytes) -> Optional[Dict[str, object]]:
    total = len(data)
    if total < 8:
        return None

    if total >= HEADER_0X1C_SIZE:
        hdr_size, _ver, code_off, code_cnt, pool_off, pool_cnt, pool_size = struct.unpack_from("<7I", data, 0)
        if (
            hdr_size == HEADER_0X1C_SIZE
            and code_off >= HEADER_0X1C_SIZE
            and code_off + code_cnt * 8 <= total
            and pool_off >= HEADER_0X1C_SIZE
            and pool_off + pool_size <= total
        ):
            parsed = _read_cstr_pool_raw(data, pool_off, pool_cnt, pool_off + pool_size)
            if parsed is not None and parsed[1] == pool_off + pool_size:
                return {
                    "layout": "header_0x1c",
                    "pool_offset": pool_off,
                    "pool_end": parsed[1],
                    "raw_entries": parsed[0],
                }

    if total >= 12:
        pos = 0
        chunk_ok = True
        found_chunk = None
        chunks_seen = 0
        while pos + 8 <= total and chunks_seen < 64:
            tag, size = struct.unpack_from("<II", data, pos)
            if pos + 8 + size > total or tag == 0 or tag > 0xFFFF:
                chunk_ok = False
                break
            if tag == TEXT_POOL_TAG and size >= 4:
                cnt = struct.unpack_from("<I", data, pos + 8)[0]
                parsed = _read_cstr_pool_raw(data, pos + 12, cnt, pos + 8 + size)
                if parsed is not None and parsed[1] == pos + 8 + size:
                    found_chunk = {
                        "layout": "chunk_0x1c",
                        "chunk_offset": pos,
                        "pool_offset": pos + 12,
                        "pool_end": pos + 8 + size,
                        "raw_entries": parsed[0],
                    }
            pos += 8 + size
            chunks_seen += 1
        if chunk_ok and pos == total and found_chunk is not None:
            return found_chunk

    if data[:4] == b"VER\x00" and total >= 16:
        code_cnt = struct.unpack_from("<I", data, 8)[0]
        pool_hdr = 12 + code_cnt * 8
        if pool_hdr + 4 <= total:
            str_cnt = struct.unpack_from("<I", data, pool_hdr)[0]
            parsed = _read_cstr_pool_raw(data, pool_hdr + 4, str_cnt, total)
            if parsed is not None:
                return {
                    "layout": "ver_code_pool",
                    "pool_offset": pool_hdr + 4,
                    "pool_end": parsed[1],
                    "raw_entries": parsed[0],
                }

    code_cnt = struct.unpack_from("<I", data, 0)[0]
    pool_hdr = 4 + code_cnt * 8
    if pool_hdr + 4 <= total:
        str_cnt = struct.unpack_from("<I", data, pool_hdr)[0]
        parsed = _read_cstr_pool_raw(data, pool_hdr + 4, str_cnt, total)
        if parsed is not None:
            return {
                "layout": "direct_code_pool",
                "pool_offset": pool_hdr + 4,
                "pool_end": parsed[1],
                "raw_entries": parsed[0],
            }

    return None


def rebuild_bin_file(
    data: bytes,
    updates: Dict[int, Tuple[str, str]],
    is_binu8: bool,
) -> Tuple[bytes, int]:
    """Patch string slots in a NeXAS .binu8/.bin binary, returning `(new_bytes, changed_slots)`."""
    located = _locate_bin_pool_raw(data)
    if located is None:
        raise ValueError("Unable to locate NeXAS text pool in binary script")
    raw_entries: List[bytes] = list(located["raw_entries"])  # type: ignore[arg-type]
    enc = resolve_target_encoding("utf-8" if is_binu8 else "cp932", is_binu8=is_binu8)

    changed_slots = 0
    for idx, (source_text, target_text) in updates.items():
        if idx < 0 or idx >= len(raw_entries):
            raise IndexError(f"String pool index {idx} out of range (pool size {len(raw_entries)})")
        if target_text == source_text:
            continue
        unescaped = target_text.replace("\\n", "\n")
        encoded = _encode_str(unescaped, enc)
        if b"\x00" in encoded:
            raise ValueError(f"Encoded text for slot {idx} contains embedded NUL byte")
        raw_entries[idx] = encoded
        changed_slots += 1

    if changed_slots == 0:
        return data, 0

    new_pool = b"".join(entry + b"\x00" for entry in raw_entries)
    pool_offset = int(located["pool_offset"])  # type: ignore[arg-type]
    pool_end = int(located["pool_end"])  # type: ignore[arg-type]
    prefix = bytearray(data[:pool_offset])
    suffix = data[pool_end:]

    if located["layout"] == "header_0x1c":
        struct.pack_into("<I", prefix, 24, len(new_pool))
    elif located["layout"] == "chunk_0x1c":
        chunk_off = int(located["chunk_offset"])  # type: ignore[arg-type]
        struct.pack_into("<I", prefix, chunk_off + 4, 4 + len(new_pool))

    return bytes(prefix) + new_pool + suffix, changed_slots


def decode_lngt_file(raw: bytes, encoding_override: Optional[str] = None) -> Tuple[str, str, str]:
    """Decode .lngt bytes, returning `(text, encoding_name, newline_style)`."""
    if raw.startswith(b"\xef\xbb\xbf"):
        text = raw[3:].decode("utf-8")
        enc = "utf-8-bom"
    elif raw.startswith(b"\xff\xfe"):
        text = raw[2:].decode("utf-16le")
        enc = "utf-16le-bom"
    elif encoding_override and encoding_override not in ("utf-8", "utf-8-bom", "utf-16le-bom"):
        try:
            text = raw.decode(encoding_override)
            enc = encoding_override
        except UnicodeDecodeError:
            try:
                text = raw.decode("utf-8")
                enc = "utf-8"
            except UnicodeDecodeError:
                text = raw.decode("cp932")
                enc = "cp932"
    else:
        try:
            text = raw.decode("utf-8")
            enc = "utf-8"
        except UnicodeDecodeError:
            text = raw.decode("cp932")
            enc = "cp932"
    nl = "\r\n" if "\r\n" in text else "\n"
    return text, enc, nl


def rebuild_lngt_file(
    raw: bytes,
    updates: Dict[int, Tuple[str, str]],
) -> Tuple[bytes, int]:
    """Patch .lngt lines while preserving BOM, line endings, blank lines, and trailing blank lines."""
    text, orig_enc, nl = decode_lngt_file(raw)

    trailing_nl_count = 0
    pos = len(text)
    nl_len = len(nl)
    while pos >= nl_len and text[pos - nl_len : pos] == nl:
        trailing_nl_count += 1
        pos -= nl_len

    core_text = text[:pos]
    lines = core_text.split(nl) if core_text or trailing_nl_count == 0 else []

    changed_slots = 0
    for line_no, (source_text, target_text) in updates.items():
        idx = line_no - 1
        if idx < 0 or idx >= len(lines):
            raise IndexError(f".lngt line {line_no} out of range (total lines {len(lines)})")
        if target_text == source_text:
            continue
        if "\n" in target_text or "\r" in target_text:
            raise ValueError(f".lngt line {line_no} replacement contains raw newline")
        lines[idx] = target_text
        changed_slots += 1

    if changed_slots == 0:
        return raw, 0

    rebuilt_text = nl.join(lines) + (nl * trailing_nl_count)
    target_enc = resolve_target_encoding(orig_enc, is_binu8=False)
    if target_enc == "utf-8-bom":
        return b"\xef\xbb\xbf" + rebuilt_text.encode("utf-8"), changed_slots
    if target_enc == "utf-16le-bom":
        return b"\xff\xfe" + rebuilt_text.encode("utf-16le"), changed_slots
    return rebuilt_text.encode(target_enc), changed_slots


def collect_toc_jump_targets_from_names(names: Iterable[str]) -> Set[str]:
    """Build normalized set of all archive/loose filenames, relative paths, and extensionless stems."""
    targets: Set[str] = set()
    for raw in names:
        rel = str(raw or "").replace("\\", "/").strip()
        if not rel:
            continue
        fname = os.path.basename(rel)
        stem = os.path.splitext(fname)[0]
        rel_no_ext = os.path.splitext(rel)[0]
        for cand in (fname, stem, rel, rel_no_ext):
            cleaned = cand.strip().casefold()
            if cleaned:
                targets.add(cleaned)
    return targets


def is_translatable_bin_string(text: str, toc_targets: Set[str]) -> bool:
    stripped = text.strip()
    if not stripped:
        return False
    if stripped.casefold() in toc_targets:
        return False
    norm_slash = stripped.replace("\\", "/").casefold()
    if norm_slash in toc_targets or os.path.splitext(norm_slash)[0] in toc_targets:
        return False
    if ASSET_EXT_RE.search(stripped):
        return False
    if WIDGET_LOOKUP_RE.search(stripped):
        return False
    if PURE_ASCII_IDENT_RE.match(stripped) and " " not in stripped:
        return False
    if ONLY_CONTROL_OR_PUNCT_RE.match(stripped):
        return False
    if HAS_CJK_OR_KANA_RE.search(stripped):
        return True
    if " " in stripped and any(ch.isalpha() for ch in stripped):
        return True
    return False


def is_translatable_lngt_line(raw_line: str, toc_targets: Set[str]) -> bool:
    stripped = raw_line.strip()
    if not stripped:
        return False
    if stripped.casefold() in toc_targets or ASSET_EXT_RE.search(stripped):
        return False
    if WIDGET_LOOKUP_RE.search(stripped):
        return False
    return True


def escape_source_line(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\\n")

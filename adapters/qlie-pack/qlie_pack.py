"""QLIE / IMOSURUME FilePackVer3.1 / HashVer1.4 streaming reader & additive writer.

Pure Python standard library implementation:
- Streaming index & on-demand entry decryption (obf 0/1/2) + 1PC/BPE decompression.
- Additive FilePackVer3.1 overlay writer with rebuilt HashVer1.4 buckets stored in a
  literal-only 1PC/BPE stream (zero full-archive repacking, zero original mutation).
- Path normalization, traversal/symlink guards, and dynamic next-pack slot discovery.
"""

from __future__ import annotations

import os
from pathlib import Path
import re
import struct
import sys
from typing import Callable, Dict, Iterable, List, Optional, Tuple

sys.dont_write_bytecode = True

M32 = 0xFFFFFFFF

HEAD_SIZE = 28
KEY_SIZE = 1060
HASH_HEAD_SIZE = 68
ENTRY_SIZE = 28
HEAD_MAGIC = b"FilePackVer3.1\x00\x00"
HASH_MAGIC = b"HashVer1.4"
BPE_MAGIC = b"1PC\xff"
# Standard QLIE FilePackVer3.1 engine signature & keyfile seed name (engine constants)
KEY_SIG = b"8hr48uky,8ugi8ewra4g8d5vbf5hb5s6"
QLIE_V31_KEYFILE_NAME = "pack_keyfile_kfueheish15538fa9or.key"

_NUMERIC_PACK_RE = re.compile(r"^([a-z_]*?)(\d+)\.pack$", re.IGNORECASE)


def u32(x: int) -> int:
    return x & M32


def dup(x: int) -> int:
    x &= M32
    return x | (x << 32)


def add16(a: int, b: int) -> int:
    r = 0
    for i in range(4):
        lane = (((a >> (i * 16)) & 0xFFFF) + ((b >> (i * 16)) & 0xFFFF)) & 0xFFFF
        r |= lane << (i * 16)
    return r


def add32(a: int, b: int) -> int:
    return u32(u32(a) + u32(b)) | (u32(u32(a >> 32) + u32(b >> 32)) << 32)


def rot32(x: int, n: int) -> int:
    a = u32((u32(x) << n) | (u32(x) >> (32 - n)))
    b = u32((u32(x >> 32) << n) | (u32(x >> 32) >> (32 - n)))
    return a | (b << 32)


def _s16(v: int) -> int:
    v &= 0xFFFF
    return v - 0x10000 if v >= 0x8000 else v


def hash_bytes(data: bytes) -> int:
    v = 0
    c = 0
    for i in range(0, len(data) - 7, 8):
        c = add16(c, dup(0xA35793A7))
        v = rot32(add16(v, struct.unpack_from("<Q", data, i)[0] ^ c), 3)
    p1 = _s16(v)
    p2 = _s16(v >> 32)
    p3 = _s16(v >> 16)
    p4 = _s16(v >> 48)
    return u32(p1 * p2 + p3 * p4)


def archive_key(key256: bytes) -> int:
    return hash_bytes(key256) & 0x0FFFFFFF


def chain(data: bytes, key: int, decrypt: bool) -> bytes:
    ba = bytearray(data)
    state = dup(u32(key + len(data)) ^ 0xFEC9753E)
    acc = dup(0xA73C5F9D)
    inc = dup(0xCE24F523)
    for i in range(0, len(ba) - 7, 8):
        original = struct.unpack_from("<Q", ba, i)[0]
        acc = add32(acc, inc) ^ state
        out = original ^ acc
        struct.pack_into("<Q", ba, i, out)
        state = out if decrypt else original
    return bytes(ba)


def name_crypt(name_bytes: bytes, count: int, key: int) -> bytes:
    ba = bytearray(name_bytes)
    key ^= key >> 16
    key = (key ^ (count ^ 0x3E13) ^ (count * count)) & 0xFFFF
    state = key
    for i in range(count):
        state = (i + (state << 3) + key) & 0xFFFF
        ch = (ba[i * 2] | (ba[i * 2 + 1] << 8)) ^ state
        ba[i * 2] = ch & 0xFF
        ba[i * 2 + 1] = (ch >> 8) & 0xFF
    return bytes(ba)


def seed_arr(count: int, seed: int, mode2: bool) -> List[int]:
    a: List[int] = []
    m = 2323117171 if mode2 else 2381452337
    x = 0x8A77F473 if mode2 else 0x8DF21431
    for _ in range(count):
        prod = m * u32(seed ^ x)
        seed = u32((prod >> 32) + prod)
        a.append(seed)
    return a


def file_key(name: str, length: int, key: int, mode2: bool) -> List[int]:
    first = 8845282 if mode2 else 8779058
    second = 4470769 if mode2 else 3405377
    for i, ch in enumerate(name):
        first = u32(first + ((ord(ch) & 0xFFFF) << (i & 7)))
        second ^= first
    if mode2:
        seed = u32(
            second
            + (
                key
                ^ u32(13 * (length & 0xFFFFFF) + length + first + (first ^ length ^ 0x56E213))
            )
        )
    else:
        seed = u32(
            (
                key
                ^ u32(7 * (length & 0xFFFFFF) + length + first + (first ^ length ^ 0x8F32DC))
            )
            + second
        )
    return seed_arr(64, u32((13 if mode2 else 9) * (seed & 0xFFFFFF)), mode2)


def _feedback(mixed: int, plain: int) -> int:
    s = 0
    for i in range(8):
        b = (((mixed >> (8 * i)) & 0xFF) + ((plain >> (8 * i)) & 0xFF)) & 0xFF
        s |= b << (8 * i)
    x = s ^ plain
    shifted = u32(u32(x) << 1) | (u32(u32(x >> 32) << 1) << 32)
    return add16(shifted, plain)


def common_table(keyfile: bytes) -> bytes:
    if len(keyfile) < 80:
        raise ValueError("QLIE pack_keyfile must be at least 80 bytes")
    a = [
        u32((i + 7) * u32(-(i + 3))) if i % 3 != 0 else (i + 7) * (i + 3)
        for i in range(256)
    ]
    p = keyfile[49] % 0x49 + 128
    step = keyfile[79] % 7 + 7
    raw = bytearray()
    for v in a:
        raw += struct.pack("<I", v)
    kl = len(keyfile)
    for i in range(1024):
        p = (p + step) % kl
        raw[i] ^= keyfile[p]
    return bytes(raw)


def transform_entry(
    data: bytes,
    name: str,
    akey: int,
    mode: int,
    common_source: Optional[bytes] = None,
    encrypting: bool = False,
    key_length: Optional[int] = None,
) -> bytes:
    if mode not in (1, 2):
        return data
    key_len = len(data) if key_length is None else key_length
    key_name = name
    if mode == 1 and "pack_keyfile" in name.lower():
        key_name = QLIE_V31_KEYFILE_NAME
    fk = file_key(key_name, key_len, akey, mode == 2)
    fb = b"".join(struct.pack("<I", v) for v in fk)
    common = common_table(common_source) if mode == 2 else None
    if mode == 2 and common is None:
        raise ValueError("mode=2 entry requires pack_keyfile common_source")
    fb_state = struct.unpack_from("<Q", fb, 24)[0]
    pos = 8 * (fk[13] & 15) if mode == 1 else 8 * (fk[8] & 13)
    out = bytearray(data)
    for o in range(0, len(out) - 7, 8):
        if mode == 1:
            kv = struct.unpack_from("<Q", fb, pos)[0]
        else:
            kv = (
                struct.unpack_from("<Q", fb, 8 * (pos & 15))[0]
                ^ struct.unpack_from("<Q", common, 8 * (pos & 127))[0]
            )
        mixed = add32(fb_state ^ kv, kv)
        original = struct.unpack_from("<Q", out, o)[0]
        output = original ^ mixed
        struct.pack_into("<Q", out, o, output)
        fb_state = _feedback(mixed, original if encrypting else output)
        pos = (pos + 8) & 127 if mode == 1 else (pos + 1) & 127
    return bytes(out)


def bpe_decode(inp: bytes, expected: int) -> bytes:
    if len(inp) < 12 or inp[0:4] != BPE_MAGIC:
        raise ValueError("invalid 1PC/BPE header")
    if struct.unpack_from("<I", inp, 8)[0] != expected:
        raise ValueError("BPE declared size mismatch")
    flags = struct.unpack_from("<I", inp, 4)[0]
    pos = 12
    out = bytearray()
    table = [(0, 0)] * 256
    total = len(inp)
    while pos < total:
        ix = 0
        while ix < 256:
            if pos >= total:
                raise ValueError("truncated 1PC/BPE table")
            c = inp[pos]
            pos += 1
            literals = c - 127 if c > 127 else 0
            pairs = 1 if c > 127 else c + 1
            for _ in range(literals):
                if ix >= 256:
                    break
                table[ix] = (ix, 0)
                ix += 1
            j = 0
            while j < pairs and ix < 256:
                if pos >= total:
                    raise ValueError("truncated 1PC/BPE pair")
                l = inp[pos]
                pos += 1
                r = 0
                if l != ix:
                    if pos >= total:
                        raise ValueError("truncated 1PC/BPE pair rhs")
                    r = inp[pos]
                    pos += 1
                table[ix] = (l, r)
                ix += 1
                j += 1
        if flags & 1:
            if pos + 2 > total:
                raise ValueError("truncated 1PC/BPE u16 block header")
            length = struct.unpack_from("<H", inp, pos)[0]
            pos += 2
        else:
            if pos + 4 > total:
                raise ValueError("truncated 1PC/BPE u32 block header")
            length = struct.unpack_from("<I", inp, pos)[0]
            pos += 4
        if pos + length > total:
            raise ValueError("truncated 1PC/BPE block payload")
        stack: List[int] = []
        consumed = 0
        while consumed < length or stack:
            if stack:
                v = stack.pop()
            else:
                v = inp[pos + consumed]
                consumed += 1
            if v == table[v][0]:
                out.append(v)
            else:
                stack.append(table[v][1])
                stack.append(table[v][0])
            if len(out) > expected:
                raise ValueError("BPE output overrun")
        pos += length
    if len(out) != expected:
        raise ValueError(f"BPE output size {len(out)} != {expected}")
    return bytes(out)


def bpe_encode_literal(data: bytes) -> bytes:
    """Emit a 1PC/BPE container with an identity table (literal blocks, exact roundtrip)."""
    out = bytearray(BPE_MAGIC)
    out += struct.pack("<I", 1)  # flags: u16 block lengths
    out += struct.pack("<I", len(data))
    out += bytes([0xFF, 0x80])  # 128 literal slots (0..127) + 1 identity pair (128)
    out += bytes([0x7E])  # 127 identity pairs (129..255)
    out += bytes(range(0x81, 0x100))
    if not data:
        out += struct.pack("<H", 0)
        return bytes(out)
    pos = 0
    while pos < len(data):
        chunk = data[pos : pos + 0xFFFF]
        out += struct.pack("<H", len(chunk))
        out += chunk
        pos += len(chunk)
    return bytes(out)


def normalize_rel_path(raw: str) -> str:
    cleaned = str(raw or "").replace("\\", "/").strip()
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    cleaned = cleaned.lstrip("/")
    if not cleaned:
        return ""
    parts: List[str] = []
    for part in cleaned.split("/"):
        if not part or part == ".":
            continue
        if part == "..":
            raise ValueError(f"Path traversal segment not allowed: {raw!r}")
        if ":" in part:
            raise ValueError(f"Drive/stream specifier not allowed: {raw!r}")
        parts.append(part)
    return "/".join(parts)


class Entry(dict):
    __getattr__ = dict.__getitem__


def looks_like_qlie_pack(path: str | os.PathLike[str]) -> bool:
    try:
        p = Path(path)
        if p.is_symlink() or not p.is_file():
            return False
        with p.open("rb") as f:
            f.seek(0, 2)
            if f.tell() < HEAD_SIZE + KEY_SIZE:
                return False
            f.seek(-HEAD_SIZE, 2)
            return f.read(16) == HEAD_MAGIC
    except OSError:
        return False


def read_archive(path: str | os.PathLike[str]) -> Dict[str, object]:
    p = Path(path)
    with p.open("rb") as f:
        f.seek(0, 2)
        size = f.tell()
        if size < HEAD_SIZE + KEY_SIZE:
            raise ValueError(f"archive too small: {size}")
        f.seek(size - HEAD_SIZE)
        head = f.read(HEAD_SIZE)
        if head[:16] != HEAD_MAGIC:
            raise ValueError(f"not FilePackVer3.1: {head[:16]!r}")
        count = struct.unpack_from("<I", head, 16)[0]
        table = struct.unpack_from("<Q", head, 20)[0]
        f.seek(size - HEAD_SIZE - KEY_SIZE)
        key = f.read(KEY_SIZE)
        hash_size = struct.unpack_from("<I", key, 32)[0]
        hash_at = size - HEAD_SIZE - KEY_SIZE - hash_size
        if hash_at < 0 or table > hash_at:
            raise ValueError("invalid QLIE trailer layout")
        f.seek(hash_at)
        hh = f.read(HASH_HEAD_SIZE)
        if hh[:10] != HASH_MAGIC:
            raise ValueError(f"bad HashVer1.4 header {hh[:10]!r}")
        akey = archive_key(key[36:292])
        if chain(key[:32], akey, True) != KEY_SIG:
            raise ValueError("bad pack key signature")
        if struct.unpack_from("<I", hh, 20)[0] != count:
            raise ValueError("entry count mismatch")
        f.seek(table)
        entries: List[Entry] = []
        for _ in range(count):
            raw_n = f.read(2)
            if len(raw_n) < 2:
                raise ValueError("truncated entry name length")
            n = struct.unpack("<H", raw_n)[0]
            raw_name_bytes = f.read(n * 2)
            if len(raw_name_bytes) < n * 2:
                raise ValueError("truncated entry name")
            name = name_crypt(raw_name_bytes, n, akey).decode("utf-16-le")
            raw_meta = f.read(ENTRY_SIZE)
            if len(raw_meta) < ENTRY_SIZE:
                raise ValueError("truncated entry metadata")
            off, stored, orig, comp, obf, h = struct.unpack("<QIIIII", raw_meta)
            entries.append(
                Entry(
                    name=name,
                    offset=off,
                    stored=stored,
                    original=orig,
                    compressed=comp,
                    obfuscated=obf,
                    hash=h,
                )
            )
    return {
        "path": str(p),
        "size": size,
        "key": key,
        "akey": akey,
        "entries": entries,
        "table": table,
        "hash_at": hash_at,
    }


def _read_at(path: str, off: int, n: int) -> bytes:
    with open(path, "rb") as f:
        f.seek(off)
        return f.read(n)


def load_entries(
    path: str | os.PathLike[str],
) -> Tuple[Dict[str, object], Dict[str, Callable[[], bytes]]]:
    """Return (archive_meta, {posix_entry_name: lazy_bytes_reader})."""
    a = read_archive(path)
    arc_path = str(a["path"])
    akey = int(a["akey"])
    entries: List[Entry] = a["entries"]  # type: ignore[assignment]

    keyfile_entry: Optional[Entry] = None
    for e in entries:
        if "pack_keyfile" in str(e["name"]).lower():
            keyfile_entry = e
            break

    common_cache: List[Optional[bytes]] = [None]

    def get_common() -> Optional[bytes]:
        if common_cache[0] is not None or keyfile_entry is None:
            return common_cache[0]
        raw = _read_at(arc_path, keyfile_entry["offset"], keyfile_entry["stored"])
        if hash_bytes(raw) != keyfile_entry["hash"]:
            raise ValueError("keyfile stored hash mismatch")
        if keyfile_entry["obfuscated"]:
            raw = transform_entry(
                raw,
                keyfile_entry["name"],
                akey,
                keyfile_entry["obfuscated"],
                key_length=keyfile_entry["stored"],
            )
        if keyfile_entry["compressed"]:
            raw = bpe_decode(raw, keyfile_entry["original"])
        common_cache[0] = raw
        return raw

    def reader(e: Entry) -> Callable[[], bytes]:
        def _get() -> bytes:
            stored = _read_at(arc_path, e["offset"], e["stored"])
            if hash_bytes(stored) != e["hash"]:
                raise ValueError(f"stored hash mismatch: {e['name']}")
            payload = stored
            if e["obfuscated"]:
                payload = transform_entry(
                    payload,
                    e["name"],
                    akey,
                    e["obfuscated"],
                    get_common() if e["obfuscated"] == 2 else None,
                    key_length=e["stored"],
                )
            if e["compressed"]:
                payload = bpe_decode(payload, e["original"])
            elif len(payload) != e["original"]:
                raise ValueError(f"{e['name']} decoded size mismatch")
            return payload

        return _get

    mapping: Dict[str, Callable[[], bytes]] = {}
    for e in entries:
        posix = str(e["name"]).replace("\\", "/")
        mapping[posix] = reader(e)
    return a, mapping


def build_hash_data(names: Iterable[str]) -> bytes:
    name_list = list(names)
    buckets: List[List[Tuple[str, int, int]]] = [[] for _ in range(256)]
    for i, n in enumerate(name_list):
        h = 0
        for c in range(1, len(n) + 1):
            h = (((ord(n[c - 1]) << (c & 7)) + h) & 0x3FFFFFFF) & 0xFFFFFFFF
        bucket = ((h & 0xFFFF) + (h >> 8) + (h >> 16)) & 0xFFFFFFFF
        buckets[bucket % 256].append((n, h, i))
    out = bytearray()
    for b in buckets:
        out += struct.pack("<I", len(b))
        for name, h, idx in b:
            nb = name.encode("utf-16-le")
            out += struct.pack("<H", len(nb) // 2) + nb
            out += struct.pack("<Q", idx * 4) + struct.pack("<I", h)
    for i in range(len(name_list)):
        out += struct.pack("<I", i)
    return bytes(out)


def build_hash_section(names: Iterable[str]) -> bytes:
    name_list = list(names)
    plain = build_hash_data(name_list)
    packed = bpe_encode_literal(plain)
    if bpe_decode(packed, len(plain)) != plain:
        raise RuntimeError("1PC/BPE literal hash roundtrip verification failed")
    enc = chain(packed, 0x0428, False)
    if chain(enc, 0x0428, True) != packed:
        raise RuntimeError("HashVer1.4 chain roundtrip verification failed")
    head = bytearray(HASH_HEAD_SIZE)
    head[0 : len(HASH_MAGIC)] = HASH_MAGIC
    struct.pack_into("<I", head, 16, 256)
    struct.pack_into("<I", head, 20, len(name_list))
    struct.pack_into("<I", head, 24, len(name_list) * 4)
    struct.pack_into("<I", head, 28, len(enc))
    struct.pack_into("<I", head, 32, 1)
    struct.pack_into("<I", head, 36, 4)
    return bytes(head) + enc


def build_synthetic_key_block(key256: Optional[bytes] = None) -> Tuple[bytes, int]:
    """Create a valid 1060-byte QLIE FilePackVer3.1 key block (used by synthetic fixtures)."""
    if key256 is None:
        key256 = bytes(((i * 37 + 19) & 0xFF) for i in range(256))
    if len(key256) != 256:
        raise ValueError("key256 must be exactly 256 bytes")
    akey = archive_key(key256)
    kb = bytearray(KEY_SIZE)
    kb[0:32] = chain(KEY_SIG, akey, False)
    kb[36:292] = key256
    return bytes(kb), akey


def make_entry(
    name: str,
    payload: bytes,
    *,
    obfuscated: int = 0,
    compressed: int = 0,
    akey: int = 0,
    common_source: Optional[bytes] = None,
) -> Dict[str, object]:
    raw_name = name.replace("/", "\\")
    original_len = len(payload)
    stored = bpe_encode_literal(payload) if compressed else payload
    if obfuscated:
        stored = transform_entry(
            stored,
            raw_name,
            akey,
            obfuscated,
            common_source=common_source if obfuscated == 2 else None,
            encrypting=True,
            key_length=len(stored),
        )
    return {
        "raw_name": raw_name,
        "stored": stored,
        "original": original_len,
        "compressed": 1 if compressed else 0,
        "obfuscated": obfuscated,
        "hash": hash_bytes(stored),
    }


def write_pack_from_key_block(
    key_block_bytes: bytes,
    akey: int,
    entries: List[Dict[str, object]],
    out_path: str | os.PathLike[str],
) -> Dict[str, int]:
    key_block = bytearray(key_block_bytes)
    blobs: List[bytes] = []
    offset = 0
    table = bytearray()
    for e in entries:
        stored = bytes(e["stored"])  # type: ignore[arg-type]
        raw_name = str(e["raw_name"])
        blobs.append(stored)
        table += struct.pack("<H", len(raw_name))
        table += name_crypt(raw_name.encode("utf-16-le"), len(raw_name), akey)
        table += struct.pack(
            "<QIIIII",
            offset,
            len(stored),
            int(e["original"]),  # type: ignore[arg-type]
            int(e["compressed"]),  # type: ignore[arg-type]
            int(e["obfuscated"]),  # type: ignore[arg-type]
            int(e["hash"]),  # type: ignore[arg-type]
        )
        offset += len(stored)
    table_offset = offset

    hash_section = build_hash_section([str(e["raw_name"]) for e in entries])
    struct.pack_into("<I", key_block, 32, len(hash_section))

    head = bytearray(HEAD_MAGIC)
    head += struct.pack("<I", len(entries))
    head += struct.pack("<Q", table_offset)

    payload = b"".join(blobs) + bytes(table) + hash_section + bytes(key_block) + bytes(head)
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out.parent / f".{out.name}.{os.getpid()}.tmp"
    try:
        tmp_path.write_bytes(payload)
        os.replace(tmp_path, out)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
    return {"entries": len(entries), "bytes": len(payload)}


def build_pack(
    source_pack: str | os.PathLike[str],
    entries: List[Dict[str, object]],
    out_path: str | os.PathLike[str],
) -> Dict[str, int]:
    """Write a FilePackVer3.1 overlay archive borrowing the key block from source_pack."""
    meta = read_archive(source_pack)
    return write_pack_from_key_block(
        bytes(meta["key"]),  # type: ignore[arg-type]
        int(meta["akey"]),  # type: ignore[arg-type]
        entries,
        out_path,
    )


def pack_order_key(filename: str) -> Tuple[int, int, str]:
    base = os.path.basename(filename).lower()
    m = _NUMERIC_PACK_RE.match(base)
    if m:
        return (0, int(m.group(2)), base)
    digits = "".join(ch for ch in base if ch.isdigit())
    if digits:
        return (1, int(digits), base)
    return (2, 0, base)


def _count_qlie_packs(directory: Path) -> int:
    try:
        return sum(
            1
            for child in directory.iterdir()
            if child.name.lower().endswith(".pack") and looks_like_qlie_pack(child)
        )
    except OSError:
        return 0


def resolve_qlie_game_root(game_dir: Path) -> Tuple[Path, Path]:
    """Resolve (engine_root, pack_dir) supporting both <root>/GameData/*.pack and nested layouts.

    Ranks candidate roots by valid FilePackVer3.1 archive count so a readback sandbox
    holding a single staged overlay at root never shadows the real nested game directory.
    """
    base = Path(game_dir).resolve()
    if not base.is_dir():
        raise FileNotFoundError(f"Game directory does not exist: {base}")

    candidates: List[Tuple[int, int, Path, Path]] = []

    def probe_root(root: Path, depth: int) -> None:
        gd = root / "GameData"
        if gd.is_dir() and not gd.is_symlink():
            cnt = _count_qlie_packs(gd)
            if cnt > 0:
                candidates.append((cnt, -depth, root, gd))
        root_cnt = _count_qlie_packs(root)
        if root_cnt > 0:
            candidates.append((root_cnt, -(depth + 1), root, root))

    probe_root(base, 0)
    try:
        for child in sorted(base.iterdir(), key=lambda p: p.name.lower()):
            if child.name.startswith(".") or child.is_symlink() or not child.is_dir():
                continue
            probe_root(child, 1)
    except OSError:
        pass

    if not candidates:
        raise FileNotFoundError(f"No QLIE FilePackVer3.1 (.pack) archives found under {base}")

    candidates.sort(key=lambda item: (item[0], item[1], -len(str(item[2]))), reverse=True)
    _, _, engine_root, pack_dir = candidates[0]
    return engine_root, pack_dir


def compute_next_overlay_pack_name(pack_dir: Path, explicit_name: str = "") -> str:
    """Compute the next non-colliding numeric overlay pack name (e.g. data8.pack)."""
    explicit = explicit_name.strip()
    if explicit:
        if "/" in explicit or "\\" in explicit or ".." in explicit or not explicit.lower().endswith(".pack"):
            raise ValueError(f"Invalid PAPERCUP_QLIE_PATCH_PACK basename: {explicit!r}")
        return explicit

    prefix = "data"
    max_num = -1
    existing_lower = set()
    if pack_dir.is_dir():
        for child in pack_dir.iterdir():
            if not child.is_file() or not child.name.lower().endswith(".pack"):
                continue
            existing_lower.add(child.name.lower())
            m = _NUMERIC_PACK_RE.match(child.name)
            if m:
                num = int(m.group(2))
                if num > max_num:
                    max_num = num
                    if m.group(1):
                        prefix = m.group(1)

    next_num = max_num + 1 if max_num >= 0 else 1
    candidate = f"{prefix}{next_num}.pack"
    while candidate.lower() in existing_lower:
        next_num += 1
        candidate = f"{prefix}{next_num}.pack"
    return candidate

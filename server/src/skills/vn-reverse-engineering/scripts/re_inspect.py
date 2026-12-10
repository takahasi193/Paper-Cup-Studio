#!/usr/bin/env python3
"""Deterministic static triage helper for Paper Cup `vn_re_inspect`.

Subcommands:
  archive <file>
  pe_overview <exe> [--rtti-filter <kw>] [--max-rtti 40]
  xrefs <exe> [--string <text>] [--api <api_name>] [--va <hex_va>] [--max-hits 40]
  disasm <exe> --va <hex_va> [--max-insns 90] [--neighbors]
"""
import argparse
import collections
import importlib
import json
import math
import os
import re
import struct
import sys
import zipfile
import zlib


def _opt_import(name: str):
    try:
        return importlib.import_module(name), None
    except Exception as ex:  # pragma: no cover
        return None, str(ex)


pefile, PEFILE_ERR = _opt_import("pefile")
capstone, CAPSTONE_ERR = _opt_import("capstone")

IMAGE_SCN_MEM_EXECUTE = 0x20000000
XP3_MAGIC = b"XP3\r\n \n\x1a\x8b\x67\x01"
MAX_CONTAINER_INDEX_BYTES = 64 * 1024 * 1024
MAX_CONTAINER_ENTRIES = 65536
MAX_SAMPLE_ENTRIES = 16
MAX_SAMPLE_HEAD_BYTES = 4096

ILLEGAL_WIN_CHARS_RE = re.compile(r'[\x00-\x1f*?"<>|:]')
DRIVE_PREFIX_RE = re.compile(r"^[A-Za-z]:")

INNER_FORMAT_SIGNATURES = (
    ("PSB\\0", b"PSB\x00"), ("MDF\\0", b"MDF\x00"), ("TJS2100\\0", b"TJS2100\x00"),
    ("\\x1bLua", b"\x1bLua"), ("UnityFS", b"UnityFS"), ("SQLite format 3\\0", b"SQLite format 3\x00"),
    ("OggS", b"OggS"), ("\\x89PNG", b"\x89PNG"), ("RIFF", b"RIFF"),
)

MAGIC_SIGNATURES = (
    ("PNG", b"\x89PNG\r\n\x1a\n"), ("BMP", b"BM"), ("JPG", b"\xff\xd8\xff"), ("OGG", b"OggS"),
    ("ZLIB_BEST", b"\x78\xda"), ("ZLIB_DEF", b"\x78\x9c"), ("ZLIB_FAST", b"\x78\x5e"), ("ZLIB_NONE", b"\x78\x01"),
    ("ZIP", b"PK\x03\x04"), ("ZSTD", b"\x28\xb5\x2f\xfd"), ("LZMA_PROP", b"\x5d\x00\x00"), ("GZIP", b"\x1f\x8b\x08"),
)

KEY_WIN32_APIS = {
    "createfilea", "createfilew", "readfile", "setfilepointer", "setfilepointerex",
    "getfilesize", "getfilesizeex", "getfileattributesa", "getfileattributesw",
    "findfirstfilea", "findfirstfilew", "mapviewoffile", "createfilemappinga", "createfilemappingw",
    "multibytetowidechar", "widechartomultibyte", "textouta", "textoutw", "exttextoutw",
    "getglyphoutlinew", "createfonta", "createfontw", "createfontindirecta", "createfontindirectw",
    "enumfontfamiliesexa", "enumfontfamiliesexw", "getacp", "getsystemdefaultlcid",
    "isdbcsleadbyte", "isdbcsleadbyteex", "loadlibrarya", "loadlibraryw", "getprocaddress",
    "fopen", "wfopen", "_wfopen", "fopen_s", "_wfopen_s", "fread",
}


def shannon_entropy(buf: bytes) -> float:
    if not buf:
        return 0.0
    total = len(buf)
    return round(-sum((c / total) * math.log2(c / total) for c in collections.Counter(buf).values()), 3)


def scan_magic_hits(buf: bytes, base_offset: int, max_per_sig: int = 4):
    hits = []
    for name, sig in MAGIC_SIGNATURES:
        start = count = 0
        while count < max_per_sig:
            idx = buf.find(sig, start)
            if idx < 0:
                break
            if name == "BMP":
                if idx + 6 > len(buf):
                    break
                bmp_size = struct.unpack_from("<I", buf, idx + 2)[0]
                if bmp_size < 54 or bmp_size > 128 * 1024 * 1024:
                    start = idx + 1
                    continue
            hits.append({"magic": name, "offset": base_offset + idx, "hex_offset": hex(base_offset + idx)})
            count += 1
            start = idx + len(sig)
    start = riff_count = 0
    while riff_count < 6:
        idx = buf.find(b"RIFF", start)
        if idx < 0 or idx + 12 > len(buf):
            break
        fourcc = buf[idx + 8 : idx + 12]
        if fourcc in (b"WEBP", b"WAVE"):
            hits.append({"magic": fourcc.decode("ascii"), "offset": base_offset + idx, "hex_offset": hex(base_offset + idx)})
            riff_count += 1
        start = idx + 4
    return sorted(hits, key=lambda h: h["offset"])[:24]


def is_valid_container_entry_name(name: str) -> bool:
    if not name or ILLEGAL_WIN_CHARS_RE.search(name):
        return False
    norm = name.replace("\\", "/").strip()
    if not norm or len(norm) > 260 or DRIVE_PREFIX_RE.match(norm) or norm.startswith("/"):
        return False
    parts = [p for p in norm.split("/") if p and p != "."]
    return bool(parts) and all(p != ".." and len(p) <= 255 and len(p.encode("utf-8", "replace")) <= 255 for p in parts)


def detect_inner_signature(head: bytes):
    if not head:
        return None
    if len(head) >= 3 and head[:2] == b"\xfe\xfe" and head[2] in (0, 1, 2):
        return f"KiriKiri_FEFE(0x{head[2]:02x})"
    for sig_name, magic in INNER_FORMAT_SIGNATURES:
        if head.startswith(magic):
            return sig_name
    return None


def select_diverse_sample_entries(non_empty_entries, limit: int = MAX_SAMPLE_ENTRIES):
    buckets = collections.OrderedDict()
    for item in non_empty_entries:
        buckets.setdefault(item["ext"], []).append(item)
    selected = []
    idx = 0
    while len(selected) < limit:
        progressed = False
        for bucket in buckets.values():
            if idx < len(bucket):
                selected.append(bucket[idx])
                progressed = True
                if len(selected) >= limit:
                    break
        if not progressed:
            break
        idx += 1
    return selected


def iter_xp3_chunks(buf: bytes):
    pos, end = 0, len(buf)
    while pos + 12 <= end:
        magic = buf[pos : pos + 4]
        chunk_size = struct.unpack_from("<Q", buf, pos + 4)[0]
        pos += 12
        if pos + chunk_size > end:
            raise ValueError("Invalid XP3 chunk bounds")
        yield magic, buf[pos : pos + chunk_size]
        pos += chunk_size


def read_xp3_entry_head(f, segments, max_bytes: int = MAX_SAMPLE_HEAD_BYTES) -> bytes:
    parts = []
    remaining = max_bytes
    for seg_flags, seg_off, seg_orig, seg_packed in segments:
        if remaining <= 0:
            break
        if seg_orig <= 0 or seg_packed <= 0:
            continue
        f.seek(seg_off)
        if seg_flags & 1:
            blob = f.read(min(seg_packed, 65536))
            if not blob:
                break
            out = zlib.decompressobj().decompress(blob, remaining)
        else:
            out = f.read(min(seg_orig, seg_packed, remaining))
        if out:
            chunk = out[:remaining]
            parts.append(chunk)
            remaining -= len(chunk)
    return b"".join(parts)[:max_bytes]


def build_inner_profile(container: str, valid_entries, skipped_invalid: int, sample_reader):
    ext_counter = collections.Counter()
    non_empty = []
    for entry in valid_entries:
        ext = os.path.splitext(entry["name"])[1].lower() or "(none)"
        ext_counter[ext] += 1
        if entry["non_empty"]:
            non_empty.append({**entry, "ext": ext})

    sampled = select_diverse_sample_entries(non_empty, MAX_SAMPLE_ENTRIES)
    sig_hits = {}
    for entry in sampled:
        try:
            sig_name = detect_inner_signature(sample_reader(entry))
        except Exception:
            continue
        if sig_name:
            rec = sig_hits.setdefault(sig_name, {"signature": sig_name, "count": 0, "samples": []})
            rec["count"] += 1
            if len(rec["samples"]) < 4:
                rec["samples"].append(entry["name"])

    return {
        "container": container,
        "entry_count": len(valid_entries),
        "skipped_invalid_entries": skipped_invalid,
        "sampled_entries": len(sampled),
        "top_extensions": [
            {"ext": ext_key, "count": cnt}
            for ext_key, cnt in sorted(ext_counter.items(), key=lambda kv: (-kv[1], kv[0]))[:10]
        ],
        "inner_signatures": sorted(sig_hits.values(), key=lambda r: (-r["count"], r["signature"])),
    }


def inspect_xp3_inner_profile(path: str, size: int, head_buf: bytes):
    if size < 19 or not head_buf.startswith(XP3_MAGIC):
        return None
    first = struct.unpack_from("<Q", head_buf, 11)[0]
    if first == 0x17:
        if len(head_buf) < 40 or struct.unpack_from("<I", head_buf, 23)[0] != 0x80:
            return None
        index_offset, header_size = struct.unpack_from("<Q", head_buf, 32)[0], 40
    else:
        index_offset, header_size = first, 19
    if index_offset < header_size or index_offset + 17 > size:
        return None

    with open(path, "rb") as f:
        f.seek(index_offset)
        meta = f.read(17)
        if len(meta) != 17:
            return None
        method = meta[0]
        packed_len, orig_len = struct.unpack_from("<QQ", meta, 1)
        if method not in (0, 1) or not (0 < packed_len <= MAX_CONTAINER_INDEX_BYTES) or orig_len > MAX_CONTAINER_INDEX_BYTES:
            return None
        blob = f.read(packed_len)
        if len(blob) != packed_len:
            return None
        raw_index = blob if method == 0 else zlib.decompressobj().decompress(blob, MAX_CONTAINER_INDEX_BYTES + 1)
        if len(raw_index) != orig_len:
            return None

        valid_entries, skipped_invalid, total_files = [], 0, 0
        for magic, body in iter_xp3_chunks(raw_index):
            if magic != b"File":
                continue
            total_files += 1
            if total_files > MAX_CONTAINER_ENTRIES * 2:
                break
            entry_name, segments = None, []
            for cmagic, chunk in iter_xp3_chunks(body):
                if cmagic == b"info" and len(chunk) >= 22:
                    namelen = struct.unpack_from("<H", chunk, 20)[0]
                    name_bytes = chunk[22 : 22 + namelen * 2]
                    if len(name_bytes) == namelen * 2:
                        entry_name = name_bytes.decode("utf-16-le", "replace").replace("\\", "/")
                elif cmagic == b"segm" and len(chunk) >= 28 and len(chunk) % 28 == 0:
                    segments = [struct.unpack_from("<IQQQ", chunk, s) for s in range(0, len(chunk), 28)]
            if entry_name is None:
                continue
            if not is_valid_container_entry_name(entry_name):
                skipped_invalid += 1
                continue
            if not segments:
                continue
            valid_entries.append({
                "name": entry_name,
                "segments": segments,
                "non_empty": any(seg[2] > 0 and seg[3] > 0 for seg in segments),
            })
            if len(valid_entries) >= MAX_CONTAINER_ENTRIES:
                break

        return build_inner_profile(
            "xp3", valid_entries, skipped_invalid,
            lambda ent: read_xp3_entry_head(f, ent["segments"], MAX_SAMPLE_HEAD_BYTES),
        )


def inspect_zip_inner_profile(path: str):
    with zipfile.ZipFile(path, "r") as zf:
        valid_entries, skipped_invalid = [], 0
        for info in zf.infolist():
            if info.is_dir():
                continue
            name = info.filename.replace("\\", "/")
            if not is_valid_container_entry_name(name):
                skipped_invalid += 1
                continue
            valid_entries.append({"name": name, "info": info, "non_empty": info.file_size > 0})
            if len(valid_entries) >= MAX_CONTAINER_ENTRIES:
                break

        def _read_zip_head(ent):
            with zf.open(ent["info"], "r") as zef:
                return zef.read(MAX_SAMPLE_HEAD_BYTES)

        return build_inner_profile("zip", valid_entries, skipped_invalid, _read_zip_head)


def _chunk_stats_4k(buf: bytes, base_offset: int):
    return [
        {
            "offset": base_offset + off,
            "size": len(chunk),
            "entropy": shannon_entropy(chunk),
            "zero_ratio": round(chunk.count(0) / len(chunk), 4),
        }
        for off in range(0, len(buf), 4096)
        for chunk in (buf[off : off + 4096],)
    ]


def cmd_archive(path: str):
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        head_buf = f.read(min(size, 256 * 1024))
        tail_len = min(size, 64 * 1024)
        tail_offset = max(0, size - tail_len)
        f.seek(tail_offset)
        tail_buf = f.read(tail_len)

    head_chunks = _chunk_stats_4k(head_buf[: min(len(head_buf), 64 * 1024)], 0)
    tail_slice = tail_buf[-min(len(tail_buf), 32 * 1024) :]
    tail_chunks = _chunk_stats_4k(tail_slice, size - len(tail_slice))

    autocorr = {}
    sample = head_buf[: min(len(head_buf), 16384)]
    if len(sample) > 512:
        for lag in (16, 32, 64, 128, 256):
            if lag < len(sample):
                matches = sum(1 for i in range(len(sample) - lag) if sample[i] == sample[i + lag])
                autocorr[str(lag)] = round(matches / (len(sample) - lag), 4)

    magics = scan_magic_hits(head_buf, 0)
    if tail_offset > len(head_buf):
        magics.extend(scan_magic_hits(tail_buf, tail_offset))

    inner_profile = None
    try:
        if head_buf.startswith(XP3_MAGIC):
            inner_profile = inspect_xp3_inner_profile(path, size, head_buf)
        elif head_buf.startswith(b"PK\x03\x04"):
            inner_profile = inspect_zip_inner_profile(path)
    except Exception:
        inner_profile = None

    out = {
        "ok": True,
        "action": "archive",
        "path": path.replace("\\", "/"),
        "size": size,
        "head_64_hex": head_buf[:64].hex(),
        "tail_64_hex": tail_buf[-64:].hex() if tail_buf else "",
        "head_chunks_4k": head_chunks,
        "tail_chunks_4k": tail_chunks,
        "autocorrelation": autocorr,
        "magic_hits": magics[:24],
    }
    if inner_profile is not None:
        out["inner_profile"] = inner_profile
    return out


def _parse_va(va_str: str) -> int:
    return int(va_str, 16) if va_str.lower().startswith("0x") else int(va_str)


def load_pe(exe_path: str):
    if pefile is None:
        raise RuntimeError(f"pefile unavailable: {PEFILE_ERR}")
    return pefile.PE(exe_path, fast_load=False)


def collect_imports(pe):
    image_base = pe.OPTIONAL_HEADER.ImageBase
    is_64 = pe.FILE_HEADER.Machine == 0x8664
    all_imports, key_imports = [], []
    for attr in ("DIRECTORY_ENTRY_IMPORT", "DIRECTORY_ENTRY_DELAY_IMPORT"):
        is_delay = attr == "DIRECTORY_ENTRY_DELAY_IMPORT"
        for entry in getattr(pe, attr, None) or ():
            dll_name = (entry.dll or b"").decode("ascii", "replace")
            for imp in entry.imports:
                if not imp.name:
                    continue
                name = imp.name.decode("ascii", "replace")
                iat_va = getattr(imp, "address", None) or (
                    image_base + imp.thunk_rva if getattr(imp, "thunk_rva", None) else None
                )
                rec = {"dll": dll_name, "name": name, "iat_va": hex(iat_va) if iat_va else None, "delay": is_delay}
                all_imports.append(rec)
                if name.lower() in KEY_WIN32_APIS:
                    key_imports.append(rec)
    return is_64, image_base, all_imports, key_imports


def collect_rtti_classes(pe, rtti_filter: str = "", max_rtti: int = 40):
    classes, seen = [], set()
    kw = rtti_filter.strip().lower()
    for sec in pe.sections:
        if sec.Characteristics & IMAGE_SCN_MEM_EXECUTE:
            continue
        for m in re.finditer(rb"\.\?AV([A-Za-z0-9_@$:<>]+?)@@", sec.get_data() or b""):
            name = m.group(1).decode("ascii", "replace")
            if (kw and kw not in name.lower()) or name in seen:
                continue
            seen.add(name)
            classes.append(name)
            if len(classes) >= max_rtti:
                return classes
    return classes


def cmd_pe_overview(exe_path: str, rtti_filter: str = "", max_rtti: int = 40):
    pe = load_pe(exe_path)
    is_64, image_base, all_imports, key_imports = collect_imports(pe)
    sections, packed_hints = [], []
    for sec in pe.sections:
        name = sec.Name.rstrip(b"\x00").decode("ascii", "replace")
        ent = round(sec.get_entropy(), 3)
        is_exec = bool(sec.Characteristics & IMAGE_SCN_MEM_EXECUTE)
        sections.append({
            "name": name, "va": hex(image_base + sec.VirtualAddress), "rva": hex(sec.VirtualAddress),
            "vsize": sec.Misc_VirtualSize, "raw_offset": hex(sec.PointerToRawData),
            "raw_size": sec.SizeOfRawData, "exec": is_exec,
            "write": bool(sec.Characteristics & 0x80000000), "entropy": ent,
        })
        if is_exec and ent > 7.2:
            packed_hints.append(f"Executable section {name} has high entropy ({ent})")
    if len(all_imports) < 12:
        packed_hints.append(f"Very few named imports ({len(all_imports)}); binary may be packed or resolve APIs dynamically")
    return {
        "ok": True, "action": "pe_overview", "arch": "x64" if is_64 else "x86",
        "image_base": hex(image_base),
        "entry_point_va": hex(image_base + pe.OPTIONAL_HEADER.AddressOfEntryPoint),
        "import_count": len(all_imports), "packed_hints": packed_hints,
        "sections": sections, "key_win32_apis": key_imports,
        "rtti_classes": collect_rtti_classes(pe, rtti_filter=rtti_filter, max_rtti=max_rtti),
    }


def make_capstone_md(is_64: bool):
    if capstone is None:
        raise RuntimeError(f"capstone unavailable: {CAPSTONE_ERR}")
    md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64 if is_64 else capstone.CS_MODE_32)
    md.detail = True
    return md


def find_executable_section_for_rva(pe, rva: int):
    for sec in pe.sections:
        if sec.VirtualAddress <= rva < sec.VirtualAddress + max(sec.Misc_VirtualSize, sec.SizeOfRawData):
            return sec
    return None


def preview_string_at_va(pe, image_base: int, target_va: int):
    rva = target_va - image_base
    if rva <= 0 or rva >= pe.OPTIONAL_HEADER.SizeOfImage:
        return None
    sec = find_executable_section_for_rva(pe, rva)
    if sec is None or (sec.Characteristics & IMAGE_SCN_MEM_EXECUTE):
        return None
    try:
        data = pe.get_data(rva, 96)
    except Exception:
        return None
    if not data:
        return None
    if len(data) >= 4 and data[0] >= 0x20 and data[1] == 0x00 and data[2] >= 0x20:
        end = 0
        while end + 1 < len(data) and (data[end] != 0 or data[end + 1] != 0):
            end += 2
        if end >= 4:
            try:
                s = data[:end].decode("utf-16le", "strict")
                if all(ch.isprintable() or ch in "\r\n\t" for ch in s):
                    return f'L"{s[:48]}"'
            except Exception:
                pass
    nul = data.find(b"\x00")
    ascii_slice = data[:nul] if nul >= 0 else data
    if len(ascii_slice) >= 3 and all(0x20 <= b < 0x7F or b in (9, 10, 13) for b in ascii_slice):
        return f'"{ascii_slice[:48].decode("ascii")}"'
    return None


def build_iat_lookup(pe):
    _, _, all_imports, _ = collect_imports(pe)
    return {int(rec["iat_va"], 16): f"{rec['dll']}!{rec['name']}" for rec in all_imports if rec["iat_va"]}


def cmd_xrefs(exe_path: str, string_query: str = "", api_query: str = "", va_str: str = "", max_hits: int = 40):
    pe = load_pe(exe_path)
    is_64, image_base, all_imports, _ = collect_imports(pe)
    md = make_capstone_md(is_64)
    targets = []

    if va_str:
        va_val = _parse_va(va_str)
        targets.append((va_val, f"va:{hex(va_val)}"))

    if api_query:
        q = api_query.strip().lower()
        for rec in all_imports:
            if rec["iat_va"] and q in rec["name"].lower():
                targets.append((int(rec["iat_va"], 16), f"iat:{rec['dll']}!{rec['name']}"))

    if string_query:
        patterns = []
        for enc in ("utf-16le", "utf-8", "cp932"):
            try:
                b = string_query.encode(enc)
                if b:
                    patterns.append((enc, b))
            except Exception:
                pass
        seen_vas = set()
        for sec in pe.sections:
            if sec.Characteristics & IMAGE_SCN_MEM_EXECUTE:
                continue
            raw = sec.get_data() or b""
            for enc_name, pat in patterns:
                start = 0
                while len(seen_vas) < 12:
                    idx = raw.find(pat, start)
                    if idx < 0:
                        break
                    tva = image_base + sec.VirtualAddress + idx
                    if tva not in seen_vas:
                        seen_vas.add(tva)
                        targets.append((tva, f"str({enc_name}):{string_query[:32]}"))
                    start = idx + max(1, len(pat))

    if not targets:
        return {
            "ok": True, "action": "xrefs", "arch": "x64" if is_64 else "x86",
            "targets": [], "hits": [], "note": "No matching string/API/VA targets found in PE.",
        }

    hits, seen_insn_vas = [], set()
    target_by_val = {va: label for va, label in targets}
    target_bytes = [(va, struct.pack("<Q" if is_64 else "<I", va), label) for va, label in targets]
    exec_secs = [(image_base + s.VirtualAddress, s.get_data() or b"") for s in pe.sections if s.Characteristics & IMAGE_SCN_MEM_EXECUTE]

    def _add_hit(insn, tva: int, label: str) -> bool:
        if insn.address in seen_insn_vas:
            return False
        seen_insn_vas.add(insn.address)
        hits.append({
            "va": hex(insn.address), "insn": f"{insn.mnemonic} {insn.op_str}".strip(),
            "target_va": hex(tva), "target": label,
        })
        return True

    for sec_va, code in exec_secs:
        if not is_64:
            for tva, tbytes, label in target_bytes:
                start = 0
                while len(hits) < max_hits:
                    idx = code.find(tbytes, start)
                    if idx < 0:
                        break
                    win_end = min(len(code), idx + 8)
                    matched = False
                    for probe_start in range(max(0, idx - 8), idx + 1):
                        for insn in md.disasm(code[probe_start:win_end], sec_va + probe_start, count=4):
                            if insn.address <= sec_va + idx < insn.address + insn.size and any(
                                (op.type == capstone.x86.X86_OP_IMM and op.imm == tva)
                                or (op.type == capstone.x86.X86_OP_MEM and (op.mem.disp & 0xFFFFFFFF) == tva)
                                for op in insn.operands
                            ):
                                if _add_hit(insn, tva, label):
                                    matched = True
                                    break
                        if matched:
                            break
                    start = idx + 1
        else:
            for idx in range(0, max(0, len(code) - 4)):
                if len(hits) >= max_hits:
                    break
                rip_next = sec_va + idx + 4
                cand_va = rip_next + struct.unpack_from("<i", code, idx)[0]
                if cand_va in target_by_val:
                    for probe_start in range(max(0, idx - 6), idx + 1):
                        insns = list(md.disasm(code[probe_start : min(len(code), idx + 8)], sec_va + probe_start, count=2))
                        if insns and insns[0].address + insns[0].size == rip_next:
                            _add_hit(insns[0], cand_va, target_by_val[cand_va])
                            break

    for tva, _, label in target_bytes:
        if len(hits) >= max_hits:
            break
        for sec_va, code in exec_secs:
            start = 0
            while len(hits) < max_hits:
                idx = code.find(b"\xe8", start)
                if idx < 0 or idx + 5 > len(code):
                    break
                if sec_va + idx + 5 + struct.unpack_from("<i", code, idx + 1)[0] == tva:
                    insns = list(md.disasm(code[idx : idx + 5], sec_va + idx, count=1))
                    if insns:
                        _add_hit(insns[0], tva, label)
                start = idx + 1

    return {
        "ok": True, "action": "xrefs", "arch": "x64" if is_64 else "x86",
        "targets": [{"va": hex(v), "label": lbl} for v, lbl in targets[:12]],
        "hits": sorted(hits, key=lambda h: int(h["va"], 16))[:max_hits],
    }


def scan_neighbor_prologues(sec_data: bytes, sec_va: int, center_va: int, is_64: bool):
    center_off = center_va - sec_va
    lo, hi = max(0, center_off - 0x600), min(len(sec_data), center_off + 0x600)
    prologues = (
        (b"\x48\x89\x5c\x24", b"\x48\x83\xec", b"\x40\x53", b"\x55\x48\x8b\xec")
        if is_64
        else (b"\x55\x8b\xec", b"\x55\x89\xe5", b"\x83\xec")
    )
    found = set()
    for pat in prologues:
        start = lo
        while True:
            idx = sec_data.find(pat, start, hi)
            if idx < 0:
                break
            if idx == 0 or sec_data[idx - 1] in (0xCC, 0xC3, 0x90) or (idx > 2 and sec_data[idx - 3] == 0xC2):
                found.add(sec_va + idx)
            start = idx + 1
    return [hex(v) for v in sorted(found, key=lambda v: (abs(v - center_va), v))[:12]]


_STL_NOISE_PATTERNS = {
    True: (
        (re.compile(r"^qword ptr \[[^\[\]]*\+\s*0x18\]\s*,\s*(?:0xf|15)$", re.I), "hint: possible MSVC std::string SSO capacity check (<=15)"),
        (re.compile(r"^byte ptr \[[^\[\]]*\+\s*0x19\]\s*,\s*(?:0x0|0)$", re.I), "hint: possible MSVC std::_Tree/_Map _Isnil check"),
    ),
    False: (
        (re.compile(r"^dword ptr \[[^\[\]]*\+\s*0x14\]\s*,\s*(?:0xf|15)$", re.I), "hint: possible MSVC std::string SSO capacity check (<=15)"),
        (re.compile(r"^byte ptr \[[^\[\]]*\+\s*0x0?d\]\s*,\s*(?:0x0|0)$", re.I), "hint: possible MSVC std::_Tree/_Map _Isnil check"),
    ),
}


def detect_stl_noise_hint(mnemonic: str, op_str: str, is_64: bool) -> str:
    """Return a concise heuristic note for high-confidence MSVC STL boilerplate comparisons."""
    if (mnemonic or "").strip().lower() != "cmp":
        return ""
    op = (op_str or "").strip()
    for pat, note in _STL_NOISE_PATTERNS[bool(is_64)]:
        if pat.match(op):
            return note
    return ""


def cmd_disasm(exe_path: str, va_str: str, max_insns: int = 90, neighbors: bool = False):
    pe = load_pe(exe_path)
    is_64 = pe.FILE_HEADER.Machine == 0x8664
    image_base = pe.OPTIONAL_HEADER.ImageBase
    va = _parse_va(va_str)
    sec = find_executable_section_for_rva(pe, va - image_base)
    if sec is None:
        return {"ok": False, "error": f"VA {hex(va)} is outside PE image sections (ImageBase={hex(image_base)})"}
    sec_name = sec.Name.rstrip(b"\x00").decode("ascii", "replace")
    if not (sec.Characteristics & IMAGE_SCN_MEM_EXECUTE):
        return {"ok": False, "error": f"VA {hex(va)} falls in non-executable section '{sec_name}'; refusing to disassemble data"}

    md = make_capstone_md(is_64)
    iat_map = build_iat_lookup(pe)
    max_insns = max(10, min(240, int(max_insns)))
    sec_data = sec.get_data() or b""
    sec_va = image_base + sec.VirtualAddress
    off = va - sec_va
    chunk = sec_data[off : off + max_insns * 15]
    lines = []

    def _annotate_va(cand, parts):
        if cand in iat_map:
            parts.append(iat_map[cand])
        else:
            s_prev = preview_string_at_va(pe, image_base, cand)
            if s_prev:
                parts.append(s_prev)

    for insn in md.disasm(chunk, va, count=max_insns):
        comment_parts = []
        for op in insn.operands:
            if op.type == capstone.x86.X86_OP_IMM:
                _annotate_va(op.imm, comment_parts)
            elif op.type == capstone.x86.X86_OP_MEM:
                cand = (
                    insn.address + insn.size + op.mem.disp
                    if (is_64 and op.mem.base == capstone.x86.X86_REG_RIP)
                    else (op.mem.disp if (not is_64 and op.mem.base == 0) else None)
                )
                if cand:
                    _annotate_va(cand, comment_parts)
        stl_hint = detect_stl_noise_hint(insn.mnemonic, insn.op_str, is_64)
        if stl_hint:
            comment_parts.append(stl_hint)
        rec = {"va": hex(insn.address), "bytes": insn.bytes.hex(), "insn": f"{insn.mnemonic} {insn.op_str}".strip()}
        if comment_parts:
            rec["note"] = "; ".join(comment_parts[:2])
        lines.append(rec)

    res = {
        "ok": True, "action": "disasm", "arch": "x64" if is_64 else "x86",
        "section": sec_name, "start_va": hex(va), "instructions": lines,
    }
    if not lines:
        res["raw_head_hex"] = chunk[:16].hex()
        res["note"] = (
            "No valid instruction decoded at start_va (likely mid-instruction or padding bytes); "
            "inspect raw_head_hex or retry at one of neighbor_prologues / an aligned VA."
        )
    if neighbors:
        res["neighbor_prologues"] = scan_neighbor_prologues(sec_data, sec_va, va, is_64)
    return res


def main():
    parser = argparse.ArgumentParser(description="Paper Cup deterministic RE inspector")
    sub = parser.add_subparsers(dest="action", required=True)

    sub.add_parser("archive").add_argument("path")

    p_pe = sub.add_parser("pe_overview")
    p_pe.add_argument("path")
    p_pe.add_argument("--rtti-filter", default="")
    p_pe.add_argument("--max-rtti", type=int, default=40)

    p_xref = sub.add_parser("xrefs")
    p_xref.add_argument("path")
    p_xref.add_argument("--string", default="")
    p_xref.add_argument("--api", default="")
    p_xref.add_argument("--va", default="")
    p_xref.add_argument("--max-hits", type=int, default=40)

    p_dis = sub.add_parser("disasm")
    p_dis.add_argument("path")
    p_dis.add_argument("--va", required=True)
    p_dis.add_argument("--max-insns", type=int, default=90)
    p_dis.add_argument("--neighbors", action="store_true")

    args = parser.parse_args()
    dispatch = {
        "archive": lambda a: cmd_archive(a.path),
        "pe_overview": lambda a: cmd_pe_overview(a.path, rtti_filter=a.rtti_filter, max_rtti=a.max_rtti),
        "xrefs": lambda a: cmd_xrefs(a.path, string_query=a.string, api_query=a.api, va_str=a.va, max_hits=a.max_hits),
        "disasm": lambda a: cmd_disasm(a.path, va_str=a.va, max_insns=a.max_insns, neighbors=a.neighbors),
    }
    try:
        out = dispatch[args.action](args)
    except Exception as ex:
        out = {"ok": False, "action": args.action, "error": str(ex)}

    print(json.dumps(out, ensure_ascii=False))
    return 0 if out.get("ok", False) else 1


if __name__ == "__main__":
    sys.exit(main())

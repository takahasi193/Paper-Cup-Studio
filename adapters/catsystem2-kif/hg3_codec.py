#!/usr/bin/env python3
"""Pure-Python CatSystem2 multi-frame HG-3 image decoder & lossless img0000 encoder.

Verified against GARbro ArcHG3.cs & ImageHG3.cs:
- File header (12 bytes): b"HG-3" + u32 0x0C + u32 version (typically 0x300)
- Repeating frame blocks starting at offset 0x0C:
    [0..4)   u32 next_frame_offset (0 on last frame)
    [4..8)   u32 frame_id
    [8..)    tagged chunks (`tag[8] + u32 next_chunk_offset + u32 payload_size + payload`),
             starting with `stdinfo\0` followed by `img0000\0` (or `img_jpg\0` / `img_al\0`)
- `img0000` encoding (exact reversible pipeline):
    bottom-up BGRA/BGR pixels
      -> vertical + horizontal 2D delta filter
      -> signed-to-unsigned zigzag (`v >= 0 ? 2*v : 2*(-v)-1`, inv of ConvertValue)
      -> 4-plane bit-shuffle (2-bit slices across 4-byte groups)
      -> Elias-gamma zero/non-zero run-length split into (data_stream, ctl_bitstream)
      -> zlib compress both streams

Includes pure-Python minimal PNG reader/writer so zero third-party packages are required.
CLI usage:
  python hg3_codec.py unpack <input.hg3> <out_dir>
  python hg3_codec.py repack <orig.hg3> <png_dir> <out.hg3>
"""

from __future__ import annotations

import json
import os
import struct
import sys
import zlib
from typing import Dict, List, Optional, Tuple

HG3_MAGIC = b"HG-3"


# ======================== Bitstream & Delta Helpers ========================

class _LsbBitReader:
    __slots__ = ("data", "pos", "buf", "bits")

    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0
        self.buf = 0
        self.bits = 0

    def get_bit(self) -> int:
        if self.bits == 0:
            if self.pos >= len(self.data):
                raise EOFError("Unexpected EOF in HG-3 control bitstream")
            self.buf = self.data[self.pos]
            self.pos += 1
            self.bits = 8
        bit = self.buf & 1
        self.buf >>= 1
        self.bits -= 1
        return bit

    def get_gamma(self) -> int:
        n = 0
        while self.get_bit() == 0:
            n += 1
            if n >= 32:
                raise ValueError("Overflow in HG-3 Elias-gamma count")
        val = 1
        for _ in range(n):
            val = (val << 1) | self.get_bit()
        return val


class _LsbBitWriter:
    __slots__ = ("out", "buf", "bits")

    def __init__(self) -> None:
        self.out = bytearray()
        self.buf = 0
        self.bits = 0

    def put_bit(self, bit: int) -> None:
        if bit:
            self.buf |= 1 << self.bits
        self.bits += 1
        if self.bits == 8:
            self.out.append(self.buf)
            self.buf = 0
            self.bits = 0

    def put_gamma(self, value: int) -> None:
        if value < 1:
            raise ValueError(f"HG-3 Elias-gamma requires value >= 1, got {value}")
        n = value.bit_length() - 1
        for _ in range(n):
            self.put_bit(0)
        self.put_bit(1)
        for shift in range(n - 1, -1, -1):
            self.put_bit((value >> shift) & 1)

    def finish(self) -> bytes:
        if self.bits > 0:
            self.out.append(self.buf)
            self.buf = 0
            self.bits = 0
        return bytes(self.out)


def _build_unshuffle_tables() -> Tuple[List[int], List[int], List[int], List[int]]:
    t0, t1, t2, t3 = [0] * 256, [0] * 256, [0] * 256, [0] * 256
    for i in range(256):
        val = i & 0xC0
        val = (val << 6) | (i & 0x30)
        val = (val << 6) | (i & 0x0C)
        val = (val << 6) | (i & 0x03)
        t0[i] = val << 6
        t1[i] = val << 4
        t2[i] = val << 2
        t3[i] = val
    return t0, t1, t2, t3


_UNSHUFFLE_T0, _UNSHUFFLE_T1, _UNSHUFFLE_T2, _UNSHUFFLE_T3 = _build_unshuffle_tables()

_CONVERT_DEC = bytes((((v >> 1) ^ 0xFF) if (v & 1) else (v >> 1)) & 0xFF for v in range(256))
_CONVERT_ENC = bytearray(256)
for _enc_v, _dec_v in enumerate(_CONVERT_DEC):
    _CONVERT_ENC[_dec_v] = _enc_v
_CONVERT_ENC_BYTES = bytes(_CONVERT_ENC)


def _decode_img0000_pixels(
    width: int,
    height: int,
    bpp: int,
    data_packed: bytes,
    data_unpacked_len: int,
    ctl_packed: bytes,
) -> bytes:
    """Decode HG-3 img0000 stream into top-down RGBA bytes."""
    pixel_size = bpp // 8
    stride = width * pixel_size
    data = zlib.decompress(data_packed)
    if len(data) != data_unpacked_len:
        raise ValueError(f"HG-3 data size mismatch: {len(data)} != {data_unpacked_len}")
    ctl = zlib.decompress(ctl_packed)
    br = _LsbBitReader(ctl)
    copy_flag = br.get_bit() != 0
    output_size = br.get_gamma()
    shuffled = bytearray(output_size)
    src = 0
    dst = 0
    while dst < output_size:
        count = br.get_gamma()
        if copy_flag:
            shuffled[dst : dst + count] = data[src : src + count]
            src += count
        dst += count
        copy_flag = not copy_flag

    plane_size = output_size // 4
    p0 = shuffled[0:plane_size]
    p1 = shuffled[plane_size : plane_size * 2]
    p2 = shuffled[plane_size * 2 : plane_size * 3]
    p3 = shuffled[plane_size * 3 : plane_size * 4]
    t0, t1, t2, t3 = _UNSHUFFLE_T0, _UNSHUFFLE_T1, _UNSHUFFLE_T2, _UNSHUFFLE_T3
    cdec = _CONVERT_DEC

    raw = bytearray(output_size)
    out_i = 0
    for i in range(plane_size):
        val = t0[p0[i]] | t1[p1[i]] | t2[p2[i]] | t3[p3[i]]
        raw[out_i] = cdec[val & 0xFF]
        raw[out_i + 1] = cdec[(val >> 8) & 0xFF]
        raw[out_i + 2] = cdec[(val >> 16) & 0xFF]
        raw[out_i + 3] = cdec[(val >> 24) & 0xFF]
        out_i += 4

    # Undo horizontal delta on row 0
    for x in range(pixel_size, stride):
        raw[x] = (raw[x] + raw[x - pixel_size]) & 0xFF
    # Undo vertical delta on rows 1..height-1
    prev = 0
    for _y in range(1, height):
        line = prev + stride
        for x in range(stride):
            raw[line + x] = (raw[line + x] + raw[prev + x]) & 0xFF
        prev = line

    # img0000 is bottom-up BGRA/BGR -> convert to top-down RGBA
    rgba = bytearray(width * height * 4)
    for y in range(height):
        src_row = (height - 1 - y) * stride
        dst_row = y * width * 4
        if pixel_size == 4:
            for x in range(width):
                si = src_row + x * 4
                di = dst_row + x * 4
                rgba[di] = raw[si + 2]
                rgba[di + 1] = raw[si + 1]
                rgba[di + 2] = raw[si]
                rgba[di + 3] = raw[si + 3]
        else:
            for x in range(width):
                si = src_row + x * 3
                di = dst_row + x * 4
                rgba[di] = raw[si + 2]
                rgba[di + 1] = raw[si + 1]
                rgba[di + 2] = raw[si]
                rgba[di + 3] = 255
    return bytes(rgba)


def _tag_name(tag: bytes) -> bytes:
    """Return NUL-terminated ASCII tag name (ignoring uninitialized trailing bytes after NUL)."""
    nul = tag.find(0)
    return tag[:nul] if nul >= 0 else tag


def _encode_img0000_pixels(width: int, height: int, bpp: int, top_down_rgba: bytes) -> Tuple[bytes, int, bytes, int]:
    """Encode top-down RGBA bytes into HG-3 img0000 (data_packed, data_unpacked_len, ctl_packed, ctl_unpacked_len)."""
    if width <= 0 or height <= 0:
        raise ValueError(f"HG-3 img0000 requires positive dimensions (got {width}x{height})")
    pixel_size = bpp // 8
    stride = width * pixel_size
    total = stride * height
    if total % 4 != 0:
        raise ValueError(f"HG-3 img0000 buffer length must be divisible by 4 (got {total})")

    # Convert top-down RGBA -> bottom-up BGRA/BGR
    raw = bytearray(total)
    for y in range(height):
        src_row = y * width * 4
        dst_row = (height - 1 - y) * stride
        if pixel_size == 4:
            for x in range(width):
                si = src_row + x * 4
                di = dst_row + x * 4
                raw[di] = top_down_rgba[si + 2]
                raw[di + 1] = top_down_rgba[si + 1]
                raw[di + 2] = top_down_rgba[si]
                raw[di + 3] = top_down_rgba[si + 3]
        else:
            for x in range(width):
                si = src_row + x * 4
                di = dst_row + x * 3
                raw[di] = top_down_rgba[si + 2]
                raw[di + 1] = top_down_rgba[si + 1]
                raw[di + 2] = top_down_rgba[si]

    # Forward delta: vertical (bottom-up rows height-1 down to 1), then horizontal on row 0
    delta = bytearray(total)
    for y in range(height - 1, 0, -1):
        line = y * stride
        prev = line - stride
        for x in range(stride):
            delta[line + x] = (raw[line + x] - raw[prev + x]) & 0xFF
    for x in range(pixel_size):
        delta[x] = raw[x]
    for x in range(pixel_size, stride):
        delta[x] = (raw[x] - raw[x - pixel_size]) & 0xFF

    # Zigzag encode + 4-plane bit shuffle (exact inverse of _UNSHUFFLE_T0..3)
    cenc = _CONVERT_ENC_BYTES
    plane_size = total // 4
    p0 = bytearray(plane_size)
    p1 = bytearray(plane_size)
    p2 = bytearray(plane_size)
    p3 = bytearray(plane_size)
    for i in range(plane_size):
        base = i * 4
        b0 = cenc[delta[base]]
        b1 = cenc[delta[base + 1]]
        b2 = cenc[delta[base + 2]]
        b3 = cenc[delta[base + 3]]
        # val = b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)
        # p0 gets bits 7..6 of (b3, b2, b1, b0); p1 gets bits 5..4; p2 gets 3..2; p3 gets 1..0
        p0[i] = ((b3 & 0xC0)) | ((b2 & 0xC0) >> 2) | ((b1 & 0xC0) >> 4) | ((b0 & 0xC0) >> 6)
        p1[i] = ((b3 & 0x30) << 2) | (b2 & 0x30) | ((b1 & 0x30) >> 2) | ((b0 & 0x30) >> 4)
        p2[i] = ((b3 & 0x0C) << 4) | ((b2 & 0x0C) << 2) | (b1 & 0x0C) | ((b0 & 0x0C) >> 2)
        p3[i] = ((b3 & 0x03) << 6) | ((b2 & 0x03) << 4) | ((b1 & 0x03) << 2) | (b0 & 0x03)

    shuffled = bytes(p0 + p1 + p2 + p3)

    # Elias-gamma RLE split: alternating non-zero (copy=1) and zero (copy=0) runs
    bw = _LsbBitWriter()
    data_stream = bytearray()
    first_nonzero = shuffled[0] != 0
    bw.put_bit(1 if first_nonzero else 0)
    bw.put_gamma(len(shuffled))

    pos = 0
    want_nonzero = first_nonzero
    n = len(shuffled)
    while pos < n:
        start = pos
        if want_nonzero:
            while pos < n and shuffled[pos] != 0:
                pos += 1
            data_stream.extend(shuffled[start:pos])
        else:
            while pos < n and shuffled[pos] == 0:
                pos += 1
        bw.put_gamma(pos - start)
        want_nonzero = not want_nonzero

    ctl_raw = bw.finish()
    data_raw = bytes(data_stream)
    data_packed = zlib.compress(data_raw, level=6)
    ctl_packed = zlib.compress(ctl_raw, level=6)
    return data_packed, len(data_raw), ctl_packed, len(ctl_raw)


# ======================== Minimal Pure-Python PNG Codec ========================

def _png_chunk(tag: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(tag + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)


def encode_rgba_png(width: int, height: int, rgba: bytes) -> bytes:
    stride = width * 4
    rows = bytearray()
    for y in range(height):
        rows.append(0)  # Filter None
        rows.extend(rgba[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", zlib.compress(bytes(rows), level=6))
        + _png_chunk(b"IEND", b"")
    )


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _decode_rgba_png_pil_fallback(png_bytes: bytes) -> Optional[Tuple[int, int, bytes]]:
    try:
        import io
        from PIL import Image  # type: ignore[import-not-found]
    except Exception:
        return None
    with Image.open(io.BytesIO(png_bytes)) as im:
        rgba_im = im.convert("RGBA")
        return rgba_im.width, rgba_im.height, rgba_im.tobytes()


def decode_rgba_png(png_bytes: bytes) -> Tuple[int, int, bytes]:
    if len(png_bytes) < 24 or png_bytes[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("Invalid PNG signature")
    pos = 8
    width = height = bit_depth = color_type = comp = flt = interlace = 0
    idat = bytearray()
    plte: Optional[bytes] = None
    trns: Optional[bytes] = None
    while pos + 8 <= len(png_bytes):
        clen = struct.unpack_from(">I", png_bytes, pos)[0]
        ctag = png_bytes[pos + 4 : pos + 8]
        cdata = png_bytes[pos + 8 : pos + 8 + clen]
        pos += 12 + clen
        if ctag == b"IHDR":
            width, height, bit_depth, color_type, comp, flt, interlace = struct.unpack(">IIBBBBB", cdata)
        elif ctag == b"PLTE":
            plte = cdata
        elif ctag == b"tRNS":
            trns = cdata
        elif ctag == b"IDAT":
            idat.extend(cdata)
        elif ctag == b"IEND":
            break

    if bit_depth != 8 or color_type not in (0, 2, 3, 4, 6) or comp != 0 or flt != 0 or interlace != 0:
        pil_res = _decode_rgba_png_pil_fallback(png_bytes)
        if pil_res is not None:
            return pil_res
        raise ValueError(f"Unsupported PNG format: depth={bit_depth} color={color_type} interlace={interlace}")

    bpp_map = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
    bpp = bpp_map[color_type]
    stride = width * bpp
    raw = zlib.decompress(bytes(idat))
    recon = bytearray(height * stride)
    src = 0
    for y in range(height):
        ftype = raw[src]
        src += 1
        row_off = y * stride
        prev_off = row_off - stride
        for x in range(stride):
            v = raw[src]
            src += 1
            a = recon[row_off + x - bpp] if x >= bpp else 0
            b = recon[prev_off + x] if y > 0 else 0
            c = recon[prev_off + x - bpp] if (y > 0 and x >= bpp) else 0
            if ftype == 0:
                recon[row_off + x] = v
            elif ftype == 1:
                recon[row_off + x] = (v + a) & 0xFF
            elif ftype == 2:
                recon[row_off + x] = (v + b) & 0xFF
            elif ftype == 3:
                recon[row_off + x] = (v + ((a + b) >> 1)) & 0xFF
            elif ftype == 4:
                recon[row_off + x] = (v + _paeth(a, b, c)) & 0xFF
            else:
                raise ValueError(f"Unsupported PNG filter type {ftype}")

    if color_type == 6:
        return width, height, bytes(recon)

    rgba = bytearray(width * height * 4)
    npix = width * height
    if color_type == 2:
        t_rgb = struct.unpack(">HHH", trns[:6]) if (trns and len(trns) >= 6) else None
        for i in range(npix):
            r, g, b = recon[i * 3], recon[i * 3 + 1], recon[i * 3 + 2]
            rgba[i * 4] = r
            rgba[i * 4 + 1] = g
            rgba[i * 4 + 2] = b
            rgba[i * 4 + 3] = 0 if (t_rgb is not None and (r, g, b) == t_rgb) else 255
    elif color_type == 0:
        t_gray = struct.unpack(">H", trns[:2])[0] if (trns and len(trns) >= 2) else None
        for i in range(npix):
            g = recon[i]
            rgba[i * 4] = g
            rgba[i * 4 + 1] = g
            rgba[i * 4 + 2] = g
            rgba[i * 4 + 3] = 0 if (t_gray is not None and g == t_gray) else 255
    elif color_type == 4:
        for i in range(npix):
            g = recon[i * 2]
            a = recon[i * 2 + 1]
            rgba[i * 4] = g
            rgba[i * 4 + 1] = g
            rgba[i * 4 + 2] = g
            rgba[i * 4 + 3] = a
    elif color_type == 3:
        if not plte:
            raise ValueError("Indexed PNG missing PLTE chunk")
        n_pal = len(plte) // 3
        for i in range(npix):
            idx = recon[i]
            if idx < n_pal:
                rgba[i * 4] = plte[idx * 3]
                rgba[i * 4 + 1] = plte[idx * 3 + 1]
                rgba[i * 4 + 2] = plte[idx * 3 + 2]
                rgba[i * 4 + 3] = trns[idx] if (trns is not None and idx < len(trns)) else 255
            else:
                rgba[i * 4 + 3] = 255
    return width, height, bytes(rgba)


# ======================== HG-3 Multi-Frame Container ========================

def _detect_hg3_align8(raw: bytes, frames: List[Dict[str, object]]) -> bool:
    """Detect whether an HG-3 container aligns subsequent frames and EOF to 8-byte boundaries."""
    if len(raw) % 8 != 0 or not frames:
        return False
    if len(frames) >= 2:
        return all((int(f.get("offset", 0)) % 8) == 0 for f in frames[1:])
    tail = frames[0].get("raw_tail", b"")
    return isinstance(tail, (bytes, bytearray)) and len(tail) > 0 and all(b == 0 for b in tail)


def parse_hg3_frames(raw: bytes) -> Tuple[int, List[Dict[str, object]]]:
    """Parse all frames and chunks inside an HG-3 container."""
    if len(raw) < 12 or raw[:4] != HG3_MAGIC:
        raise ValueError("Invalid HG-3 signature")
    hdr_len, version = struct.unpack_from("<II", raw, 4)
    if hdr_len < 12 or hdr_len > len(raw):
        raise ValueError(f"Invalid HG-3 header length: {hdr_len}")
    offset = hdr_len
    frames: List[Dict[str, object]] = []
    idx = 0
    while offset + 20 <= len(raw):
        next_frame_rel, frame_id = struct.unpack_from("<II", raw, offset)
        frame_end = len(raw) if next_frame_rel == 0 else min(len(raw), offset + next_frame_rel)
        chunks: List[Tuple[bytes, bytes]] = []
        cpos = offset + 8
        last_chunk_end = cpos
        while cpos + 16 <= frame_end:
            tag = raw[cpos : cpos + 8]
            next_chunk_rel, payload_len = struct.unpack_from("<II", raw, cpos + 8)
            payload = raw[cpos + 16 : cpos + 16 + payload_len]
            chunks.append((tag, payload))
            last_chunk_end = cpos + 16 + payload_len
            if next_chunk_rel == 0:
                break
            cpos += next_chunk_rel

        raw_tail = raw[last_chunk_end:frame_end] if last_chunk_end <= frame_end else b""
        meta: Dict[str, object] = {
            "index": idx,
            "frame_id": frame_id,
            "offset": offset,
            "end": frame_end,
            "chunks": chunks,
            "raw_tail": raw_tail,
        }
        for c_tag, c_payload in chunks:
            if _tag_name(c_tag) == b"stdinfo" and len(c_payload) >= 12:
                w, h, bpp = struct.unpack_from("<III", c_payload, 0)
                meta.update({"width": w, "height": h, "bpp": bpp})
                if len(c_payload) >= 40:
                    _w, _h, _bpp, ox, oy, cw, ch, transparent, bx, by = struct.unpack_from("<IIIiiIIIII", c_payload, 0)
                    meta.update(
                        {
                            "offset_x": ox,
                            "offset_y": oy,
                            "canvas_width": cw,
                            "canvas_height": ch,
                            "transparent": transparent,
                            "base_x": bx,
                            "base_y": by,
                        }
                    )
                break
        frames.append(meta)
        if next_frame_rel == 0:
            break
        offset += next_frame_rel
        idx += 1
    return version, frames


def decode_hg3_frame_rgba(frame: Dict[str, object]) -> Optional[Tuple[int, int, bytes]]:
    """Decode an img0000 (or img_jpg + optional img_al when Pillow is installed) frame into (width, height, top_down_rgba)."""
    width = int(frame.get("width", 0))
    height = int(frame.get("height", 0))
    bpp = int(frame.get("bpp", 0))
    if width <= 0 or height <= 0 or bpp not in (24, 32):
        return None

    chunks: List[Tuple[bytes, bytes]] = frame["chunks"]  # type: ignore[assignment]
    jpg_payload: Optional[bytes] = None
    al_payload: Optional[bytes] = None
    for tag, payload in chunks:
        tname = _tag_name(tag)
        if tname == b"img0000" and len(payload) >= 24:
            _unk0, _unk1, data_packed_len, data_unpacked_len, ctl_packed_len, _ctl_unpacked_len = struct.unpack_from(
                "<IIIIII", payload, 0
            )
            data_packed = payload[24 : 24 + data_packed_len]
            ctl_packed = payload[24 + data_packed_len : 24 + data_packed_len + ctl_packed_len]
            rgba = _decode_img0000_pixels(width, height, bpp, data_packed, data_unpacked_len, ctl_packed)
            return width, height, rgba
        elif tname == b"img_jpg" and payload:
            jpg_payload = payload
        elif tname == b"img_al" and len(payload) >= 8:
            al_payload = payload

    if jpg_payload is not None:
        try:
            import io
            from PIL import Image  # type: ignore[import-not-found]
        except Exception:
            return None
        with Image.open(io.BytesIO(jpg_payload)) as im:
            rgb_im = im.convert("RGBA")
            if rgb_im.width != width or rgb_im.height != height:
                return None
            rgba_ba = bytearray(rgb_im.tobytes())
        if al_payload is not None:
            al_packed_len, al_unpacked_len = struct.unpack_from("<II", al_payload, 0)
            al_raw = zlib.decompress(al_payload[8 : 8 + al_packed_len])
            if len(al_raw) >= width * height and (al_unpacked_len == 0 or len(al_raw) == al_unpacked_len):
                for i in range(width * height):
                    rgba_ba[i * 4 + 3] = al_raw[i]
        return width, height, bytes(rgba_ba)

    return None


def rebuild_hg3_bytes(
    orig_raw: bytes,
    replaced_frames_rgba: Dict[int, Tuple[int, int, bytes]],
) -> bytes:
    """Rebuild a multi-frame HG-3 binary replacing specified frame indices with new top-down RGBA pixels.

    Preserves all untouched frames, original header, 8-byte frame alignment/padding when present,
    stdinfo offsets/canvas/transparency, and all metadata chunks (including `cptype` and `imgmode`).
    """
    hdr_len = struct.unpack_from("<I", orig_raw, 4)[0]
    _version, frames = parse_hg3_frames(orig_raw)
    align8 = _detect_hg3_align8(orig_raw, frames)

    out = bytearray()
    out.extend(orig_raw[:hdr_len])

    for f_idx, frame in enumerate(frames):
        is_last = f_idx == len(frames) - 1
        if f_idx not in replaced_frames_rgba:
            # Copy untouched frame body verbatim (preserves exact chunks, tags, and any inter-chunk/tail padding)
            f_start = int(frame["offset"])
            f_end = int(frame["end"])
            raw_body = orig_raw[f_start + 8 : f_end]
            if align8 and ((len(out) + 8 + len(raw_body)) % 8) != 0:
                pad_len = (8 - ((len(out) + 8 + len(raw_body)) % 8)) % 8
                raw_body = raw_body + (b"\x00" * pad_len)
            next_frame_rel = 0 if is_last else (8 + len(raw_body))
            out.extend(struct.pack("<II", next_frame_rel, int(frame["frame_id"])))
            out.extend(raw_body)
            continue

        chunks = list(frame["chunks"])  # type: ignore[arg-type]
        if f_idx in replaced_frames_rgba:
            new_w, new_h, new_rgba = replaced_frames_rgba[f_idx]
            bpp = int(frame.get("bpp", 32))
            if bpp not in (24, 32):
                bpp = 32
            # img0000 4-plane shuffle requires buffer size divisible by 4; upgrade odd 24bpp frames to 32bpp
            if bpp == 24 and (new_w * 3 * new_h) % 4 != 0:
                bpp = 32

            had_jpg = any(_tag_name(t) == b"img_jpg" for t, _p in chunks)

            # Update stdinfo width/height/bpp while preserving offsets, canvas, transparent, base_x/y
            for ci, (ctag, cpayload) in enumerate(chunks):
                if _tag_name(ctag) == b"stdinfo" and len(cpayload) >= 12:
                    std_ba = bytearray(cpayload)
                    struct.pack_into("<III", std_ba, 0, new_w, new_h, bpp)
                    chunks[ci] = (ctag, bytes(std_ba))
                    break

            data_packed, data_unpacked_len, ctl_packed, ctl_unpacked_len = _encode_img0000_pixels(
                new_w, new_h, bpp, new_rgba
            )
            default_img_payload = (
                struct.pack("<IIIIII", 0, new_h, len(data_packed), data_unpacked_len, len(ctl_packed), ctl_unpacked_len)
                + data_packed
                + ctl_packed
            )

            rebuilt_chunks: List[Tuple[bytes, bytes]] = []
            replaced_img = False
            for tag, payload in chunks:
                tname = _tag_name(tag)
                if tname == b"img0000":
                    unk0 = struct.unpack_from("<I", payload, 0)[0] if len(payload) >= 4 else 0
                    rebuilt_chunks.append(
                        (
                            b"img0000\x00",
                            struct.pack(
                                "<IIIIII",
                                unk0,
                                new_h,
                                len(data_packed),
                                data_unpacked_len,
                                len(ctl_packed),
                                ctl_unpacked_len,
                            )
                            + data_packed
                            + ctl_packed,
                        )
                    )
                    replaced_img = True
                elif tname in (b"img_jpg", b"img_al"):
                    if not replaced_img:
                        rebuilt_chunks.append((b"img0000\x00", default_img_payload))
                        replaced_img = True
                elif tname == b"imgmode":
                    # Preserve imgmode chunk! If frame was converted from img_jpg (mode 1) to img0000, set mode=0.
                    if had_jpg and len(payload) >= 4:
                        rebuilt_chunks.append((tag, struct.pack("<I", 0) + payload[4:]))
                    else:
                        rebuilt_chunks.append((tag, payload))
                else:
                    rebuilt_chunks.append((tag, payload))
            if not replaced_img:
                rebuilt_chunks.append((b"img0000\x00", default_img_payload))
            chunks = rebuilt_chunks

        frame_body = bytearray()
        for c_idx, (tag, payload) in enumerate(chunks):
            next_chunk_rel = 0 if c_idx == len(chunks) - 1 else (16 + len(payload))
            frame_body.extend(tag[:8].ljust(8, b"\x00"))
            frame_body.extend(struct.pack("<II", next_chunk_rel, len(payload)))
            frame_body.extend(payload)

        if align8:
            end_pos = len(out) + 8 + len(frame_body)
            pad_len = (8 - (end_pos % 8)) % 8
            if pad_len:
                frame_body.extend(b"\x00" * pad_len)

        next_frame_rel = 0 if is_last else (8 + len(frame_body))
        out.extend(struct.pack("<II", next_frame_rel, int(frame["frame_id"])))
        out.extend(frame_body)

    return bytes(out)


def unpack_hg3_to_dir(hg3_path: str, out_dir: str) -> Dict[str, object]:
    raw = open(hg3_path, "rb").read()
    _ver, frames = parse_hg3_frames(raw)
    os.makedirs(out_dir, exist_ok=True)
    stem = os.path.splitext(os.path.basename(hg3_path))[0]
    exported = []
    for f in frames:
        idx = int(f["index"])
        dec = decode_hg3_frame_rgba(f)
        if dec is None:
            continue
        w, h, rgba = dec
        png_name = f"{stem}#{idx:04d}.png"
        png_path = os.path.join(out_dir, png_name)
        with open(png_path, "wb") as fh:
            fh.write(encode_rgba_png(w, h, rgba))
        exported.append({"index": idx, "frame_id": f["frame_id"], "file": png_name, "width": w, "height": h})
    return {"ok": True, "source": hg3_path, "frame_count": len(frames), "exported": exported}


def repack_hg3_from_dir(orig_hg3_path: str, png_dir: str, out_hg3_path: str) -> Dict[str, object]:
    raw = open(orig_hg3_path, "rb").read()
    stem = os.path.splitext(os.path.basename(orig_hg3_path))[0]
    stem_low = stem.lower()
    replacements: Dict[int, Tuple[int, int, bytes]] = {}
    bare_png_path: Optional[str] = None
    for fname in sorted(os.listdir(png_dir)):
        low = fname.lower()
        if not low.endswith(".png"):
            continue
        if low == f"{stem_low}.png":
            bare_png_path = os.path.join(png_dir, fname)
            continue
        prefix = f"{stem_low}#"
        if not low.startswith(prefix):
            continue
        idx_part = fname[len(prefix) : -4]
        if not idx_part.isdigit():
            continue
        f_idx = int(idx_part)
        w, h, rgba = decode_rgba_png(open(os.path.join(png_dir, fname), "rb").read())
        replacements[f_idx] = (w, h, rgba)
    if bare_png_path is not None and 0 not in replacements:
        w, h, rgba = decode_rgba_png(open(bare_png_path, "rb").read())
        replacements[0] = (w, h, rgba)
    rebuilt = rebuild_hg3_bytes(raw, replacements)
    os.makedirs(os.path.dirname(os.path.abspath(out_hg3_path)), exist_ok=True)
    with open(out_hg3_path, "wb") as fh:
        fh.write(rebuilt)
    return {"ok": True, "out": out_hg3_path, "replaced_frames": sorted(replacements.keys()), "bytes": len(rebuilt)}


def main(argv: List[str]) -> int:
    if len(argv) == 4 and argv[1] == "unpack":
        print(json.dumps(unpack_hg3_to_dir(argv[2], argv[3]), ensure_ascii=False))
        return 0
    if len(argv) == 5 and argv[1] == "repack":
        print(json.dumps(repack_hg3_from_dir(argv[2], argv[3], argv[4]), ensure_ascii=False))
        return 0
    sys.stderr.write("Usage:\n  hg3_codec.py unpack <in.hg3> <out_dir>\n  hg3_codec.py repack <orig.hg3> <png_dir> <out.hg3>\n")
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

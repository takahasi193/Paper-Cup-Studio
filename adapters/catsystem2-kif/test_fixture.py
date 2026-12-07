#!/usr/bin/env python3
"""Zero-copyright synthetic roundtrip self-test for adapters/catsystem2-kif.

Verifies:
1. Plain and Blowfish+MT encrypted KIF (.int) archive write + read + vcode key derivation.
2. Pure-Python PE .rsrc DATA/V_CODE2 + KEY/KEY_CODE extraction on a synthetic minimal PE.
3. CatScene (.cst) extraction (speaker dedup, voice alias preservation, choices) and
   variable-length Chinese GB18030 writeback + verify_readback + untouched neighbor integrity.
4. FES (.fes) UI layout extraction (skipping dbgstr) and UTF-8 writeback roundtrip.
5. Multi-frame HG-3 decode + lossless img0000 re-encode bit-exact pixel roundtrip.
6. End-to-end extract.py -> build_patch.py -> verify_readback roundtrip in temp dir.
"""

from __future__ import annotations

import json
import os
import struct
import sys
import tempfile
import zlib

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import build_patch
import cst_codec
import extract
import fes_codec
import hg3_codec
import kif_codec


def _make_synthetic_cst(entries):
    """Build a valid compressed CatScene (.cst) payload from [(stype, cp932_text), ...]."""
    addrs = bytearray()
    strings = bytearray()
    for stype, text in entries:
        addrs.extend(struct.pack("<I", len(strings)))
        strings.append(0x01)
        strings.append(stype)
        strings.extend(text.encode("cp932"))
        strings.append(0x00)
    header = struct.pack("<IIII", len(addrs) + len(strings), 1, 0, len(addrs))
    return cst_codec.compress_cst(header + addrs + strings)


def _make_synthetic_hg3(frames_rgba):
    """Build a valid multi-frame HG-3 binary from [(w, h, rgba_bytes), ...]."""
    out = bytearray()
    out.extend(hg3_codec.HG3_MAGIC)
    out.extend(struct.pack("<II", 0x0C, 0x300))
    for idx, (w, h, rgba) in enumerate(frames_rgba):
        stdinfo = struct.pack("<IIIiiIIIII", w, h, 32, 0, 0, w, h, 0, 0, 0)
        dp, du, cp, cu = hg3_codec._encode_img0000_pixels(w, h, 32, rgba)
        img_payload = struct.pack("<IIIIII", 0, h, len(dp), du, len(cp), cu) + dp + cp
        chunks = [(b"stdinfo\x00", stdinfo), (b"img0000\x00", img_payload)]
        body = bytearray()
        for ci, (tag, pl) in enumerate(chunks):
            next_c = 0 if ci == len(chunks) - 1 else (16 + len(pl))
            body.extend(tag + struct.pack("<II", next_c, len(pl)) + pl)
        next_f = 0 if idx == len(frames_rgba) - 1 else (8 + len(body))
        out.extend(struct.pack("<II", next_f, idx))
        out.extend(body)
    return bytes(out)


def _make_synthetic_pe_with_vcode(vcode: str, key_plain: bytes = b"TESTKEY1") -> bytes:
    """Build a minimal synthetic PE32 with .rsrc containing V_CODE2/DATA and KEY_CODE/KEY."""
    bf = kif_codec.Blowfish(key_plain)
    padded_vcode = vcode.encode("ascii") + b"\x00"
    while len(padded_vcode) % 8 != 0:
        padded_vcode += b"\x00"
    enc_vcode = bf.encipher_bytes_le(padded_vcode)
    enc_key = bytes((b ^ 0xCD) for b in key_plain)

    # Build .rsrc at RVA 0x2000, file offset 0x200
    rsrc = bytearray(0x400)

    def put_u16_str(off: int, s: str) -> int:
        u16 = s.encode("utf-16le")
        struct.pack_into("<H", rsrc, off, len(s))
        rsrc[off + 2 : off + 2 + len(u16)] = u16
        return off

    s_vcode2 = put_u16_str(0x200, "V_CODE2")
    s_data = put_u16_str(0x220, "DATA")
    s_keycode = put_u16_str(0x240, "KEY_CODE")
    s_key = put_u16_str(0x260, "KEY")

    # Raw payload bytes inside .rsrc
    vcode_off = 0x300
    rsrc[vcode_off : vcode_off + len(enc_vcode)] = enc_vcode
    key_off = 0x340
    rsrc[key_off : key_off + len(enc_key)] = enc_key

    # Root dir at 0x000: 2 named entries (V_CODE2 -> dir 0x040, KEY_CODE -> dir 0x080)
    struct.pack_into("<HH", rsrc, 0x000 + 12, 2, 0)
    struct.pack_into("<II", rsrc, 0x000 + 16, 0x80000000 | s_vcode2, 0x80000000 | 0x040)
    struct.pack_into("<II", rsrc, 0x000 + 24, 0x80000000 | s_keycode, 0x80000000 | 0x080)

    # Name dir for V_CODE2 at 0x040 -> lang dir at 0x0C0
    struct.pack_into("<HH", rsrc, 0x040 + 12, 1, 0)
    struct.pack_into("<II", rsrc, 0x040 + 16, 0x80000000 | s_data, 0x80000000 | 0x0C0)

    # Name dir for KEY_CODE at 0x080 -> lang dir at 0x100
    struct.pack_into("<HH", rsrc, 0x080 + 12, 1, 0)
    struct.pack_into("<II", rsrc, 0x080 + 16, 0x80000000 | s_key, 0x80000000 | 0x100)

    # Lang dir for V_CODE2 at 0x0C0 -> data entry at 0x140
    struct.pack_into("<HH", rsrc, 0x0C0 + 12, 0, 1)
    struct.pack_into("<II", rsrc, 0x0C0 + 16, 0x0411, 0x140)
    struct.pack_into("<II", rsrc, 0x140, 0x2000 + vcode_off, len(enc_vcode))

    # Lang dir for KEY_CODE at 0x100 -> data entry at 0x160
    struct.pack_into("<HH", rsrc, 0x100 + 12, 0, 1)
    struct.pack_into("<II", rsrc, 0x100 + 16, 0x0411, 0x160)
    struct.pack_into("<II", rsrc, 0x160, 0x2000 + key_off, len(enc_key))

    pe = bytearray(0x600)
    pe[0:2] = b"MZ"
    struct.pack_into("<I", pe, 0x3C, 0x80)
    pe[0x80:0x84] = b"PE\x00\x00"
    struct.pack_into("<H", pe, 0x80 + 6, 1)  # 1 section
    struct.pack_into("<H", pe, 0x80 + 20, 0xE0)  # OptionalHeader size
    opt = 0x80 + 24
    struct.pack_into("<H", pe, opt, 0x10B)  # PE32
    struct.pack_into("<II", pe, opt + 96 + 16, 0x2000, len(rsrc))  # Resource DataDirectory
    sec = opt + 0xE0
    pe[sec : sec + 5] = b".rsrc"
    struct.pack_into("<IIII", pe, sec + 8, len(rsrc), 0x2000, len(rsrc), 0x200)
    pe[0x200 : 0x200 + len(rsrc)] = rsrc
    return bytes(pe)


def run_tests() -> None:
    with tempfile.TemporaryDirectory(prefix="papercup-cs2-fixture-") as tmp:
        # 1. Synthetic PE V_CODE2 auto-extraction
        synthetic_vcode = "SYN-TEST0001"
        game_dir = os.path.join(tmp, "game")
        setup_dir = os.path.join(game_dir, "setup")
        os.makedirs(os.path.join(setup_dir, "config"), exist_ok=True)
        exe_path = os.path.join(setup_dir, "engine.exe")
        with open(exe_path, "wb") as fh:
            fh.write(_make_synthetic_pe_with_vcode(synthetic_vcode))
        assert kif_codec.extract_vcode_from_exe(exe_path) == synthetic_vcode

        # 2. Synthetic encrypted scene.int + plain fes.int + startup.xml
        cst1 = _make_synthetic_cst(
            [
                (cst_codec.TYPE_CHARACTER, "アリス＠少女"),
                (cst_codec.TYPE_MESSAGE, "おはよう、今日もいい天気だね。\\@"),
                (cst_codec.TYPE_EMPTY_LINE, ""),
                (cst_codec.TYPE_CHARACTER, "アリス＠少女"),
                (cst_codec.TYPE_MESSAGE, "隣の行は変更されないテスト文です。"),
                (cst_codec.TYPE_COMMAND, "1 route_a 公園へ行く"),
                (cst_codec.TYPE_COMMAND, "2 route_b 図書館へ行く"),
            ]
        )
        cst2 = _make_synthetic_cst(
            [
                (cst_codec.TYPE_CHARACTER, "ボブ"),
                (cst_codec.TYPE_MESSAGE, "別のファイルにある未変更の日本語セリフ。"),
            ]
        )
        kif_codec.write_kif_archive(
            os.path.join(setup_dir, "scene.int"),
            [("01_intro.cst", cst1), ("02_next.cst", cst2)],
            encrypted=True,
            vcode=synthetic_vcode,
            seed=0x2468ACE0,
        )

        fes_text = (
            "dbgstr デバッグ文字列は無視\n"
            "str[0] str メッセージ速度のサンプルです。\n"
            'messagebox "確認" "この名前でよろしいですか？"\n'
        ).encode("utf-8")
        kif_codec.write_kif_archive(
            os.path.join(setup_dir, "fes.int"),
            [("config_basic.fes", fes_codec.compress_fes(fes_text))],
            encrypted=False,
        )
        with open(os.path.join(setup_dir, "config", "startup.xml"), "w", encoding="utf-8") as fh:
            fh.write('<?xml version="1.0" encoding="UTF-8"?><document><FONT><name>MS Gothic</name></FONT></document>\n')

        # 3. Run extract.py (source mode)
        orig_corpus = os.path.join(tmp, "orig.jsonl")
        os.environ["PAPERCUP_EXTRACT_MODE"] = "source"
        os.environ.pop("PAPERCUP_VERIFY_PATCHED_FILES", None)
        ext_res = extract.extract_corpus(game_dir, orig_corpus)
        assert ext_res["ok"] is True
        orig_rows = [json.loads(l) for l in open(orig_corpus, "r", encoding="utf-8") if l.strip()]
        # Expect: 2 deduplicated speakers + 3 say + 2 choices + 2 fes UI = 9 rows (dbgstr excluded!)
        assert len(orig_rows) == 9, f"Expected 9 rows, got {len(orig_rows)}: {orig_rows}"
        assert sum(1 for r in orig_rows if r["kind"] == "name") == 2

        # 4. Variable-length Chinese probe writeback via build_patch.py
        probe_jsonl = os.path.join(tmp, "probe.jsonl")
        say0 = next(r for r in orig_rows if r["kind"] == "say")
        name0 = next(r for r in orig_rows if r["kind"] == "name" and "アリス" in r["source"])
        fes0 = next(r for r in orig_rows if r["file"].endswith(".fes"))
        probe_say_zh = "【PCUP】中文变长探针：早上好，今天天气真不错呀！"
        probe_name_zh = "爱丽丝"
        probe_fes_zh = "【PCUP】这是文字速度预览样例。"
        with open(probe_jsonl, "w", encoding="utf-8") as fh:
            for row, tgt in (
                (say0, probe_say_zh),
                (name0, probe_name_zh),
                (fes0, probe_fes_zh),
            ):
                fh.write(json.dumps({**row, "target": tgt}, ensure_ascii=False) + "\n")

        patch_dir = os.path.join(tmp, "patch")
        patch_res = build_patch.build_patch(game_dir, probe_jsonl, patch_dir)
        assert patch_res["ok"] is True
        manifest = json.loads(open(os.path.join(patch_dir, "patch_manifest.json"), "r", encoding="utf-8").read())
        assert manifest["hook"]["needed"] is True and manifest["hook"]["codepage"] == 54936

        # 5. Overlay patch into isolated copy and verify_readback
        sandbox = os.path.join(tmp, "sandbox")
        os.makedirs(os.path.join(sandbox, "setup", "config"), exist_ok=True)
        for root, _dirs, files in os.walk(game_dir):
            for f in files:
                src = os.path.join(root, f)
                rel = os.path.relpath(src, game_dir)
                dst = os.path.join(sandbox, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                with open(dst, "wb") as out_fh:
                    out_fh.write(open(src, "rb").read())
        patched_install_rels = []
        for art in manifest["artifacts"]:
            src = os.path.join(patch_dir, *art["patch_rel"].split("/"))
            dst = os.path.join(sandbox, *art["install_rel"].split("/"))
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with open(dst, "wb") as out_fh:
                out_fh.write(open(src, "rb").read())
            patched_install_rels.append(art["install_rel"])

        re_corpus = os.path.join(tmp, "re.jsonl")
        os.environ["PAPERCUP_EXTRACT_MODE"] = "verify_readback"
        os.environ["PAPERCUP_VERIFY_PATCHED_FILES"] = json.dumps(patched_install_rels)
        extract.extract_corpus(sandbox, re_corpus)
        re_rows = {r["id"]: r for r in (json.loads(l) for l in open(re_corpus, "r", encoding="utf-8") if l.strip())}
        assert len(re_rows) == len(orig_rows)
        assert re_rows[say0["id"]]["source"] == probe_say_zh + "\\@"
        assert re_rows[name0["id"]]["source"] == "爱丽丝"
        # Verify binary CST preserves internal ＠voice_alias suffix even though display corpus omits it
        patched_scene = kif_codec.KifArchive(os.path.join(sandbox, "setup", "scene.int"), vcode=synthetic_vcode)
        _, _, patched_entries = cst_codec.parse_cst_entries(cst_codec.decompress_cst(patched_scene.read_entry("01_intro.cst")))
        assert patched_entries[0][2].decode("gb18030") == "爱丽丝＠少女"
        assert re_rows[fes0["id"]]["source"] == probe_fes_zh
        # Untouched neighbor in same file AND in 02_next.cst must remain 100% intact (no mojibake!)
        for r in orig_rows:
            if r["id"] not in (say0["id"], name0["id"], fes0["id"]):
                assert re_rows[r["id"]]["source"] == r["source"], f"Neighbor corrupted: {r['id']}"

        # 6. Multi-frame HG-3 decode + lossless img0000 re-encode roundtrip
        w, h = 16, 12
        f0 = bytearray(w * h * 4)
        f1 = bytearray(w * h * 4)
        for y in range(h):
            for x in range(w):
                i = (y * w + x) * 4
                f0[i : i + 4] = bytes([(x * 15) & 0xFF, (y * 20) & 0xFF, ((x + y) * 9) & 0xFF, 255])
                f1[i : i + 4] = bytes([200, (x * 11) & 0xFF, (y * 17) & 0xFF, 180 if (x + y) % 2 else 255])
        orig_hg3 = _make_synthetic_hg3([(w, h, bytes(f0)), (w, h, bytes(f1))])
        hg3_path = os.path.join(tmp, "ui_btn.hg3")
        with open(hg3_path, "wb") as fh:
            fh.write(orig_hg3)
        png_dir = os.path.join(tmp, "hg3_pngs")
        unpacked = hg3_codec.unpack_hg3_to_dir(hg3_path, png_dir)
        assert unpacked["frame_count"] == 2 and len(unpacked["exported"]) == 2
        repacked_hg3 = os.path.join(tmp, "ui_btn_out.hg3")
        hg3_codec.repack_hg3_from_dir(hg3_path, png_dir, repacked_hg3)
        _ver, rep_frames = hg3_codec.parse_hg3_frames(open(repacked_hg3, "rb").read())
        assert len(rep_frames) == 2
        assert hg3_codec.decode_hg3_frame_rgba(rep_frames[0]) == (w, h, bytes(f0))
        assert hg3_codec.decode_hg3_frame_rgba(rep_frames[1]) == (w, h, bytes(f1))

    print("[test_fixture] catsystem2-kif PASS (PE V_CODE2 + KIF enc/plain + CST + FES + multi-frame HG-3)")


if __name__ == "__main__":
    run_tests()

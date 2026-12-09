---
name: nexas-pacf
description: Streaming script/UI extractor and minimal-delta archive patch builder for NeXAS PACF (.pac zstd/zlib/raw + XOR 0xFF Huffman TOC + .binu8/.bin 0x1C text pools + .lngt language tables).
---

# NeXAS PACF (`nexas-pacf`) v2 GameAdapter

## Supported Formats

- **Archives (`nexas_codec.py`)**: NeXAS PACF `.pac` containers:
  - 12-byte header: `PACF` (`50414346`) or `PAC\x00` (`50414300`), `uint32 LE count`, `uint32 LE pack_type` (`7` = zstd, `3`/`4` = zlib, `0` = raw).
  - Trailing TOC: final `uint32 LE toc_packed_size` preceded by XOR `0xFF` obfuscated MSB-first static Huffman bitstream decompressing to `count * 76` bytes (`64`-byte NUL-padded filename + `offset`, `unpacked_size`, `packed_size`).
  - Note: `pack_type=0` (raw) and `3`/`4` (zlib) are pure stdlib; `pack_type=7` (zstd) uses Python's `zstandard` package when decompressing/repacking modified entries (untouched entries are raw-copied verbatim without decompression).
- **Scripts (`.binu8` / `.bin`)**:
  - Supports all 4 binary text-pool layouts: `header_0x1c` (`0x1C` headered pool), `chunk_0x1c` (chunk tag `0x1C`), `ver_code_pool` (`VER\x00` + code stream + pool), and `direct_code_pool`.
  - Updates pool/chunk length headers cleanly for variable-length translations without altering bytecode indices; preserves `@n`, `@k`, `@p`, `@r<base>@<reading>@`, and `<...>` inline tags verbatim.
- **Language Tables (`.lngt`)**:
  - Decodes UTF-8 BOM, UTF-16LE BOM, UTF-8, and CP932; preserves original BOM, line endings (`\r\n` vs `\n`), blank lines, and required trailing blank line.
- **Load Precedence**: `*.pac` archive entries (`<pac_prefix>/<entry>`) < loose disk files at the matching relative path.

## Extraction & Patch Strategy

1. **Selective Unpacking & Inspection (Zero Full-Archive Unpack)**:
   - **Never** unpack multi-GB voice/CG `.pac` archives in full or attach speculative `io_trace` to unrelated archives.
   - Use `nexas_codec.py` directly via `vn_run_script(runtime="python", ...)` to stream TOCs via `seek()` and read only targeted entries:
     - Discover archives: `pacs = nexas_codec.discover_pac_archives(Path(game_dir))`
     - Open TOC on demand: `arc = nexas_codec.PacArchive(arc_abs)` -> list `arc.entries` and `raw = arc.read_entry(arc.by_lower["start.binu8"])`.
     - Inspect `.binu8`/`.bin` string pools & jump stems with `nexas_codec.parse_nexas_bin_script(raw, is_utf8=...)` and `.lngt` UI tables with `nexas_codec.decode_lngt_file(raw)`.
   - For Title/Config UI assets: inspect UI `.pac` TOCs (e.g. `Visual.pac`, `System.pac`, `UI.pac`) via `nexas_codec.py` to extract ONLY the needed UI images; when localized assets are staged under `.papercup/data/vn/ui-localize/manifest.json`, `build_patch.py` automatically packs entries matching existing `.pac` paths via raw-copy (`ui_localize_consumed` / `ui_localize_handled`) while leaving loose-only assets for platform loose merge.
2. **Streaming Extraction (`extract.py`)**:
   - Reads only the 12-byte header and trailing Huffman TOC via `seek()`, skipping multi-GB media `.pac` archives without decompressing them, and reports archive-resident `.ttf`/`.otf`/`.ttc` fonts in `archive_fonts` with zero extra I/O.
   - **TOC Jump-Target Guard**: collects all archive TOC filenames and extensionless stems across every `.pac` archive and loose file, filtering out jump targets (including Japanese scene stems) so scene transitions never break.
   - Honors `PAPERCUP_EXTRACT_MODE=source|verify_readback`, `PAPERCUP_VERIFY_PATCHED_FILES`, `PAPERCUP_TARGET_ENCODING`, and inverse `PAPERCUP_CHAR_REMAP_PATH` on non-UTF-8 `.bin`/`.lngt` readback.
3. **Minimal-Delta Patching (`build_patch.py`)**:
   - Rebuilds ONLY `.pac` archives containing modified scripts, `.lngt` tables, archive-resident UI assets, archive-resident patched fonts, or smoke scene-jump entries, raw-copying every untouched entry payload verbatim without decompression/recompression.
   - Never mutates `<game_dir>` and writes ZERO `.papercup-*.json` sidecar files.
4. **Encoding & Font Guidance**:
   - Modern `.binu8` scripts are natively UTF-8 — no Shift-JIS byte-shell remapping or Win32 codepage hook is required for Chinese text.
   - Legacy CP932 `.bin` / `.lngt` games honor `PAPERCUP_TARGET_ENCODING` (Path A GBK/GB18030 + Win32 proxy) or `PAPERCUP_CHAR_REMAP_PATH` (Path B CP932 `sjis_fullwidth_slots` remap + `RuntimeAssembler` pure font-load proxy).
   - If `extract.py` reports `archive_fonts` or disk-bundled Japanese-only fonts exist, patch them via `vn_patch_font`; `build_patch.py` automatically packs archive-resident fonts into their owning `.pac` archive and keeps `requires_proxy_load=true` or disk-resident fonts loose (`fonts_handled=true`).
5. **Dual-Track Smoke & Direct-Scene Jump Pattern (`.papercup/tmp/scene-jump/`, Zero-Click Boot-to-Dialogue)**:
   - **Track 1 (`boot`)**: Verify clean startup, Title screen, and (when UI localization is enabled) Config screen with `vn_smoke_live(action="start", smokeMode="boot", ...)` — max 6 interaction steps, no `advance`, never click New Game to grind into scenario.
   - **Track 2 (`direct_scene`, Zero-Click Boot-to-Dialogue)**:
     - **Never** hook only the New Game target (leaving Track 2 trapped on Logos/Warnings/Title). Your jump overlay MUST intercept the **boot startup route** so the game lands directly in the target dialogue scene with **zero clicks**.
     - Do **not** unpack full `.pac` archives. Use `nexas_codec.py` to list the script `.pac` TOC (commonly `Script.pac` / `Update.pac`), inspect the boot/entry script (e.g., `start.binu8`, `init.binu8`, `title.binu8`, or `00_*.binu8`) via `parse_nexas_bin_script()` to identify the initial jump-target scene stem in its `0x1C` string pool, and pick a mid-scene `.binu8`/`.bin` that immediately displays a visible background + speaker/dialogue (avoiding OP movies, fade-to-black intros, or title menus).
     - Build the binary-safe boot-redirect script using `nexas_codec.rebuild_bin_file(orig_boot_bytes, {jump_slot_idx: (orig_stem, target_stem)}, is_binu8=...)` so bytecode string-pool indices and pool length headers stay 100% intact.
     - Stage ONLY minimal jump files under `.papercup/tmp/scene-jump/<pac_prefix>/<boot_script>.binu8` (e.g. `.papercup/tmp/scene-jump/Script/start.binu8`, or bare `<boot_script>.binu8` when unambiguous): `build_patch.py` automatically packs matching `.pac` entries via raw-copy into the smoke-only rebuilt `.pac` (`scene_jump_overlay_handled=true` when all staged files match `.pac` entries; non-archive loose saves remain unconsumed for loose sandbox overlay).
     - Launch Track 2 directly via `vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, probeFile="<pac_prefix>/<target_script>.binu8", sceneJumpOverlay=".papercup/tmp/scene-jump")`.
     - **Stop-loss**: If the initial frame still lands on Logo/Warning/Title, immediately `stop` and fix the boot jump entry in `.papercup/tmp/scene-jump/` rather than blind-clicking Title buttons. Never bundle jump triggers into formal `patch/` builds.

## Verification

Run the zero-copyright synthetic roundtrip fixture:

```bash
python adapters/nexas-pacf/test_fixture.py
```

---
name: artemis-pfs
description: Artemis Engine (.pfs pf2/pf6/pf8 + UTF-8 Lua .ast) streaming extractor and incremental overlay patch builder.
---

# Artemis Engine (`artemis-pfs`) v2 GameAdapter

## Supported Formats

- **Archives**: Artemis `.pfs` (`pf2`, `pf6`, `pf8`, and multi-volume overlays `root.pfs.000`, `root.pfs.001`, ...).
  - `pf6` / `pf2`: unencrypted payload streams.
  - `pf8`: 20-byte XOR key derived from `SHA-1(index_bytes)` (`file[7 : 7 + index_size]`).
- **Scripts**: UTF-8 Lua table `.ast` scripts (`astver = 2.0` block layout and v1 `ast.text` layout).
- **Load Precedence**: `other *.pfs` < `root.pfs` < `root.pfs.000` < `root.pfs.001` < ... < loose disk `.ast` files.

## Extraction & Patch Strategy

1. **Streaming Extraction (`extract.py`)**:
   - Reads only the `.pfs` index table and streams `.ast` script entries on demand — never unpacks multi-GB voice/CG media assets.
   - Extracts dialogue (`say`), choices (`choice`), deduplicated unique speaker names (`name`), and save titles (`savetitle` as `system`).
   - Serializes `{"rt2"}` line breaks as `\\n` and inline Lua command tables (`{"ruby", text="..."}`, `{"/ruby"}`, `{"exfont", ...}`) as `[cmd attr="val"]`.
2. **Incremental Delta Patching (`build_patch.py`)**:
   - Splices only modified text spans back into the original UTF-8 `.ast` source, preserving comments, indentation, and non-text Lua commands losslessly.
   - Packs modified archive-backed `.ast` scripts into the next free incremental overlay (`root.pfs.000` / `root.pfs.001`, matching the base archive's `pf6`/`pf8` version) instead of repacking multi-GB archives.
   - Emits loose replacements for any script already overridden by a loose file on disk, and merges patched fonts from `.papercup/data/vn/fonts/manifest.json`.
3. **Encoding & Font Guidance**:
   - Artemis `.ast` scripts are natively UTF-8 — no Shift-JIS byte-shell remapping or Win32 codepage hook is required for text encoding.
   - If the game ships a Japanese-only bundled font, run `vn_patch_font` to transplant missing CJK glyphs; `build_patch.py` bundles the patched font automatically.

## Verification

Run the zero-copyright synthetic roundtrip fixture:

```bash
python adapters/artemis-pfs/test_fixture.py
```

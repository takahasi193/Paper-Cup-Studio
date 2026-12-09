---
name: artemis-pfs
description: Artemis Engine (.pfs pf2/pf6/pf8 + UTF-8 Lua .ast) streaming extractor and incremental overlay patch builder.
---

# Artemis Engine (`artemis-pfs`) v2 GameAdapter

## Supported Formats

- **Archives**: Artemis `.pfs` (`pf2`, `pf6`, `pf8`, and multi-volume overlays `root.pfs.000`, `root.pfs.001`, ...).
  - `pf6` / `pf2`: unencrypted payload streams.
  - `pf8`: 20-byte XOR key derived from `SHA-1(index_bytes)` (`file[7 : 7 + index_size]`).
- **Scripts**: UTF-8 Lua table `.ast` scripts (`astver = 2.0` block layout, legacy v1 `ast.text` layout, and multilingual externalized `ast.text[N].ja` / `name.ja` / `select.ja` layout with top-level positional `savetitle` blocks).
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
   - If the game ships a Japanese-only bundled font, run `vn_patch_font` to transplant missing CJK glyphs; `build_patch.py` bundles the patched font automatically into the `.pfs.NNN` overlay.
4. **Direct-Scene Smoke Jump Pattern (`.papercup/tmp/scene-jump/`, Zero-Click Boot-to-Dialogue)**:
   - **Never** rely solely on overriding `script/gamestart.ast` (which only runs AFTER clicking "New Game" on the Title screen and traps Track 2 on logos/warnings/title buttons). Your jump overlay MUST intercept the **boot startup route** so the game lands directly in the target dialogue scene with **zero clicks**.
   - Do **not** unpack full `.pfs` archives or attach `io_trace` to unrelated `.tbl` tables. Use `pfs_codec.py` directly on the archive index to read `system/init.lua`, `system/table/list_windows.tbl`, and pick a mid-scene `.ast` under `script/` that immediately renders a visible background + speaker dialogue (avoiding fade-to-black/movie/monologue prologue blocks).
   - Stage only minimal jump files under `.papercup/tmp/scene-jump/`:
     - **Modern Artemis (`system/init.lua` calls `getScriptStartup()` -> `title_start2(fl)`)**:
       1. `system/table/list_windows.tbl`: keep original `init = { ... }` fields, set `startup_script="gamestart",`, clear/remove `startup_flag` and `startui_flag` if present, and when `trial="on"` also set `trial_script="gamestart",` (because `title_start2` checks `init.trial and init.trial_script or nm`).
       2. `script/gamestart.ast`: minimal `astver = 2.0` block calling `{"excall", file="<target_stem>"}` (add `label="<label>"` to jump to a mid-file label).
     - **Legacy Artemis (no `getScriptStartup()` in `system/init.lua`)**:
       1. Stage `script/gamestart.ast` (and set `start_script`/`trial_script` in `list_windows.tbl` if needed) plus a minimal `system/init.lua` override in `system_starting()` changing `eqtag{"jump", file="system/first.iet", label="game_start"}` to `eqtag{"jump", file="system/ui.asb", label="game_start"}` so boot bypasses logos and Title completely.
   - Start Track 2 directly via `vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, probeFile="script/<target_stem>.ast", sceneJumpOverlay=".papercup/tmp/scene-jump")`: `build_patch.py` automatically packs `PAPERCUP_SCENE_JUMP_OVERLAY_DIR` into the smoke-only `.pfs.NNN` overlay (`scene_jump_overlay_handled=true`) — never bundle jump triggers into formal `patch/` builds.

## Verification

Run the zero-copyright synthetic roundtrip fixture:

```bash
python adapters/artemis-pfs/test_fixture.py
```

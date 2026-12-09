---
name: qlie-pack
description: QLIE / IMOSURUME (.pack FilePackVer3.1 / HashVer1.4 + UTF-16LE .s scripts) streaming extractor and additive overlay archive patch builder.
---

# QLIE / IMOSURUME (`qlie-pack`) v2 GameAdapter

## Supported Formats

- **Archives (`qlie_pack.py`)**: QLIE `FilePackVer3.1` `.pack` archives with `HashVer1.4` bucket index trailers (`GameData/data0.pack` .. `dataN.pack` or root-level `*.pack`).
  - Entry obfuscation modes `0` (plain), `1` (entry key stream), and `2` (entry key stream + `pack_keyfile` common table).
  - `1PC\xff` Byte-Pair Encoding (BPE) decompression and literal-only 1PC encoding for rebuilt `HashVer1.4` tables.
- **Scripts & Config (`qlie_text.py`)**: UTF-16LE (BOM) `.s` scenario/UI scripts (`scenario/`, `script/`, `avg/`, `misc/`, `include/`, root `.s`) and key-value UI configs (`System/etc/message.u.txt`, `System/etc/gui.u.txt`, `System/etc/game.txt`), with safe UTF-8 BOM / CP932 fallback.
- **Load Precedence**: Higher-numbered `.pack` archives shadow lower-numbered archives (`data8.pack` > `data0..data7.pack`). Loose files under `GameData/` are ignored by QLIE v3.1 runtimes, **except** `System/etc/Game.txt` which is read via `CreateFileW` before consulting archives.

## Extraction & Patch Strategy

1. **Selective Unpacking & Inspection (Zero Full-Archive Unpack)**:
   - **Never** unpack multi-hundred-MB CG/voice `data*.pack` archives in full or run speculative `io_trace` on unrelated assets.
   - Use `qlie_pack.py` + `qlie_text.py` directly via `vn_run_script(runtime="python", ...)` to inspect TOC indices and extract only targeted entries in runtime precedence order:
     - Locate root & pack dir: `engine_root, pack_dir = qlie_pack.resolve_qlie_game_root(Path(game_dir))`
     - Iterate packs highest-number first: `sorted(pack_dir.glob("*.pack"), key=lambda p: qlie_pack.pack_order_key(p.name), reverse=True)` -> `_meta, entries = qlie_pack.load_entries(p)` -> `raw = entries[name]()` (first hit wins).
     - Decode `.s` scripts or KV configs with `text, enc, bom = qlie_text.decode_text(raw)`.
   - For Title/Config UI image localization: extract ONLY the target UI image entries (`.png`/`.bmp`/`.b` under `script/title/`, `System/`, `ui/`, etc.) via `qlie_pack.py`, localize via `vn-ui-localize`, and register them in `.papercup/data/vn/ui-localize/manifest.json`; `build_patch.py` packs them automatically into the additive overlay `GameData/data{max+1}.pack` (`ui_localize_handled=true`).
2. **Streaming Extraction (`extract.py`)**:
   - Reads only the EOF trailer and entry index table of each `.pack` archive and decrypts/decompresses script and KV entries on demand — never unpacks multi-hundred-MB media archives.
   - Extracts dialogue (`say`, stripping `[rb,base,ruby]` furigana cleanly), deduplicated unique speaker names (`name`), `^select,...` choices (`choice`), quoted menu/dialog strings (narrowing `[pc,payload]` inner display text cleanly), and localized KV UI strings (`system`), and reports archive-resident `.ttf`/`.otf`/`.ttc` fonts in `archive_fonts` with zero extra I/O.
3. **Additive Overlay Patching (`build_patch.py`)**:
   - Splices modified text spans back into original scripts and fans out translated speaker names (`【name】`) across all script files without mutating original `.pack` files or executables.
   - Emits a compact, non-colliding numeric overlay pack (`GameData/data{max+1}.pack`, or custom basename via `PAPERCUP_QLIE_PATCH_PACK`) holding all modified scripts, `avg/imoscripter_fontlist.txt` updates, archive-resident patched fonts, and staged localized UI assets as plain entries with a rebuilt `HashVer1.4` index.
   - Emits loose `System/etc/Game.txt` preserving both translated KV values (such as window titles) and CJK font overrides.
   - Supports nested game subdirectories (`PAPERCUP_GAME_ROOT_REL`), staged UI localization manifests (`ui_localize_handled`), and patched font manifests (`fonts_handled`).
4. **Encoding & Font Guidance**:
   - QLIE v3.1 `.s` scripts are natively UTF-16LE — no Shift-JIS byte-shell remapping or Win32 codepage hook is required for Chinese text.
   - `build_patch.py` updates `DefaultFont=` and `Font[N].Name=` in `System/etc/Game.txt` and `avg/imoscripter_fontlist.txt` honoring `PAPERCUP_QLIE_FONT` -> `PAPERCUP_FONT_FAMILY` -> `Microsoft YaHei`.
   - If `extract.py` reports `archive_fonts` or disk-bundled Japanese-only fonts exist, run `vn_patch_font`; `build_patch.py` automatically packs archive-resident fonts into `data{max+1}.pack` and keeps `requires_proxy_load=true` or disk-resident fonts loose (`fonts_handled=true`).
5. **Dual-Track Smoke & Direct-Scene Jump Pattern (`.papercup/tmp/scene-jump/`, Zero-Click Boot-to-Dialogue)**:
   - **Track 1 (`boot`)**: Verify clean startup, Title screen, and (when UI localization is enabled) Config screen with `vn_smoke_live(action="start", smokeMode="boot", ...)` — max 6 interaction steps, no `advance`, never click New Game to grind into scenario.
   - **Track 2 (`direct_scene`, Zero-Click Boot-to-Dialogue)**:
     - **Never** hook only the New Game branch (which leaves Track 2 trapped on Logos/Warnings/Title). Your jump overlay MUST intercept the **boot startup route** so the game lands directly in the target dialogue scene with **zero clicks**.
     - Do **not** unpack full `.pack` archives. Use `qlie_pack.py` + `qlie_text.py` to read `System/etc/Game.txt` and inspect the boot entry `.s` script (commonly `scenario/boot.s`, `scenario/start.s`, `scenario/init.s`, `avg/boot.s`, or `scenario/title.s`) to confirm the exact boot script path and the engine's jump directive (e.g., `^jump,<target>.s`, `^call,<target>.s`, `^sc,<target>`, or `^goto,<label>`).
     - Pick a mid-scene `.s` script under `scenario/` (or `script/`) that immediately renders a visible background + `【speaker】` + dialogue line — avoiding OP movies, fade-to-black intros, or title menus.
     - Stage ONLY minimal UTF-16LE BOM jump files under `.papercup/tmp/scene-jump/` mirroring the exact internal `.pack` path (e.g., `.papercup/tmp/scene-jump/scenario/<boot>.s` jumping straight to the target scene, or `.papercup/tmp/scene-jump/System/etc/Game.txt` if boot script selection is config-driven — `build_patch.py` automatically routes `System/etc/Game.txt` to the loose config artifact so it is never shadowed while packing `.s` scripts into the smoke-only `GameData/data{max+1}.pack` with `scene_jump_overlay_handled=true`).
     - Launch Track 2 directly via `vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, probeFile="scenario/<target>.s", sceneJumpOverlay=".papercup/tmp/scene-jump")`.
     - **Stop-loss**: If the initial frame still lands on Logo/Warning/Title, immediately `stop` and fix the boot jump entry in `.papercup/tmp/scene-jump/` rather than blind-clicking Title buttons. Never bundle jump triggers into formal `patch/` builds.

## Verification

Run the zero-copyright synthetic roundtrip fixture:

```bash
python adapters/qlie-pack/test_fixture.py
```

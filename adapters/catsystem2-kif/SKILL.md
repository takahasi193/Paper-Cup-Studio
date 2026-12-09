---
name: catsystem2-kif
description: CatSystem2 (.int KIF plain/Blowfish+MT archives, .cst CatScene bytecode, .fes UI layout scripts, and multi-frame HG-3 image codec) streaming extractor and delta patch builder.
---

# CatSystem2 (`catsystem2-kif`) v2 GameAdapter

## Supported Formats

- **Archives (`kif_codec.py`)**: CatSystem2 KIF `.int` archives:
  - Unencrypted KIF (`0x20`-byte and `0x40`-byte filename tables).
  - Blowfish + Mersenne Twister encrypted KIF (`__key__.dat` header).
  - Automatic PE resource passphrase discovery (`V_CODE2/DATA` + `KEY_CODE/KEY` XOR `0xCD`, default `"windmill"`) plus fallback `<v_code>` parsing from `config/startup.xml` and optional `PAPERCUP_CS2_VCODE` environment override — zero hardcoded keys.
- **Scenario Scripts (`cst_codec.py`)**: CatScene `.cst` zlib-compressed bytecode (`0x20` dialogue, `0x21` speaker names deduplicated globally while preserving `＠voice_alias` suffixes, `0x30` choice/jump commands).
- **UI Layout Scripts (`fes_codec.py`)**: `.fes` zlib-compressed layout scripts (extracting only user-visible display directives such as `str[...]`, `messagebox`, `mes`; skipping `dbgstr`/`dbtstr` debug strings).
- **Multi-Frame Images (`hg3_codec.py`)**: Pure-Python `HG-3` multi-frame decoder and lossless `img0000` encoder (`unpack` / `repack` CLI + library) for localizing rasterized UI atlases (`sys_title*.hg3`, `sys_config*.hg3`) into standard PNGs and re-encoding back to valid `HG-3`.
- **Load Precedence**: `*.int` archives (`scene.int`, `fes.int`, `image*.int`, `config.int`, ...) < loose disk files (`scene/*.cst`, `fes/*.fes`, `config/startup.xml`). Supports both flat root and nested `setup/` layouts automatically.

## Extraction & Patch Strategy

1. **Selective Unpacking & Inspection (Zero Full-Archive Unpack)**:
   - **Never** unpack multi-hundred-MB `pcm*.int`/`voice*.int`/`image*.int` archives in full or attach speculative `io_trace` to unrelated media archives.
   - Use `kif_codec.py` directly via `vn_run_script(runtime="python", ...)` to list TOC entries and read only the files you need:
     - Discover root & passphrase: `engine_root, vcode, exe_rel = kif_codec.find_game_engine_root_and_vcode(game_dir)`
     - Open archive index on demand: `arc = kif_codec.KifArchive(os.path.join(engine_root, "scene.int"), vcode=vcode)` -> inspect `arc.entries` and `raw = arc.read_entry("start.cst")`.
     - Inspect `.cst` entries with `cst_codec.parse_cst_entries(cst_codec.decompress_cst(raw))` and `.fes` text with `fes_codec.decompress_fes(raw)`.
   - For Title/Config `.hg3` UI art localization:
     - Extract ONLY the target `.hg3` entries from `image*.int` via `kif_codec.py`, then unpack frames to PNG: `python "<adapter_dir>/hg3_codec.py" unpack "<in.hg3>" "<png_dir>"`.
     - Localize PNG frames via `vn-ui-localize` and stage them as `<stem>#<idx>.png` (or `<stem>.png`) under `.papercup/data/vn/ui-localize/` (`manifest.json` or `staged/`); `build_patch.py` automatically re-encodes them losslessly into `.hg3` and fast raw-copy repacks only the owning `.int` archive (`ui_localize_handled=true`).
2. **Streaming Extraction (`extract.py`)**:
   - Scans only script-bearing `.int` archives (skipping `pcm`/`bgm`/`se`/`voice`/`image`/`img`/`psz`/`movie`/`mot`/`ptcl`/`tag` media packs), plus loose `scene/*.cst` / `fes/*.fes` overrides, and reports archive-resident `.ttf`/`.otf`/`.ttc` entries in `archive_fonts` with zero extra I/O.
   - Strictly decodes source corpus in `cp932` during `PAPERCUP_EXTRACT_MODE=source`, and decodes patched archives with target encoding (`gb18030` or `cp932` + inverse `PAPERCUP_CHAR_REMAP_PATH`) during `verify_readback`.
3. **Delta Patching (`build_patch.py`)**:
   - Rebuilds only modified `.int` archives via fast raw-copy stream repack (`repack_kif_archive`, copying untouched encrypted entries verbatim without decrypt/re-encrypt), preserving original KIF encryption, `seed`, and `vcode`.
   - Automatically merges staged localized UI PNGs into `.hg3` (`ui_localize_handled=true`) and routes patched fonts from `.papercup/data/vn/fonts/manifest.json` (`fonts_handled=true`): archive-resident fonts are packed into their owning `.int` archive, while `requires_proxy_load=true` or disk-resident fonts remain loose.
4. **Encoding & Font Guidance (Shift-JIS Path A / Path B)**:
   - **Path A (default for `zh-CN`)**: Transcodes patched `.cst` archives uniformly to `gb18030`, updates `config/startup.xml` `<FONT>` face (`PAPERCUP_FONT_FAMILY` or `Microsoft YaHei`), and emits `papercup_patch.ini` + `hook` metadata (`win32_proxy`, `codepage=54936`, `charset=134`) + `version.dll` so both translated Chinese and untouched Japanese render cleanly.
   - **Path B (automatic when `PAPERCUP_CHAR_REMAP_PATH` is set via `vn_patch_font(remapMode="sjis_fullwidth_slots")`)**: Encodes modified strings as valid CP932 bytes, updates `config/startup.xml` with `PAPERCUP_FONT_FAMILY` when set, and relies on Paper Cup's `RuntimeAssembler` to auto-bundle pure font-load mode proxy (`codepage=0`, `charset=128`, `force_font_name=1`) without disturbing CP932 decoding.
   - If `extract.py` reports `archive_fonts` or disk-bundled Japanese-only fonts exist, patch them via `vn_patch_font`; `build_patch.py` bundles them automatically.
5. **Dual-Track Smoke & Direct-Scene Jump Pattern (`.papercup/tmp/scene-jump/`, Zero-Click Boot-to-Dialogue)**:
   - **Track 1 (`boot`)**: Verify clean startup, Title screen, and (when UI localization is enabled) Config screen with `vn_smoke_live(action="start", smokeMode="boot", ...)` — max 6 interaction steps, no `advance`, never click New Game to grind into scenario.
   - **Track 2 (`direct_scene`, Zero-Click Boot-to-Dialogue)**:
     - **Never** hook only the New Game target (leaving Track 2 trapped on Logos/Warnings/Title). Your jump overlay MUST intercept the **boot startup route** so the game lands directly in the target dialogue scene with **zero clicks**.
     - Do **not** unpack full `.int` archives. Use `kif_codec.py` + `cst_codec.py` (and read `config/startup.xml` for `<start>`/`<scene>` if present) to inspect `scene.int` (typically `start.cst` / `title.cst` / `startup.cst`) and `fes.int` (`title.fes`) to verify the boot entry script and exact jump command (`0x30` `jp <target_stem>` or `call <target_stem>`).
     - Pick a mid-scene `.cst` in `scene.int` that immediately renders a visible background + speaker (`0x21`) + dialogue (`0x20`) — avoiding fade-to-black, OP movies, or monologue-only prologue scripts.
     - Stage ONLY minimal jump files under `.papercup/tmp/scene-jump/`:
       - Place the boot-redirect `.cst` at `.papercup/tmp/scene-jump/scene/<boot_stem>.cst` (built via `cst_codec.compress_cst(...)` with a `0x30` jump command `jp <target_stem>` or the game's verified boot-jump sequence; add `fes/<boot_fes>.fes` if the game boots through `.fes` before `.cst`).
       - Path rule: `build_patch.py` maps `<archive_stem>/<entry>.cst` (e.g. `scene/start.cst` -> `scene.int`, `fes/title.fes` -> `fes.int`) or bare `<entry>.cst` directly into the smoke-only rebuilt `.int` archive (`scene_jump_overlay_handled=true` when all staged files are `.cst`/`.fes`; non-archive files like loose saves remain unconsumed for loose sandbox overlay).
     - Launch Track 2 directly via `vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, probeFile="scene/<target_stem>.cst", sceneJumpOverlay=".papercup/tmp/scene-jump")`.
     - **Stop-loss**: If the initial frame still lands on Logo/Warning/Title, immediately `stop` and fix the boot jump entry in `.papercup/tmp/scene-jump/` rather than blind-clicking Title buttons. Never bundle jump triggers into formal `patch/` builds.

## Verification

Run the zero-copyright synthetic roundtrip fixture:

```bash
python adapters/catsystem2-kif/test_fixture.py
```

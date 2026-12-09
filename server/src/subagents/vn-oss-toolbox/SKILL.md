---
name: vn-oss-toolbox
description: Playbook for Paper Cup's internalized OSS unpack and script-codec toolbox via `vn_oss_tool` and `vn_unpack` (GARbro CLI script-first archive extraction, VNTextPatch bidirectional JSON extract/insertlocal, FreeMote PsbDecompile, unrpyc, and safe external directory import) before writing custom binary unpackers from scratch.
metadata:
  version: "1"
---

# VN OSS Unpack & Script Toolbox Playbook

Use this skill alongside `vn_oss_tool` and `vn_unpack` whenever a visual novel uses commercial/packaged containers or compiled binary scripts before writing custom binary unpackers from scratch.

## 1. Decision Matrix (Stage 1 -> Stage 2 -> Extraction / Adapter)

1. **Inspect first**: Run `vn_oss_tool(action="list")` (and `vn_detect`) to inspect container engine, matched repo/global v2 adapters (such as `artemis-pfs`), primary `.exe`, Stage 2 payload counts, candidate archive sizes/categories, and installed/bound OSS tools (`garbro-cli`, `freemote-psb`, `vntextpatch`, `unrpyc`, `rvpacker-txt-rs`, `alice-tools`, `sc3tools`).
   - If `vn_detect` already reports a verified repo/global v2 `GameAdapter` (e.g., `artemis-pfs` for Artemis `.pfs` + `.ast`), prefer `vn_adapter_verify` -> `vn_adapter_run(action="extract")` -> `vn_adapter_run(action="build_patch")` directly instead of unpacking multi-GB archives via GARbro.
   - If a needed tool is missing, check `installWarning` / `customBoundDir` first: install codec/unpack tools via `vn_oss_tool(action="install", tool=...)` (`garbro-mod`, `vntextpatch`, `freemote`, `unrpyc`, `rvpacker-txt-rs`), and install curated reverse-engineering/engine tools via `tool_cache(action="install", tool=...)` (`alice-tools`, `sc3tools`, `assetripper`, `il2cppdumper`, `rpatool`, `chinesize`, `dir-a-revn`, `galgame-reverse`, `mingw-x86`/`mingw-x64`), or ask the user to bind a local portable folder in Settings if the release is a `setup.exe` installer (422). For Unity `UnityFS` AssetBundles / `resources.assets`, check `tool_cache(action="probe")` for optional `unitypy` (`pip install UnityPy`) and use `server/src/vn/scripts/unity_assets.py` (`inspect` / `extract-text` / `patch-text`).
   - If the user already unpacked scripts externally (e.g. KrkrExtract / AssetRipper), call `vn_oss_tool(action="import_dir", sourceDir=...)` to safely stage them into `.papercup/tmp/unpacked/imported/`.
2. **Stage 1 — Container Unpack**:
   - **Standard RPA / XP3 / NSA / PE+ZIP / RGSS (`.rgssad` / `.rgss2a` / `.rgss3a`)**: Use `vn_unpack` (default `provider="auto"`). Note: for RPG Maker XP/VX/VX Ace, packed `.rgss*a` archives take priority over loose `Data/` files at runtime, so patch delivery must repack the `.rgss*a` archive (built-in via `vn_writeback`; legacy `vn_repack` is only enabled under `PAPERCUP_LEGACY_TOOLS=1`).
   - **Commercial containers (CatSystem2 `.int`, Artemis `.pfs`, Siglus `.pck`, BGI `.arc`, Majiro `.arc`, YU-RIS `.ypf`, QLIE `.pack`, etc.)**: Call `vn_oss_tool(action="unpack", tool="garbro-cli", archives=[...])` (or `vn_unpack(provider="garbro")`).
3. **Stage 2 — Secondary Script Decode**:
   - **PSB / `.scn` / `.mdf`**: `vn_oss_tool(action="decode", tool="freemote-psb")` -> outputs `.papercup/tmp/unpacked/psb_json/`.
   - **Binary scripts (`.cst`, `.asb`, `.ast`, `.mjo`, `.ybn`, `.ws2`, `.ss`)**: `vn_oss_tool(action="decode", tool="vntextpatch")` -> outputs `.papercup/tmp/unpacked/vntextpatch_json/`.
   - **RPG Maker XP/VX/VX Ace Ruby Marshal (`.rxdata`, `.rvdata`, `.rvdata2`)**: `vn_oss_tool(action="decode", tool="rvpacker-txt-rs")` -> outputs `.papercup/tmp/unpacked/rvpacker_txt/` (skips `Scripts.*` by default; pass `includeScripts=true` only when needed). Writeback uses `vn_oss_tool(action="insert", tool="rvpacker-txt-rs", sourceDir=..., jsonDir=..., outDir=".papercup/tmp/rvpacker_rebuilt")` strictly inside `.papercup/tmp/`.
   - **Ren'Py `.rpyc`**: `vn_oss_tool(action="decode", tool="unrpyc")` -> outputs `.rpy` in-place under `.papercup/tmp/unpacked/`.
4. **Stage 3 — Corpus Ingestion vs `schema: 2` `GameAdapter`**:
   - **Direct `vn_classify` ingestion**: `vn_classify` (via structured extractor) directly ingests `vntextpatch_json/`, `psb_json/`, `rvpacker_txt/`, Artemis `.ast`, `.ks`, `.rpy`, and `.txt` into `.papercup/data/build/{scenario,ui}.jsonl`.
   - **Deliverable `GameAdapter` (`schema: 2`)**: When writeback requires custom binary patching, VNTextPatch `insertlocal`, or Dir-A loose-file / overlay / hook delivery, author a `schema: 2` `.papercup/adapters/<name>/` wrapping the verified OSS decode/insert flow (check `vn_adapter_run(action="schema")`).

## 2. GARbro Script-First Discipline

- **Inspect sizes & categories first**: `vn_oss_tool(action="list")` ranks candidate archives (`script_priority` -> `general` -> `media`).
- **Target script packs first**: Pass explicit `archives: [...]` (e.g. `["scene.int", "script.pfs"]`) so you extract scripts in seconds without unpacking multi-GB `voice` / `bgm` / `cg` / `movie` archives.
- **Avoid blind media extraction**: Keep `includeMedia` unset (`false`) unless script/UI assets live inside a media-named pack or all archives are media-named.
- **Pivot immediately on encryption/custom keys**: If `garbro-cli` fails with wrong-key/unknown-encryption errors or produces empty/corrupt output, do NOT retry blindly—pivot to `vn-reverse-engineering` (`vn_re_trace` / `vn_re_inspect`) to inspect custom keys or Dir-A loose/VFS hooks.

## 3. VNTextPatch Bidirectional Playbook (`extractlocal` + `insertlocal`)

- **Supported extensions**: `.cst` (CatSystem2), `.asb` / `.ast` (Artemis), `.mjo` (Majiro), `.ybn` (YU-RIS), `.ws2` (AdvHD), `.ss` (Siglus), plus `.txt`/`.scn`/`.dat` variants handled by VNTextPatch.
- **Bidirectional adapter flow**:
  1. `decode` (`extractlocal`): `vn_oss_tool(action="decode", tool="vntextpatch")` extracts scripts to `.papercup/tmp/unpacked/vntextpatch_json/`.
  2. `insert` (`insertlocal`): `vn_oss_tool(action="insert", tool="vntextpatch", sourceDir=..., jsonDir=..., outDir=".papercup/tmp/vntextpatch_rebuilt/...")` rebuilds modified binary scripts from updated JSON back into `.papercup/tmp/vntextpatch_rebuilt/` (strictly isolated under `.papercup/tmp/`).
  3. Inside a `schema: 2` `GameAdapter`, let `extract` emit normalized corpus rows and `build_patch` apply translated text to copies of the VNTextPatch JSON, run `VNTextPatch.exe insertlocal` into a temp dir, and emit `patch/files/...` + `patch_manifest.json` (plus any Dir-A loose/overlay wrapper or Shift-JIS/GBK proxy config required by the engine).
- **Mandatory Pre-Translation Gate**:
  - **ALWAYS** verify the adapter with **Oracle 1 (`vn_adapter_verify`)** AND **dual-track Chinese probe smoke** (`boot` + `direct_scene` with `sceneJumpOverlay` via `vn_smoke_live` for multimodal models or `vn_smoke_test` for text-only models, using probe lines containing simplified-only characters `这/为/们/说/么/个`) **BEFORE** calling `vn_request_character_confirmation` or launching full `vn_translate_batches`.
  - Verify consumer-side loading (whether loose files override packed archives or require an overlay pack/hook) and font/encoding compatibility (Unicode vs Shift-JIS 3-path tree).

## 4. FreeMote & `unrpyc` Notes

- **FreeMote (`freemote-psb`)**: Targets `.scn` / `.psb` / `.mdf` (or `.bin`/`.dat` with `PSB\0` / `mdf\0` magic) and writes `.json` + `.resx.json` to `.papercup/tmp/unpacked/psb_json/` (capped per run; `vn_classify` ignores `*.resx.json`). Check whether the engine reads raw `.scn` or loose `.psb` overrides before designing `build_patch`.
- **`unrpyc`**: Requires host Python 3 (`tool_cache(action="probe")` checks `python`). Decompiles `.rpyc` -> `.rpy` under `.papercup/tmp/unpacked/` so `vn_classify` can separate `say` vs `ui`. For Ren'Py translation patches, emit standard `game/tl/<lang>/*.rpy` or validated script replacements in `patch/`—never overwrite original `.rpa`/`.rpyc` in place.

## 5. Hard Safety Rules

- **NEVER** mutate, overwrite, or delete original game archives, `.exe`, `.dll`, or original scripts in the game directory; write intermediate rebuilds strictly under `.papercup/tmp/` and final patches to `patch/`.
- **NEVER** run `setup.exe` / installer binaries; only use verified portable executables from `~/.papercup/tools/` or user-bound local tool directories.
- **NEVER** launch GUI windows (`garbro-gui` is excluded from Agent tools—use `garbro-cli` or ask the user to extract/bind via Settings).

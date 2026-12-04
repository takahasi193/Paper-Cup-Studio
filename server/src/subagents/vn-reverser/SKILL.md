---
name: vn-reverse-engineering
description: Paper Cup v2 methodology for visual-novel reverse engineering and GameAdapter authoring using Stage 0 Knowledge-First research (vn_oss_tool, web_search, vn_re_lookup, web_fetch, tool_cache), optional builtin reference accelerators (vn_detect, vn_unpack, vn_classify, vn_re_inspect, vn_re_trace), Dir-A patch strategies (no-repack loose files, VFS hooks, bytecode tail-append, semi-dynamic buffer replacement), the 2-verb GameAdapter contract (extract + build_patch), fast 4-stage binary funnel, and layer-scoped epistemic invalidation.
metadata:
  version: "4"
---

# VN Reverse Engineering & Adapter Authoring Methodology (v2)

This skill is mounted directly on the **main agent** (a full general coding agent with `read`, `write`, `edit`, `ls`, `find`, `bash`, `vn_oss_tool`, `web_search`, `web_fetch`, `tool_cache`, `vn_re_lookup`, `vn_re_inspect`, `vn_re_trace`, `vn_patch_font`, `vn_adapter_verify`, `vn_adapter_run`, `vn_adapter_promote`) AND on the optional `reverser` subagent when isolating noisy binary exploration.

## 0. Stage 0 Knowledge-First, Optional Builtin Accelerators & 2-Verb `GameAdapter`

> **Builtin Tools Are Optional Reference Accelerators (NOT Sole Truth)**:
> `vn_detect`, `vn_unpack`, `vn_classify`, and `vn_re_*` only cover a small set of standard layouts and heuristics. Treat them as optional shortcuts when they cleanly match—**never** as the authoritative truth. Whenever any builtin result fails, returns 0 rows, misclassifies, or mismatches a vendor variant, **IMMEDIATELY bypass builtin tools** and freely use internalized OSS tools (`vn_oss_tool` / `tool_cache`) or custom Python/C scripts + a `schema: 2` `GameAdapter`.

1. **Mandatory Stage 0 Knowledge-First Mindset (Before Coding Reverse Scripts)**:
   - **Surface Inventory & OSS Toolbox First**: Inspect directory layout, `.exe`/`.dll`/plugin names, file extensions, and header magic bytes first. Check `vn_oss_tool(action="list")` (and read `vn-oss-toolbox` `SKILL.md` when needed) to leverage internalized OSS tools (`garbro-cli` script-first unpack, `vntextpatch` bidirectional extract/insertlocal, `freemote-psb`, `unrpyc`, `import_dir`) before coding unpackers from scratch; still gate any OSS-backed `schema: 2` `GameAdapter` with Oracle 1 + 5-10 line probe smoke (`vn_smoke_test`) BEFORE character confirmation and full batch translation.
   - **Search Knowledge BEFORE Writing Scripts**: Call `web_search` (wikis/blogs/forums/tool repos), `vn_re_lookup` (GitHub code/file search), `web_fetch`, and `tool_cache` (`catalog` / `probe` / `list` / `locate` / `install` for `garbro-mod` portable or user-bound local dir—note `garbro-cli` upstream is a `setup.exe` blocked by 422—plus `vntextpatch`, `freemote`, `unrpyc`, `dir-a-revn`, `galgame-reverse`, `rpatool`, `python`, `fonttools`, `mingw-x86`, `mingw-x64`) to research the engine or vendor variant, public OSS unpackers/tools, patch mount/loading mechanism, and font/encoding quirks.
   - **Local Byte Verification**: Verify retrieved specs or OSS tools directly on real local bytes before implementing a full `GameAdapter`.
2. **2-Verb `GameAdapter` Lifecycle (`.papercup/adapters/<name>/`)**:
   - **Check schema before authoring**: Call `vn_adapter_run(action="schema")` or read `references/adapter-contract.md` (`"schema": 2`, `extract.command`, `build_patch.command`; never create root `adapters/` or invent `[vn.adapter]` in `papercup.toml`).
   - Author `.papercup/adapters/<name>/adapter.json` + `extract` + `build_patch` (workspace adapters are freely editable during development).
   - **Unified Verification Contract (Oracle 1 + Dual-Track Oracle 2 smoke)**:
     - **Oracle 1**: `vn_adapter_verify(adapterName=...)` validates full extraction, variable-length probe roundtrip, and font coverage.
     - **Oracle 2 Stage 1 (`boot`)**: `vn_adapter_verify(adapterName=..., runSmoke=true)` defaults to `smokeMode="boot"` — verifies clean patch startup & Main Title rendering (no crash, no mojibake/tofu).
     - **Oracle 2 Stage 2 (`direct_scene`)**: when the engine supports low-cost scene jumping, choose a mid-scene dialogue block/script that immediately renders a visible background + speaker dialogue (avoiding opening black-fade/video/monologue-only prologue blocks), ensure that target line is translated in the probe patch, place ONLY the minimal jump trigger in `.papercup/tmp/scene-jump/`, and run `vn_smoke_test(smokeMode="direct_scene", sceneJumpOverlay=".papercup/tmp/scene-jump", preTranslateProbe=true)` (**NEVER** include jump trigger files in `build_patch`!). If direct scene jumping is impractical for a compiled bytecode VM engine, state so honestly and fall back to `smokeMode="auto"`.
   - Extract corpus to workspace: `vn_adapter_run(action="extract", adapterName=...)` -> writes `.papercup/data/build/{scenario,ui}.jsonl` & `.papercup/data/vn/text.json`.
   - Run `vn_extract_roster` -> `vn_request_character_confirmation` -> `vn_plan` -> `vn_translate_batches` -> `vn_post_qa_parallel`.
   - Build deliverable patch: `vn_adapter_run(action="build_patch", adapterName=...)` -> consumes `.papercup/data/results/` and outputs `patch/` (+ `patch_manifest.json` + `install_patch.bat`).
   - Finalize: `vn_smoke_test` (with real vision rendering verification when a vision-capable model is available) -> `vn_accept` -> `vn_release` -> optional `vn_adapter_promote`.

## 1. Fast 4-Stage Funnel (Route the Target First)

> **Mandatory Pre-Serializer Checks (Run BEFORE writing custom binary unpack/repack serializers)**:
> - **Delivery Chain Fast-Check**: Before investing in full archive repacking serializers or burning full `vn_smoke_test(overlayPath=...)` runs, verify the engine's actual runtime mount/load order using `vn_re_trace(mode="io_trace", overlayPath=...)` or startup/storage scripts (e.g., whether loose overrides work, whether `patch.xp3` requires a flat root vs. subdirectories, or how numbered archives mount). `vn_re_trace` stages the overlay in an isolated sandbox and reports exact `overlay_access` (`opened` / `read_bytes` / `dll_loaded`). Never treat baseline `loose_file_probes(0)` (without `overlayPath`) as proof that loose-file override is unsupported — always stage 1 harmless extracted file via `overlayPath`/`overlayTarget` to verify `overlay_access` before choosing full archive repack.
> - **Full Font & Pre-rendered Bitmap/Atlas Audit**: Enumerate **all** bundled `.ttf`/`.otf`/`.ttc` weights/variants plus any pre-rendered bitmap/atlas assets (`.tft`, `_font_cache`, `*font_atlas*`, `*bitmap_font*`, `*glyph_atlas*`, `.fnt`, or font-list/mapping configs) before building patches, so loose TTFs are never silently bypassed by pre-rendered glyph caches or unpatched weights.

1. **Stage 0 — Surface Triage + Knowledge Search + Consolidated Byte Oracle**:
   - Inspect directory structure, `.exe`/`.dll` names, extensions, and header magic; call `vn_oss_tool`, `web_search`, `vn_re_lookup`, `web_fetch`, and `tool_cache` first.
   - Optionally use `vn_re_inspect(action="archive")` as an accelerator for 64 B head/tail hex, 4 KB entropy chunks, lag autocorrelation, and common signatures (`PNG`, `BMP`, `JPG`, `OGG`, `WAV`, `ZLIB`, `ZIP`, `ZSTD`, `LZMA`).
   - Test retrieved specs on local bytes with **one consolidated script** and **one decisive byte oracle** (offsets/sizes sum cleanly; `len(decompressed) == declared_usize`; decoded strings yield coherent dialogue/names). Never mark recalled/searched specs as confirmed until the byte oracle passes.
2. **Stage 1 — Dynamic + Static Consumer Anchoring**:
   - Read [PE and disassembly](references/pe-and-disassembly.md) and [archive and codec triage](references/archive-and-codec-triage.md) via their full `<location>`-relative paths when needed.
   - On Windows PE targets, **prefer `vn_re_trace` before scanning raw assembly**:
     - `vn_re_trace(mode="io_trace")`: captures `CreateFile` (with `opened=true/false`) / `GetFileAttributes` / `FindFirstFile` loose-file override probes and `ReadFile` offsets + main `.exe` caller VAs; optionally pass `overlayPath`/`overlayTarget` to stage overrides into the trace sandbox and observe exact `overlay_access` (`probed` / `create` / `opened` / `read_bytes` / `dll_loaded`) before calling full `vn_smoke_test(overlayPath=...)`.
     - `vn_re_trace(mode="read_watch")`: sets a `DR0` hardware read/write watchpoint on the `ReadFile` buffer to capture the exact decryption/decompression instruction VA and caller stack.
     - `vn_re_trace(mode="va_snapshot", vas=[...], memExprs=[...], dumpBytes=64)`: captures x64dbg-style synchronized snapshots (full registers, top-of-stack + callers, and dereferenced memory hex + UTF-8/CP932/UTF-16LE previews) at arbitrary static VAs/RVAs (e.g., decryption loop exits or script parser entries).
   - Use `vn_re_inspect(action="pe_overview")` + `vn_re_inspect(action="xrefs")` to resolve Win32 File/Text API IATs, `.rdata` error/archive string xrefs, and C++ RTTI `.?AV...@@` class hierarchies.
3. **Stage 2 — Algorithm Extraction & Neighbor Discovery**:
   - Call `vn_re_inspect(action="disasm", va=..., neighbors=true)` on anchored VAs to inspect annotated instructions and sibling functions within `+/-0x600`. Focus on function inputs/outputs rather than unrelated C++ template plumbing.
   - **Two-Step Algorithm Transcription**: When porting a custom decryption/decompression loop from disassembly, first transcribe instructions **1:1 into literal register/byte-accurate Python** and verify it passes your byte oracle before simplifying or refactoring.
4. **Stage 3 — 4-Level Pragmatic Repack Ladder (Dir-A Methodology Elevated)**:
   Dir-A minimal-invasion strategies are **first-class `build_patch` implementations** — prefer the simplest safe closed loop over brute-force archive repacking:
   1) **免封包 / Native loose-file override or VFS Hook** verified by `vn_re_trace(io_trace)` (or additive overlay packs such as `patch.xp3`);
   2) **字节码尾部追加写回 / Uncompressed or literal-only fake compression framing** (e.g., appending expanded strings to the tail of a script/bytecode buffer and patching offsets, or LZSS `0xFF` literal flag bytes accepted by the exact decompressor);
   3) **Full re-compression & re-obfuscation** (preserving untouched non-script media/assets byte-for-byte);
   4) **半动态 Buffer 替换 (File-level semi-dynamic buffer replacement hook)** preferred over text-level display hooks (avoids backlog desync and state corruption; last resort only, never mutate original game `.exe` on disk — emit hook DLL + `papercup_patch.ini` into `patch/`).
   - **Non-Native Packaged VN Runtimes**:
     - **Electron / ASAR / JS**: inspect ASAR header/index and `package.json`/renderer JS directly.
     - **Unity VN (Mono / IL2CPP / Utage / Naninovel / Fungus / Ink)**: follow the Unity triage ladder from `vn_detect` (`unity_meta` / `unity_framework` / `unity_font_triage` / `unity_tier`) — **NEVER blindly disassemble `GameAssembly.dll`**:
       1. `direct_loose`: `StreamingAssets/` contains plaintext `.nani`, Utage CSV/TSV, or `.ink.json` -> extract & delta-patch directly without touching bundles or native binaries.
       2. `assetbundle_unitypy`: unencrypted `UnityFS` AssetBundles / `resources.assets` -> inspect with `server/src/vn/scripts/unity_assets.py inspect` (`UnityPy`) to locate `TextAsset` / `MonoBehaviour` / `Font` / `TMP_FontAsset`; use `AssetRipper` (`tool_cache`) only as read-only structure reference.
       3. `il2cpp_needs_triage`: verify `global-metadata.dat` magic `0xFAB11BAF` (`AF 1B B1 FA` LE) first; if plaintext, run `Il2CppDumper` (`tool_cache`) to recover `MonoBehaviour` class layouts instead of raw disassembly.
       4. `encrypted_manual_triage`: non-`0xFAB11BAF` `global-metadata.dat` or non-`UnityFS` encrypted bundles -> stop raw disassembly, run `vn_re_trace(io_trace)` to locate the loader boundary or surface an explicit encryption caveat to the user.
       5. **Font triage (TMP SDF vs Legacy Font)**: Legacy `Font` (`.ttf`/`.otf`) can be patched via `vn_patch_font` or replaced via `UnityPy`; static `TMP_FontAsset` (TextMeshPro SDF atlas) CANNOT be fixed by plain `.ttf` patching — report the exact Unity major version (`2018`/`2019`/`2022`/`6000`) and recommend matching-version Dynamic Fallback or BepInEx TMP Fallback bundles.
     - **Godot PCK**: check standalone `.pck` or embedded EOF trailer layout.
     - **SQLite / Structured Config**: read schema first on a quiescent copy (+ `-wal` if present).

## 2. Layer-Scoped Epistemic Discipline (Observation vs Inference vs Unknown)

Every claim in `.papercup/research/<engine>/` MUST record its **data layer** (`[layer: raw]`, `[layer: post-xor]`, `[layer: post-decompress]`, `[layer: inner-script]`) and keep three categories separate:

- **Observation**: exact byte provenance — `file offset`, `RVA`/`VA`, `hex` bytes, `size`, or `SHA-256`, plus literal tool output.
- **Inference**: guessed field semantics or candidate transforms inferred from static/dynamic inspection.
- **Unknown**: unresolved trailers, unreached indirect calls, uninitialized `.bss`/`.data` slots, or untested codecs.

Critical epistemic rules:

- **Layer-Scoped Invalidation**: Whenever a new outer layer (such as XOR decryption or outer container unpacking) is verified and peeled, **ALL header-size guesses, entropy claims, and compression rejections tested on the earlier outer layer are AUTOMATICALLY INVALIDATED**. Never carry old-layer rejections forward as `DO NOT RETRY`; immediately re-test decompression starting right after verified fixed header fields using exact `len(out) == declared_usize` (never subtract guessed header bytes).
- **Bounded negative searches stay bounded**: `find() == -1`, `[]`, or low `0x30`/kana frequency proves absence **only under that probe's encoding/offset/layer assumptions**.
- **No filename-only attribution**: corroborate layout claims with format-aware parsing or consumer inspection.

## 3. Summary-First & Anti-Spin Execution

- **Small-slice triage first**: use `vn_re_inspect` and print concise summaries (`<= ~100` lines) straight to `stdout` instead of writing scratch `.txt`/`.log` dumps only to `read` them back.
- **Single-script aggregation**: edit and re-run **one** consolidated analysis script in `.papercup/tmp/<engine>/` instead of spawning `probe1.py`, `probe2.py`, ... across turns.
- **Hypothesis stop-loss**: never repeat an unchanged failing probe. After 2–3 failed probes on one layer, log the layer-tagged failure in `02-hypotheses.md` and pivot immediately to `vn_re_trace` or `vn_re_inspect`.

## 4. Staged Closure Checklist (Before `vn_adapter_verify` / `vn_learn_skill`)

1. **Container & TOC**: header fields, entry offset/size table, and exact role of any trailing bytes (`unresolved TOC` vs `verified non-runtime trailing payload`).
2. **Outer Codec Oracle**: decryption and decompression verified `N/N` across all entries (exact `len(out) == declared_usize`), or bypassed cleanly via verified Dir-A VFS/loose-file/buffer hook.
3. **Inner Text & Track Classification**: extracted samples contain genuine player-facing `kind="say"` dialogue/narration plus `system`/`ui` rows; internal keys, assertion logs, and TOC-matching jump targets (even containing Japanese) are filtered out. When an engine stores speaker names in multi-slot structures (e.g., an internal voice/lookup key slot + a display name slot), preserve internal lookup keys untouched and translate only the display slot. When rich-text/AST scripts split a single spoken utterance across multiple array/tag fragments due to ruby/furigana or inline style/control tags (e.g. attributed tag tables like `{"ruby", text=...}`, `{"font", ...}`), merge fragments belonging to the same utterance into one whole-sentence translation unit (cleanly stripping non-translatable style/ruby tags or preserving reversible inline markup declared in `control_pattern`) and never leak tag names or emit broken half-sentence fragments. When **multi-language parallel tracks** exist (per-language dirs or multi-locale columns), document all discovered tracks and filter strictly to the user-confirmed source language rather than mixing languages.
4. **Font Loading & Charset Constraint Audit**: enumerate ALL bundled font weights/variants (Regular/Medium/Bold, etc.) referenced by the game, inspect each font's `cmap`, engine config font directives, and PE IAT (`AddFontResourceExW` / `AddFontMemResourceEx` / `CreateFontIndirectW` / `EnumFontFamiliesExW`) for `SHIFTJIS_CHARSET` (`0x80`) or fixed-pitch filtering (`FIXED_PITCH` / `xAvgCharWidth`). Record findings in `01-layout.md` & adapter notes (and declare `runtime_charset = "shift_jis"` when Unicode scripts hit CP932/0x80 runtime checks), and invoke `vn_patch_font` for every referenced weight/variant to patch missing target glyphs in-place (preserving base metrics & Japanese charset).
5. **Consumer-Side Variable-Length & Full-Archive Integrity**: proven whether script/VM references strings by **record index** or **byte/unit offset**, and whether `build_patch` (or `repack.py`/`apply.py`) recalculates every dependent size, offset, header/TOC entry, and checksum across every sampled script extension (or appends/hooks safely). Never drop media/assets and shrink a replaced large archive — preserve all untouched entries byte-for-byte unless using an additive overlay (`action="add"` / VFS).
6. **Clean Writeback & Oracle Verification**: `extract` emits strict JSONL (`id`, `file`, `line >= 1`, `kind`, non-empty single-line `source`, optional `speaker`/`track`), `build_patch` reads `row["target"]` (honoring `PAPERCUP_TARGET_ENCODING` and `PAPERCUP_CHAR_REMAP_PATH` reading `data["char_map"]`), writes `patch_manifest.json` + `files/` atomically without mutating original game files or `.papercup/data/results/`, and passes `vn_adapter_verify` (Oracle 1 variable-length roundtrip against `.papercup_backup/` original view + optional Oracle 2 `runSmoke`).
7. **Workspace Adapter vs Legacy Skill Protection**: `.papercup/adapters/<name>/*` is freely editable during development; legacy adopted `.papercup/skills/engine-<name>/*` files are protected in-place (edit drafts in `.papercup/tmp/<engine>/` and publish via `vn_learn_skill(..., overwrite=true)`).

> **Delivery & Font Pre-Flight Reminder**:
> - `patch_manifest.json` emitted by `build_patch` MUST include `"format": "papercup-delta-patch"`.
> - Before finalizing Chinese localization, always inspect bundled font `cmap` SC glyph coverage and check the game directory/archives for any pre-rendered font cache (e.g., `_font_cache` or bitmap glyph cache) that must be cleared or rebuilt.

## 5. Encoding & Charset Rules (Shift-JIS -> GBK, Unicode -> Unicode & Three-Path Decision Tree)

- **`PAPERCUP_EXTRACT_MODE=source` Iron Rule**: When `PAPERCUP_EXTRACT_MODE` is `"source"` (or unset), `extract` **MUST** decode solely with the game's genuine original encoding (e.g. `cp932` / `utf-8`). **NEVER guess encodings on Japanese originals by trying `gbk` double-decoding** (it turns valid Shift-JIS into false-positive Chinese mojibake). Decode patched files symmetrically with `PAPERCUP_TARGET_ENCODING` only in `verify_readback` for files listed in `PAPERCUP_VERIFY_PATCHED_FILES`.
- **Three-Path Shift-JIS Encoding Decision Tree (Shift-JIS -> GBK, Unicode -> Unicode)**:
  Only keep Unicode directly when the engine supports Chinese wide characters end-to-end (patching missing glyphs in-place via `vn_patch_font`). When encountering Shift-JIS / CP932 (or UTF-16/UTF-8 scripts paired with hardcoded `SHIFTJIS_CHARSET (0x80)` / CP932 stepping), audit the PE with `vn_re_inspect` and pick the matching path (see `references/adapter-contract.md` §7):
  - **Path A — Pure GBK (`CP936` / `GB2312_CHARSET = 0x86`) + Win32 Proxy Hook (Preferred when Win32-backed)**: Declare `runtime_charset = "shift_jis"` in `papercup.toml [vn.patch]` or adapter config so writeback emits `papercup_patch.ini` (`codepage=936`, `charset=134`) + Win32 Proxy DLL (`version.dll` / `winmm.dll`) when the engine does not mis-parse `0xA1–0xDF`.
  - **Path B — Pure Shift-JIS Byte Shell + `vn_patch_font(remapMode="sjis_fullwidth_slots")`**: Specifically for legacy engines with **hardcoded `IsSJISLeadByte` (`0x81–0x9F` / `0xE0–0xFC`)** that treat `0xA1–0xDF` as half-width katakana (breaking GBK) or when zero-DLL delivery is required. Keep script bytes valid CP932 via `PAPERCUP_CHAR_REMAP_PATH` (`data["char_map"]`) + `.papercup/data/vn/fonts/char_remap.json`; for OS system-font inline-SJIS engines (e.g. `MS Gothic`), call `vn_patch_font(baseFont="system:msgothic.ttc", remapMode="sjis_fullwidth_slots")` (or `system:auto`) to emit private `papercup_font.ttf` (`PCupFont`, `requires_proxy_load: true`) loaded by Proxy DLL via `AddFontResourceExW(..., FR_PRIVATE, ...)` (`font_file`, `font_name=PCupFont`, `force_font_name=1`, `codepage=0`, `charset=0`, `enable_width_compat=0`). Never manually copy system fonts into the workspace root or game directory.
  - **Path C — Structured JIS + GBK Hybrid**: Preserve outer script syntax, opcodes, and control punctuation as CP932 bytes while encoding dialogue/display text via Path A (Proxy Hook) or Path B (`sjis_fullwidth_slots`).

## Reference Guides

- [GameAdapter v2 contract & encoding spec](references/adapter-contract.md)
- [PE layout, static memory, dynamic tracing, and consumer disassembly](references/pe-and-disassembly.md)
- [Archive structure, entropy, layered codecs, and writeback safety](references/archive-and-codec-triage.md)

# Contributing a Community Engine Adapter Plugin (`adapters/<name>/`)

Paper Cup discovers community v2 (`schema: 2`) engine adapters dynamically as self-contained plugins.
**Contributors do NOT need to modify any file in `server/` or `web/` to add a new engine.**

---

## Plugin Discovery Order

Paper Cup automatically discovers adapters across 4 tiers (first match wins):

1. `<workspace>/.papercup/adapters/<name>/` — per-game editable override (no SHA-256 lockout)
2. `~/.papercup/adapters/<name>/` — global user plugins (SHA-256 verified)
3. `PAPERCUP_ADAPTER_DIRS` — optional path-delimited external plugin directories (SHA-256 verified)
4. `<repo>/adapters/<name>/` — built-in community PR plugins (SHA-256 verified)

---

## 4-Step PR Workflow

### 1. Scaffold a new plugin

```bash
npm run adapter:new -- my-engine --engine=my-engine --ext=.arc --magic=4d414749 --author="your-handle"
```

Optional flags:
- `--ext=.arc`: archive/script file extension
- `--filename=nscript.dat`: exact case-insensitive basename match
- `--magic=<even-hex>`: magic header bytes at offset 0
- `--author="..."` / `--license=MIT`

This creates `adapters/my-engine/` with a passing starter `adapter.json`, `SKILL.md`, `extract.py`, `build_patch.py`, and `test_fixture.py`.

### 2. Implement the plugin contract

A plugin package only needs two deterministic CLI verbs (`extract` and `build_patch`):

- **`extract.py <game_dir> <out_corpus.jsonl>`**
  - Stream only script/UI files (do not unpack multi-GB audio/video archives).
  - Honor `PAPERCUP_EXTRACT_MODE=source|verify_readback`, `PAPERCUP_VERIFY_PATCHED_FILES`, `PAPERCUP_TARGET_ENCODING`, and `PAPERCUP_CHAR_REMAP_PATH` (`data["char_map"]`).
  - Emit UTF-8 JSONL rows with required fields: `id`, `file`, `line`, `kind` (`say`/`choice`/`name`/`button`/`menu`/`system`), `source`, and optional `track` (`scenario`/`ui`), `speaker`, `scene`.
  - Optionally print a single-line JSON summary to `stdout` (e.g. `script_dialect`, `archive_fonts`, `archive_bitmap_fonts`); Paper Cup surfaces it automatically as `extractMeta` in `vn_adapter_verify` and `vn_adapter_run(action="extract")`.
- **`build_patch.py <game_dir> <translated.jsonl> <out_patch_dir>`**
  - Never mutate `<game_dir>`. Write minimal delta files under `<out_patch_dir>/files/<install_rel>`.
  - Preserve nested subdirectory prefixes in `install_rel` (relative to `<game_dir>`).
  - Honor `PAPERCUP_FONT_FAMILY` (if set by Paper Cup's staged font manifest) when updating engine font configs.
  - For archive-packed UI assets (`ui_asset_mode: "adapter_packed"`), read staged UI entries from `PAPERCUP_UI_LOCALIZE_MANIFEST` (canonical `<workspace>/.papercup/data/vn/ui-localize/manifest.json`, with staged files under `.papercup/data/vn/ui-localize/files/`), merge them into the engine's delta archive (preserving exact internal paths/formats), and emit `ui_localize_handled` / `ui_localize_consumed` in `patch_manifest.json`.
  - For archive-driven engines (`script_overlay_mode: "archive_overlay" | "replace_archive"`), honor smoke-only `PAPERCUP_SCENE_JUMP_OVERLAY_DIR` by packing matching jump files into the smoke overlay archive and emitting `scene_jump_overlay_handled` / `scene_jump_overlay_consumed` in `patch_manifest.json` (never include jump triggers in formal `patch/` builds).
  - Write `<out_patch_dir>/patch_manifest.json` (`schema: 1`, `format: "papercup-delta-patch"`, `artifacts[]` with `kind`, `patch_rel`, `install_rel`, `action`, `sha256`, `bytes`, plus optional standard fields `container_patches[]`, `hook`, `ui_localize_handled`, `ui_localize_consumed`, `fonts_handled`, `fonts_consumed`, `scene_jump_overlay_handled`, `scene_jump_overlay_consumed`). Paper Cup automatically generates verified `install_patch.bat` / `uninstall_patch.bat` (plus zero-dependency `patch_containers.ps1` when `container_patches[]` is used, and auto-assembles Win32 Proxy DLL + `papercup_patch.ini` via `RuntimeAssembler` when private fonts or runtime hooks are staged).
  - For monolithic containers without native overlay loading (e.g. Electron `resources/app.asar`), **do not** emit a multi-GB repacked archive in `artifacts[]` or create full-archive `.bak` backups; instead emit KB-level changed entry files under `files/` and declare `container_patches[]` (`format: "asar"` or `format: "custom"` with `patcher_rel` `.ps1`) so Paper Cup streams in-place updates and backs up only replaced original entries.
- **Declarative capabilities & matching in `adapter.json`**
  - `capabilities`: declarative list such as `["extract", "build_patch", "incremental_overlay"]`
  - `control_pattern`: optional regex string protecting engine inline control tags/codes during translation and QA
  - `script_overlay_mode`: optional `"loose_files"` (default) | `"archive_overlay"` | `"replace_archive"`
  - `ui_asset_mode`: optional `"platform_loose"` (default) | `"adapter_packed"`
  - `match`: single rule object or non-empty array of alternative rule objects (OR matching, e.g. packed archive branch OR loose-files branch; fields within each rule are AND-ed):
    - `extensions`: e.g. `[".int"]`
    - `filenames`: exact case-insensitive basenames, e.g. `["nscript.dat", "0.txt"]`
    - `magic_hex` or `magic_hex_any`: single or multiple alternative hex headers at `magic_offset`
    - `companion_files`: optional co-presence marker files (e.g. `["BGI.exe", "Ethornell.exe"]`) to prevent false positives on generic extensions like `.arc` or `.dat`
    - `priority`: optional integer `-100..100` (default `0`) to break ties within the same tier (when `match` is an array, the highest priority among matched branches applies)
- **Operational guidance in `SKILL.md`** (use `adapters/artemis-pfs/SKILL.md` as the reference template)
  - Document **selective/streaming unpacking** explicitly (how to inspect script/config/UI entries directly from archive indexes without extracting multi-GB voice/CG archives).
  - Document **encoding & font handling** (native UTF-8 vs Shift-JIS/GB18030 proxy or slot remap, plus font patching behavior).
  - Document the **zero-click direct-scene smoke jump pattern** (`.papercup/tmp/scene-jump/` files that bypass logos/title screens to land directly in dialogue for `vn_smoke_live(smokeMode="direct_scene", preTranslateProbe=true, ...)`, kept strictly out of formal patches).

### 3. Recompute SHA-256 digests & run automated tests

```bash
npm run adapter:hash -- my-engine
npm run adapter:test -- my-engine
```

`adapter:test` runs both:
1. Full static validation (`scripts/validate-skills.mjs`): manifest schema, raw-byte `sha256_files` integrity, zero secrets / machine-local paths, and Python AST security audit.
2. Your zero-copyright synthetic roundtrip test (`test_fixture.py`).

### 4. Open a PR

Keep your PR self-contained under `adapters/<name>/` (and optionally add one row to `adapters/README.md`).

---

## PR Review Checklist

- Pure Python standard library only (no `subprocess`, network, `ctypes`, `eval`/`exec`, or out-of-bounds writes)
- **Zero copyrighted game assets, zero game titles, and zero hardcoded proprietary encryption keys** (extract keys dynamically from game files or read via environment variables)
- `test_fixture.py` constructs 100% synthetic inputs in a temporary directory and passes cleanly with `python -B`
- `SKILL.md` documents selective unpacking, encoding/font rules, and the smoke-only direct-scene jump pattern (see `adapters/artemis-pfs/SKILL.md`)
- `npm run adapter:test` exits `0` with no `__pycache__/` committed

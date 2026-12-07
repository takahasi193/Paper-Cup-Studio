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
- **`build_patch.py <game_dir> <translated.jsonl> <out_patch_dir>`**
  - Never mutate `<game_dir>`. Write minimal delta files under `<out_patch_dir>/files/<install_rel>`.
  - Preserve nested subdirectory prefixes in `install_rel` (relative to `<game_dir>`).
  - Write `<out_patch_dir>/patch_manifest.json` (`schema: 1`, `format: "papercup-delta-patch"`, `artifacts[]` with `kind`, `patch_rel`, `install_rel`, `action`, `sha256`, `bytes`). Paper Cup automatically generates verified `install_patch.bat` / `uninstall_patch.bat`.
- **Declarative matching in `adapter.json` (`match`)**
  - `extensions`: e.g. `[".int"]`
  - `filenames`: exact case-insensitive basenames, e.g. `["nscript.dat", "0.txt"]`
  - `magic_hex` or `magic_hex_any`: single or multiple alternative hex headers at `magic_offset`
  - `companion_files`: optional co-presence marker files (e.g. `["BGI.exe", "Ethornell.exe"]`) to prevent false positives on generic extensions like `.arc` or `.dat`
  - `priority`: optional integer `-100..100` (default `0`) to break ties within the same tier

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
- `npm run adapter:test` exits `0` with no `__pycache__/` committed

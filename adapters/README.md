# Paper Cup Community v2 GameAdapter Plugins (`adapters/`)

Self-contained `schema: 2` visual novel localization plugins (`extract` + `build_patch`) discovered automatically with zero core code changes, verified by raw-byte SHA-256 and static Python AST security auditing.

## Available Plugins

| Plugin | Engine | Version | Archive / Script Format | Patch Strategy |
| --- | --- | --- | --- | --- |
| `artemis-pfs` | Artemis Engine | `1.0.0` | `.pfs` (`pf2` / `pf6` / `pf8` + `.pfs.000+`) + UTF-8 Lua `.ast` | Streaming `.ast` extract + incremental `root.pfs.00N` overlay (zero multi-GB full repack) |
| `catsystem2-kif` | CatSystem2 | `1.0.0` | `.int` (plain & Blowfish+MT KIF with PE `V_CODE2` auto-discovery) + `.cst` + `.fes` + multi-frame `HG-3` | Streaming script-only `.cst`/`.fes` extract + delta script `.int` rebuild + Path A GB18030 Win32 proxy / Path B CP932 slot remap + lossless `HG-3` PNG codec |

## Plugin Package Structure

Each adapter plugin lives in its own directory under `adapters/<name>/`:

- `adapter.json` (`schema: 2`, plugin metadata, declarative `match`, `extract`, `build_patch`, `sha256_files`)
- `SKILL.md` (YAML frontmatter + format and workflow notes)
- Pure Python stdlib runtime scripts (no network, subprocess, ctypes, or out-of-bounds writes)
- `test_fixture.py` (zero-copyright synthetic roundtrip fixture executed automatically in CI)

## Quick Commands

```bash
# List all installed community adapter plugins
npm run adapter:list

# Scaffold a new PR adapter plugin (zero core edits required)
npm run adapter:new -- my-engine --engine=my-engine --ext=.arc --magic=4d414749

# Recompute raw-byte sha256_files after editing scripts
npm run adapter:hash -- my-engine

# Validate schema, SHA-256, Python AST security audit, and run test_fixture.py
npm run adapter:test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full contributor PR guide, declarative `match` options (`extensions`, `filenames`, `magic_hex_any`, `companion_files`, `priority`), and `PAPERCUP_ADAPTER_DIRS` external plugin loading.

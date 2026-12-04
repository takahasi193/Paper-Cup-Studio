# Paper Cup Community v2 GameAdapters (`adapters/`)

Self-contained `schema: 2` visual novel localization adapters (`extract` + `build_patch`) verified by SHA-256 and static Python AST security auditing.

## Available Adapters

| Adapter | Engine | Archive / Script Format | Patch Strategy |
| --- | --- | --- | --- |
| `artemis-pfs` | Artemis Engine | `.pfs` (`pf2` / `pf6` / `pf8` + `.pfs.000+`) + UTF-8 Lua `.ast` | Streaming `.ast` extract + incremental `root.pfs.00N` overlay (zero multi-GB full repack) |

## Package Structure

Each adapter lives under `adapters/<name>/`:

- `adapter.json` (`schema: 2`, `match`, `extract`, `build_patch`, `sha256_files`)
- `SKILL.md` (YAML frontmatter + format and workflow notes)
- Pure Python stdlib runtime scripts (no network, subprocess, ctypes, or out-of-bounds writes)
- `test_fixture.py` (zero-copyright synthetic roundtrip fixture)

## Validation

Run the repository validator before submitting or modifying any community adapter:

```bash
node scripts/validate-skills.mjs
```

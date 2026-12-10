# Paper Cup Community v2 GameAdapter Plugins (`adapters/`)

Self-contained `schema: 2` visual novel localization plugins (`extract` + `build_patch`) discovered automatically with zero core code changes, verified by raw-byte SHA-256 and static Python AST security auditing.

## Hard Rule: 100% Decoupled From Core Tools

- Adding or updating any engine adapter plugin **MUST NOT** modify Paper Cup core tools (`server/src/agent/vn-tools.ts`, `server/src/vn/smoke/**`, `server/src/vn/oracles.ts`, `server/src/vn/adapter.ts`, `server/src/vn/patch*.ts`) to add engine-specific branches or special cases.
- All tool integration happens strictly through declarative `adapter.json` capabilities (`match`, `script_overlay_mode`, `ui_asset_mode`), standard environment contracts (`PAPERCUP_FONT_FAMILY`, `PAPERCUP_CHAR_REMAP_PATH`, `PAPERCUP_SCENE_JUMP_OVERLAY_DIR`), and standard `patch_manifest.json` fields (`hook`, `ui_localize_handled`, `scene_jump_overlay_handled`).
- If a genuinely missing **general** platform capability is discovered, abstract it as a reusable engine-agnostic capability contract rather than branching on any engine name.

## Available Plugins

> [!NOTE]
> Currently only **`artemis-pfs`** is generally usable (though success is still not guaranteed across every customized title). Other plugins listed below are **Experimental** and have not yet completed broad real-game verification.

| Plugin | Engine | Status | Archive / Script Format | Patch Strategy |
| --- | --- | --- | --- | --- |
| `artemis-pfs` | Artemis Engine | Usable *(not guaranteed on all titles)* | `.pfs` (`pf2` / `pf6` / `pf8` + `.pfs.000+`) + UTF-8 Lua `.ast` | Streaming `.ast` extract + incremental `root.pfs.00N` overlay (zero multi-GB full repack) |
| `catsystem2-kif` | CatSystem2 | Experimental | `.int` (plain & Blowfish+MT KIF with PE `V_CODE2` auto-discovery) + `.cst` + `.fes` + multi-frame `HG-3` | Streaming script-only `.cst`/`.fes` extract + delta script `.int` rebuild + Path A GB18030 Win32 proxy / Path B CP932 slot remap + lossless `HG-3` PNG codec |
| `qlie-pack` | QLIE / IMOSURUME | Experimental | `.pack` (`FilePackVer3.1` / `HashVer1.4`, obf 0/1/2 + 1PC/BPE) + UTF-16LE `.s` & KV configs | Streaming `.s`/KV extract + non-colliding additive `dataN.pack` overlay (with UI assets) + loose `System/etc/Game.txt` font/caption override |
| `nexas-pacf` | NeXAS PACF | Experimental | `.pac` (`PACF`/`PAC\0`, zstd/zlib/raw + XOR `0xFF` Huffman TOC) + `.binu8`/`.bin` `0x1C` text pools & `.lngt` tables | Streaming TOC extract with jump-target guard + minimal-delta `.pac` rebuild via raw-copy of untouched entries |
| `tyranoscript-asar` | TyranoScript / TyranoBuilder | Experimental | Electron `resources/app.asar` & loose `data/scenario/*.ks` + `data/system/config.tjs` | Streaming `.ks`/`config.tjs` extract + zero-bloat `container_patches[]` (`format: "asar"`) in-place patching & entry-only backup (loose fallback for unpacked games) |
| `bgi-arc` | BGI / Ethornell | Experimental | `.arc` (`PackFile` v1 / `BURIKO ARC20` v2) + `BurikoCompiledScriptVer1.00` bytecode | Streaming script-only extract + Dir-A lossless tail-append offset writeback + KB-level loose overrides (Path A GBK proxy / Path B CP932 slot remap) |
| `nscripter-dat` | NScripter / ONScripter | Experimental | `nscript.dat` (XOR `0x84`) & loose `0.txt` / `00.txt` | Zero-media-unpack script extract (`caption` / `select` / dialogue) + Path A GBK proxy / Path B CP932 slot remap |

## Plugin Package Structure

Each adapter plugin lives in its own directory under `adapters/<name>/`:

- `adapter.json` (`schema: 2`, plugin metadata, declarative `match`, `extract`, `build_patch`, `sha256_files`)
- `SKILL.md` (YAML frontmatter + format spec, selective/streaming unpacking commands, and zero-click direct-scene smoke jump guidance)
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

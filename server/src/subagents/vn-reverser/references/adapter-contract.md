# GameAdapter v2 Contract & Shift-JIS Encoding Spec

Authoritative reference for authoring v2 `GameAdapter` packages in Paper Cup.

## 1. Directory & Configuration Rules

- **Workspace adapter directory**: `.papercup/adapters/<name>/adapter.json`
  - `<name>` must match `^[a-z0-9]+(?:-[a-z0-9]+)*$` (lowercase alphanumeric + hyphens).
  - **NEVER** create a top-level `<workspace>/adapters/` directory (the 3-tier scanner only reads `<workspace>/.papercup/adapters/`, `<homeDir>/adapters/`, and `<repo>/adapters/`).
  - **NEVER** invent `[vn.adapter]` sections inside `papercup.toml`.
- Workspace adapters under `.papercup/adapters/<name>/` are freely editable during development (no SHA-256 lockout). When promoted via `vn_adapter_promote`, `sha256_files` is generated and verified on global/repo tiers.

## 2. Minimal Valid `adapter.json` Template (`schema: 2`)

- **MUST** use `"schema": 2` (NOT `"schema_version"`).
- **MUST** define both `"extract": { "command": [...] }` and `"build_patch": { "command": [...] }` as objects containing a non-empty `command` string array (NOT plain strings).

```json
{
  "schema": 2,
  "name": "my-engine",
  "engine": "my-engine",
  "description": "Extract and build localization patch for MyEngine",
  "match": {
    "extensions": [".arc", ".dat"],
    "magic_hex": "4D59454E",
    "magic_offset": 0
  },
  "extract": {
    "command": ["{python}", "{adapter_dir}/adapter.py", "extract", "{game_dir}", "{out_corpus}"]
  },
  "build_patch": {
    "command": ["{python}", "{adapter_dir}/adapter.py", "build_patch", "{game_dir}", "{translated_jsonl}", "{out_patch_dir}"]
  },
  "control_pattern": "\\\\n|\\[[^\\]]+\\]",
  "default_exe": "Game.exe"
}
```

## 3. Command Placeholders (`execFile`, `shell: false`)

Commands are executed directly via `execFile` (never a shell). Supported placeholders inside `command` elements:

| Placeholder | Meaning | Available In |
|---|---|---|
| `{python}` | Configured Python executable path | `extract`, `build_patch` |
| `{adapter_dir}` | Absolute directory containing `adapter.json` | `extract`, `build_patch` |
| `{tools_dir}` | Global OSS tool cache directory (`~/.papercup/tools`) | `extract`, `build_patch` |
| `{game_dir}` | Target game directory (or clean sandbox view in Oracle 1) | `extract`, `build_patch` |
| `{out_corpus}` | Output path for extracted JSONL corpus | `extract` |
| `{translated_jsonl}` | Input JSONL path containing translated rows | `build_patch` |
| `{out_patch_dir}` | Output directory for generated patch bundle (`patch/`) | `build_patch` |

## 4. Environment Variable Protocol

| Variable | Values / Format | Semantics |
|---|---|---|
| `PAPERCUP_EXTRACT_MODE` | `source` \| `verify_readback` | `source` during workspace extraction & Oracle 1 Pass 1; `verify_readback` during Oracle 1 Pass 2 after applying the probe patch. |
| `PAPERCUP_VERIFY_PATCHED_FILES` | JSON array of `install_rel` strings | Present in `verify_readback` mode; lists files modified by the probe patch so `extract` only decodes patched targets with the target encoding. |
| `PAPERCUP_TARGET_ENCODING` | e.g. `gbk`, `utf-8`, `utf-16le-bom`, `cp932` | Target patch encoding configured in `[vn.patch]` (when not `auto`). |
| `PAPERCUP_CHAR_REMAP_PATH` | Path to `char_remap.json` | Set when `vn_patch_font(remapMode="sjis_fullwidth_slots")` was generated; read `json.load(f).get("char_map", {})`. |
| `PAPERCUP_WORKSPACE` | Workspace root path | Always provided (read-only context; during Oracle 1 `extract`, points to an isolated temp workspace). |
| `PAPERCUP_ADAPTER_DIR` | Adapter directory path | Always provided. |
| `PAPERCUP_TOOLS_DIR` | Global `~/.papercup/tools` path | Always provided. |
| `PAPERCUP_PYTHON` | Python executable path | Always provided. |
| `PAPERCUP_WIN32_PROXY_DIR` | Win32 Proxy DLL `bin/` dir (if built) | Provided when available. |
| `PAPERCUP_FONT_PATCH_SCRIPT` | Path to `patch_font.py` | Provided when available. |

## 5. `extract` JSONL Output Contract & `build_patch` `patch_manifest.json` Contract

### `extract` -> `{out_corpus}` (UTF-8 JSONL, one JSON object per line)

- **Side-effect isolation**: `extract` must write ONLY to `{out_corpus}` and must **never** write to or mutate `$PAPERCUP_WORKSPACE/.papercup/data/build/` (especially during `PAPERCUP_EXTRACT_MODE=verify_readback`). Paper Cup itself owns populating `.papercup/data/build/` from `{out_corpus}`.

Required fields per row:
- `id`: unique non-empty string
- `file`: workspace/game-relative POSIX path (`a/b.txt`)
- `line`: positive integer `>= 1` (not byte offset)
- `kind`: `say` | `system` | `choice` | `name` | `button` | `menu` (or `scenario` / `ui`)
- `source`: non-empty single-line string (escape internal newlines as `\n`; no raw NUL/control garbage)
- Optional: `speaker` (string), `track` (`"scenario"` | `"ui"`, defaults to `"scenario"` for `kind === "say"`, else `"ui"`).

### `build_patch` -> `{out_patch_dir}`

- Write changed deliverables under `{out_patch_dir}/files/<install_rel>` (or loose/hook deliverables; **never** mutate `{game_dir}` directly).
- Write `{out_patch_dir}/patch_manifest.json`:
  ```json
  {
    "schema": 1,
    "format": "papercup-delta-patch",
    "engine": "my-engine",
    "artifacts": [
      {
        "kind": "replace_file",
        "patch_rel": "files/script/01.bin",
        "install_rel": "script/01.bin",
        "action": "replace",
        "sha256": "<lowercase-64-hex>",
        "bytes": 12345
      }
    ]
  }
  ```
- `"format"` must be `"papercup-delta-patch"` (omitted `format` is normalized in-memory for legacy compatibility; any other non-empty string is rejected).
- `"bytes"` is the canonical artifact byte-length field (legacy `"size_bytes"` is also accepted for compatibility).
- `action` is `"replace"` (overwrite existing game file; backed up to `.papercup_backup/`) or `"add"` (new file such as `patch.xp3`, `version.dll`, `papercup_patch.ini`, `papercup_font.ttf`).
- If `install_patch.bat` / `uninstall_patch.bat` are omitted, Paper Cup auto-generates them from `patch_manifest.json`.

### Bundling `vn_patch_font` Staged Fonts (`.papercup/data/vn/fonts/manifest.json`)

When `vn_patch_font` has staged patched fonts, it writes `.papercup/data/vn/fonts/manifest.json` in the workspace (`PAPERCUP_WORKSPACE` or `{game_dir}`):

```json
{
  "schema": 1,
  "entries": [
    {
      "install_rel": "font/NotoSansJP-Medium.ttf",
      "patched_rel": "files/font/NotoSansJP-Medium.ttf",
      "sha256": "<lowercase-64-hex>",
      "bytes": 6466560
    }
  ]
}
```

- **Strict schema rule**: `build_patch` MUST read `data["entries"]` (NOT `files` or `artifacts`), resolve each source font at `<workspace>/.papercup/data/vn/fonts/<entry["patched_rel"]>`, copy it to `{out_patch_dir}/files/<entry["install_rel"]>`, and record it in `patch_manifest.json` (`kind: "file"`, `patch_rel: "files/<install_rel>"`, `install_rel`, `action: "add"` or `"replace"`, `origin: "font"`).
- **Multi-weight completeness rule**: Always enumerate all font weights/variants (e.g., Regular, Medium, Bold) referenced across game archives/configs and patch each via `vn_patch_font` so bold/emphasis UI or dialogue text does not fall back to tofu boxes.

## 6. Minimal Python Adapter Skeleton (Strict `PAPERCUP_EXTRACT_MODE` Rule)

**IRON RULE**: When `PAPERCUP_EXTRACT_MODE == "source"` (the default for Japanese/original games), decode ONLY using the game's genuine original encoding (e.g. `cp932` or `utf-8`). **NEVER guess encodings on Japanese originals by trying `gbk` double-decoding** (decoding valid Shift-JIS Japanese with GBK corrupts kana/kanji into plausible-looking Chinese mojibake!). Only decode patched files symmetrically with `PAPERCUP_TARGET_ENCODING` during `verify_readback`.

```python
import hashlib, json, os, sys
from pathlib import Path

def sha256_file(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()

def extract(game_dir: Path, out_corpus: Path) -> None:
    mode = os.environ.get("PAPERCUP_EXTRACT_MODE", "source")
    target_enc = os.environ.get("PAPERCUP_TARGET_ENCODING", "gbk")
    patched_files = set(json.loads(os.environ.get("PAPERCUP_VERIFY_PATCHED_FILES", "[]")))
    rows = []
    for p in sorted(game_dir.rglob("*.txt")):
        rel = p.relative_to(game_dir).as_posix()
        # Strict rule: source mode ALWAYS uses original game encoding; verify_readback uses target_enc ONLY for patched files.
        enc = target_enc if (mode == "verify_readback" and rel in patched_files and target_enc != "cp932") else "cp932"
        text = p.read_bytes().decode(enc)
        for idx, line in enumerate(text.splitlines(), 1):
            if line.strip():
                rows.append({"id": f"{rel}:{idx}", "file": rel, "line": idx, "kind": "say", "source": line})
    out_corpus.parent.mkdir(parents=True, exist_ok=True)
    out_corpus.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")

def build_patch(game_dir: Path, translated_jsonl: Path, out_patch_dir: Path) -> None:
    remap_path = os.environ.get("PAPERCUP_CHAR_REMAP_PATH")
    char_map = json.loads(Path(remap_path).read_text("utf-8")).get("char_map", {}) if remap_path and Path(remap_path).exists() else {}
    target_enc = os.environ.get("PAPERCUP_TARGET_ENCODING", "gbk")
    by_file = {}
    for raw in translated_jsonl.read_text("utf-8").splitlines():
        if not raw.strip():
            continue
        row = json.loads(raw)
        txt = "".join(char_map.get(c, c) for c in (row.get("target") or row["source"]))
        by_file.setdefault(row["file"], {})[int(row["line"])] = txt
    artifacts = []
    for rel, edits in sorted(by_file.items()):
        orig_lines = (game_dir / rel).read_bytes().decode("cp932").splitlines()
        for ln, txt in edits.items():
            orig_lines[ln - 1] = txt
        dst = out_patch_dir / "files" / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(("\r\n".join(orig_lines) + "\r\n").encode(target_enc))
        artifacts.append({
            "kind": "replace_file",
            "patch_rel": f"files/{rel}",
            "install_rel": rel,
            "action": "replace",
            "sha256": sha256_file(dst),
            "bytes": dst.stat().st_size,
        })
    (out_patch_dir / "patch_manifest.json").write_text(
        json.dumps(
            {"schema": 1, "format": "papercup-delta-patch", "engine": "my-engine", "artifacts": artifacts},
            ensure_ascii=False,
            indent=2,
        ) + "\n",
        encoding="utf-8",
    )

if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "extract":
        extract(Path(sys.argv[2]), Path(sys.argv[3]))
    elif cmd == "build_patch":
        build_patch(Path(sys.argv[2]), Path(sys.argv[3]), Path(sys.argv[4]))
```

## 7. Shift-JIS Legacy Engine Three-Path Encoding Decision Tree

When scripts are Shift-JIS (`cp932`) or the executable enforces `SHIFTJIS_CHARSET` (`0x80`) / CP932 byte stepping, choose the matching path based on PE inspection (`vn_re_inspect` / `vn_re_trace`):

- **Path A — Pure GBK (`cp936`) + Win32 Proxy Hook (`codepage=936, charset=134`)**:
  - Use when the engine delegates DBCS/font handling to Win32 APIs (`CreateFont*`, `EnumFontFamiliesEx*`, `MultiByteToWideChar`, `WideCharToMultiByte`, `IsDBCSLeadByte*`) without custom hardcoded Shift-JIS byte-range branches that truncate GBK `0xA1–0xFE`.
  - Emit GBK text + `papercup_patch.ini` (`codepage=936`, `charset=134`) + Win32 Proxy DLL (`version.dll` / `winmm.dll`).
- **Path B — Pure Shift-JIS Byte Shell + `vn_patch_font(remapMode="sjis_fullwidth_slots")`**:
  - Use specifically when the engine **hardcodes `IsSJISLeadByte` (`0x81–0x9F` / `0xE0–0xFC`)** to advance 2-byte characters while treating **`0xA1–0xDF` as 1-byte half-width katakana** (causing GBK bytes to split mid-character or garble), or when zero-DLL delivery is required.
  - Keep script bytes valid CP932 using `PAPERCUP_CHAR_REMAP_PATH` (`data["char_map"]`) + private/patched font (`papercup_font.ttf` / `PCupFont` + `papercup_patch.ini` with `font_file`, `font_name=PCupFont`, `force_font_name=1`, `codepage=0`, `charset=0`, `enable_width_compat=0`).
- **Path C — Structured JIS + GBK Hybrid**:
  - Use when script containers embed Shift-JIS syntactic delimiters/commands/control punctuation (`「」`, `『』`, fullwidth brackets, command tokens) interleaved with dialogue text.
  - Preserve outer syntax/command/control punctuation as CP932 bytes while encoding dialogue/display payload via Path A (Proxy Hook) or Path B (`sjis_fullwidth_slots` remap).

## 8. Common Adapter Anti-Pitfalls

- **No Unix heredocs in Windows `.bat` scripts**: Any generated `install_patch.bat` / `uninstall_patch.bat` (or helper batch script) must **never** use Unix shell heredocs (`<<EOF` / `<<'EOF'`), which fail under Windows `cmd.exe`. Use native `cmd.exe` commands (`copy`, `move`, `del`, `if exist`) or single-line invocations instead (or let Paper Cup auto-generate the `.bat` files from `patch_manifest.json`).
- **Preserve internal speaker lookup keys in multi-slot name structures**: When an engine stores speaker names in multi-slot records (e.g., an internal voice/character lookup key slot paired with a display name slot), **never** overwrite the internal lookup key slot—only extract and patch the display name slot so voice playback and script bindings remain intact.
- **Merge inline ruby/rich-text fragments into whole-sentence units**: When a script AST or tag array splits one spoken line around inline ruby/furigana, font, color, or wait tags (including attributed tag tables such as `{"ruby", text="..."}` or `{"font", size=24}`), merge all fragments of the same utterance into one coherent row—never leak ASCII tag names into `source` and never emit broken half-sentence fragments as separate rows.

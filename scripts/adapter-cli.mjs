#!/usr/bin/env node
/**
 * Paper Cup Community v2 GameAdapter Plugin CLI.
 *
 * Makes contributing, hashing, listing, and testing self-contained v2 engine adapters
 * under `adapters/<name>/` zero-friction — zero core code edits required.
 *
 * Usage:
 *   node scripts/adapter-cli.mjs list [--adapters-dir <dir>] [--json]
 *   node scripts/adapter-cli.mjs new <name> --engine=<engine> [--ext=.ext] [--filename=file.dat] [--magic=<hex>] [--author=<author>] [--license=MIT] [--adapters-dir <dir>] [--force]
 *   node scripts/adapter-cli.mjs hash [name] [--adapters-dir <dir>]
 *   node scripts/adapter-cli.mjs test [name] [--adapters-dir <dir>] [--python <cmd>] [--json]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hashRawFileBytes,
  resolvePythonCommand,
  validateAdapterDirectory,
  validateAdaptersRoot,
} from './validate-skills.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const DEFAULT_ADAPTERS_DIR = path.join(ROOT, 'adapters');
const SAFE_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAGIC_HEX_RE = /^[0-9a-fA-F]{2,64}$/;

function isSymlinkSafe(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export function listAdapterDirs(adaptersDir = DEFAULT_ADAPTERS_DIR) {
  const absRoot = path.resolve(adaptersDir);
  if (!fs.existsSync(absRoot) || isSymlinkSafe(absRoot) || !fs.statSync(absRoot).isDirectory()) {
    return [];
  }
  const dirs = [];
  for (const ent of fs.readdirSync(absRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.name.startsWith('.') || !ent.isDirectory()) continue;
    const full = path.join(absRoot, ent.name);
    if (isSymlinkSafe(full)) continue;
    dirs.push({ name: ent.name, dir: full });
  }
  return dirs;
}

export function computeAdapterSha256Map(adapterDir) {
  const absDir = path.resolve(adapterDir);
  const shaMap = {};
  const walk = (cur) => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (isSymlinkSafe(full)) {
        throw new Error(`Symlink not allowed inside adapter package: ${path.relative(absDir, full)}`);
      }
      if (ent.isDirectory()) {
        if (ent.name === '__pycache__' || ent.name.startsWith('.')) continue;
        walk(full);
        continue;
      }
      if (!ent.isFile()) continue;
      const rel = path.relative(absDir, full).replace(/\\/g, '/');
      if (rel === 'adapter.json') continue;
      if (rel.endsWith('.pyc') || rel.endsWith('.pyo')) continue;
      shaMap[rel] = hashRawFileBytes(full);
    }
  };
  walk(absDir);
  return shaMap;
}

export function rehashAdapterManifest(adapterDir) {
  const absDir = path.resolve(adapterDir);
  const manifestPath = path.join(absDir, 'adapter.json');
  if (!fs.existsSync(manifestPath) || isSymlinkSafe(manifestPath)) {
    throw new Error(`Missing adapter.json in ${absDir}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
  const shaMap = computeAdapterSha256Map(absDir);
  manifest.sha256_files = shaMap;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { adapterDir: absDir, manifestPath, fileCount: Object.keys(shaMap).length, sha256_files: shaMap };
}

function buildScaffoldFiles({ name, engine, ext, filename, magic, author, license }) {
  const match = {};
  if (ext) match.extensions = [ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`];
  if (filename) match.filenames = [filename];
  if (magic) {
    match.magic_hex = magic.toLowerCase();
    match.magic_offset = 0;
  }
  if (!match.extensions && !match.filenames && !match.magic_hex) {
    match.extensions = [`.${engine.slice(0, 6)}`];
  }

  const sampleExt = match.extensions?.[0] || '.txt';
  const sampleFile = match.filenames?.[0] || `scene_01${sampleExt}`;

  const manifest = {
    schema: 2,
    name,
    engine,
    version: '0.1.0',
    ...(author ? { author } : {}),
    license: license || 'MIT',
    capabilities: ['extract', 'build_patch'],
    description: `${engine} engine streaming script extractor and delta patch builder.`,
    match,
    control_pattern: '(?:\\\\n)',
    extract: {
      command: ['{python}', '{adapter_dir}/extract.py', '{game_dir}', '{out_corpus}'],
    },
    build_patch: {
      command: ['{python}', '{adapter_dir}/build_patch.py', '{game_dir}', '{translated_jsonl}', '{out_patch_dir}'],
    },
    notes: `Community v2 plugin adapter for ${engine}. Replace the starter codec in extract.py and build_patch.py with your engine format parser.`,
    sha256_files: {},
  };

  const skillMd = [
    '---',
    `name: ${name}`,
    `description: ${manifest.description}`,
    '---',
    '',
    `# ${engine} (\`${name}\`) v2 GameAdapter`,
    '',
    '## Supported Formats',
    '',
    `- Match rule: \`${JSON.stringify(match)}\``,
    '- Implement real container/script decoding in `extract.py` and delta patch generation in `build_patch.py`.',
    '',
    '## Verification',
    '',
    '```bash',
    `npm run adapter:hash -- ${name}`,
    `npm run adapter:test -- ${name}`,
    '```',
    '',
  ].join('\n');

  const extractPy = `#!/usr/bin/env python3
"""${engine} (${name}) corpus extractor starter template.

Usage:
  python extract.py <game_dir> <out_corpus.jsonl>
"""

from __future__ import annotations

import json
import os
import sys
from typing import Dict, List

TARGET_EXT = ${JSON.stringify(sampleExt)}
TARGET_FILENAME = ${JSON.stringify(filename ? filename.toLowerCase() : '')}


def _iter_script_files(game_dir: str) -> List[str]:
    found: List[str] = []
    for root, dirs, files in os.walk(game_dir):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d.lower() not in ("patch", "release", "__pycache__"))
        for fname in sorted(files, key=lambda s: s.lower()):
            low = fname.lower()
            if TARGET_FILENAME:
                if low != TARGET_FILENAME:
                    continue
            elif not low.endswith(TARGET_EXT):
                continue
            found.append(os.path.join(root, fname))
    return found


def extract_corpus(game_dir: str, out_corpus: str) -> Dict[str, object]:
    game_dir = os.path.abspath(game_dir)
    rows: List[Dict[str, object]] = []
    for fpath in _iter_script_files(game_dir):
        rel = os.path.relpath(fpath, game_dir).replace("\\\\", "/")
        raw = open(fpath, "rb").read()
        text = raw.decode("utf-8", errors="replace")
        for line_no, line in enumerate(text.splitlines(), start=1):
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            rows.append(
                {
                    "id": f"{rel}:{line_no}",
                    "file": rel,
                    "scene": rel,
                    "line": line_no,
                    "kind": "say",
                    "speaker": "",
                    "source": stripped,
                    "track": "scenario",
                }
            )

    os.makedirs(os.path.dirname(os.path.abspath(out_corpus)), exist_ok=True)
    with open(out_corpus, "w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\\n")
    return {"ok": True, "engine": ${JSON.stringify(engine)}, "rows": len(rows)}


def main(argv: List[str]) -> int:
    if len(argv) != 3:
        sys.stderr.write("Usage: extract.py <game_dir> <out_corpus.jsonl>\\n")
        return 2
    res = extract_corpus(argv[1], argv[2])
    print(json.dumps(res, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
`;

  const buildPatchPy = `#!/usr/bin/env python3
"""${engine} (${name}) delta patch builder starter template.

Usage:
  python build_patch.py <game_dir> <translated.jsonl> <out_patch_dir>
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
from datetime import datetime, timezone
from typing import Dict, List


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _load_translations(jsonl_path: str) -> Dict[str, Dict[int, str]]:
    by_file: Dict[str, Dict[int, str]] = {}
    with open(jsonl_path, "r", encoding="utf-8-sig") as fh:
        for line in fh:
            s = line.strip()
            if not s:
                continue
            row = json.loads(s)
            if not isinstance(row, dict):
                continue
            rel = str(row.get("file") or "").replace("\\\\", "/").lstrip("/")
            line_no = int(row.get("line") or 0)
            tgt = row.get("target")
            if tgt is None or tgt == "":
                tgt = row.get("translation")
            if not rel or line_no < 1 or not isinstance(tgt, str) or not tgt:
                continue
            by_file.setdefault(rel, {})[line_no] = tgt
    return by_file


def build_patch(game_dir: str, translated_jsonl: str, out_patch_dir: str) -> Dict[str, object]:
    game_dir = os.path.abspath(game_dir)
    out_patch_dir = os.path.abspath(out_patch_dir)
    os.makedirs(out_patch_dir, exist_ok=True)

    by_file = _load_translations(translated_jsonl)
    artifacts: List[Dict[str, object]] = []
    changed_files: List[str] = []

    for rel, line_map in sorted(by_file.items()):
        src_abs = os.path.join(game_dir, *rel.split("/"))
        if not os.path.isfile(src_abs):
            continue
        lines = open(src_abs, "r", encoding="utf-8", errors="replace").read().splitlines()
        modified = False
        out_lines: List[str] = []
        for idx, line in enumerate(lines, start=1):
            if idx in line_map and line_map[idx] != line:
                out_lines.append(line_map[idx])
                modified = True
            else:
                out_lines.append(line)
        if not modified:
            continue
        out_bytes = ("\\n".join(out_lines) + "\\n").encode("utf-8")
        patch_rel = f"files/{rel}"
        dst_abs = os.path.join(out_patch_dir, *patch_rel.split("/"))
        os.makedirs(os.path.dirname(dst_abs), exist_ok=True)
        with open(dst_abs, "wb") as fh:
            fh.write(out_bytes)
        artifacts.append(
            {
                "kind": "replace_file",
                "patch_rel": patch_rel,
                "install_rel": rel,
                "action": "replace",
                "sha256": _sha256_bytes(out_bytes),
                "bytes": len(out_bytes),
            }
        )
        changed_files.append(rel)

    if not artifacts:
        raise ValueError("No files were modified by translated JSONL")

    manifest = {
        "schema": 1,
        "format": "papercup-delta-patch",
        "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "engine": ${JSON.stringify(engine)},
        "strategy": "replace_file_delta",
        "changed_files": changed_files,
        "artifacts": artifacts,
    }
    manifest_path = os.path.join(out_patch_dir, "patch_manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
        fh.write("\\n")
    return {"ok": True, "engine": ${JSON.stringify(engine)}, "artifacts": len(artifacts), "manifest_path": manifest_path}


def main(argv: List[str]) -> int:
    if len(argv) != 4:
        sys.stderr.write("Usage: build_patch.py <game_dir> <translated.jsonl> <out_patch_dir>\\n")
        return 2
    res = build_patch(argv[1], argv[2], argv[3])
    print(json.dumps(res, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
`;

  const testFixturePy = `#!/usr/bin/env python3
"""Zero-copyright synthetic roundtrip test fixture for ${name}."""

from __future__ import annotations

import json
import os
import tempfile

import build_patch
import extract


def run_tests() -> None:
    with tempfile.TemporaryDirectory(prefix="pcup_adapter_fixture_") as tmp:
        game_dir = os.path.join(tmp, "game")
        os.makedirs(game_dir, exist_ok=True)
        sample_path = os.path.join(game_dir, ${JSON.stringify(sampleFile)})
        with open(sample_path, "w", encoding="utf-8") as fh:
            fh.write("こんにちは、世界。\\n隣の行は変更しません。\\n")

        corpus_path = os.path.join(tmp, "corpus.jsonl")
        res = extract.extract_corpus(game_dir, corpus_path)
        assert res["ok"] is True and res["rows"] == 2
        rows = [json.loads(line) for line in open(corpus_path, "r", encoding="utf-8") if line.strip()]

        probe_path = os.path.join(tmp, "probe.jsonl")
        probe_zh = "【PCUP】中文变长回环探针测试句。"
        with open(probe_path, "w", encoding="utf-8") as fh:
            fh.write(json.dumps({**rows[0], "target": probe_zh}, ensure_ascii=False) + "\\n")

        patch_dir = os.path.join(tmp, "patch")
        patch_res = build_patch.build_patch(game_dir, probe_path, patch_dir)
        assert patch_res["ok"] is True and patch_res["artifacts"] == 1

        manifest = json.loads(open(os.path.join(patch_dir, "patch_manifest.json"), "r", encoding="utf-8").read())
        sandbox = os.path.join(tmp, "sandbox")
        os.makedirs(sandbox, exist_ok=True)
        for art in manifest["artifacts"]:
            src = os.path.join(patch_dir, *art["patch_rel"].split("/"))
            dst = os.path.join(sandbox, *art["install_rel"].split("/"))
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with open(dst, "wb") as out_fh:
                out_fh.write(open(src, "rb").read())

        re_corpus = os.path.join(tmp, "re_corpus.jsonl")
        extract.extract_corpus(sandbox, re_corpus)
        re_rows = [json.loads(line) for line in open(re_corpus, "r", encoding="utf-8") if line.strip()]
        assert re_rows[0]["source"] == probe_zh
        assert re_rows[1]["source"] == rows[1]["source"]

    print("[test_fixture] ${name} PASS")


if __name__ == "__main__":
    run_tests()
`;

  return {
    'adapter.json': JSON.stringify(manifest, null, 2) + '\n',
    'SKILL.md': skillMd,
    'extract.py': extractPy,
    'build_patch.py': buildPatchPy,
    'test_fixture.py': testFixturePy,
  };
}

export function scaffoldAdapterPlugin(opts) {
  const name = String(opts.name || '').trim().toLowerCase();
  if (!name || !SAFE_NAME_RE.test(name) || name.length > 64) {
    throw new Error(`Invalid adapter name "${opts.name}": must match ${SAFE_NAME_RE}`);
  }
  const engine = String(opts.engine || name.split('-')[0] || name).trim().toLowerCase();
  if (!engine || !SAFE_NAME_RE.test(engine)) {
    throw new Error(`Invalid engine name "${opts.engine}": must match ${SAFE_NAME_RE}`);
  }
  if (opts.magic && (!MAGIC_HEX_RE.test(opts.magic) || opts.magic.length % 2 !== 0)) {
    throw new Error(`Invalid --magic hex "${opts.magic}": must be even-length hex (2..64 chars)`);
  }
  const adaptersRoot = path.resolve(opts.adaptersDir || DEFAULT_ADAPTERS_DIR);
  const targetDir = path.join(adaptersRoot, name);
  if (fs.existsSync(targetDir) && !opts.force) {
    throw new Error(`Adapter directory already exists: ${targetDir} (pass --force to overwrite)`);
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const files = buildScaffoldFiles({
    name,
    engine,
    ext: opts.ext || '',
    filename: opts.filename || '',
    magic: opts.magic || '',
    author: opts.author || '',
    license: opts.license || 'MIT',
  });
  for (const [rel, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(targetDir, rel), content, 'utf8');
  }
  const hashed = rehashAdapterManifest(targetDir);
  return { name, engine, targetDir, files: Object.keys(files), fileCount: hashed.fileCount };
}

export function runAdapterFixture(adapterDir, pythonOverride) {
  const fixturePath = path.join(path.resolve(adapterDir), 'test_fixture.py');
  if (!fs.existsSync(fixturePath) || isSymlinkSafe(fixturePath)) {
    return { ran: false, ok: false, skipped: false, error: `Missing required test_fixture.py in ${adapterDir}` };
  }
  const pyCmd = resolvePythonCommand(pythonOverride);
  const args = pyCmd === 'py' ? ['-3', '-B', fixturePath] : ['-B', fixturePath];
  const res = spawnSync(pyCmd, args, {
    cwd: path.resolve(adapterDir),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const ok = !res.error && res.status === 0;
  return {
    ran: true,
    ok,
    status: res.status ?? (res.error ? 1 : 0),
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
    ...(res.error ? { error: res.error.message } : {}),
  };
}

export function testAdapterPlugins({ name = '', adaptersDir = DEFAULT_ADAPTERS_DIR, python = '' } = {}) {
  const absRoot = path.resolve(adaptersDir);
  const targets = name
    ? [{ name: name.trim().toLowerCase(), dir: path.join(absRoot, name.trim().toLowerCase()) }]
    : listAdapterDirs(absRoot);

  if (!targets.length) {
    return { ok: false, adaptersDir: absRoot, results: [], errors: [`No adapter plugins found under ${absRoot}`] };
  }

  const rootErrors = [];
  if (!name) {
    const rootReport = validateAdaptersRoot(absRoot, { python: python || undefined });
    rootErrors.push(...rootReport.errors);
  }

  const results = targets.map((t) => {
    const validation = validateAdapterDirectory(t.dir, { python: python || undefined });
    const fixture = validation.ok
      ? runAdapterFixture(t.dir, python || undefined)
      : { ran: false, ok: false, error: 'Skipped fixture because static validation failed' };
    return {
      name: t.name,
      directory: t.dir,
      ok: validation.ok && fixture.ok,
      validation,
      fixture,
    };
  });

  const ok = rootErrors.length === 0 && results.every((r) => r.ok);
  return { ok, adaptersDir: absRoot, results, errors: rootErrors };
}

export function listAdapterPlugins({ adaptersDir = DEFAULT_ADAPTERS_DIR, python = '' } = {}) {
  const absRoot = path.resolve(adaptersDir);
  const items = [];
  for (const { name, dir } of listAdapterDirs(absRoot)) {
    const manifestPath = path.join(dir, 'adapter.json');
    let manifest = null;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      manifest = null;
    }
    const validation = validateAdapterDirectory(dir, { python: python || undefined });
    items.push({
      name,
      engine: manifest?.engine || 'unknown',
      version: manifest?.version || '-',
      license: manifest?.license || '-',
      capabilities: Array.isArray(manifest?.capabilities) ? manifest.capabilities : [],
      match: manifest?.match || null,
      hasFixture: fs.existsSync(path.join(dir, 'test_fixture.py')),
      valid: validation.ok,
      errors: validation.errors,
    });
  }
  return { adaptersDir: absRoot, adapters: items };
}

function parseCliArgs(argv) {
  const [cmd = 'help', ...rest] = argv;
  const positional = [];
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--json' || arg === '--force' || arg === '-h' || arg === '--help') {
      flags[arg.replace(/^-+/, '')] = true;
    } else if (arg.startsWith('--') && arg.includes('=')) {
      const idx = arg.indexOf('=');
      flags[arg.slice(2, idx)] = arg.slice(idx + 1);
    } else if (arg.startsWith('--') && rest[i + 1] && !rest[i + 1].startsWith('--')) {
      flags[arg.slice(2)] = rest[++i];
    } else {
      positional.push(arg);
    }
  }
  return { cmd, positional, flags };
}

function printHelp() {
  console.log(
    [
      'Paper Cup Community v2 GameAdapter Plugin CLI',
      '',
      'Commands:',
      '  list [--adapters-dir <dir>] [--json]',
      '      List installed community adapter plugins and validation status.',
      '  new <name> --engine=<engine> [--ext=.ext] [--filename=file.dat] [--magic=<hex>] [--author=<author>] [--license=MIT] [--force]',
      '      Scaffold a ready-to-edit schema: 2 adapter plugin with valid sha256_files and test_fixture.py.',
      '  hash [name] [--adapters-dir <dir>]',
      '      Recompute raw-byte sha256_files in adapter.json for one or all plugins.',
      '  test [name] [--adapters-dir <dir>] [--python <cmd>] [--json]',
      '      Run validate-skills.mjs (schema + SHA-256 + Python AST audit) AND test_fixture.py.',
    ].join('\n')
  );
}

function main() {
  const { cmd, positional, flags } = parseCliArgs(process.argv.slice(2));
  if (cmd === 'help' || cmd === '-h' || cmd === '--help' || flags.help || flags.h) {
    printHelp();
    process.exit(0);
  }

  const adaptersDir = flags['adapters-dir'] || DEFAULT_ADAPTERS_DIR;

  if (cmd === 'list') {
    const res = listAdapterPlugins({ adaptersDir, python: flags.python || '' });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.adapters.length === 0) {
      console.log(`[adapter-cli] No adapter plugins found in ${res.adaptersDir}`);
    } else {
      console.log(`[adapter-cli] ${res.adapters.length} adapter plugin(s) in ${res.adaptersDir}:`);
      for (const a of res.adapters) {
        const status = a.valid ? 'VALID' : 'INVALID';
        const caps = a.capabilities.length ? ` capabilities=[${a.capabilities.join(',')}]` : '';
        console.log(`  - ${a.name} (engine=${a.engine}, v${a.version}, ${status}, fixture=${a.hasFixture})${caps}`);
        for (const err of a.errors) {
          console.log(`      ! ${err}`);
        }
      }
    }
    process.exit(res.adapters.every((a) => a.valid) ? 0 : 1);
  }

  if (cmd === 'new') {
    const name = positional[0] || '';
    if (!name) {
      console.error('[adapter-cli] Missing adapter name. Usage: adapter-cli.mjs new <name> --engine=<engine>');
      process.exit(2);
    }
    const created = scaffoldAdapterPlugin({
      name,
      engine: flags.engine || '',
      ext: flags.ext || '',
      filename: flags.filename || '',
      magic: flags.magic || '',
      author: flags.author || '',
      license: flags.license || 'MIT',
      adaptersDir,
      force: Boolean(flags.force),
    });
    console.log(`[adapter-cli] Created plugin adapters/${created.name} (engine=${created.engine}, ${created.fileCount} hashed files)`);
    console.log(`  Next steps:`);
    console.log(`    1. Edit ${path.join(created.targetDir, 'extract.py')} and build_patch.py`);
    console.log(`    2. Run: npm run adapter:hash -- ${created.name}`);
    console.log(`    3. Run: npm run adapter:test -- ${created.name}`);
    process.exit(0);
  }

  if (cmd === 'hash') {
    const targetName = positional[0] || '';
    const targets = targetName
      ? [{ name: targetName.trim().toLowerCase(), dir: path.join(path.resolve(adaptersDir), targetName.trim().toLowerCase()) }]
      : listAdapterDirs(adaptersDir);
    if (!targets.length) {
      console.error(`[adapter-cli] No adapter plugins found in ${path.resolve(adaptersDir)}`);
      process.exit(1);
    }
    for (const t of targets) {
      const updated = rehashAdapterManifest(t.dir);
      console.log(`[adapter-cli] Updated sha256_files for ${t.name} (${updated.fileCount} files)`);
    }
    process.exit(0);
  }

  if (cmd === 'test') {
    const targetName = positional[0] || '';
    const report = testAdapterPlugins({ name: targetName, adaptersDir, python: flags.python || '' });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const err of report.errors) {
        console.error(`[adapter-cli] ROOT ERROR: ${err}`);
      }
      for (const r of report.results) {
        if (r.ok) {
          console.log(
            `[adapter-cli] PASS ${r.name} (${r.validation.checkedFiles.length} files validated + AST audit + fixture PASS)`
          );
        } else {
          console.error(`[adapter-cli] FAIL ${r.name}:`);
          for (const err of r.validation.errors) console.error(`  - [validate] ${err}`);
          if (r.fixture && !r.fixture.ok) {
            console.error(`  - [fixture] ${r.fixture.stderr || r.fixture.error || `exit ${r.fixture.status}`}`);
          }
        }
      }
      if (report.ok) {
        console.log(`[adapter-cli] All ${report.results.length} adapter plugin(s) passed validation & fixture tests.`);
      }
    }
    process.exit(report.ok ? 0 : 1);
  }

  console.error(`[adapter-cli] Unknown command: ${cmd}`);
  printHelp();
  process.exit(2);
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectEntry()) {
  try {
    main();
  } catch (err) {
    console.error('[adapter-cli]', err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

/**
 * Pure L0 filesystem safety & path normalization primitives for the VN domain.
 * Zero upward imports; Node.js built-ins only.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DRIVE_RE = /^[A-Za-z]:/;
const STREAM_HASH_CHUNK_BYTES = 64 * 1024;
const SANITIZED_ENV_ALLOW_KEYS = [
  'PATH',
  'Path',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'WINDIR',
  'windir',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'USERPROFILE',
  'HOME',
  'SystemDrive',
  'PATHEXT',
] as const;

export const DEFAULT_STAGE_EXCLUDE_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  '.papercup',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'patch',
  'unpacked',
  'build',
  'work',
  'results',
  'release',
]);

export class ArchiveError extends Error {}

export function resolveHomeDir(): string {
  const override = (process.env.PAPERCUP_HOME || '').trim();
  if (override) return path.resolve(override);
  const home = (process.env.USERPROFILE || process.env.HOME || os.homedir()).trim();
  return path.join(home, '.papercup');
}

export function realpathSafe(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

export function isSymlinkPath(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export function safeIsFile(absPath: string): boolean {
  if (isSymlinkPath(absPath)) return false;
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

export function safeIsDir(absPath: string): boolean {
  if (isSymlinkPath(absPath)) return false;
  try {
    return fs.statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

export function toPosixRel(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

export function readJsonSafe<T = unknown>(absPath: string, maxBytes = 8 * 1024 * 1024): T | null {
  if (!safeIsFile(absPath)) return null;
  try {
    if (fs.statSync(absPath).size > maxBytes) return null;
    const raw = fs.readFileSync(absPath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function readJsonObjectSafe<T = Record<string, unknown>>(
  absPath: string,
  maxBytes = 8 * 1024 * 1024,
): T | null {
  const parsed = readJsonSafe<T>(absPath, maxBytes);
  return parsed && typeof parsed === 'object' ? parsed : null;
}

export function readJsonlRecords(
  filePath: string,
  maxBytes = 64 * 1024 * 1024,
): Array<Record<string, unknown>> {
  if (!safeIsFile(filePath)) return [];
  try {
    if (fs.statSync(filePath).size > maxBytes) return [];
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const out: Array<Record<string, unknown>> = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const obj = JSON.parse(t);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          out.push(obj as Record<string, unknown>);
        }
      } catch {
        // skip malformed line
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function atomicWriteFile(
  filePath: string,
  content: string | Buffer,
  options?: { encoding?: BufferEncoding; onSymlink?: (p: string) => Error },
): void {
  if (options?.onSymlink && isSymlinkPath(filePath)) {
    throw options.onSymlink(filePath);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(tmp, content);
    } else {
      fs.writeFileSync(tmp, content, options?.encoding ?? 'utf8');
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function hashFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(STREAM_HASH_CHUNK_BYTES);
    let offset = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, offset);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
      offset += n;
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

export function renderJsonl(rows: readonly unknown[]): string {
  return rows.length ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
}

export function stableJsonPretty(value: unknown): string {
  const sortVal = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(sortVal);
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = sortVal((v as Record<string, unknown>)[k]);
    }
    return out;
  };
  return `${JSON.stringify(sortVal(value), null, 2)}\n`;
}

export function buildSanitizedChildEnv(
  extraEnv?: Record<string, string>,
  allowKeys: readonly string[] = SANITIZED_ENV_ALLOW_KEYS,
): Record<string, string> {
  const env: Record<string, string> = { PYTHONIOENCODING: 'utf-8' };
  for (const k of allowKeys) {
    if (process.env[k]) env[k] = process.env[k]!;
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v === 'string') env[k] = v;
    }
  }
  return env;
}

export function resolvePathWithAncestors(targetPath: string, maxSymlinkHops = 16): string | null {
  let cur = path.resolve(targetPath);
  const tail: string[] = [];
  let hops = 0;

  while (true) {
    if (isSymlinkPath(cur)) {
      if (hops >= maxSymlinkHops) return null;
      hops++;
      try {
        const rawTarget = fs.readlinkSync(cur);
        const cleanedTarget = process.platform === 'win32' ? rawTarget.replace(/^\\\\\?\\/, '') : rawTarget;
        cur = path.resolve(path.dirname(cur), cleanedTarget);
        continue;
      } catch {
        return null;
      }
    }
    if (fs.existsSync(cur)) {
      const real = realpathSafe(cur);
      return tail.length ? path.resolve(real, ...tail.reverse()) : real;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return tail.length ? path.resolve(cur, ...tail.reverse()) : cur;
    }
    tail.push(path.basename(cur));
    cur = parent;
  }
}

export function insideWorkspace(workspace: string, candidatePath: string): string | null {
  try {
    const base = realpathSafe(workspace);
    const abs = path.isAbsolute(candidatePath) ? path.resolve(candidatePath) : path.resolve(base, candidatePath);
    const resolved = resolvePathWithAncestors(abs);
    if (!resolved) return null;
    const rel = path.relative(base, resolved);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return resolved;
    }
    return null;
  } catch {
    return null;
  }
}

export function displayRel(targetPath: string, workspace: string): string {
  try {
    const rel = path.relative(realpathSafe(workspace), realpathSafe(targetPath));
    return rel ? rel.replace(/\\/g, '/') : path.basename(targetPath);
  } catch {
    return path.basename(targetPath);
  }
}

export function staysInside(root: string, name: string): string {
  const normalized = name.replace(/\\/g, '/').trim();
  if (!normalized || normalized.includes('\x00') || DRIVE_RE.test(normalized) || normalized.startsWith('/')) {
    throw new ArchiveError(`路径不合法：${name}`);
  }
  const parts = normalized.split('/').filter((p) => p && p !== '.');
  if (!parts.length || parts.some((p) => p === '..')) {
    throw new ArchiveError(`路径不合法：${name}`);
  }
  const base = realpathSafe(root);
  const dest = path.resolve(base, ...parts);
  const rel = path.relative(base, dest);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ArchiveError(`路径不合法：${name}`);
  }
  if (root !== '.') {
    const resolved = resolvePathWithAncestors(dest);
    if (!resolved) {
      throw new ArchiveError(`路径不合法：${name}`);
    }
    const realRel = path.relative(base, resolved);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new ArchiveError(`路径不合法：${name}`);
    }
    return resolved;
  }
  return dest;
}

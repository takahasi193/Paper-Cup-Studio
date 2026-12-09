/**
 * Path normalization, symlink/realpath resolution, secret path protection,
 * workspace boundary checks, host read/tool/font allowlists, and host repo source protection.
 * Pure Node.js stdlib, zero internal imports.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SAFE_ENV_TEMPLATE_NAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.schema',
]);

const SECRET_FILE_BASENAMES = new Set([
  'config.toml',
  'auth.json',
  'credentials.json',
  'translator.json',
  '.netrc',
  '.npmrc',
  '.pypirc',
]);

const SECRET_EXT_PATTERN = /\.(pem|key|p12|pfx)$/i;
const SSH_KEY_BASENAME_PATTERN = /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i;

function getHomeRoots(): string[] {
  const roots = new Set<string>();
  for (const candidate of [process.env.USERPROFILE, process.env.HOME, os.homedir()]) {
    if (candidate && candidate.trim()) {
      const resolved = path.resolve(candidate.trim());
      roots.add(resolved);
      roots.add(realpathOrResolve(resolved));
    }
  }
  return Array.from(roots);
}

export function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isInsideDir(target: string, dir: string): boolean {
  const normTarget = normalizeForCompare(target);
  const normDir = normalizeForCompare(dir);
  const sep = process.platform === 'win32' ? '\\' : path.sep;
  return normTarget === normDir || normTarget.startsWith(`${normDir}${sep}`);
}

export function expandHomeVariables(rawPath: string): string {
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  let expanded = rawPath.trim();
  if (expanded === '~' || expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = path.join(home, expanded.slice(1));
  }
  expanded = expanded
    .replace(/\$\{HOME\}|\$HOME\b/gi, home)
    .replace(/\$\{USERPROFILE\}|\$USERPROFILE\b|%USERPROFILE%/gi, home);
  return expanded;
}

export function realpathOrResolve(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

export function resolveRealPathWithAncestors(resolved: string): string {
  let existing = resolved;
  const tail: string[] = [];
  while (true) {
    try {
      fs.lstatSync(existing);
      break;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      tail.unshift(path.basename(existing));
      existing = parent;
    }
  }
  try {
    const st = fs.lstatSync(existing);
    if (st.isSymbolicLink() && !fs.existsSync(existing)) {
      const linkTarget = fs.readlinkSync(existing);
      const absTarget = path.isAbsolute(linkTarget)
        ? path.resolve(linkTarget)
        : path.resolve(path.dirname(existing), linkTarget);
      return path.join(absTarget, ...tail);
    }
  } catch {
    // fall through to realpathOrResolve
  }
  return path.join(realpathOrResolve(existing), ...tail);
}

const SECRET_HOME_DIRS = ['.pi', '.ssh', '.aws', '.gnupg'] as const;
const SECRET_HOME_DOTFILES = ['.netrc', '.npmrc', '.pypirc'] as const;

export function expandEnvVarForms(text: string, varName: string, value: string): string {
  const re = new RegExp(`%${varName}%|\\$\\{?${varName}\\}?|\\$env:${varName}\\b`, 'gi');
  return text.replace(re, () => value);
}

export function expandWin32MsysPath(p: string): string {
  if (process.platform !== 'win32') return p;
  const msys = p.match(/^\/([a-zA-Z])(?:\/(.*))?$/);
  return msys ? `${msys[1].toUpperCase()}:/${msys[2] ?? ''}` : p;
}

export function isRealDirectory(dir: string): boolean {
  try {
    return !isSymlinkLeaf(dir) && fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function normalizeShellPath(raw: string, baseDir: string): string {
  const expanded = expandWin32MsysPath(expandHomeVariables(raw.trim().replace(/^['"]|['"]$/g, '')));
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded);
}

function isResolvedRestrictedSecretPath(resolved: string): boolean {
  const normResolved = normalizeForCompare(resolved);
  const base = path.basename(normResolved).toLowerCase();

  if ((base.startsWith('.env') && !SAFE_ENV_TEMPLATE_NAMES.has(base)) || SECRET_EXT_PATTERN.test(base) || SSH_KEY_BASENAME_PATTERN.test(base)) {
    return true;
  }

  for (const homeRoot of getHomeRoots()) {
    if (SECRET_HOME_DIRS.some((dir) => isInsideDir(resolved, path.join(homeRoot, dir)))) {
      return true;
    }
    if (
      isInsideDir(resolved, path.join(homeRoot, '.papercup')) &&
      (SECRET_FILE_BASENAMES.has(base) ||
        base.startsWith('credentials') ||
        base.startsWith('auth.json') ||
        base.startsWith('translator.json'))
    ) {
      return true;
    }
    if (SECRET_HOME_DOTFILES.some((file) => normResolved === normalizeForCompare(path.join(homeRoot, file)))) {
      return true;
    }
  }

  return false;
}

export function getSystemFontAllowlistDirs(): string[] {
  if (process.platform === 'win32') {
    const winRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    return [path.resolve(winRoot, 'Fonts')];
  }
  if (process.platform === 'darwin') {
    return ['/System/Library/Fonts', '/Library/Fonts'];
  }
  return ['/usr/share/fonts'];
}

export function getPapercupToolAllowlistDirs(homeDir?: string | null): string[] {
  if (typeof homeDir === 'string') {
    const trimmed = homeDir.trim();
    if (!trimmed) return [];
    return [path.join(path.resolve(trimmed), 'tools')];
  }
  if (homeDir === null) {
    return [];
  }
  const dirs = new Set<string>();
  const envHome = (process.env.PAPERCUP_HOME || '').trim();
  if (envHome) {
    dirs.add(path.join(path.resolve(envHome), 'tools'));
  }
  for (const root of getHomeRoots()) {
    dirs.add(path.join(root, '.papercup', 'tools'));
  }
  return Array.from(dirs);
}

function readBoundCustomToolDirs(toolsDirs: readonly string[]): string[] {
  const out = new Set<string>();
  for (const toolsDir of toolsDirs) {
    if (!toolsDir || isSymlinkLeaf(toolsDir)) continue;
    const filePath = path.join(toolsDir, 'custom-bindings.json');
    if (isSymlinkLeaf(filePath) || !fs.existsSync(filePath)) continue;
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size > 4 * 1024 * 1024) continue;
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        parsed.schema !== 1 ||
        !parsed.bindings ||
        typeof parsed.bindings !== 'object' ||
        Array.isArray(parsed.bindings)
      ) {
        continue;
      }
      for (const val of Object.values(parsed.bindings as Record<string, unknown>)) {
        if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
        const dir = (val as Record<string, unknown>).dir;
        if (typeof dir !== 'string' || !dir.trim()) continue;
        const absDir = path.resolve(dir.trim());
        // Never allowlist a filesystem root, symlink, or restricted secret path.
        if (path.dirname(absDir) === absDir || isResolvedRestrictedSecretPath(absDir)) continue;
        if (isRealDirectory(absDir)) {
          out.add(absDir);
        }
      }
    } catch {
      // Ignore unreadable or malformed custom-bindings.json
    }
  }
  return Array.from(out);
}

export function getSystemReadAllowlistDirs(homeDir?: string | null): string[] {
  const dirs = [...getSystemFontAllowlistDirs()];
  const toolsDirs = getPapercupToolAllowlistDirs(homeDir);
  for (const toolsDir of toolsDirs) {
    dirs.push(toolsDir, path.join(path.dirname(toolsDir), 'adapters'));
  }
  for (const boundDir of readBoundCustomToolDirs(toolsDirs)) {
    dirs.push(boundDir);
  }
  return Array.from(new Set(dirs.map((d) => path.resolve(d))));
}

export function isSymlinkLeaf(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export function isInsideAllowlistDirs(resolvedAbs: string, allowDirs: readonly string[]): boolean {
  if (isResolvedRestrictedSecretPath(resolvedAbs)) return false;
  const realTarget = resolveRealPathWithAncestors(resolvedAbs);
  if (isResolvedRestrictedSecretPath(realTarget)) return false;

  for (const dir of allowDirs) {
    if (isSymlinkLeaf(dir)) continue;
    const absDir = path.resolve(dir);
    const realDir = resolveRealPathWithAncestors(absDir);
    if ((isInsideDir(resolvedAbs, absDir) || isInsideDir(resolvedAbs, realDir)) && isInsideDir(realTarget, realDir)) {
      return true;
    }
  }
  return false;
}

export function isAllowlistedHostReadPath(resolvedAbs: string, homeDir?: string | null): boolean {
  return isInsideAllowlistDirs(resolvedAbs, getSystemReadAllowlistDirs(homeDir));
}

export function isAllowlistedToolsPath(resolvedAbs: string, homeDir?: string | null): boolean {
  const toolsDirs = getPapercupToolAllowlistDirs(homeDir);
  const allowDirs = [...toolsDirs, ...readBoundCustomToolDirs(toolsDirs)];
  return isInsideAllowlistDirs(resolvedAbs, allowDirs);
}

export function isRestrictedSecretPath(rawPath: string, cwd: string): boolean {
  if (!rawPath || typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;

  const resolved = normalizeShellPath(trimmed, cwd);
  if (isResolvedRestrictedSecretPath(resolved)) {
    return true;
  }

  const realResolved = resolveRealPathWithAncestors(resolved);
  if (realResolved !== resolved && isResolvedRestrictedSecretPath(realResolved)) {
    return true;
  }

  return false;
}

/**
 * Resolve a write/edit target and check it stays inside the active workspace.
 * Also rejects Windows path segments ending with '.' or ' ' (e.g. "foo.."), which create
 * directories that Explorer cannot delete normally.
 */
export function isPathInsideWorkspace(rawPath: string, cwd: string): boolean {
  if (!rawPath || typeof rawPath !== 'string' || !cwd) return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  const expanded = expandHomeVariables(trimmed);
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);

  if (process.platform === 'win32') {
    const rawSegments = expanded.split(/[\\/]+/).filter(Boolean);
    for (const seg of rawSegments) {
      if (seg === '.' || seg === '..' || /^[A-Za-z]:$/.test(seg)) continue;
      if (/[. ]$/.test(seg)) return false;
    }
  }

  // Resolve symlinks (including dangling symlinks) on the nearest existing ancestor.
  const realTarget = resolveRealPathWithAncestors(resolved);
  const realCwd = realpathOrResolve(cwd);
  return isInsideDir(realTarget, realCwd);
}

const STRONG_REGEX_TOKEN_RE =
  /(?:\\[\[\](){}|+*^$]|\(\?(?:[:=!P<]|<[=!]|[imsxauL]+\))|(?<!\\)\||\\[dDwWsSbB](?:[*+?{]|$|[^A-Za-z0-9_.\\/-]))/;
const CHAR_CLASS_REGEX_RE = /\[(?:\^|[A-Za-z]-[A-Za-z]|[0-9]-[0-9])/;
const PURE_ESCAPE_LITERAL_RE =
  /^(?:\\(?:[nrtbfv0'"\\]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{1,3}))+$|^\\\\[nrtbfv0sSdDwWbBaAZ](?:\\+[nrtbfv0sSdDwWbBaAZ])*$/;

export function looksLikeWindowsUncPath(candidate: string): boolean {
  if (!candidate.startsWith('\\\\')) return false;
  // Extended-length or device paths: `\\?\C:\...`, `\\.\pipe\...`
  if (/^\\\\[.?][\\/](?:[A-Za-z]:[\\/]|[A-Za-z0-9_.-]+)/.test(candidate)) {
    return true;
  }
  // Standard UNC path: `\\host\share` (host must be hostname/IP without regex metacharacters,
  // followed by a single backslash and a valid share name; allow trailing `$` like `c$`)
  const m = /^\\\\([A-Za-z0-9][A-Za-z0-9._-]*)\\([^\\/ \t\r\n|*?<>:"'\[\](){}^$+][^\\/ \t\r\n|*?<>:"'\[\](){}^+]*)/.exec(
    candidate
  );
  if (!m) return false;
  const host = m[1];
  const share = m[2];
  // Reject 1-char escape-letter pseudo-hosts with 1-char escape-letter tails and no deeper path (e.g. `\\r\n`, `\\n\t`)
  if (
    host.length === 1 &&
    /^[nrtbfv0sSdDwWaAZ]$/.test(host) &&
    share.length === 1 &&
    candidate.length === m[0].length
  ) {
    return false;
  }
  return true;
}

export function hasValidDriveLetterPath(candidate: string): boolean {
  if (!/^[A-Za-z]:[\\/]/.test(candidate)) return false;
  // Real Windows paths cannot contain pipe `|`, wildcard `*`/`?`, `<`, `>`, `"`, regex groups `(?:`, or escaped regex brackets
  if (/[|*?<>"]|\(\?(?:[:=!P<]|<[=!])|\\[\[\](){}|+*^$]/.test(candidate)) return false;
  // Reject regex shorthand immediately after colon-backslash like `c:\d+` or `x:\s+`
  if (/^[A-Za-z]:\\[dDwWsSbB](?:[*+?{]|$|[^A-Za-z0-9_.\\/-])/.test(candidate)) return false;
  return true;
}

/**
 * Identify obvious regex or escape literals (e.g. `r'\\n|\[/?[A-Za-z_]...'`, `\\s+`, `\\d+`, `(?:...)`)
 * that lack valid drive-letter or UNC path structure, preventing false-positive external-path blocks.
 */
export function isLikelyRegexOrEscapeLiteral(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (PURE_ESCAPE_LITERAL_RE.test(trimmed)) return true;
  if (hasValidDriveLetterPath(trimmed)) return false;
  if (looksLikeWindowsUncPath(trimmed) && !STRONG_REGEX_TOKEN_RE.test(trimmed)) return false;
  if (STRONG_REGEX_TOKEN_RE.test(trimmed)) return true;
  if (
    CHAR_CLASS_REGEX_RE.test(trimmed) &&
    !/^(?:~(?:$|[\\/])|\/(?:[A-Za-z]\/|etc\/|tmp\/|var\/|usr\/|home\/|Users\/|root\/))/.test(trimmed)
  ) {
    return true;
  }
  return false;
}

export interface HostSearchGuardOptions {
  hostRepoRoot?: string | null;
  skillReadRoots?: readonly string[];
}

const HOST_REPO_PROTECTED_REL_DIRS = [
  'server/src',
  'server/dist',
  'server/tests',
  'server/bench',
  'server/native',
  'web/src',
  'web/tests',
  'web/dist',
  'scripts',
  'change',
  '.github',
] as const;

const HOST_REPO_PROTECTED_REL_FILES = [
  'package.json',
  'TODO.md',
  'AGENTS.md',
  'CODEX_HANDOFF.md',
  'server/package.json',
  'server/tsconfig.json',
  'web/package.json',
] as const;

export interface HostRepoGuardContext {
  repoRoot: string;
  allowRoots: string[];
  protectedDirs: string[];
  protectedFiles: Set<string>;
  searchAncestorDirs: Set<string>;
}

/**
 * Resolve Paper Cup's own host repository root (from this module's location unless overridden).
 */
export function resolveHostPaperCupRepoRoot(override?: string | null): string | null {
  if (override === null) return null;
  if (typeof override === 'string' && override.trim()) {
    return realpathOrResolve(path.resolve(override.trim()));
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, '..', '..', '..'), path.resolve(here, '..', '..')];
  for (const cand of candidates) {
    try {
      const hasServerPkg = fs.existsSync(path.join(cand, 'server', 'package.json'));
      const hasServerCode =
        fs.existsSync(path.join(cand, 'server', 'src')) || fs.existsSync(path.join(cand, 'server', 'dist'));
      if (hasServerPkg && hasServerCode) {
        return realpathOrResolve(cand);
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  return null;
}

function getDefaultHostRepoAllowRoots(hostRepoRoot: string): string[] {
  const roots: string[] = [];
  const addIfRealDir = (dir: string) => {
    if (isRealDirectory(dir)) {
      roots.push(realpathOrResolve(dir));
    }
  };
  addIfRealDir(path.join(hostRepoRoot, 'adapters'));
  addIfRealDir(path.join(hostRepoRoot, 'skills'));
  for (const subagentsRel of ['server/src/subagents', 'server/dist/subagents']) {
    const subDir = path.join(hostRepoRoot, subagentsRel);
    if (!isRealDirectory(subDir)) continue;
    try {
      for (const ent of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const skillDir = path.join(subDir, ent.name);
        if (!isSymlinkLeaf(skillDir) && fs.existsSync(path.join(skillDir, 'SKILL.md'))) {
          addIfRealDir(skillDir);
        }
      }
    } catch {
      // ignore unreadable subagents dir
    }
  }
  return roots;
}

export function buildHostRepoGuardContext(options?: HostSearchGuardOptions): HostRepoGuardContext | null {
  const repoRoot = resolveHostPaperCupRepoRoot(options?.hostRepoRoot);
  if (!repoRoot) return null;

  const allowSet = new Set<string>(getDefaultHostRepoAllowRoots(repoRoot));
  for (const rawRoot of options?.skillReadRoots ?? []) {
    const clean = String(rawRoot ?? '').trim();
    if (clean && isRealDirectory(clean)) {
      allowSet.add(realpathOrResolve(clean));
    }
  }

  const protectedDirs = HOST_REPO_PROTECTED_REL_DIRS.map((rel) => path.join(repoRoot, rel));
  const protectedFiles = new Set<string>(
    HOST_REPO_PROTECTED_REL_FILES.map((rel) => normalizeForCompare(path.join(repoRoot, rel)))
  );
  const searchAncestorDirs = new Set<string>([
    normalizeForCompare(repoRoot),
    normalizeForCompare(path.join(repoRoot, 'server')),
    normalizeForCompare(path.join(repoRoot, 'web')),
  ]);

  return {
    repoRoot,
    allowRoots: Array.from(allowSet),
    protectedDirs,
    protectedFiles,
    searchAncestorDirs,
  };
}

function hostRepoSourceBlockMessage(displayTarget: string): string {
  return `Reading or inspecting Paper Cup host source path "${displayTarget}" via bash is prohibited. Rely on tool schemas, workspace files, and allowlisted skill/adapter directories (such as adapters/ and vn-ui-localize/) instead.`;
}

export function detectProtectedHostRepoSourcePath(
  rawCandidate: string,
  baseCwd: string,
  effectiveCwd: string,
  ctx: HostRepoGuardContext | null,
  isSearchOrTraversal: boolean
): string | null {
  if (!ctx || !rawCandidate) return null;
  const cleaned = rawCandidate.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || isLikelyRegexOrEscapeLiteral(cleaned)) return null;

  const resolved = normalizeShellPath(cleaned, effectiveCwd);
  if (isPathInsideWorkspace(resolved, baseCwd)) return null;

  const realTarget = resolveRealPathWithAncestors(resolved);
  if (isInsideAllowlistDirs(resolved, ctx.allowRoots)) {
    return null;
  }

  for (const dir of ctx.protectedDirs) {
    if (isInsideDir(resolved, dir) || isInsideDir(realTarget, dir)) {
      return hostRepoSourceBlockMessage(cleaned);
    }
  }
  if (ctx.protectedFiles.has(normalizeForCompare(resolved)) || ctx.protectedFiles.has(normalizeForCompare(realTarget))) {
    return hostRepoSourceBlockMessage(cleaned);
  }
  if (
    isSearchOrTraversal &&
    (ctx.searchAncestorDirs.has(normalizeForCompare(resolved)) ||
      ctx.searchAncestorDirs.has(normalizeForCompare(realTarget)))
  ) {
    return hostRepoSourceBlockMessage(cleaned);
  }
  return null;
}

/**
 * Check whether a path resolves inside Paper Cup's own protected host source directories
 * (outside the active workspace and outside allowlisted skill/adapter roots).
 */
export function isProtectedHostRepoSourcePath(
  rawPath: string,
  cwd: string,
  options?: HostSearchGuardOptions
): boolean {
  if (!rawPath || typeof rawPath !== 'string' || !cwd) return false;
  const baseCwd = path.resolve(cwd);
  const ctx = buildHostRepoGuardContext(options);
  return detectProtectedHostRepoSourcePath(rawPath, baseCwd, baseCwd, ctx, false) !== null;
}

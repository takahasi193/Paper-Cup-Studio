/**
 * Guarded one-step multi-line script runner (`script-runner.ts`).
 *
 * Writes & executes Python or Node.js (.mjs) scripts under `<workspace>/.papercup/tmp/runs/`
 * with `shell: false` (native Unicode `cwd` & direct argv array, eliminating Git Bash quoting
 * and heredoc truncation issues) while enforcing 100% of Paper Cup's security invariants:
 * - Static pre-execution guards (credentials, host mutation, external writes, process control,
 *   host repo/traversal search, protected workspace file writes).
 * - Child environment scrubbing (strips API keys/tokens/secrets and known secret values).
 * - Pre/post protected workspace snapshot diff + atomic rollback & security alert on mutation.
 * - Secret redaction & oversized stdout/stderr spilling (> 8 KB inline preview).
 *
 * Layer invariant: strictly inside `security/` (imports ONLY Node stdlib + sibling `security/*`).
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PROTECTED_ASSET_POLICY,
  captureProtectedRunBackups,
  collectProtectedWorkspaceSnapshot,
  detectBlockedProtectedFilePath,
  diffProtectedWorkspaceSnapshots,
  formatProtectedMutationWarning,
  normRelKey,
  rollbackMutatedProtectedFiles,
  type ProtectedAssetPolicy,
  type ProtectedFileMutation,
  type ProtectedFileSnapshotEntry,
} from './guarded-tools.js';
import {
  SAFE_ENV_TEMPLATE_NAMES,
  isProtectedHostRepoSourcePath,
  isRestrictedSecretPath,
  isSymlinkLeaf,
  realpathOrResolve,
} from './path-guard.js';
import { collectKnownSecretValues, redactSecrets } from './redaction.js';
import {
  detectExternalWriteInScriptContent,
  detectHostMutationInScriptContent,
  detectHostSearchInScriptContent,
  detectProcessControlInScriptContent,
  findMatchingParenEnd,
  splitTopLevelCommaArgs,
} from './shell-policy.js';

export type GuardedScriptRuntime = 'python' | 'node';

export const DEFAULT_SCRIPT_TIMEOUT_SEC = 30;
export const MIN_SCRIPT_TIMEOUT_SEC = 1;
export const MAX_SCRIPT_TIMEOUT_SEC = 120;
export const MAX_SCRIPT_CONTENT_BYTES = 256 * 1024;
export const DEFAULT_MAX_SCRIPT_INLINE_BYTES = 8 * 1024;
const MAX_STREAM_CAPTURE_BYTES = 4 * 1024 * 1024;
const MAX_SCRIPT_ARGS = 64;

export interface RunGuardedWorkspaceScriptOptions {
  workspace: string;
  runtime?: GuardedScriptRuntime;
  script: string;
  args?: string[];
  timeoutSec?: number;
  saveAs?: string;
  pythonPath?: string;
  homeDir?: string | null;
  skillReadRoots?: readonly string[];
  getKnownSecrets?: () => Iterable<string>;
  assetPolicy?: ProtectedAssetPolicy;
  maxInlineBytes?: number;
  signal?: AbortSignal;
}

export interface RunGuardedWorkspaceScriptResult {
  ok: boolean;
  blocked?: boolean;
  blockReason?: string;
  runtime: GuardedScriptRuntime;
  exitCode: number | null;
  timedOut: boolean;
  aborted?: boolean;
  durationMs: number;
  scriptPath: string;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutLogPath?: string;
  stderrLogPath?: string;
  protectedMutations?: ProtectedFileMutation[];
  protectedMutationWarning?: string;
}

const SAVE_AS_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.(?:py|mjs))?$/;

const SECRET_ENV_NAME_RE =
  /(?:^|_)(?:API_?KEYS?|SECRETS?|TOKENS?|PASSWORDS?|PASSWD|CREDENTIALS?|AUTH(?:_?TOKENS?)?|PRIVATE_?KEYS?|ACCESS_?KEYS?|BEARER|COOKIES?|SESSION_?IDS?|WEBHOOKS?)(?:$|_)/i;

const SECRET_PROVIDER_ENV_PREFIX_RE =
  /^(?:OPENAI|ANTHROPIC|CLAUDE|GEMINI|GOOGLE_API|GOOGLE_AI|GOOGLE_GENERATIVE|DEEPSEEK|GROQ|MISTRAL|COHERE|OPENROUTER|TOGETHER|FIREWORKS|XAI|ZHIPU|DASHSCOPE|MOONSHOT|MINIMAX|SILICONFLOW|VOLC|ARK|BAIDU|QIANFAN|HUGGINGFACE|HF_|AWS_|AZURE_|GCP_|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|PYPI_TOKEN|MAGPIE|TAVILY|EXA|PERPLEXITY|PARALLEL_API)/i;

const SECRET_ENV_VAR_INTERP_RE =
  /(?:\$\{?env:|\$(?:\{!?)?|%)(?:[A-Z0-9_]*(?:API_?KEYS?|SECRETS?|TOKENS?|PASSWORDS?|CREDENTIALS?)[A-Z0-9_]*)\}?/i;

const CREDENTIAL_BASENAME_RE =
  /(?:^|[\\/])(?:auth\.json|config\.toml|translator\.json|credentials(?:\.[a-z0-9_-]+)?|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|id_ecdsa(?:\.pub)?|\.netrc|\.npmrc|\.pypirc)$/i;

const CREDENTIAL_DIR_RE = /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.pi)(?:$|[\\/])/i;

const HOME_REF_RE = /\b(?:Path\.home|expanduser|homedir|USERPROFILE|HOME)\b|~/;

const DOT_PAPERCUP_REF_RE = /\.papercup\b/i;

const DOT_ENV_LITERAL_RE = /(?:^|[\\/])(\.env(?:\.[a-z0-9_-]+)?)$/i;

function toPosixRel(root: string, absTarget: string): string {
  return path.relative(root, absTarget).replace(/\\/g, '/');
}

/**
 * Single-pass script scanner: strips comments outside string literals (`#` for Python,
 * `//` and `/* *\/` for Node) while simultaneously extracting decoded string literals.
 */
function scanScriptSource(
  content: string,
  runtime: GuardedScriptRuntime
): { cleaned: string; literals: string[] } {
  const out: string[] = [];
  const literals: string[] = [];
  const n = content.length;
  let i = 0;

  while (i < n) {
    const ch = content[i];

    // Python triple-quoted strings
    if (
      runtime === 'python' &&
      (ch === '"' || ch === "'") &&
      content[i + 1] === ch &&
      content[i + 2] === ch
    ) {
      const q = ch + ch + ch;
      out.push(q);
      i += 3;
      let buf = '';
      while (i < n) {
        if (content[i] === '\\' && i + 1 < n) {
          out.push(content[i], content[i + 1]);
          buf += content[i + 1];
          i += 2;
          continue;
        }
        if (content.startsWith(q, i)) {
          out.push(q);
          i += 3;
          break;
        }
        out.push(content[i]);
        buf += content[i];
        i++;
      }
      if (buf) literals.push(buf);
      continue;
    }

    // Single / double / backtick string literals
    if (ch === '"' || ch === "'" || (runtime === 'node' && ch === '`')) {
      const quote = ch;
      const prev1 = out.length >= 1 ? out[out.length - 1] : '';
      const prev2 = out.length >= 2 ? out[out.length - 2] : '';
      const isPyRaw =
        runtime === 'python' &&
        prev1.length === 1 &&
        /[rR]/.test(prev1) &&
        (prev2 === '' || !/[A-Za-z0-9_]/.test(prev2[prev2.length - 1]));
      out.push(quote);
      i++;
      let buf = '';
      while (i < n) {
        if (content[i] === '\\' && i + 1 < n) {
          const next = content[i + 1];
          out.push(content[i], next);
          if (isPyRaw) {
            buf += '\\' + next;
          } else if (next === 'n') {
            buf += '\n';
          } else if (next === 'r') {
            buf += '\r';
          } else if (next === 't') {
            buf += '\t';
          } else {
            buf += next;
          }
          i += 2;
          continue;
        }
        out.push(content[i]);
        if (content[i] === quote) {
          i++;
          break;
        }
        if (quote !== '`' && content[i] === '\n') {
          i++;
          break;
        }
        buf += content[i];
        i++;
      }
      if (buf) literals.push(buf);
      continue;
    }

    if (runtime === 'python' && ch === '#') {
      while (i < n && content[i] !== '\n') i++;
      continue;
    }
    if (runtime === 'node' && ch === '/' && content[i + 1] === '/') {
      while (i < n && content[i] !== '\n') i++;
      continue;
    }
    if (runtime === 'node' && ch === '/' && content[i + 1] === '*') {
      i += 2;
      while (i < n && !(content[i] === '*' && content[i + 1] === '/')) {
        if (content[i] === '\n') out.push('\n');
        i++;
      }
      i += 2;
      continue;
    }

    out.push(ch);
    i++;
  }

  return { cleaned: out.join(''), literals };
}

/**
 * Collect simple string variable assignments (`var = "literal"` / `const var = 'literal'`)
 * so static write-target checks can resolve simple indirect paths.
 */
function collectSimpleStringVars(cleaned: string): Map<string, string> {
  const vars = new Map<string, string>();
  const assignRe =
    /(?:^|[;\r\n])\s*(?:(?:const|let|var)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:[rRbBuU]?["']([^"'\r\n]{1,300})["']|(?:pathlib\.)?Path\(\s*[rRbBuU]?["']([^"'\r\n]{1,300})["']\s*\))/g;
  let m: RegExpExecArray | null;
  while ((m = assignRe.exec(cleaned)) !== null) {
    const name = m[1];
    const val = m[2] ?? m[3];
    if (name && val) {
      vars.set(name, val);
    }
  }
  return vars;
}

function resolveSimplePathExpr(
  rawExpr: string,
  vars: ReadonlyMap<string, string>
): string | null {
  const expr = rawExpr.trim();
  if (!expr) return null;

  const strMatch = /^[rRbBuU]?(['"`])([^'"`\r\n]+)\1$/.exec(expr);
  if (strMatch) return strMatch[2];

  const pyPathWrap = /^(?:pathlib\.)?Path\(\s*([^)]+)\s*\)$/.exec(expr);
  if (pyPathWrap) {
    return resolveSimplePathExpr(pyPathWrap[1], vars);
  }

  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(expr) && vars.has(expr)) {
    return vars.get(expr)!;
  }

  // Handle simple `os.path.join("a", "b")` / `path.join("a", "b")`
  const joinMatch = /^(?:os\.path|path)\.join\(([^)]+)\)$/.exec(expr);
  if (joinMatch) {
    const parts = joinMatch[1]
      .split(',')
      .map((p) => resolveSimplePathExpr(p, vars));
    if (parts.length > 0 && parts.every((p): p is string => Boolean(p))) {
      return parts.join('/');
    }
  }

  // Handle `Path("a") / "b"` or `var / "b"`
  if (expr.includes('/')) {
    const slashParts = expr.split('/').map((p) => resolveSimplePathExpr(p, vars));
    if (slashParts.length >= 2 && slashParts.every((p): p is string => Boolean(p))) {
      return slashParts.join('/');
    }
  }

  return null;
}

function extractCallArguments(src: string, openParenIdx: number): string | null {
  const closeIdx = findMatchingParenEnd(src, openParenIdx);
  return closeIdx > openParenIdx ? src.slice(openParenIdx + 1, closeIdx) : null;
}

function isWriteModeArg(modeRaw: string | undefined): boolean {
  if (!modeRaw) return false;
  const trimmed = modeRaw.trim();
  const str = /^[rRbBuU]?['"]([^'"]+)['"]$/.exec(trimmed);
  if (!str) return false;
  return /[wax+]/i.test(str[1]);
}

/**
 * Detect attempts to read credentials, `.env`, `~/.papercup/{auth.json,config.toml,translator.json}`,
 * SSH/AWS/GPG/Pi keys, or secret environment variables inside Python/Node script source.
 */
function detectBlockedSecretInScriptContent(
  cleaned: string,
  literals: readonly string[],
  realWs: string
): string | null {
  if (/[.~/\\$%].*\.papercup[\\/]+(?:config\.toml|auth\.json|credentials|translator\.json)/i.test(cleaned)) {
    return 'Access to global .papercup credential configuration is prohibited.';
  }
  if (/(?:~|\$HOME|%USERPROFILE%|\$\{HOME\}|\$\{USERPROFILE\})[\\/]+(?:\.pi|\.ssh|\.aws|\.gnupg)\b/i.test(cleaned)) {
    return 'Access to credential directories (.pi/.ssh/.aws/.gnupg) is prohibited.';
  }
  if (SECRET_ENV_VAR_INTERP_RE.test(cleaned)) {
    return 'Accessing or printing secret environment variables is prohibited.';
  }
  if (/\[(?:System\.)?Environment\]::GetEnvironmentVariables/i.test(cleaned)) {
    return 'Dumping process environment variables is prohibited.';
  }

  // Direct secret env lookups in Python / Node
  const envAccessPatterns = [
    /\b(?:os\.environ(?:\.get)?|os\.getenv)\s*[\[(]\s*['"]([A-Za-z0-9_]+)['"]/g,
    /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/g,
    /\bprocess\.env\s*\[\s*['"`]([A-Za-z0-9_]+)['"`]\s*\]/g,
  ];
  for (const re of envAccessPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) {
      const key = m[1];
      if (SECRET_ENV_NAME_RE.test(key) || SECRET_PROVIDER_ENV_PREFIX_RE.test(key)) {
        return `Accessing secret environment variable "${key}" in script is prohibited.`;
      }
    }
  }

  const hasHomeRef = HOME_REF_RE.test(cleaned);
  const hasDotPapercupRef = DOT_PAPERCUP_REF_RE.test(cleaned);

  for (const rawLit of literals) {
    const lit = rawLit.trim();
    if (!lit || lit.length > 512) continue;

    if (isRestrictedSecretPath(lit, realWs)) {
      return `Access to restricted credential path "${lit}" is prohibited.`;
    }

    const envMatch = DOT_ENV_LITERAL_RE.exec(lit);
    if (envMatch && !SAFE_ENV_TEMPLATE_NAMES.has(envMatch[1].toLowerCase())) {
      return `Access to ${envMatch[1]} is prohibited.`;
    }

    if (CREDENTIAL_DIR_RE.test(lit)) {
      return `Access to credential directory "${lit}" is prohibited.`;
    }

    if ((hasHomeRef || hasDotPapercupRef) && CREDENTIAL_BASENAME_RE.test(lit)) {
      return `Access to credential file "${lit}" is prohibited.`;
    }
  }

  return null;
}

/**
 * Detect static writes/deletes/renames targeting protected workspace files
 * (game archives, `.exe`/`.dll`, original game fonts, `.papercup/data/results/*.jsonl`,
 * or adopted skills) inside Python/Node script source.
 */
function detectProtectedFileWriteInScriptContent(
  cleaned: string,
  realWs: string,
  homeDir: string | null,
  assetPolicy: ProtectedAssetPolicy,
  beforeSnap: Map<string, ProtectedFileSnapshotEntry>
): string | null {
  const vars = collectSimpleStringVars(cleaned);

  const checkTarget = (rawTarget: string | null): string | null => {
    if (!rawTarget) return null;
    const blocked = detectBlockedProtectedFilePath(rawTarget, realWs, 'write', homeDir, assetPolicy);
    if (blocked) return blocked;
    const resolved = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(realWs, rawTarget);
    const rel = toPosixRel(realWs, resolved);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const hit = beforeSnap.get(normRelKey(rel));
      if (hit) {
        return `Security guard: 禁止脚本直接修改或删除受保护文件 "${rel}"（类别：${hit.category}）。请输出到 .papercup/tmp/ 目录。`;
      }
    }
    return null;
  };

  const checkCallArgIndices = (re: RegExp, indices: readonly number[]): string | null => {
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) {
      const argStr = extractCallArguments(cleaned, m.index + m[0].length - 1);
      if (!argStr) continue;
      const args = splitTopLevelCommaArgs(argStr);
      for (const idx of indices) {
        const hit = checkTarget(resolveSimplePathExpr(args[idx] ?? '', vars));
        if (hit) return hit;
      }
    }
    return null;
  };

  // 1. open(target, mode) / io.open / codecs.open / fs.openSync / fs.open
  const openRe = /(?:\b(?:io|codecs|fs(?:\.promises)?)\.)?\bopen(?:Sync)?\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(cleaned)) !== null) {
    const argStr = extractCallArguments(cleaned, m.index + m[0].length - 1);
    if (!argStr) continue;
    const args = splitTopLevelCommaArgs(argStr);
    const isMethod = m.index > 0 && cleaned[m.index - 1] === '.' && !/\b(?:io|codecs|fs(?:\.promises)?)\./.test(m[0]);
    if (isMethod) {
      const modeArg = args.find((a) => /^mode\s*=/.test(a))?.replace(/^mode\s*=\s*/, '') ?? args[0];
      if (!isWriteModeArg(modeArg)) continue;
      const beforeDot = cleaned.slice(Math.max(0, m.index - 160), m.index - 1).trim();
      const tailMatch = /((?:pathlib\.)?Path\([^)]+\)|[A-Za-z_][A-Za-z0-9_]*)$/.exec(beforeDot);
      const hit = checkTarget(tailMatch ? resolveSimplePathExpr(tailMatch[1], vars) : null);
      if (hit) return hit;
    } else {
      const targetArg = args.find((a) => /^file\s*=/.test(a))?.replace(/^file\s*=\s*/, '') ?? args[0];
      const modeArg = args.find((a) => /^(?:mode|flags)\s*=/.test(a))?.replace(/^(?:mode|flags)\s*=\s*/, '') ?? args[1];
      if (!isWriteModeArg(modeArg)) continue;
      const hit = checkTarget(resolveSimplePathExpr(targetArg ?? '', vars));
      if (hit) return hit;
    }
  }

  // 2-4. Single-target write/delete, dual-target move/rename, and copy destination APIs
  const apiHit =
    checkCallArgIndices(
      /\b(?:fs(?:\.promises)?\.(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|unlink|unlinkSync|rm|rmSync|truncate|truncateSync)|(?:writeFileSync|appendFileSync|createWriteStream|unlinkSync|rmSync|truncateSync)|os\.(?:remove|unlink|truncate)|shutil\.rmtree)\s*\(/g,
      [0]
    ) ??
    checkCallArgIndices(
      /\b(?:fs(?:\.promises)?\.(?:rename|renameSync)|renameSync|os\.(?:rename|replace)|shutil\.move)\s*\(/g,
      [0, 1]
    ) ??
    checkCallArgIndices(
      /\b(?:fs(?:\.promises)?\.(?:copyFile|copyFileSync|cp|cpSync)|copyFileSync|cpSync|shutil\.(?:copy|copy2|copyfile|copytree))\s*\(/g,
      [1]
    );
  if (apiHit) return apiHit;

  // 5. Python pathlib receiver mutations: Path("...").write_bytes(...) / write_text / unlink / rename / replace
  const pathlibMutRe = /\.(write_bytes|write_text|unlink|rename|replace)\s*\(/g;
  while ((m = pathlibMutRe.exec(cleaned)) !== null) {
    const beforeDot = cleaned.slice(Math.max(0, m.index - 200), m.index).trim();
    const tailMatch = /((?:pathlib\.)?Path\([^)]+\)(?:\s*\/\s*(?:['"][^'"]+['"]|[A-Za-z_][A-Za-z0-9_]*))*|[A-Za-z_][A-Za-z0-9_]*)$/.exec(
      beforeDot
    );
    const recvHit = checkTarget(tailMatch ? resolveSimplePathExpr(tailMatch[1], vars) : null);
    if (recvHit) return recvHit;

    if (m[1] === 'rename' || m[1] === 'replace') {
      const argStr = extractCallArguments(cleaned, m.index + m[0].length - 1);
      if (argStr) {
        const args = splitTopLevelCommaArgs(argStr);
        const dstHit = checkTarget(resolveSimplePathExpr(args[0] ?? '', vars));
        if (dstHit) return dstHit;
      }
    }
  }

  return null;
}

/**
 * Run all pre-execution static security guards against script source and CLI arguments.
 * Returns a human-readable block reason string, or `null` if safe to execute.
 */
export function detectBlockedScriptContent(options: {
  script: string;
  runtime: GuardedScriptRuntime;
  workspace: string;
  args?: readonly string[];
  homeDir?: string | null;
  skillReadRoots?: readonly string[];
  assetPolicy?: ProtectedAssetPolicy;
  beforeSnapshot?: Map<string, ProtectedFileSnapshotEntry>;
}): string | null {
  const realWs = realpathOrResolve(options.workspace);
  const runtime = options.runtime;
  const extHint = runtime === 'node' ? 'script.mjs' : 'script.py';
  const { cleaned, literals } = scanScriptSource(options.script, runtime);
  const args = options.args ? [...options.args] : [];
  const homeDir = options.homeDir ?? null;
  const assetPolicy = options.assetPolicy ?? DEFAULT_PROTECTED_ASSET_POLICY;

  // 1. Validate CLI arguments against secret paths & host Paper Cup repo paths
  for (const arg of args) {
    if (typeof arg !== 'string') continue;
    if (isRestrictedSecretPath(arg, realWs)) {
      return `Security guard: Access to restricted credential path "${arg}" via script args is prohibited.`;
    }
    if (isProtectedHostRepoSourcePath(arg, realWs, { skillReadRoots: options.skillReadRoots })) {
      return `Security guard: Access to host Paper Cup source path "${arg}" via script args is prohibited.`;
    }
  }

  // 2-6. Credential/secret, host mutation, process control, host search, and external write guards
  const staticHit =
    detectBlockedSecretInScriptContent(cleaned, literals, realWs) ??
    detectHostMutationInScriptContent(options.script) ??
    detectProcessControlInScriptContent(options.script, extHint) ??
    detectHostSearchInScriptContent(options.script, realWs, realWs, extHint, {
      skillReadRoots: options.skillReadRoots,
    }) ??
    detectExternalWriteInScriptContent(options.script, realWs, realWs, extHint, args);
  if (staticHit) return `Security guard: ${staticHit}`;

  // 7. Static protected workspace file write guard (archives, .exe/.dll, bundled fonts, results/*.jsonl)
  const beforeSnap =
    options.beforeSnapshot ?? collectProtectedWorkspaceSnapshot(realWs, homeDir, assetPolicy);
  const protectedWriteHit = detectProtectedFileWriteInScriptContent(
    cleaned,
    realWs,
    homeDir,
    assetPolicy,
    beforeSnap
  );
  if (protectedWriteHit) {
    return protectedWriteHit.startsWith('Security guard:')
      ? protectedWriteHit
      : `Security guard: ${protectedWriteHit}`;
  }

  return null;
}

/**
 * Build a sanitized child-process environment for guarded workspace scripts:
 * strips all API keys, tokens, secrets, provider credentials, and any env var whose value
 * matches a known configured secret, then injects safe standard Paper Cup workspace context vars.
 */
export function buildSanitizedScriptEnv(options: {
  workspace: string;
  pythonPath: string;
  baseEnv?: NodeJS.ProcessEnv;
  getKnownSecrets?: () => Iterable<string>;
}): Record<string, string> {
  const realWs = realpathOrResolve(options.workspace);
  const sourceEnv = options.baseEnv ?? process.env;
  const knownSecrets = collectKnownSecretValues(options.getKnownSecrets?.()).filter((s) => s.length >= 6);
  const sanitized: Record<string, string> = {};

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== 'string') continue;
    if (SECRET_ENV_NAME_RE.test(key) || SECRET_PROVIDER_ENV_PREFIX_RE.test(key)) {
      continue;
    }
    if (knownSecrets.length > 0 && knownSecrets.some((secret) => value.includes(secret))) {
      continue;
    }
    sanitized[key] = value;
  }

  sanitized.PAPERCUP_WORKSPACE = realWs;
  sanitized.PAPERCUP_TMP_DIR = path.join(realWs, '.papercup', 'tmp');
  sanitized.PAPERCUP_PYTHON = options.pythonPath;
  sanitized.PYTHONIOENCODING = 'utf-8';
  sanitized.PYTHONUTF8 = '1';
  sanitized.PYTHONUNBUFFERED = '1';

  return sanitized;
}

function createCappedStreamCollector(maxBytes: number) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let capHit = false;
  return {
    push(chunk: Buffer) {
      if (bytes >= maxBytes) {
        capHit = true;
        return;
      }
      const remaining = maxBytes - bytes;
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        bytes += remaining;
        capHit = true;
      } else {
        chunks.push(chunk);
        bytes += chunk.length;
      }
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
    capHit: () => capHit,
  };
}

function ensureSafeRunsDir(realWs: string): string {
  const segs = ['.papercup', 'tmp', 'runs'];
  let cur = realWs;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    if (isSymlinkLeaf(cur)) {
      throw new Error(`Security guard: .papercup/tmp/runs path contains a symlink ("${seg}").`);
    }
    if (!fs.existsSync(cur)) {
      fs.mkdirSync(cur, { recursive: true });
    } else if (!fs.statSync(cur).isDirectory()) {
      throw new Error(`Security guard: expected directory at "${toPosixRel(realWs, cur)}".`);
    }
  }
  return cur;
}

function resolveSafeScriptFilename(
  runtime: GuardedScriptRuntime,
  saveAs?: string
): { filename: string; stem: string } {
  const ext = runtime === 'node' ? '.mjs' : '.py';
  if (!saveAs || !saveAs.trim()) {
    const stem = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    return { filename: `${stem}${ext}`, stem };
  }
  const trimmed = saveAs.trim();
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes(':') ||
    trimmed.includes('\x00') ||
    !SAVE_AS_RE.test(trimmed)
  ) {
    throw new Error(
      `Invalid saveAs "${saveAs}": must be a simple filename (alphanumeric, _, -) with no path separators or "..".`
    );
  }
  if (runtime === 'python' && trimmed.endsWith('.mjs')) {
    throw new Error(`Invalid saveAs "${saveAs}" for python runtime (expected .py or no extension).`);
  }
  if (runtime === 'node' && trimmed.endsWith('.py')) {
    throw new Error(`Invalid saveAs "${saveAs}" for node runtime (expected .mjs or no extension).`);
  }
  const filename = trimmed.endsWith(ext) ? trimmed : `${trimmed}${ext}`;
  const stem = filename.slice(0, -ext.length);
  return { filename, stem };
}

function sliceUtf8Preview(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  // Back off up to 3 bytes if we split a multi-byte UTF-8 sequence
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString('utf8');
}

function formatStreamWithSpill(params: {
  rawText: string;
  captureTruncated: boolean;
  maxInlineBytes: number;
  runsDir: string;
  realWs: string;
  logFilename: string;
  knownSecrets?: Iterable<string>;
}): { text: string; truncated: boolean; logPath?: string } {
  const redacted = redactSecrets(params.rawText, params.knownSecrets);
  const byteLen = Buffer.byteLength(redacted, 'utf8');
  if (byteLen <= params.maxInlineBytes && !params.captureTruncated) {
    return { text: redacted, truncated: false };
  }

  const logAbs = path.join(params.runsDir, params.logFilename);
  let logRel: string | undefined;
  try {
    if (!isSymlinkLeaf(logAbs)) {
      const fullLogContent = params.captureTruncated
        ? `${redacted}\n[... stream exceeded ${MAX_STREAM_CAPTURE_BYTES} byte capture cap ...]\n`
        : redacted;
      fs.writeFileSync(logAbs, fullLogContent, 'utf8');
      logRel = toPosixRel(params.realWs, logAbs);
    }
  } catch {
    // Best-effort spill log write
  }

  const preview = sliceUtf8Preview(redacted, params.maxInlineBytes);
  const suffix = logRel
    ? `\n...[truncated: ${byteLen} bytes total; full log saved to ${logRel}]`
    : `\n...[truncated: ${byteLen} bytes total]`;
  return {
    text: `${preview}${suffix}`,
    truncated: true,
    ...(logRel ? { logPath: logRel } : {}),
  };
}

/**
 * Execute a guarded multi-line Python or Node.js script inside the active workspace.
 */
export async function runGuardedWorkspaceScript(
  options: RunGuardedWorkspaceScriptOptions
): Promise<RunGuardedWorkspaceScriptResult> {
  const startedAt = Date.now();
  const runtime: GuardedScriptRuntime = options.runtime === 'node' ? 'node' : 'python';

  const makeBlocked = (reason: string): RunGuardedWorkspaceScriptResult => ({
    ok: false,
    blocked: true,
    blockReason: reason,
    runtime,
    exitCode: null,
    timedOut: false,
    durationMs: Date.now() - startedAt,
    scriptPath: '',
    stdout: '',
    stderr: reason,
    stdoutTruncated: false,
    stderrTruncated: false,
  });

  if (!options.workspace || typeof options.workspace !== 'string' || !options.workspace.trim()) {
    return makeBlocked('Security guard: workspace path is required.');
  }
  const realWs = realpathOrResolve(options.workspace);
  if (isSymlinkLeaf(realWs) || !fs.existsSync(realWs) || !fs.statSync(realWs).isDirectory()) {
    return makeBlocked(`Security guard: workspace directory does not exist: ${options.workspace}`);
  }

  if (typeof options.script !== 'string' || !options.script.trim()) {
    return makeBlocked('Script content must be a non-empty string.');
  }
  if (options.script.includes('\x00')) {
    return makeBlocked('Security guard: script content must not contain NUL bytes.');
  }
  const scriptBytes = Buffer.byteLength(options.script, 'utf8');
  if (scriptBytes > MAX_SCRIPT_CONTENT_BYTES) {
    return makeBlocked(
      `Script size (${scriptBytes} bytes) exceeds maximum allowed limit (${MAX_SCRIPT_CONTENT_BYTES} bytes).`
    );
  }

  const args = Array.isArray(options.args) ? options.args.map((a) => String(a)) : [];
  if (args.length > MAX_SCRIPT_ARGS) {
    return makeBlocked(`Too many script arguments (${args.length} > ${MAX_SCRIPT_ARGS}).`);
  }
  if (args.some((a) => a.includes('\x00'))) {
    return makeBlocked('Security guard: script arguments must not contain NUL bytes.');
  }

  let filename: string;
  let stem: string;
  try {
    ({ filename, stem } = resolveSafeScriptFilename(runtime, options.saveAs));
  } catch (err: any) {
    return makeBlocked(String(err?.message || err));
  }

  const homeDir = options.homeDir ?? null;
  const assetPolicy = options.assetPolicy ?? DEFAULT_PROTECTED_ASSET_POLICY;
  const beforeSnap = collectProtectedWorkspaceSnapshot(realWs, homeDir, assetPolicy);

  // Pre-execution static security guards (zero bypass vs bash!)
  const staticBlock = detectBlockedScriptContent({
    script: options.script,
    runtime,
    workspace: realWs,
    args,
    homeDir,
    skillReadRoots: options.skillReadRoots,
    assetPolicy,
    beforeSnapshot: beforeSnap,
  });
  if (staticBlock) {
    return makeBlocked(staticBlock);
  }

  let runsDir: string;
  try {
    runsDir = ensureSafeRunsDir(realWs);
  } catch (err: any) {
    return makeBlocked(String(err?.message || err));
  }

  const scriptAbsPath = path.join(runsDir, filename);
  const relCheck = path.relative(runsDir, scriptAbsPath);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck) || isSymlinkLeaf(scriptAbsPath)) {
    return makeBlocked(`Security guard: resolved script path escapes .papercup/tmp/runs/.`);
  }

  // Capture backups of mutable protected files BEFORE execution for atomic rollback on post-exec mutation
  const backups = captureProtectedRunBackups(realWs, beforeSnap);

  fs.writeFileSync(scriptAbsPath, options.script, 'utf8');
  const scriptRelPath = toPosixRel(realWs, scriptAbsPath);

  const rawTimeout = typeof options.timeoutSec === 'number' && Number.isFinite(options.timeoutSec)
    ? Math.floor(options.timeoutSec)
    : DEFAULT_SCRIPT_TIMEOUT_SEC;
  const timeoutSec = Math.max(MIN_SCRIPT_TIMEOUT_SEC, Math.min(MAX_SCRIPT_TIMEOUT_SEC, rawTimeout));
  const timeoutMs = timeoutSec * 1000;

  const resolvedPython =
    (options.pythonPath && options.pythonPath.trim()) ||
    (process.env.PAPERCUP_PYTHON && process.env.PAPERCUP_PYTHON.trim()) ||
    (process.platform === 'win32' ? 'python' : 'python3');
  const command = runtime === 'node' ? process.execPath : resolvedPython;
  const spawnArgs = [scriptAbsPath, ...args];
  const childEnv = buildSanitizedScriptEnv({
    workspace: realWs,
    pythonPath: resolvedPython,
    getKnownSecrets: options.getKnownSecrets,
  });

  const maxInlineBytes = Math.max(
    512,
    Math.floor(options.maxInlineBytes ?? DEFAULT_MAX_SCRIPT_INLINE_BYTES)
  );

  const execOutcome = await new Promise<{
    exitCode: number | null;
    timedOut: boolean;
    aborted: boolean;
    stdoutRaw: string;
    stderrRaw: string;
    stdoutCapHit: boolean;
    stderrCapHit: boolean;
  }>((resolve) => {
    const stdoutBuf = createCappedStreamCollector(MAX_STREAM_CAPTURE_BYTES);
    const stderrBuf = createCappedStreamCollector(MAX_STREAM_CAPTURE_BYTES);
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const child = spawn(command, spawnArgs, {
      cwd: realWs,
      env: childEnv,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killChild = () => {
      try {
        if (!child.killed) {
          child.kill();
        }
      } catch {
        // ignore kill error
      }
      const forceTimer = setTimeout(() => {
        try {
          if (child.exitCode === null) {
            child.kill('SIGKILL');
          }
        } catch {
          // ignore
        }
      }, 600);
      forceTimer.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const finish = (exitCode: number | null, extraStderr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      const stdoutRaw = stdoutBuf.text();
      let stderrRaw = stderrBuf.text();
      if (extraStderr) {
        stderrRaw = stderrRaw ? `${stderrRaw}\n${extraStderr}` : extraStderr;
      }
      if (timedOut) {
        const msg = `Script execution timed out after ${timeoutSec}s.`;
        stderrRaw = stderrRaw ? `${stderrRaw}\n${msg}` : msg;
      } else if (aborted) {
        const msg = 'Script execution aborted by signal.';
        stderrRaw = stderrRaw ? `${stderrRaw}\n${msg}` : msg;
      }
      resolve({
        exitCode,
        timedOut,
        aborted,
        stdoutRaw,
        stderrRaw,
        stdoutCapHit: stdoutBuf.capHit(),
        stderrCapHit: stderrBuf.capHit(),
      });
    };

    child.stdout?.on('data', (chunk: Buffer) => stdoutBuf.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrBuf.push(chunk));

    child.on('error', (err) => {
      finish(null, `Failed to spawn ${runtime} runtime (${command}): ${err.message}`);
    });

    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : null);
    });
  });

  // Post-execution protected workspace snapshot diff & atomic rollback
  const afterSnap = collectProtectedWorkspaceSnapshot(realWs, homeDir, assetPolicy);
  const protectedMutations = diffProtectedWorkspaceSnapshots(beforeSnap, afterSnap);
  let protectedMutationWarning: string | undefined;
  if (protectedMutations.length > 0) {
    rollbackMutatedProtectedFiles(realWs, protectedMutations, backups, assetPolicy);
    protectedMutationWarning = formatProtectedMutationWarning(protectedMutations, 'vn_run_script 脚本');
  }

  const knownSecrets = options.getKnownSecrets?.();
  const stdoutFormatted = formatStreamWithSpill({
    rawText: execOutcome.stdoutRaw,
    captureTruncated: execOutcome.stdoutCapHit,
    maxInlineBytes,
    runsDir,
    realWs,
    logFilename: `${stem}.stdout.log`,
    knownSecrets,
  });
  const stderrFormatted = formatStreamWithSpill({
    rawText: execOutcome.stderrRaw,
    captureTruncated: execOutcome.stderrCapHit,
    maxInlineBytes,
    runsDir,
    realWs,
    logFilename: `${stem}.stderr.log`,
    knownSecrets,
  });

  const ok =
    !execOutcome.timedOut &&
    !execOutcome.aborted &&
    execOutcome.exitCode === 0 &&
    protectedMutations.length === 0;

  return {
    ok,
    runtime,
    exitCode: execOutcome.exitCode,
    timedOut: execOutcome.timedOut,
    ...(execOutcome.aborted ? { aborted: true } : {}),
    durationMs: Date.now() - startedAt,
    scriptPath: scriptRelPath,
    stdout: stdoutFormatted.text,
    stderr: stderrFormatted.text,
    stdoutTruncated: stdoutFormatted.truncated,
    stderrTruncated: stderrFormatted.truncated,
    ...(stdoutFormatted.logPath ? { stdoutLogPath: stdoutFormatted.logPath } : {}),
    ...(stderrFormatted.logPath ? { stderrLogPath: stderrFormatted.logPath } : {}),
    ...(protectedMutations.length > 0
      ? { protectedMutations, protectedMutationWarning }
      : {}),
  };
}

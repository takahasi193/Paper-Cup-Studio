/**
 * Shell tokenizer/segmenter, variable & brace expansion, PowerShell decoded command extraction,
 * and static analyzers for host-mutation, external-write, process-control, host-search,
 * heredoc, and secret-command policies.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildHostRepoGuardContext,
  detectProtectedHostRepoSourcePath,
  expandEnvVarForms,
  expandHomeVariables,
  hasValidDriveLetterPath,
  isAllowlistedHostReadPath,
  isAllowlistedToolsPath,
  isInsideAllowlistDirs,
  isLikelyRegexOrEscapeLiteral,
  isPathInsideWorkspace,
  isRestrictedSecretPath,
  looksLikeWindowsUncPath,
  normalizeForCompare,
  normalizeShellPath,
  SAFE_ENV_TEMPLATE_NAMES,
  type HostRepoGuardContext,
  type HostSearchGuardOptions,
} from './path-guard.js';

const MAX_SHELL_RECURSION_DEPTH = 4;

const SEARCH_TOOL_NAMES = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'find', 'ls', 'dir', 'get-childitem', 'gci', 'tree', 'fd', 'ag', 'ack',
]);
const HOST_PACKAGE_DIR_PATTERN =
  /(?:site-packages|dist-packages|AppData[\\/]+Roaming[\\/]+npm[\\/]+node_modules|\/usr\/(?:local\/)?lib\/node_modules)/i;

const SHELL_CONTROL_PREFIXES = new Set([
  'do', 'then', 'else', 'elif', 'if', 'while', 'until', 'time', 'command', 'exec', 'builtin', 'nohup', 'sudo', '!',
]);
const VAR_DECL_CMDS = new Set(['export', 'declare', 'local', 'readonly', 'typeset']);
const SAFE_REDIRECT_TARGETS = new Set(['/dev/null', 'nul', 'null', '&1', '&2', '1', '2', '-']);
const MUTATING_ALL_TARGET_CMDS = new Set([
  'mkdir', 'rm', 'rmdir', 'touch', 'tee', 'chmod', 'chown',
  'new-item', 'remove-item', 'set-content', 'add-content', 'out-file',
]);
const MUTATING_DEST_CMDS = new Set([
  'cp', 'mv', 'ln', 'install', 'xcopy', 'robocopy', 'copy-item', 'move-item', 'copy', 'move',
]);
const PROCESS_KILL_CMDS = new Set(['kill', 'taskkill', 'tskill', 'stop-process', 'pkill', 'killall']);
const PROCESS_LAUNCH_CMDS = new Set(['start', 'start-process', 'invoke-item', 'explorer']);
const SAFE_CLI_BASENAMES = new Set([
  'python.exe', 'python3.exe', 'py.exe', 'git.exe', 'node.exe', 'npm.cmd', 'npx.cmd',
  'rg.exe', 'grep.exe', 'find.exe', 'sort.exe', 'diff.exe', 'objdump.exe', 'strings.exe',
  'file.exe', 'certutil.exe', 'powershell.exe', 'pwsh.exe', 'bash.exe', 'sh.exe',
  'where.exe', 'which.exe', 'tar.exe', 'unzip.exe', '7z.exe', 'sha256sum.exe', 'xxd.exe', 'cmd.exe',
]);

interface ShellSegment {
  text: string;
  pipedFromPrev: boolean;
}

function cmdBasename(raw: string): string {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, '');
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  return (idx >= 0 ? cleaned.slice(idx + 1) : cleaned).toLowerCase();
}

function findMatchingParen(src: string, openIdx: number): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  const n = src.length;
  for (let i = openIdx; i < n; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < n) {
        i++;
      } else if (quote === '"' && ch === '$' && i + 1 < n && src[i + 1] === '(') {
        const innerEnd = findMatchingParen(src, i + 1);
        if (innerEnd > i + 1) {
          i = innerEnd;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < n) {
      i++;
      continue;
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitShellSegments(command: string): ShellSegment[] {
  const out: ShellSegment[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let inBacktick = false;
  let parenDepth = 0;
  let nextPiped = false;
  const n = command.length;

  const flush = (pipedNext: boolean) => {
    if (cur.trim()) {
      out.push({ text: cur.trim(), pipedFromPrev: nextPiped });
    }
    cur = '';
    nextPiped = pipedNext;
  };

  for (let i = 0; i < n; i++) {
    const ch = command[i];
    if (quote) {
      cur += ch;
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < n) {
        cur += command[++i];
      } else if (quote === '"' && ch === '$' && i + 1 < n && command[i + 1] === '(') {
        const end = findMatchingParen(command, i + 1);
        if (end > i + 1) {
          cur += command.slice(i + 1, end + 1);
          i = end;
        }
      }
      continue;
    }
    if (inBacktick) {
      cur += ch;
      if (ch === '\\' && i + 1 < n) {
        cur += command[++i];
      } else if (ch === '`') {
        inBacktick = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      cur += ch;
      continue;
    }
    if (ch === '\r') continue;

    if (parenDepth === 0) {
      if (ch === '\n' || ch === ';') {
        flush(false);
        continue;
      }
      if (ch === '|') {
        if (i + 1 < n && command[i + 1] === '|') {
          i++;
          flush(false);
        } else if (i + 1 < n && command[i + 1] === '&') {
          i++;
          flush(true);
        } else {
          flush(true);
        }
        continue;
      }
      if (ch === '&') {
        if (i + 1 < n && command[i + 1] === '&') {
          i++;
          flush(false);
          continue;
        }
        const prev = i > 0 ? command[i - 1] : '';
        const next = i + 1 < n ? command[i + 1] : '';
        if (next === '>' || prev === '>' || prev === '<') {
          cur += ch;
          continue;
        }
        flush(false);
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) {
    out.push({ text: cur.trim(), pipedFromPrev: nextPiped });
  }
  return out;
}

/**
 * Extract commands embedded inside subshells `(...)`, command substitutions `$(...)` / `` `...` ``,
 * and process substitutions `<(...)` / `>(...)` (respecting single-quote literal boundaries).
 */
function extractEmbeddedShellCommands(src: string): string[] {
  const embedded: string[] = [];
  let quote: '"' | "'" | null = null;
  const n = src.length;

  const consumeDollarParen = (i: number): number => {
    const end = findMatchingParen(src, i + 1);
    if (end <= i + 1) return i;
    if (!(i + 2 < n && src[i + 2] === '(')) {
      const inner = src.slice(i + 2, end).trim();
      if (inner) embedded.push(inner);
    }
    return end;
  };

  const consumeBacktick = (i: number): number => {
    let j = i + 1;
    let inner = '';
    while (j < n && src[j] !== '`') {
      if (src[j] === '\\' && j + 1 < n && (src[j + 1] === '`' || src[j + 1] === '$' || src[j + 1] === '\\')) {
        inner += src[++j];
      } else {
        inner += src[j];
      }
      j++;
    }
    if (j < n && src[j] === '`') {
      if (inner.trim()) embedded.push(inner.trim());
      return j;
    }
    return i;
  };

  for (let i = 0; i < n; i++) {
    const ch = src[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < n) {
        i++;
      } else if (ch === '"') {
        quote = null;
      } else if (ch === '$' && i + 1 < n && src[i + 1] === '(') {
        i = consumeDollarParen(i);
      } else if (ch === '`') {
        i = consumeBacktick(i);
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '\\' && i + 1 < n) {
      i++;
    } else if (ch === '$' && i + 1 < n && src[i + 1] === '(') {
      i = consumeDollarParen(i);
    } else if (ch === '`') {
      i = consumeBacktick(i);
    } else if ((ch === '<' || ch === '>') && i + 1 < n && src[i + 1] === '(') {
      const end = findMatchingParen(src, i + 1);
      if (end > i + 1) {
        const inner = src.slice(i + 2, end).trim();
        if (inner) embedded.push(inner);
        i = end;
      }
    } else if (ch === '(') {
      if (i + 1 < n && src[i + 1] === '(') {
        const end = findMatchingParen(src, i);
        if (end > i) i = end;
        continue;
      }
      const prev = i > 0 ? src[i - 1] : '';
      const next = i + 1 < n ? src[i + 1] : '';
      if (next === ')' || prev === '=' || /[@!?*+]/.test(prev)) {
        continue;
      }
      const end = findMatchingParen(src, i);
      if (end > i) {
        const inner = src.slice(i + 1, end).trim();
        if (inner) embedded.push(inner);
        i = end;
      }
    }
  }

  return embedded;
}

function tokenizeShellSegment(seg: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < seg.length && (seg[i + 1] === '"' || seg[i + 1] === '\\')) {
        cur += seg[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/[ \t\r\n]/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function expandTrackedShellVars(raw: string, vars: Map<string, string>): string {
  if (!vars.size || !raw.includes('$')) return raw;
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, br, bare) => {
    const key = br || bare;
    return vars.has(key) ? vars.get(key)! : full;
  });
}

function expandTrackedShellVarsMulti(
  raw: string,
  vars: Map<string, string>,
  loopVars: Map<string, string[]>,
  maxExpansions = 64
): string[] {
  let results = [expandTrackedShellVars(raw, vars)];
  if (!loopVars.size || !results.some((r) => r.includes('$'))) {
    return results;
  }
  for (const [key, vals] of loopVars.entries()) {
    if (!vals.length) continue;
    const re = new RegExp(`\\$\\{${key}\\}|\\$${key}\\b`, 'g');
    const next: string[] = [];
    for (const item of results) {
      if (!re.test(item)) {
        next.push(item);
        continue;
      }
      re.lastIndex = 0;
      for (const v of vals) {
        next.push(item.replace(re, v));
        if (next.length >= maxExpansions) break;
      }
      if (next.length >= maxExpansions) break;
    }
    results = next;
  }
  return results;
}

/**
 * Expand POSIX brace expressions like `results/scenario.{jsonl,bak}` or `{a,b}/file`
 * while skipping shell parameter expansions (`${VAR}`).
 */
function expandBraceTargets(raw: string, maxExpansions = 32): string[] {
  if (!raw.includes('{') || !raw.includes('}')) return [raw];
  let results = [raw];

  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    const next: string[] = [];
    for (const item of results) {
      let openIdx = -1;
      let closeIdx = -1;
      for (let i = 0; i < item.length; i++) {
        if (item[i] === '{' && (i === 0 || item[i - 1] !== '$')) {
          openIdx = i;
        } else if (item[i] === '}' && openIdx >= 0) {
          const inner = item.slice(openIdx + 1, i);
          if (inner.includes(',') || /^(?:[0-9]+\.\.[0-9]+|[A-Za-z]\.\.[A-Za-z])$/.test(inner)) {
            closeIdx = i;
            break;
          }
          openIdx = -1;
        }
      }
      if (openIdx < 0 || closeIdx < 0) {
        next.push(item);
        continue;
      }
      changed = true;
      const prefix = item.slice(0, openIdx);
      const inner = item.slice(openIdx + 1, closeIdx);
      const suffix = item.slice(closeIdx + 1);
      let alts: string[];
      if (inner.includes(',')) {
        alts = inner.split(',');
      } else {
        const range = inner.match(/^([0-9]+)\.\.([0-9]+)$/) || inner.match(/^([A-Za-z])\.\.([A-Za-z])$/);
        if (range) {
          const isNumeric = /^[0-9]+$/.test(range[1]);
          const start = isNumeric ? Number(range[1]) : range[1].charCodeAt(0);
          const end = isNumeric ? Number(range[2]) : range[2].charCodeAt(0);
          const step = start <= end ? 1 : -1;
          if (Math.abs(end - start) <= maxExpansions) {
            alts = [];
            for (let k = start; step > 0 ? k <= end : k >= end; k += step) {
              alts.push(isNumeric ? String(k) : String.fromCharCode(k));
            }
          } else {
            alts = ['*'];
          }
        } else {
          alts = [inner];
        }
      }
      for (const alt of alts) {
        next.push(`${prefix}${alt}${suffix}`);
        if (next.length >= maxExpansions) break;
      }
      if (next.length >= maxExpansions) break;
    }
    results = next;
    if (!changed || results.length >= maxExpansions) break;
  }
  return results;
}

function expandShellToken(
  raw: string,
  vars: Map<string, string>,
  loopVars: Map<string, string[]>
): string[] {
  return expandTrackedShellVarsMulti(raw, vars, loopVars).flatMap((v) => expandBraceTargets(v));
}

function applyShellVarAndLoopCommand(
  cmdName: string,
  args: string[],
  vars: Map<string, string>,
  loopVars: Map<string, string[]>
): boolean {
  if (VAR_DECL_CMDS.has(cmdName)) {
    for (const a of args) {
      const assign = a.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (assign) {
        vars.set(assign[1], expandTrackedShellVars(assign[2], vars));
      }
    }
    return true;
  }
  if (cmdName === 'for' && args.length >= 3 && args[1].toLowerCase() === 'in') {
    const vals = args.slice(2).flatMap((v) => expandShellToken(v, vars, loopVars));
    if (vals.length) loopVars.set(args[0], vals);
    return true;
  }
  if (cmdName === 'done') {
    loopVars.clear();
    return true;
  }
  return false;
}

function resolveCdCommandTarget(
  cmdName: string,
  args: string[],
  vars: Map<string, string>,
  effectiveCwd: string
): { expanded: string; resolved: string } | null {
  if (cmdName !== 'cd' && cmdName !== 'pushd' && cmdName !== 'set-location') return null;
  const targetArg = args.find((a) => !isShellFlag(a));
  if (!targetArg) return { expanded: '', resolved: effectiveCwd };
  const expanded = expandTrackedShellVars(targetArg, vars);
  return { expanded, resolved: normalizeShellPath(expanded, effectiveCwd) };
}

function scanTokenPathCandidates(tok: string, check: (candidate: string) => string | null): string | null {
  const stripped = tok.trim().replace(/^['"]|['"]$/g, '');
  if (!stripped) return null;
  if (stripped.startsWith('-')) {
    const eq = stripped.indexOf('=');
    return eq > 0 ? check(stripped.slice(eq + 1)) : null;
  }
  const eq = stripped.indexOf('=');
  if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(stripped)) {
    const valHit = check(stripped.slice(eq + 1));
    if (valHit) return valHit;
  }
  const ltIdx = stripped.indexOf('<');
  if (ltIdx >= 0 && ltIdx + 1 < stripped.length) {
    const redirHit = check(stripped.slice(ltIdx + 1));
    if (redirHit) return redirHit;
  }
  return check(stripped);
}

const ENV_VALUE_FLAGS = new Set([
  '-u', '--unset', '-C', '--chdir', '-S', '--split-string',
  '--block-signal', '--default-signal', '--ignore-signal',
]);

interface ParsedEnvCommand {
  assigns: Array<[string, string]>;
  subTokens: string[];
  splitStrings: string[];
}

function parseEnvInvocation(args: string[]): ParsedEnvCommand {
  const assigns: Array<[string, string]> = [];
  const splitStrings: string[] = [];
  let i = 0;
  let endFlags = false;
  while (i < args.length) {
    const a = args[i];
    if (!endFlags) {
      if (a === '--') {
        endFlags = true;
        i++;
        continue;
      }
      if (a === '-S' || a === '--split-string') {
        if (i + 1 < args.length) splitStrings.push(args[++i]);
        i++;
        continue;
      }
      if (a.startsWith('--split-string=')) {
        splitStrings.push(a.slice('--split-string='.length));
        i++;
        continue;
      }
      if (ENV_VALUE_FLAGS.has(a)) {
        i += 2;
        continue;
      }
      if (a.startsWith('-')) {
        i++;
        continue;
      }
    }
    const assign = a.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (assign) {
      assigns.push([assign[1], assign[2]]);
      i++;
      continue;
    }
    break;
  }
  return { assigns, subTokens: args.slice(i), splitStrings };
}

interface UnwrappedSegmentCommand {
  cmdTok: string;
  base: string;
  cmdName: string;
  args: string[];
  isEnvDump: boolean;
  extraNestedCommands: string[];
}

function unwrapSegmentTokens(
  rawTokens: string[],
  vars?: Map<string, string>
): UnwrappedSegmentCommand | null {
  const tokens = rawTokens.slice();
  while (tokens.length > 0 && tokens[tokens.length - 1] === '}') {
    tokens.pop();
  }
  const extraNestedCommands: string[] = [];
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    const low = tok.toLowerCase();
    if (SHELL_CONTROL_PREFIXES.has(low) || tok === '{' || tok === '}' || tok === '(' || tok === ')') {
      idx++;
      if ((low === 'command' || low === 'time' || low === 'builtin') && idx < tokens.length && tokens[idx].startsWith('-')) {
        idx++;
      } else if (low === 'exec' && idx < tokens.length && tokens[idx] === '-a') {
        idx += 2;
      }
      continue;
    }
    const assign = tok.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (assign) {
      if (vars) {
        vars.set(assign[1], expandTrackedShellVars(assign[2], vars));
      }
      idx++;
      continue;
    }
    const base = cmdBasename(tok);
    const nameNoExe = base.replace(/\.exe$/, '');
    if (nameNoExe === 'env') {
      const parsedEnv = parseEnvInvocation(tokens.slice(idx + 1));
      for (const [k, v] of parsedEnv.assigns) {
        if (vars) vars.set(k, expandTrackedShellVars(v, vars));
      }
      extraNestedCommands.push(...parsedEnv.splitStrings);
      if (parsedEnv.subTokens.length === 0) {
        return {
          cmdTok: tok,
          base,
          cmdName: 'env',
          args: tokens.slice(idx + 1),
          isEnvDump: parsedEnv.splitStrings.length === 0,
          extraNestedCommands,
        };
      }
      tokens.splice(0, tokens.length, ...parsedEnv.subTokens);
      idx = 0;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) {
    if (extraNestedCommands.length > 0) {
      return {
        cmdTok: '',
        base: '',
        cmdName: '',
        args: [],
        isEnvDump: false,
        extraNestedCommands,
      };
    }
    return null;
  }

  const cmdTok = tokens[idx];
  const base = cmdBasename(cmdTok);
  const cmdName = base.replace(/\.exe$/, '');
  return {
    cmdTok,
    base,
    cmdName,
    args: tokens.slice(idx + 1),
    isEnvDump: false,
    extraNestedCommands,
  };
}

function decodePowerShellEncodedCommand(encoded: string): string | null {
  const cleaned = encoded.trim();
  if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
  try {
    const decoded = Buffer.from(cleaned, 'base64').toString('utf16le').replace(/\0/g, '').trim();
    return decoded || null;
  } catch {
    return null;
  }
}

function extractNestedShellWrapperCommand(cmdName: string, args: string[]): string | null {
  if (cmdName === 'bash' || cmdName === 'sh' || cmdName === 'zsh' || cmdName === 'dash' || cmdName === 'ash' || cmdName === 'ksh') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') break;
      if (/^-[A-Za-z]*c$/.test(a) && i + 1 < args.length) {
        return args[i + 1];
      }
    }
    return null;
  }
  if (cmdName === 'powershell' || cmdName === 'pwsh') {
    for (let i = 0; i < args.length; i++) {
      const low = args[i].toLowerCase();
      if ((low === '-command' || low === '-c' || low === '--command') && i + 1 < args.length) {
        return args.slice(i + 1).join(' ');
      }
      if ((low === '-encodedcommand' || low === '-enc' || low === '-ec' || low === '-e') && i + 1 < args.length) {
        return decodePowerShellEncodedCommand(args[i + 1]);
      }
    }
    return null;
  }
  if (cmdName === 'cmd') {
    for (let i = 0; i < args.length; i++) {
      const low = args[i].toLowerCase();
      if ((low === '/c' || low === '//c' || low === '/k' || low === '//k') && i + 1 < args.length) {
        if (args.length === i + 2) {
          return args[i + 1];
        }
        return args
          .slice(i + 1)
          .map((t) => (/\s/.test(t) ? `"${t}"` : t))
          .join(' ');
      }
    }
    return null;
  }
  return null;
}

const PIP_VALUE_FLAGS = new Set([
  '-c', '--constraint', '--proxy', '--retries', '--timeout', '--default-timeout',
  '--exists-action', '--trusted-host', '--cert', '--client-cert', '--cache-dir',
  '--log', '--python', '--root-user-action', '--keyring-provider',
]);

function detectPipMutationSubcommand(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const low = a.toLowerCase();
    if (a === '--') break;
    if (PIP_VALUE_FLAGS.has(low)) { i++; continue; }
    if (a.startsWith('-')) continue;
    return low === 'install' || low === 'uninstall' || low === 'download' ? low : null;
  }
  return null;
}

const NPM_VALUE_FLAGS = new Set(['--prefix', '-C', '--cwd', '--registry', '--userconfig', '--cache', '--loglevel']);
const PKG_MGR_MUTATION_CMDS = new Set([
  'winget', 'choco', 'scoop', 'apt', 'apt-get', 'brew', 'pacman', 'yum', 'dnf',
]);
const REG_MUTATING_SUBCOMMANDS = new Set([
  'add', 'delete', 'import', 'restore', 'copy', 'load', 'unload', 'flags',
]);
const PS_REGISTRY_WRITE_CMDS = new Set([
  'set-itemproperty', 'new-itemproperty', 'remove-itemproperty', 'rename-itemproperty',
  'new-item', 'remove-item', 'clear-itemproperty', 'set-item',
]);
const REGISTRY_PATH_TARGET_RE =
  /(?:^|[\s"'=(,;\\])(?:hkcu|hklm|hkcr|hku|hkcc):|(?:^|[\s"'=(,;])registry::|\b(?:hkey_local_machine|hkey_current_user|hkey_classes_root|hkey_users|hkey_current_config)\b/i;

const MAX_WORKSPACE_SCRIPT_SCAN_BYTES = 256 * 1024;
const PYTHON_VALUE_FLAGS = new Set(['-W', '-X', '-Q', '--check-hash-based-pycs']);
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file',
  '-e', '--eval', '-p', '--print', '--max-old-space-size', '-C', '--conditions',
]);
const PS_VALUE_FLAGS = new Set([
  '-executionpolicy', '-ep', '-outputformat', '-of', '-inputformat', '-if',
  '-windowstyle', '-w', '-version', '-v', '-workingdirectory', '-wd',
  '-configurationname', '-settingsfile',
]);
const DIRECT_SCRIPT_EXT_RE = /\.(?:py|ps1|js|mjs|cjs|vbs|bat|cmd)$/i;

function isPythonCmdName(cmdName: string): boolean {
  return cmdName === 'python' || cmdName === 'python3' || cmdName === 'py' || /^python3\.\d+$/.test(cmdName);
}

export interface ShellCommandInspection {
  cmdTok: string;
  cmdName: string;
  args: string[];
  expandedArgs: string[];
  effectiveCwd: string;
  rawEffectiveCwd: string;
  inlineCode?: string;
  scriptPath?: string;
  scriptContent?: string;
}

function stripScriptLineComments(content: string, scriptPathOrLang?: string): string {
  const isVbs = Boolean(scriptPathOrLang && /\.(?:vbs)$/i.test(scriptPathOrLang));
  return content
    .split(/\r?\n/)
    .filter((line) => {
      if (/^\s*(?:#|\/\/|::|REM(?:\s|$))/i.test(line)) return false;
      if (isVbs && /^\s*'/.test(line)) return false;
      return true;
    })
    .join('\n');
}

function hasPowerShellRegistryWriteInScript(cleanedContent: string): boolean {
  const cmdletRe =
    /\b(?:Set-ItemProperty|New-ItemProperty|Remove-ItemProperty|Rename-ItemProperty|New-Item|Remove-Item|Clear-ItemProperty|Set-Item)\b/i;
  if (!cmdletRe.test(cleanedContent) || !REGISTRY_PATH_TARGET_RE.test(cleanedContent)) {
    return false;
  }

  // Track simple `$var = 'HKCU:\...'` assignments across PowerShell statements, joining backtick continuations.
  const joined = cleanedContent.replace(/`\r?\n/g, ' ');
  const statements = joined.split(/[;\r\n]+/);
  const regVars = new Set<string>();

  for (const rawStmt of statements) {
    const stmt = rawStmt.trim();
    if (!stmt) continue;

    const assign = stmt.match(/^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
    if (assign && REGISTRY_PATH_TARGET_RE.test(assign[2])) {
      regVars.add(assign[1].toLowerCase());
    }

    if (cmdletRe.test(stmt)) {
      if (REGISTRY_PATH_TARGET_RE.test(stmt)) {
        return true;
      }
      for (const varName of regVars) {
        const varRe = new RegExp(`\\$${varName}\\b`, 'i');
        if (varRe.test(stmt)) {
          return true;
        }
      }
    }
  }

  return false;
}

const HOST_MUTATION_SCRIPT_RULES: ReadonlyArray<[(c: string) => boolean, string]> = [
  [
    (c) =>
      /\b_?winreg\b/.test(c) &&
      /\b(?:SetValue|SetValueEx|CreateKey|CreateKeyEx|DeleteKey|DeleteKeyEx|DeleteValue|SaveKey|LoadKey|ReplaceKey|RestoreKey)\b/.test(c),
    'Mutating the Windows registry via Python winreg/_winreg is prohibited.',
  ],
  [
    (c) =>
      (/\b_?winreg\b/.test(c) ||
        /\b(?:OpenKey(?:Ex)?|ConnectRegistry|RegOpenKey(?:Ex)?(?:A|W)?|HKEY_(?:LOCAL_MACHINE|CURRENT_USER|CLASSES_ROOT|USERS|CURRENT_CONFIG))\b/i.test(c)) &&
      /\b(?:KEY_WRITE|KEY_SET_VALUE|KEY_ALL_ACCESS|KEY_CREATE_SUB_KEY)\b/.test(c),
    'Opening a Windows registry key with write permissions (KEY_WRITE/KEY_SET_VALUE/KEY_ALL_ACCESS) is prohibited.',
  ],
  [
    (c) =>
      /\bReg(?:SetValue|SetValueEx|CreateKey|CreateKeyEx|DeleteKey|DeleteKeyEx|DeleteValue|DeleteTree|SaveKey|LoadKey|ReplaceKey|RestoreKey)(?:A|W|ExA|ExW)?\b/.test(c),
    'Mutating the Windows registry via Win32 Reg* APIs is prohibited.',
  ],
  [
    (c) =>
      /\b(?:AddFontResource(?:Ex)?|RemoveFontResource(?:Ex)?|WriteProfileString)(?:A|W)?\b/.test(c) ||
      /\bWM_FONTCHANGE\b/.test(c),
    'Mutating host system fonts or Win32 profile settings (AddFontResource/RemoveFontResource/WriteProfileString/WM_FONTCHANGE) is prohibited.',
  ],
  [
    (c) =>
      (/\bMicrosoft\.Win32\.Registry\b/i.test(c) ||
        /\bRegistry\.(?:CurrentUser|LocalMachine|ClassesRoot|Users|CurrentConfig)\b/i.test(c)) &&
      (/(?:::|\.)\s*(?:SetValue|CreateSubKey|DeleteSubKey|DeleteSubKeyTree|DeleteValue)\b/i.test(c) ||
        /\bOpenSubKey\s*\([^)]*,\s*(?:\$true|true)\s*\)/i.test(c)),
    'Mutating the Windows registry via Microsoft.Win32.Registry is prohibited.',
  ],
  [
    (c) => hasPowerShellRegistryWriteInScript(c),
    'Mutating the Windows registry via PowerShell registry cmdlets is prohibited.',
  ],
  [
    (c) =>
      /\b(?:RegWrite|RegDelete)\b/i.test(c) &&
      /\b(?:WScript|WshShell|HKCU|HKLM|HKCR|HKU|HKCC|HKEY_)\b/i.test(c),
    'Mutating the Windows registry via WScript.Shell RegWrite/RegDelete is prohibited.',
  ],
  [
    (c) =>
      /\breg(?:\.exe)?\s+(?:add|delete|import|restore|copy|load|unload|flags)\b/i.test(c) ||
      /['"]reg(?:\.exe)?['"]\s*,\s*['"](?:add|delete|import|restore|copy|load|unload|flags)['"]/i.test(c) ||
      /\b(?:regedit|regini)(?:\.exe)?\b/i.test(c),
    'Mutating the Windows registry via reg/regedit/regini inside a script is prohibited.',
  ],
];

/**
 * Scan inline script text or script file content for host Windows registry or system-font
 * mutation APIs (Python winreg/_winreg writes, Win32/ctypes Reg* / AddFontResource* /
 * WriteProfileString / WM_FONTCHANGE, .NET Microsoft.Win32.Registry writes, PowerShell
 * registry cmdlets, WSH RegWrite/RegDelete, or reg.exe mutating invocations).
 */
export function detectHostMutationInScriptContent(content: string): string | null {
  if (!content || typeof content !== 'string') return null;
  const cleaned = stripScriptLineComments(content);
  if (!cleaned.trim()) return null;
  for (const [match, msg] of HOST_MUTATION_SCRIPT_RULES) {
    if (match(cleaned)) return msg;
  }
  return null;
}

function readSafeWorkspaceScriptFile(
  rawCandidate: string,
  effectiveCwd: string,
  baseCwd: string,
  seenResolved: Set<string>
): { scriptPath: string; scriptContent: string } | null {
  const resolved = normalizeShellPath(rawCandidate, effectiveCwd);
  const key = normalizeForCompare(resolved);
  if (seenResolved.has(key)) return null;
  if (!isPathInsideWorkspace(resolved, baseCwd)) return null;
  if (isRestrictedSecretPath(resolved, baseCwd)) return null;

  // Reject symlink leaf or any symlink directory component inside the workspace.
  const normBase = normalizeForCompare(path.resolve(baseCwd));
  let cur = path.resolve(resolved);
  let isLeaf = true;
  for (let steps = 0; steps < 64; steps++) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
    if (isLeaf) {
      if (!st.isFile() || st.size > MAX_WORKSPACE_SCRIPT_SCAN_BYTES) return null;
      isLeaf = false;
    }
    if (normalizeForCompare(cur) === normBase) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  seenResolved.add(key);
  try {
    return { scriptPath: resolved, scriptContent: fs.readFileSync(resolved, 'utf8') };
  } catch {
    return null;
  }
}

function parsePythonOrNodeArgs(
  cmdName: string,
  args: string[]
): { inlineCode?: string; scriptFile?: string } | null {
  if (isPythonCmdName(cmdName)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') return i + 1 < args.length ? { scriptFile: args[i + 1] } : {};
      if (a === '-c') return i + 1 < args.length ? { inlineCode: args[i + 1] } : {};
      if (a.startsWith('-c')) return a.length > 2 ? { inlineCode: a.slice(2) } : {};
      if (a === '-m' || a.startsWith('-m') || a === '-') return {};
      if (PYTHON_VALUE_FLAGS.has(a)) {
        i++;
        continue;
      }
      if (!a.startsWith('-')) return { scriptFile: a };
    }
    return {};
  }

  if (cmdName === 'node') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') return i + 1 < args.length ? { scriptFile: args[i + 1] } : {};
      if (a === '-e' || a === '--eval' || a === '-p' || a === '--print') {
        return i + 1 < args.length ? { inlineCode: args[i + 1] } : {};
      }
      if (a.startsWith('--eval=')) return { inlineCode: a.slice('--eval='.length) };
      if (a.startsWith('--print=')) return { inlineCode: a.slice('--print='.length) };
      if (NODE_VALUE_FLAGS.has(a)) {
        i++;
        continue;
      }
      if (!a.startsWith('-')) return { scriptFile: a };
    }
    return {};
  }

  return null;
}

function extractScriptFileCandidate(cmdTok: string, cmdName: string, args: string[]): string | null {
  const pyOrNode = parsePythonOrNodeArgs(cmdName, args);
  if (pyOrNode !== null) return pyOrNode.scriptFile ?? null;

  if (cmdName === 'powershell' || cmdName === 'pwsh') {
    for (let i = 0; i < args.length; i++) {
      const low = args[i].toLowerCase();
      if (
        low === '-command' ||
        low === '-c' ||
        low === '--command' ||
        low === '-encodedcommand' ||
        low === '-enc' ||
        low === '-ec' ||
        low === '-e'
      ) {
        return null;
      }
      if ((low === '-file' || low === '-f') && i + 1 < args.length) return args[i + 1];
      if (PS_VALUE_FLAGS.has(low)) {
        i++;
        continue;
      }
      if (!args[i].startsWith('-') && /\.ps1$/i.test(args[i])) return args[i];
    }
    return null;
  }

  if (cmdName === 'cscript' || cmdName === 'wscript') {
    return args.find((a) => !a.startsWith('/') && !a.startsWith('-')) ?? null;
  }

  if ((cmdName === '.' || cmdName === 'source') && args.length > 0 && DIRECT_SCRIPT_EXT_RE.test(args[0])) {
    return args[0];
  }

  return DIRECT_SCRIPT_EXT_RE.test(cmdName) ? cmdTok : null;
}

interface WalkedShellSegment {
  pipedFromPrev: boolean;
  segTokens: string[];
  parsed: UnwrappedSegmentCommand;
  vars: Map<string, string>;
  loopVars: Map<string, string[]>;
  effectiveCwd: string;
  rawEffectiveCwd: string;
  setEffectiveCwd: (resolved: string, raw?: string) => void;
  recurse: (subCmd: string) => string | null;
}

function walkShellSegmentsRecursive<S = undefined>(
  command: string,
  currentCwd: string,
  currentRawCwd: string,
  parentVars: Map<string, string>,
  parentLoopVars: Map<string, string[]>,
  depth: number,
  hooks: {
    createState?: () => S;
    onCommand?: (cmd: string, effectiveCwd: string) => string | null;
    onEmptySegment?: (state: S) => void;
    onRedirTargets?: (
      targets: string[],
      effectiveCwd: string,
      vars: Map<string, string>,
      loopVars: Map<string, string[]>
    ) => string | null;
    onSegment: (seg: WalkedShellSegment, state: S) => string | null;
  }
): string | null {
  if (depth > MAX_SHELL_RECURSION_DEPTH) return null;
  const entryHit = hooks.onCommand?.(command, currentCwd);
  if (entryHit) return entryHit;

  const vars = new Map(parentVars);
  const loopVars = new Map(parentLoopVars);
  const state = (hooks.createState ? hooks.createState() : undefined) as S;
  let effectiveCwd = currentCwd;
  let rawEffectiveCwd = currentRawCwd;

  const recurse = (subCmd: string): string | null =>
    walkShellSegmentsRecursive(subCmd, effectiveCwd, rawEffectiveCwd, vars, loopVars, depth + 1, hooks);

  for (const { text: rawSeg, pipedFromPrev } of splitShellSegments(command)) {
    const seg = rawSeg.trim();
    if (!seg || seg.startsWith('#')) {
      hooks.onEmptySegment?.(state);
      continue;
    }

    for (const inner of extractEmbeddedShellCommands(seg)) {
      const hit = recurse(inner);
      if (hit) return hit;
    }

    const { targets: redirTargets, stripped } = extractShellRedirectionTargets(seg);
    if (redirTargets.length > 0 && hooks.onRedirTargets) {
      const hit = hooks.onRedirTargets(redirTargets, effectiveCwd, vars, loopVars);
      if (hit) return hit;
    }

    const segTokens = tokenizeShellSegment(stripped);
    const parsed = unwrapSegmentTokens(segTokens, vars);
    if (!parsed) {
      hooks.onEmptySegment?.(state);
      continue;
    }

    for (const extra of parsed.extraNestedCommands) {
      const hit = recurse(extra);
      if (hit) return hit;
    }

    const hit = hooks.onSegment(
      {
        pipedFromPrev,
        segTokens,
        parsed,
        vars,
        loopVars,
        effectiveCwd,
        rawEffectiveCwd,
        setEffectiveCwd: (resolved, raw) => {
          effectiveCwd = resolved;
          if (raw !== undefined) rawEffectiveCwd = raw;
        },
        recurse,
      },
      state
    );
    if (hit) return hit;
  }

  return null;
}

/**
 * Walk parsed shell command segments (including nested wrappers, subshells, inline scripts,
 * and safe non-symlink <=256 KB workspace script files) while tracking `cd`/`pushd`/`Set-Location`.
 */
export function visitShellCommandSegments(
  command: string,
  cwd: string | undefined,
  visitor: (info: ShellCommandInspection) => string | null
): string | null {
  if (!command || typeof command !== 'string') return null;
  const baseCwd = cwd ? path.resolve(cwd) : process.cwd();
  const seenScripts = new Set<string>();
  return walkShellSegmentsRecursive(command, baseCwd, baseCwd, new Map(), new Map(), 0, {
    onSegment: ({ parsed, vars, loopVars, effectiveCwd, rawEffectiveCwd, setEffectiveCwd, recurse }) => {
      const { cmdTok, cmdName, args } = parsed;
      if (applyShellVarAndLoopCommand(cmdName, args, vars, loopVars)) return null;

      const expandedArgs = args.flatMap((a) => expandShellToken(a, vars, loopVars));
      const nested = extractNestedShellWrapperCommand(cmdName, args);
      if (nested) {
        if (cmdName === 'powershell' || cmdName === 'pwsh') {
          const inlinePsHit = visitor({
            cmdTok,
            cmdName,
            args,
            expandedArgs,
            effectiveCwd,
            rawEffectiveCwd,
            inlineCode: nested,
          });
          if (inlinePsHit) return inlinePsHit;
        }
        const hit = recurse(nested);
        if (hit) return hit;
      }

      const cdTarget = resolveCdCommandTarget(cmdName, args, vars, effectiveCwd);
      if (cdTarget) {
        const nextCwd = cdTarget.expanded ? cdTarget.resolved : effectiveCwd;
        const nextRawCwd = cdTarget.expanded ?? rawEffectiveCwd;
        if (cdTarget.expanded) setEffectiveCwd(nextCwd, nextRawCwd);
        return visitor({
          cmdTok,
          cmdName,
          args,
          expandedArgs,
          effectiveCwd: nextCwd,
          rawEffectiveCwd: nextRawCwd,
        });
      }

      const inlineCode = extractInlineInterpreterCode(cmdName, args) ?? undefined;
      let scriptPath: string | undefined;
      let scriptContent: string | undefined;

      if (!inlineCode) {
        const scriptCandidate = extractScriptFileCandidate(cmdTok, cmdName, args);
        if (scriptCandidate) {
          for (const cand of expandShellToken(scriptCandidate, vars, loopVars)) {
            const loaded = readSafeWorkspaceScriptFile(cand, effectiveCwd, baseCwd, seenScripts);
            if (loaded) {
              scriptPath = loaded.scriptPath;
              scriptContent = loaded.scriptContent;
              break;
            }
          }
        }
      }

      return visitor({
        cmdTok,
        cmdName,
        args,
        expandedArgs,
        effectiveCwd,
        rawEffectiveCwd,
        ...(inlineCode !== undefined ? { inlineCode } : {}),
        ...(scriptPath !== undefined ? { scriptPath, scriptContent } : {}),
      });
    },
  });
}

const PIPX_MUTATION_SUBS = new Set(['install', 'uninstall', 'upgrade', 'inject', 'reinstall']);
const CONDA_MUTATION_SUBS = new Set(['install', 'remove', 'uninstall', 'update', 'create']);
const NPM_MUTATION_SUBS = new Set(['install', 'i', 'ci', 'add', 'uninstall', 'remove']);
const PKG_MGR_MUTATION_SUBS = new Set(['install', 'upgrade', 'uninstall', 'remove']);

const hostPkgMutationMsg = (via: string): string =>
  `Installing or modifying host packages via "${via}" is prohibited. Use Python standard library only.`;

/**
 * Block commands that install or modify host packages/toolchains (pip/npm/winget...)
 * or mutate Windows registry / system fonts via CLI, inline code, or workspace script files.
 */
export function detectBlockedHostMutationCommand(command: string, cwd?: string): string | null {
  if (!command || typeof command !== 'string') return null;

  return visitShellCommandSegments(command, cwd, ({ cmdName, args, expandedArgs, inlineCode, scriptContent }) => {
    const contentHit =
      (inlineCode ? detectHostMutationInScriptContent(inlineCode) : null) ??
      (scriptContent ? detectHostMutationInScriptContent(scriptContent) : null);
    if (contentHit) return contentHit;

    if (cmdName === 'reg') {
      const sub = args.find((a) => !isShellFlag(a))?.toLowerCase();
      return sub && REG_MUTATING_SUBCOMMANDS.has(sub)
        ? `Mutating the Windows registry via "reg ${sub}" is prohibited.`
        : null;
    }

    if (cmdName === 'regedit' || cmdName === 'regini') {
      return `Mutating the Windows registry via "${cmdName}" is prohibited.`;
    }

    if (PS_REGISTRY_WRITE_CMDS.has(cmdName)) {
      return expandedArgs.some((a) => REGISTRY_PATH_TARGET_RE.test(a))
        ? `Mutating the Windows registry via PowerShell "${cmdName}" is prohibited.`
        : null;
    }

    if (cmdName === 'pip' || cmdName === 'pip3') {
      const sub = detectPipMutationSubcommand(args);
      return sub ? hostPkgMutationMsg(`${cmdName} ${sub}`) : null;
    }

    if (isPythonCmdName(cmdName)) {
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-c' || a.startsWith('-c')) break;
        if (a === '-m' || a.startsWith('-m')) {
          const mod = (a === '-m' ? args[i + 1] ?? '' : a.slice(2)).toLowerCase();
          if (mod === 'pip' || mod === 'pip3') {
            const sub = detectPipMutationSubcommand(args.slice(a === '-m' ? i + 2 : i + 1));
            if (sub) return hostPkgMutationMsg(`${cmdName} -m ${mod} ${sub}`);
          }
          break;
        }
        if (PYTHON_VALUE_FLAGS.has(a)) {
          i++;
          continue;
        }
        if (!a.startsWith('-')) break;
      }
      return null;
    }

    if (cmdName === 'pipx') {
      const sub = args.find((a) => !a.startsWith('-'))?.toLowerCase();
      return sub && PIPX_MUTATION_SUBS.has(sub) ? hostPkgMutationMsg(`pipx ${sub}`) : null;
    }

    if (cmdName === 'uv') {
      const [first, second] = args.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
      if (
        (first === 'pip' && (second === 'install' || second === 'uninstall' || second === 'sync')) ||
        (first === 'tool' && (second === 'install' || second === 'upgrade')) ||
        first === 'add'
      ) {
        return hostPkgMutationMsg(`uv ${[first, second].filter(Boolean).join(' ')}`);
      }
      if (first === 'run' && args.some((a) => /^--with(?:-requirements|-editable)?(?:=|$)/i.test(a))) {
        return hostPkgMutationMsg('uv run --with');
      }
      return null;
    }

    if (cmdName === 'conda' || cmdName === 'mamba' || cmdName === 'micromamba') {
      const sub = args.find((a) => !a.startsWith('-'))?.toLowerCase();
      return sub && CONDA_MUTATION_SUBS.has(sub) ? hostPkgMutationMsg(`${cmdName} ${sub}`) : null;
    }

    if (cmdName === 'npm' || cmdName === 'pnpm' || cmdName === 'yarn' || cmdName === 'bun') {
      const positional: string[] = [];
      for (let i = 0; i < args.length; i++) {
        if (NPM_VALUE_FLAGS.has(args[i])) {
          i++;
          continue;
        }
        if (!args[i].startsWith('-')) positional.push(args[i].toLowerCase());
      }
      const [sub, sub2] = positional;
      if (
        (sub && NPM_MUTATION_SUBS.has(sub)) ||
        (sub === 'global' && (sub2 === 'add' || sub2 === 'install'))
      ) {
        return hostPkgMutationMsg(`${cmdName} ${sub}`);
      }
      return null;
    }

    if (PKG_MGR_MUTATION_CMDS.has(cmdName)) {
      if (cmdName === 'pacman' && args.some((a) => /^-[A-Za-z]*S/.test(a))) {
        return hostPkgMutationMsg('pacman -S');
      }
      const sub = args.find((a) => !a.startsWith('-'))?.toLowerCase();
      if (sub && PKG_MGR_MUTATION_SUBS.has(sub)) {
        return hostPkgMutationMsg(`${cmdName} ${sub}`);
      }
    }

    return null;
  });
}

function isPowerShellContext(scriptPathOrLang?: string): boolean {
  return Boolean(
    scriptPathOrLang &&
      (/\.(?:ps1)$/i.test(scriptPathOrLang) || scriptPathOrLang === 'powershell' || scriptPathOrLang === 'pwsh')
  );
}

function hasHomeDirReference(expr: string, isPowerShell: boolean): boolean {
  if (INLINE_HOME_DIR_EXPR_RE.test(expr)) return true;
  if (isPowerShell && /(?:^|[^A-Za-z0-9_])\$HOME\b/i.test(expr)) return true;
  return false;
}

function maskStringLiterals(code: string): string {
  let masked = '';
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipQuotedLiteral(code, i);
      masked += ' '.repeat(end - i);
      i = end - 1;
    } else {
      masked += ch;
    }
  }
  return masked;
}

function collectScriptVariableAssignments(code: string): Map<string, string[]> {
  const assignments = new Map<string, string[]>();
  const addBinding = (name: string, rhs: string) => {
    const trimmed = rhs.trim();
    if (!name || !trimmed) return;
    const list = assignments.get(name) ?? [];
    if (!list.includes(trimmed)) {
      list.push(trimmed);
      assignments.set(name, list);
    }
  };

  for (const stmt of splitTopLevelStatements(code)) {
    const m = /^(?:(?:const|let|var)\s+)?(\$?[A-Za-z_][A-Za-z0-9_]*)\s*=([^=>][\s\S]*)$/.exec(stmt);
    if (m) {
      const rawName = m[1];
      const rhs = m[2].trim();
      addBinding(rawName, rhs);
      if (rawName.startsWith('$')) {
        addBinding(rawName.slice(1), rhs);
      }
      continue;
    }
    // Bind Python `for var in expr:` and JS `for (const var of expr)` loop targets using
    // quote/bracket-aware delimiters so Windows drive colons (`C:/...`) or parens inside
    // string literals (e.g. `Program Files (x86)`) never truncate the iterable expression.
    const pyForHead = /^for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+/.exec(stmt);
    if (pyForHead) {
      const maskedStmt = maskStringLiterals(stmt);
      let colonIdx = -1;
      let pDepth = 0;
      let bDepth = 0;
      let cDepth = 0;
      for (let i = pyForHead[0].length; i < maskedStmt.length; i++) {
        const ch = maskedStmt[i];
        if (ch === '(') pDepth++;
        else if (ch === ')' && pDepth > 0) pDepth--;
        else if (ch === '[') bDepth++;
        else if (ch === ']' && bDepth > 0) bDepth--;
        else if (ch === '{') cDepth++;
        else if (ch === '}' && cDepth > 0) cDepth--;
        else if (ch === ':' && pDepth === 0 && bDepth === 0 && cDepth === 0) {
          colonIdx = i;
          break;
        }
      }
      if (colonIdx > pyForHead[0].length) {
        const iterExpr = stmt.slice(pyForHead[0].length, colonIdx).trim();
        addBinding(pyForHead[1], iterExpr);
        const bodyTail = stmt.slice(colonIdx + 1).trim();
        if (bodyTail) {
          const inlineAssign = /^(?:(?:const|let|var)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=([^=>][\s\S]*)$/.exec(bodyTail);
          if (inlineAssign) addBinding(inlineAssign[1], inlineAssign[2].trim());
        }
      }
      continue;
    }
    const jsForHead = /^for\s*\(/.exec(stmt);
    if (jsForHead) {
      const openIdx = jsForHead[0].length - 1;
      const closeIdx = findMatchingParenEnd(stmt, openIdx);
      if (closeIdx > openIdx) {
        const header = stmt.slice(openIdx + 1, closeIdx).trim();
        const ofMatch = /^(?:(?:const|let|var)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s+of\s+([\s\S]+)$/.exec(header);
        if (ofMatch) {
          addBinding(ofMatch[1], ofMatch[2].trim());
        }
      }
    }
  }

  // Bind simple function parameters from call sites: `def fn(a, b):` + `fn(x, y)`
  const fnParams = new Map<string, string[]>();
  const masked = maskStringLiterals(code);
  const fnDefRe = /\b(?:def|function)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let fm: RegExpExecArray | null;
  while ((fm = fnDefRe.exec(masked)) !== null) {
    const fnName = fm[1];
    const openIdx = fm.index + fm[0].length - 1;
    const closeIdx = findMatchingParenEnd(code, openIdx);
    if (closeIdx < 0) continue;
    const params = splitTopLevelCommaArgs(code.slice(openIdx + 1, closeIdx))
      .map((p) => p.replace(/^\$/, '').split(/[:=]/)[0].trim())
      .filter((p) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(p));
    if (params.length > 0) {
      fnParams.set(fnName, params);
    }
  }
  if (fnParams.size > 0) {
    const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
    let cm: RegExpExecArray | null;
    while ((cm = callRe.exec(masked)) !== null) {
      const fnName = cm[1];
      const params = fnParams.get(fnName);
      if (!params) continue;
      // Skip the `def fn(...)` / `function fn(...)` header itself
      const before = masked.slice(Math.max(0, cm.index - 12), cm.index);
      if (/\b(?:def|function)\s+$/.test(before)) continue;
      const openIdx = cm.index + cm[0].length - 1;
      const closeIdx = findMatchingParenEnd(code, openIdx);
      if (closeIdx < 0) continue;
      const callArgs = splitTopLevelCommaArgs(code.slice(openIdx + 1, closeIdx));
      for (let idx = 0; idx < Math.min(params.length, callArgs.length); idx++) {
        const arg = callArgs[idx].trim();
        if (!arg) continue;
        const kw = arg.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=([^=][\s\S]*)$/);
        if (kw && params.includes(kw[1])) {
          addBinding(kw[1], kw[2]);
        } else if (!kw) {
          addBinding(params[idx], arg);
        }
      }
    }
  }

  return assignments;
}

function extractInterpolatedIdentifiers(expr: string): string[] {
  const idents: string[] = [];
  const pyInterp = /\b[fF](?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")/g;
  let m: RegExpExecArray | null;
  while ((m = pyInterp.exec(expr)) !== null) {
    const body = m[0].slice(2, -1);
    const braceRe = /\{([^{}]+)\}/g;
    let bm: RegExpExecArray | null;
    while ((bm = braceRe.exec(body)) !== null) {
      for (const id of bm[1].match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) ?? []) {
        idents.push(id);
      }
    }
  }
  const jsInterp = /`(?:\\.|[^`\\])*`/g;
  while ((m = jsInterp.exec(expr)) !== null) {
    const braceRe = /\$\{([^}]+)\}/g;
    let bm: RegExpExecArray | null;
    while ((bm = braceRe.exec(m[0])) !== null) {
      for (const id of bm[1].match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) ?? []) {
        idents.push(id);
      }
    }
  }
  const psVars = expr.match(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g) ?? [];
  for (const pv of psVars) {
    const clean = pv.replace(/^\$\{?|\}$/g, '');
    if (clean && clean.toLowerCase() !== 'env') {
      idents.push(clean);
    }
  }
  return idents;
}

function findMatchingParenBackward(code: string, closeIdx: number, openChar: '(' | '['): number {
  const closeChar = openChar === '(' ? ')' : ']';
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const ch = code[i];
    if (ch === closeChar) depth++;
    else if (ch === openChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractReceiverExprBeforeDot(code: string, masked: string, dotIdx: number): string {
  let i = dotIdx - 1;
  while (i >= 0 && /\s/.test(code[i])) i--;
  if (i < 0) return '';
  const end = i + 1;
  while (i >= 0) {
    const ch = code[i];
    if (ch === ')') {
      const open = findMatchingParenBackward(masked, i, '(');
      if (open < 0) break;
      i = open - 1;
      while (i >= 0 && /\s/.test(code[i])) i--;
      while (i >= 0 && /[A-Za-z0-9_$]/.test(code[i])) i--;
      while (i >= 0 && /\s/.test(code[i])) i--;
      if (i >= 0 && code[i] === '.') {
        i--;
        while (i >= 0 && /\s/.test(code[i])) i--;
        continue;
      }
      break;
    }
    if (ch === ']') {
      const open = findMatchingParenBackward(masked, i, '[');
      if (open < 0) break;
      i = open - 1;
      while (i >= 0 && /\s/.test(code[i])) i--;
      if (i >= 0 && code[i] === '.') {
        i--;
        while (i >= 0 && /\s/.test(code[i])) i--;
        continue;
      }
      continue;
    }
    if (/[A-Za-z0-9_.$]/.test(ch)) {
      i--;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      i--;
      while (i >= 0 && !(code[i] === q && code[i - 1] !== '\\')) i--;
      i--;
      break;
    }
    break;
  }
  const start = Math.max(0, i + 1);
  return code.slice(start, end).trim();
}

function extractDecodedScriptStringLiterals(code: string): string[] {
  const out: string[] = [];
  const literalRe = /(?:[rRuUbBfF]{0,2})'(?:\\.|[^'\\])*'|(?:[rRuUbBfF]{0,2})"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g;
  let m: RegExpExecArray | null;
  while ((m = literalRe.exec(code)) !== null) {
    const tok = m[0];
    const qIdx = tok.search(/['"`]/);
    if (qIdx < 0) continue;
    const isRaw = /[rR]/.test(tok.slice(0, qIdx));
    let inner = tok.slice(qIdx + 1, -1);
    if (!isRaw) inner = inner.replace(/\\\\/g, '\\');
    const cand = inner.trim();
    if (cand && !isLikelyRegexOrEscapeLiteral(cand)) {
      out.push(cand);
    }
  }
  return out;
}

function enqueueBoundIdentifiers(
  expr: string,
  assignments: Map<string, string[]>,
  queue: string[],
  seen?: Set<string>
): void {
  for (const ident of extractReferencedIdentifiers(expr, true)) {
    const bound = assignments.get(ident) ?? assignments.get(`$${ident}`);
    if (!bound) continue;
    for (const rhs of bound) {
      if (!seen || !seen.has(rhs)) queue.push(rhs);
    }
  }
}

function quoteShellArgs(tokens: readonly string[]): string {
  return tokens.map((t) => (/\s/.test(t) ? `"${t}"` : t)).join(' ');
}

function extractReferencedIdentifiers(expr: string, includeInterpolated: boolean): Set<string> {
  const idents = new Set<string>(includeInterpolated ? extractInterpolatedIdentifiers(expr) : []);
  const masked = maskStringLiterals(expr);
  const idRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(masked)) !== null) {
    idents.add(m[1]);
  }
  return idents;
}

function extractKeywordArg(args: readonly string[], keyPattern: RegExp): string | undefined {
  for (const a of args) {
    const kw = keyPattern.exec(a);
    if (kw) return kw[1];
  }
  return undefined;
}

function forEachPowerShellSegment(
  cleaned: string,
  handler: (seg: { cmdLow: string; args: string[]; redirTargets: string[] }) => string | null
): string | null {
  const psJoined = cleaned.replace(/`\r?\n/g, ' ');
  for (const { text: seg } of splitShellSegments(psJoined)) {
    const { targets: redirTargets, stripped } = extractShellRedirectionTargets(seg);
    const tokens = tokenizeShellSegment(stripped);
    const cmdLow = tokens.length > 0 ? cmdBasename(tokens[0]).replace(/\.exe$/, '') : '';
    const hit = handler({ cmdLow, args: tokens.slice(1), redirTargets });
    if (hit) return hit;
  }
  return null;
}

function isExternalLiteralCandidate(candidate: string, baseCwd: string, effectiveCwd: string): boolean {
  if (!candidate) return false;
  if (/^\$env:(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)\b|%(?:USERPROFILE|HOMEPATH|APPDATA|LOCALAPPDATA)%/i.test(candidate)) {
    return true;
  }
  const resolved = normalizeShellPath(candidate, effectiveCwd);
  return !isPathInsideWorkspace(resolved, baseCwd);
}

function findExternalPathInScriptExpression(
  expr: string,
  assignments: Map<string, string[]>,
  baseCwd: string,
  effectiveCwd: string,
  options: { isPowerShell?: boolean; expandedCliArgs?: string[] } = {}
): string | null {
  if (!expr || !expr.trim()) return null;
  const isPowerShell = Boolean(options.isPowerShell);
  const queue: string[] = [expr.trim()];
  const seen = new Set<string>();
  let steps = 0;

  while (queue.length > 0 && steps < 64) {
    steps++;
    const cur = queue.shift()!;
    if (!cur || seen.has(cur)) continue;
    seen.add(cur);

    if (hasHomeDirReference(cur, isPowerShell)) {
      return '~';
    }

    if (options.expandedCliArgs && /(?:sys\.argv|process\.argv|\$args\b)/i.test(cur)) {
      for (const cliArg of options.expandedCliArgs) {
        if (!cliArg || isShellFlag(cliArg)) continue;
        const resolvedCli = normalizeShellPath(cliArg, effectiveCwd);
        if (!isPathInsideWorkspace(resolvedCli, baseCwd)) {
          return cliArg;
        }
      }
    }

    for (const cand of extractAllInlineScriptPathCandidates(cur)) {
      if (isExternalLiteralCandidate(cand, baseCwd, effectiveCwd)) {
        return cand;
      }
    }

    // Check `os.path.join(...)` / `path.join(...)` / `path.resolve(...)` literal-only calls
    let curWithoutLiteralJoins = cur;
    const joinCallRe = /\b(?:os\.path\.join|posixpath\.join|ntpath\.join|path\.join|path\.resolve)\s*\(/g;
    let jm: RegExpExecArray | null;
    while ((jm = joinCallRe.exec(cur)) !== null) {
      const openIdx = jm.index + jm[0].length - 1;
      const closeIdx = findMatchingParenEnd(cur, openIdx);
      if (closeIdx < 0) continue;
      const joinArgs = splitTopLevelCommaArgs(cur.slice(openIdx + 1, closeIdx));
      const litSegs: string[] = [];
      let allLiterals = joinArgs.length > 0;
      for (const ja of joinArgs) {
        const sm = /^(?:[rRuU]?)(['"])((?:\\.|[^\\])*)\1$/.exec(ja);
        if (!sm) {
          allLiterals = false;
          break;
        }
        const isRaw = /^[rR]/.test(ja);
        litSegs.push(isRaw ? sm[2] : sm[2].replace(/\\\\/g, '\\'));
      }
      if (allLiterals && litSegs.length > 0) {
        const joined = path.join(...litSegs);
        if (isExternalLiteralCandidate(joined, baseCwd, effectiveCwd)) {
          return joined;
        }
        curWithoutLiteralJoins =
          curWithoutLiteralJoins.slice(0, jm.index) +
          ' '.repeat(closeIdx + 1 - jm.index) +
          curWithoutLiteralJoins.slice(closeIdx + 1);
      }
    }

    // Check relative `..` escape literals in the remaining expression
    for (const cand of extractDecodedScriptStringLiterals(curWithoutLiteralJoins)) {
      if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(cand) && isExternalLiteralCandidate(cand, baseCwd, effectiveCwd)) {
        return cand;
      }
    }

    // Unquoted PowerShell path tokens (e.g. `..\outside.txt`, `~`, `C:\outside`)
    if (isPowerShell && !/['"`()]/.test(cur) && !cur.startsWith('$') && !isLikelyRegexOrEscapeLiteral(cur)) {
      if (
        (hasValidDriveLetterPath(cur) ||
          looksLikeWindowsUncPath(cur) ||
          /^(?:~(?:$|[\\/])|\.\.(?:$|[\\/]))/.test(cur)) &&
        isExternalLiteralCandidate(cur, baseCwd, effectiveCwd)
      ) {
        return cur;
      }
    }

    // Follow variable references (including f-string / template / PowerShell `$var` interpolations)
    enqueueBoundIdentifiers(cur, assignments, queue);
  }

  return null;
}

function isWriteOpenModeExpr(modeExpr: string | undefined, assignments: Map<string, string[]>): boolean {
  if (!modeExpr) return false;
  const trimmed = modeExpr.trim();
  const litMatch = /^['"]([rwbxatU+]*)['"]$/i.exec(trimmed);
  if (litMatch) {
    return /[wxa+]/i.test(litMatch[1]);
  }
  if (/\bO_(?:WRONLY|RDWR|CREAT|APPEND|TRUNC)\b/.test(trimmed)) {
    return true;
  }
  const bound = assignments.get(trimmed);
  if (bound) {
    for (const rhs of bound) {
      const rhsLit = /^['"]([rwbxatU+]*)['"]$/i.exec(rhs.trim());
      if (rhsLit && /[wxa+]/i.test(rhsLit[1])) return true;
    }
  }
  return false;
}

const PS_CMDLET_VALUE_FLAGS = new Set([
  '-value', '-encoding', '-itemtype', '-filter', '-include', '-exclude', '-depth',
  '-attributes', '-erroraction', '-ea', '-newname', '-width', '-inputobject',
]);

function extractPowerShellCmdletPathArgs(
  args: string[],
  mode: 'single' | 'move' | 'copy' | 'list'
): string[] {
  const pathTargets: string[] = [];
  const destTargets: string[] = [];
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const low = a.toLowerCase();
    if ((low === '-path' || low === '-literalpath' || low === '-filepath') && i + 1 < args.length) {
      pathTargets.push(args[++i]);
      continue;
    }
    if (low === '-destination' && i + 1 < args.length) {
      destTargets.push(args[++i]);
      continue;
    }
    if (PS_CMDLET_VALUE_FLAGS.has(low) && i + 1 < args.length) {
      i++;
      continue;
    }
    if (isShellFlag(a)) continue;
    positional.push(a);
  }

  if (mode === 'copy') {
    if (destTargets.length > 0) return destTargets;
    return positional.length >= 2 ? [positional[1]] : [];
  }
  if (mode === 'move') {
    const out = [...pathTargets, ...destTargets];
    if (pathTargets.length === 0 && positional.length >= 1) out.push(positional[0]);
    if (destTargets.length === 0 && positional.length >= 2) out.push(positional[1]);
    return out;
  }
  if (mode === 'list') {
    if (pathTargets.length > 0) return pathTargets;
    return positional;
  }
  // single target
  if (pathTargets.length > 0) return pathTargets;
  return positional.length >= 1 ? [positional[0]] : [];
}

function scanScriptCalls(
  cleaned: string,
  masked: string,
  re: RegExp,
  handler: (match: RegExpExecArray, openParenIdx: number, args: string[], positional: string[]) => string | null
): string | null {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) !== null) {
    const openParenIdx = m.index + m[0].length - 1;
    const closeParenIdx = findMatchingParenEnd(cleaned, openParenIdx);
    if (closeParenIdx < 0) continue;
    const inner = cleaned.slice(openParenIdx + 1, closeParenIdx);
    const args = splitTopLevelCommaArgs(inner);
    const positional = args.filter((a) => !/^[A-Za-z_][A-Za-z0-9_]*\s*=[^=]/.test(a));
    const hit = handler(m, openParenIdx, args, positional);
    if (hit) return hit;
  }
  return null;
}

const SINGLE_MUTATION_BASE_SRC =
  `\\bos\\.(?:remove|unlink|rmdir|mkdir|makedirs)|\\bshutil\\.rmtree|\\b(?:fs(?:\\.promises)?\\.)?(?:writeFileSync|writeFile|appendFileSync|appendFile|rmSync|rm|unlinkSync|unlink|rmdirSync|rmdir|mkdirSync|mkdir|truncateSync|truncate|createWriteStream)`;
const MOVE_MUTATION_BASE_SRC =
  `\\bos\\.(?:replace|rename)|\\bshutil\\.move|\\b(?:fs(?:\\.promises)?\\.)?(?:renameSync|rename)`;
const COPY_MUTATION_BASE_SRC =
  `\\bshutil\\.(?:copy|copy2|copyfile|copytree)|\\b(?:fs(?:\\.promises)?\\.)?(?:copyFileSync|copyFile|cpSync|cp)`;

const SINGLE_MUTATION_CALL_BASE_RE = new RegExp(`(?:${SINGLE_MUTATION_BASE_SRC})\\s*\\(`, 'gi');
const SINGLE_MUTATION_CALL_EXT_RE = new RegExp(
  `(?:${SINGLE_MUTATION_BASE_SRC}|\\[(?:System\\.)?IO\\.(?:File|Directory)\\]::(?:WriteAllText|WriteAllBytes|WriteAllLines|AppendAllText|AppendAllLines|Delete|Create|OpenWrite|CreateDirectory)|\\b(?:CreateTextFile|DeleteFile|DeleteFolder|CreateFolder))\\s*\\(`,
  'gi'
);
const MOVE_MUTATION_CALL_BASE_RE = new RegExp(`(?:${MOVE_MUTATION_BASE_SRC})\\s*\\(`, 'gi');
const MOVE_MUTATION_CALL_EXT_RE = new RegExp(
  `(?:${MOVE_MUTATION_BASE_SRC}|\\[(?:System\\.)?IO\\.(?:File|Directory)\\]::(?:Move|Replace)|\\b(?:MoveFile|MoveFolder))\\s*\\(`,
  'gi'
);
const COPY_MUTATION_CALL_BASE_RE = new RegExp(`(?:${COPY_MUTATION_BASE_SRC})\\s*\\(`, 'gi');
const COPY_MUTATION_CALL_EXT_RE = new RegExp(
  `(?:${COPY_MUTATION_BASE_SRC}|\\[(?:System\\.)?IO\\.File\\]::Copy|\\b(?:CopyFile|CopyFolder))\\s*\\(`,
  'gi'
);

function visitScriptMutationTargets(
  cleaned: string,
  masked: string,
  assignments: Map<string, string[]>,
  options: {
    includeDotNetAndVbs: boolean;
    checkFsModuleReceiver?: (receiver: string | undefined) => boolean;
    onNonMutatingStringReplace?: () => void;
  },
  onTarget: (expr: string | undefined) => string | null
): string | null {
  // 1. open(...) / io.open(...) / codecs.open(...) / Path(...).open(...) / fs.openSync(...)
  const openHit = scanScriptCalls(
    cleaned,
    masked,
    /(?:\b(?:io|codecs|fs(?:\.promises)?)\.)?\bopen(?:Sync)?\s*\(/g,
    (m, _openIdx, args, positional) => {
      const prefixStart = m.index;
      const isMethodCall =
        prefixStart > 0 && cleaned[prefixStart - 1] === '.' && !/\b(?:io|codecs|fs(?:\.promises)?)\./.test(m[0]);
      const modeKw = extractKeywordArg(args, /^mode\s*=\s*([\s\S]+)$/);
      if (isMethodCall) {
        if (!isWriteOpenModeExpr(modeKw ?? positional[0], assignments)) return null;
        return onTarget(extractReceiverExprBeforeDot(cleaned, masked, prefixStart - 1));
      }
      if (!isWriteOpenModeExpr(modeKw ?? positional[1], assignments)) return null;
      return onTarget(extractKeywordArg(args, /^file\s*=\s*([\s\S]+)$/) ?? positional[0]);
    }
  );
  if (openHit) return openHit;

  // 2. Pathlib receiver mutations: .write_text / .write_bytes / .unlink / .rmdir / .mkdir / .touch
  const pathMutHit = scanScriptCalls(cleaned, masked, /\.(?:write_text|write_bytes|unlink|rmdir|mkdir|touch)\s*\(/g, (m) =>
    onTarget(extractReceiverExprBeforeDot(cleaned, masked, m.index))
  );
  if (pathMutHit) return pathMutHit;

  // 3. Path.replace(dst) / Path.rename(dst) (1-arg ops, plus optional module-aliased 2-arg replace/rename)
  const pathRenameHit = scanScriptCalls(cleaned, masked, /\.(?:replace|rename)\s*\(/g, (m, _openIdx, args, positional) => {
    const receiver = extractReceiverExprBeforeDot(cleaned, masked, m.index);
    if (args.length === 1) {
      return onTarget(receiver) ?? onTarget(positional[0]);
    }
    if (options.checkFsModuleReceiver?.(receiver)) {
      return onTarget(positional[0]) ?? onTarget(positional[1]);
    }
    if (options.onNonMutatingStringReplace && /^\.replace\b/.test(m[0]) && args.length >= 2) {
      options.onNonMutatingStringReplace();
    }
    return null;
  });
  if (pathRenameHit) return pathRenameHit;

  // 4. Single-target file/dir mutations
  const singleMutHit = scanScriptCalls(
    cleaned,
    masked,
    options.includeDotNetAndVbs ? SINGLE_MUTATION_CALL_EXT_RE : SINGLE_MUTATION_CALL_BASE_RE,
    (_m, _openIdx, args, positional) =>
      onTarget(extractKeywordArg(args, /^(?:path|dst)\s*=\s*([\s\S]+)$/) ?? positional[0])
  );
  if (singleMutHit) return singleMutHit;

  // VBS OpenTextFile(path, mode) where mode is 2 (ForWriting) or 8 (ForAppending)
  if (options.includeDotNetAndVbs) {
    const vbsOpenHit = scanScriptCalls(cleaned, masked, /\bOpenTextFile\s*\(/gi, (_m, _openIdx, _args, positional) => {
      const mode = positional[1]?.trim();
      return mode === '2' || mode === '8' || /\bFor(?:Writing|Appending)\b/i.test(mode ?? '')
        ? onTarget(positional[0])
        : null;
    });
    if (vbsOpenHit) return vbsOpenHit;
  }

  // 5. Dual-target move/rename (check both src and dst)
  const moveHit = scanScriptCalls(
    cleaned,
    masked,
    options.includeDotNetAndVbs ? MOVE_MUTATION_CALL_EXT_RE : MOVE_MUTATION_CALL_BASE_RE,
    (_m, _openIdx, args, positional) => {
      const src = extractKeywordArg(args, /^src\s*=\s*([\s\S]+)$/) ?? positional[0];
      const dst = extractKeywordArg(args, /^dst\s*=\s*([\s\S]+)$/) ?? positional[1];
      return onTarget(src) ?? onTarget(dst);
    }
  );
  if (moveHit) return moveHit;

  // 6. Copy calls (check dst only so reading external font/asset into workspace stays allowed)
  return scanScriptCalls(
    cleaned,
    masked,
    options.includeDotNetAndVbs ? COPY_MUTATION_CALL_EXT_RE : COPY_MUTATION_CALL_BASE_RE,
    (_m, _openIdx, args, positional) =>
      onTarget(extractKeywordArg(args, /^dst\s*=\s*([\s\S]+)$/) ?? positional[1])
  );
}

const PS_SINGLE_MUT_CMDS = new Set([
  'set-content', 'add-content', 'out-file', 'new-item', 'clear-content', 'remove-item', 'rename-item',
]);

/**
 * Scan script file or inline script content for filesystem writes/deletes/moves
 * targeting paths outside the active workspace.
 */
export function detectExternalWriteInScriptContent(
  content: string,
  baseCwd: string,
  effectiveCwd = baseCwd,
  scriptPathOrLang?: string,
  expandedCliArgs?: string[]
): string | null {
  if (!content || typeof content !== 'string') return null;
  const cleaned = stripScriptLineComments(content, scriptPathOrLang);
  if (!cleaned.trim()) return null;

  if (scriptPathOrLang && /\.(?:bat|cmd)$/i.test(scriptPathOrLang)) {
    for (const line of cleaned.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || /^@?echo\b/i.test(trimmed)) continue;
      for (const target of extractBashWriteTargets(trimmed, effectiveCwd)) {
        if (!isPathInsideWorkspace(target.resolved, baseCwd)) {
          return `Writing or mutating path "${target.raw}" outside active workspace via batch script is prohibited. Keep temporary files inside .papercup/tmp/ and use vn_writeback / vn_repack for external patch output.`;
        }
      }
    }
    return null;
  }

  const isPowerShell = isPowerShellContext(scriptPathOrLang);
  const assignments = collectScriptVariableAssignments(cleaned);
  const masked = maskStringLiterals(cleaned);
  const exprOpts = { isPowerShell, expandedCliArgs };

  const checkExpr = (expr: string | undefined): string | null => {
    if (!expr) return null;
    const extHit = findExternalPathInScriptExpression(expr, assignments, baseCwd, effectiveCwd, exprOpts);
    return extHit
      ? `Writing or mutating path "${extHit}" outside active workspace via script is prohibited. Keep temporary files inside .papercup/tmp/ and use vn_writeback / vn_repack for external patch output.`
      : null;
  };

  const apiHit = visitScriptMutationTargets(cleaned, masked, assignments, { includeDotNetAndVbs: true }, checkExpr);
  if (apiHit) return apiHit;

  // 7. PowerShell cmdlets & redirections (for .ps1 scripts or PowerShell -Command)
  if (isPowerShell || /\b(?:Set-Content|Add-Content|Out-File|Clear-Content|Remove-Item|Move-Item|Copy-Item|Rename-Item)\b/i.test(cleaned)) {
    return forEachPowerShellSegment(cleaned, ({ cmdLow, args, redirTargets }) => {
      for (const rt of redirTargets) {
        if (!SAFE_REDIRECT_TARGETS.has(expandTrackedShellVars(rt, new Map()).toLowerCase())) {
          const hit = checkExpr(rt);
          if (hit) return hit;
        }
      }
      const psMode = PS_SINGLE_MUT_CMDS.has(cmdLow)
        ? 'single'
        : cmdLow === 'move-item'
          ? 'move'
          : cmdLow === 'copy-item'
            ? 'copy'
            : null;
      if (psMode) {
        for (const t of extractPowerShellCmdletPathArgs(args, psMode)) {
          const hit = checkExpr(t);
          if (hit) return hit;
        }
      }
      return null;
    });
  }

  return null;
}

const PROCESS_CONTROL_SCRIPT_RULES: ReadonlyArray<[(cleaned: string, isPowerShell: boolean) => boolean, string]> = [
  [(c) => /\b(?:Stop-Process|Start-Process|Invoke-Item)\b/i.test(c), 'Terminating or launching host processes via PowerShell process cmdlets in script is prohibited.'],
  [(c) => /\.Terminate\s*\(/i.test(c), 'Terminating host processes via WMI Terminate() in script is prohibited.'],
  [(c, ps) => ps && /(?:^|[;|&({\r\n])\s*(?:kill|spps|saps)\b/im.test(c), 'Terminating or launching host processes via PowerShell alias in script is prohibited.'],
  [(c) => /\b(?:taskkill|tskill|pkill|killall)(?:\.exe)?\b/i.test(c), 'Terminating host processes via taskkill/tskill/pkill/killall in script is prohibited.'],
  [
    (c) =>
      /\bos\.(?:kill|killpg|system|popen|spawn[a-z]*|exec[a-z]*)\s*\(/.test(c) ||
      /\bsubprocess\.(?:run|Popen|call|check_call|check_output|getoutput|getstatusoutput)\s*\(/.test(c) ||
      /\bfrom\s+subprocess\s+import\b/.test(c) ||
      /\bPopen\s*\(/.test(c) ||
      /\b(?:TerminateProcess|win32process\.CreateProcess)\b/.test(c),
    'Terminating or launching processes via Python os.kill/os.system/subprocess/Popen in script is prohibited.',
  ],
  [
    (c) =>
      /\bprocess\.kill\s*\(/.test(c) ||
      (/\bchild_process\b/.test(c) && /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\b/.test(c)) ||
      /\b(?:execSync|execFileSync|spawnSync)\s*\(/.test(c),
    'Terminating or launching processes via Node process.kill/child_process in script is prohibited.',
  ],
  [
    (c) => (/\bWScript\.Shell\b/i.test(c) && /\.(?:Run|Exec)\s*\(/i.test(c)) || /\bShellExecute(?:A|W)?\b/i.test(c),
    'Launching processes via WScript.Shell/ShellExecute in script is prohibited.',
  ],
];

/**
 * Scan script file or inline script content for host process kill or launch APIs.
 */
export function detectProcessControlInScriptContent(
  content: string,
  scriptPathOrLang?: string
): string | null {
  if (!content || typeof content !== 'string') return null;
  const cleaned = stripScriptLineComments(content, scriptPathOrLang);
  if (!cleaned.trim()) return null;

  const isPowerShell = isPowerShellContext(scriptPathOrLang);
  for (const [match, msg] of PROCESS_CONTROL_SCRIPT_RULES) {
    if (match(cleaned, isPowerShell)) return msg;
  }

  if (scriptPathOrLang && /\.(?:bat|cmd)$/i.test(scriptPathOrLang)) {
    for (const line of cleaned.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || /^@?echo\b/i.test(trimmed)) continue;
      if (/^@?(?:start|kill|mklink)\b/i.test(trimmed)) {
        return 'Launching executables or terminating processes inside batch script is prohibited.';
      }
      const exeMatches = trimmed.match(/[^ \t\r\n"';&|]+\.(?:bat|cmd|exe|msi|vbs)\b/gi) ?? [];
      for (const m of exeMatches) {
        const base = cmdBasename(m);
        if (/\.(?:bat|cmd|msi|vbs)$/i.test(base) || !SAFE_CLI_BASENAMES.has(base)) {
          return `Launching executable "${m}" inside batch script is prohibited.`;
        }
      }
    }
  }

  return null;
}

function expandHostEnvVars(rawPath: string): string {
  let expanded = expandHomeVariables(rawPath);
  if (process.platform === 'win32') {
    const winRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    expanded = expandEnvVarForms(expanded, 'SystemRoot', winRoot);
    expanded = expandEnvVarForms(expanded, 'WINDIR', winRoot);
  }
  const pcHome = (process.env.PAPERCUP_HOME || '').trim();
  if (pcHome) {
    expanded = expandEnvVarForms(expanded, 'PAPERCUP_HOME', pcHome);
  }
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  return expanded.replace(/\$env:(?:HOME|USERPROFILE)\b/gi, () => home);
}

function splitTopLevelSlashParts(expr: string): string[] {
  return splitTopLevel(expr, (ch) => ch === '/', { keepEmpty: true, alwaysIncludeTail: true });
}

const HOST_ENV_NAME_ALT = 'SystemRoot|WINDIR|HOME|USERPROFILE|PAPERCUP_HOME';
const HOST_ENV_GET_RE = new RegExp(
  `^(?:os\\.environ\\.get\\s*\\(\\s*(['"])(${HOST_ENV_NAME_ALT})\\1(?:\\s*,\\s*([\\s\\S]+))?\\s*\\)|os\\.environ\\s*\\[\\s*(['"])(${HOST_ENV_NAME_ALT})\\4\\s*\\]|process\\.env\\.(${HOST_ENV_NAME_ALT})|\\$env:(${HOST_ENV_NAME_ALT}))$`,
  'i'
);
const hasUnresolvedEnvRef = (s: string): boolean =>
  /\$(?:\{?[A-Za-z_]|env:)/i.test(s) || /%[A-Za-z_][A-Za-z0-9_]*%/.test(s);

function unwrapOuterParens(expr: string): string {
  let trimmed = expr.trim();
  while (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    const closeIdx = findMatchingParenEnd(trimmed, 0);
    if (closeIdx !== trimmed.length - 1) break;
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function resolveStaticHostExprSegments(
  expr: string,
  assignments: Map<string, string[]>,
  isPowerShell: boolean,
  depth = 0,
  seenVars = new Set<string>()
): string[] | null {
  if (depth > 8) return null;
  const trimmed = unwrapOuterParens(expr);
  if (!trimmed) return null;

  // 1. Plain identifier / PowerShell variable
  if (/^\$?[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    const key = trimmed.startsWith('$') ? trimmed.slice(1) : trimmed;
    if (seenVars.has(key)) return null;
    const bound = assignments.get(trimmed) ?? assignments.get(key);
    if (!bound || bound.length === 0) return null;
    const nextSeen = new Set(seenVars);
    nextSeen.add(key);
    const out: string[] = [];
    for (const rhs of bound) {
      const sub = resolveStaticHostExprSegments(rhs, assignments, isPowerShell, depth + 1, nextSeen);
      if (!sub || sub.length === 0) return null;
      out.push(...sub);
      if (out.length > 16) return null;
    }
    return out;
  }

  // 2. Quoted string literal (reject f-strings / JS template interpolation)
  const strLit = /^(?:([rRuU])?)(['"])((?:\\.|[^\\])*)\2$/.exec(trimmed);
  if (strLit) {
    const isRaw = Boolean(strLit[1] && /[rR]/.test(strLit[1]));
    const expanded = expandHostEnvVars(isRaw ? strLit[3] : strLit[3].replace(/\\\\/g, '\\'));
    return hasUnresolvedEnvRef(expanded) ? null : [expanded];
  }

  // 3. Unquoted (or quote-stripped) PowerShell path token
  if (
    isPowerShell &&
    !/['"`()]/.test(trimmed) &&
    (trimmed.startsWith('$env:') || trimmed.startsWith('~') || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('/'))
  ) {
    const expanded = expandHostEnvVars(trimmed);
    return hasUnresolvedEnvRef(expanded) ? null : [expanded];
  }

  // 4. Home dir calls: Path.home() / os.homedir()
  if (/^(?:(?:pathlib\.)?Path\.home|os\.homedir)\s*\(\s*\)$/.test(trimmed)) {
    return [process.env.USERPROFILE || process.env.HOME || os.homedir()];
  }

  // 5. Env expressions for SystemRoot / WINDIR / HOME / USERPROFILE / PAPERCUP_HOME
  const envGetMatch = HOST_ENV_GET_RE.exec(trimmed);
  if (envGetMatch) {
    const varName = (envGetMatch[2] || envGetMatch[5] || envGetMatch[6] || envGetMatch[7] || '').toUpperCase();
    if (varName === 'SYSTEMROOT' || varName === 'WINDIR') {
      return [process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'];
    }
    if (varName === 'HOME' || varName === 'USERPROFILE') {
      return [process.env.USERPROFILE || process.env.HOME || os.homedir()];
    }
    if (varName === 'PAPERCUP_HOME') {
      const pcHome = (process.env.PAPERCUP_HOME || '').trim();
      if (pcHome) return [path.resolve(pcHome)];
      return envGetMatch[3]
        ? resolveStaticHostExprSegments(envGetMatch[3], assignments, isPowerShell, depth + 1, seenVars)
        : null;
    }
  }

  // 6. .expanduser() method call
  const expMethodMatch = /^([\s\S]+)\.expanduser\s*\(\s*\)$/.exec(trimmed);
  if (expMethodMatch) {
    const inner = resolveStaticHostExprSegments(expMethodMatch[1], assignments, isPowerShell, depth + 1, seenVars);
    return inner ? inner.map((s) => expandHomeVariables(s)) : null;
  }

  const resolveJoinedParts = (parts: readonly string[]): string[] | null => {
    let combos: string[][] = [[]];
    for (const part of parts) {
      const segs = resolveStaticHostExprSegments(part, assignments, isPowerShell, depth + 1, seenVars);
      if (!segs || segs.length === 0) return null;
      const nextCombos: string[][] = [];
      for (const prefix of combos) {
        for (const seg of segs) {
          nextCombos.push([...prefix, seg]);
          if (nextCombos.length > 16) return null;
        }
      }
      combos = nextCombos;
    }
    return combos.map((p) => path.join(...p));
  };

  // 7. Call expressions: expanduser(...), str(...), os.fspath(...), Path(...), os.path.join(...), path.join(...)
  const callMatch =
    /^((?:os\.path\.)?expanduser|str|os\.fspath|os\.path\.join|posixpath\.join|ntpath\.join|path\.join|path\.resolve|(?:pathlib\.)?(?:Path|PurePath|PureWindowsPath|PurePosixPath))\s*\(([\s\S]*)\)$/.exec(
      trimmed
    );
  if (callMatch) {
    const fnName = callMatch[1];
    const openIdx = trimmed.indexOf('(');
    if (findMatchingParenEnd(trimmed, openIdx) === trimmed.length - 1) {
      const args = splitTopLevelCommaArgs(callMatch[2]).filter(Boolean);
      if (args.length === 0) return null;
      if (fnName === 'expanduser' || fnName === 'os.path.expanduser' || fnName === 'str' || fnName === 'os.fspath') {
        if (args.length !== 1) return null;
        const inner = resolveStaticHostExprSegments(args[0], assignments, isPowerShell, depth + 1, seenVars);
        if (!inner) return null;
        return fnName.endsWith('expanduser') ? inner.map((s) => expandHomeVariables(s)) : inner;
      }
      return resolveJoinedParts(args);
    }
  }

  // 8. Python pathlib `/` join operator
  const slashParts = splitTopLevelSlashParts(trimmed);
  if (slashParts.length > 1 && slashParts.every((p) => p.length > 0)) {
    return resolveJoinedParts(slashParts);
  }

  return null;
}

function resolveStaticHostExprPaths(
  expr: string,
  assignments: Map<string, string[]>,
  effectiveCwd: string,
  isPowerShell: boolean
): string[] | null {
  const segs = resolveStaticHostExprSegments(expr, assignments, isPowerShell);
  if (!segs || segs.length === 0) return null;
  return segs.map((s) => normalizeShellPath(s, effectiveCwd));
}

function resolveInterpolatedHostStrings(
  cleaned: string,
  assignments: Map<string, string[]>,
  isPowerShell: boolean
): string[] {
  const out: string[] = [];
  const expandTemplate = (body: string, isJs: boolean): string | null => {
    let changed = false;
    const re = isJs ? /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g : /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
    const replaced = body.replace(re, (full, ident) => {
      const segs = resolveStaticHostExprSegments(ident, assignments, isPowerShell);
      if (segs && segs.length > 0) {
        changed = true;
        return segs[0];
      }
      return full;
    });
    return changed ? replaced : null;
  };

  const pyFstrRe = /\b[fFrR]{1,2}(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")/g;
  let m: RegExpExecArray | null;
  while ((m = pyFstrRe.exec(cleaned)) !== null) {
    const tok = m[0];
    const qIdx = tok.search(/['"]/);
    if (qIdx < 0 || !/[fF]/.test(tok.slice(0, qIdx))) continue;
    const isRaw = /[rR]/.test(tok.slice(0, qIdx));
    let body = tok.slice(qIdx + 1, -1);
    if (!isRaw) body = body.replace(/\\\\/g, '\\');
    const expanded = expandTemplate(body, false);
    if (expanded) out.push(expanded);
  }

  const jsTplRe = /`(?:\\.|[^`\\])*`/g;
  while ((m = jsTplRe.exec(cleaned)) !== null) {
    const body = m[0].slice(1, -1).replace(/\\\\/g, '\\');
    const expanded = expandTemplate(body, true);
    if (expanded) out.push(expanded);
  }

  return out;
}

function detectHostRepoSourceAccessInScriptContent(
  cleaned: string,
  assignments: Map<string, string[]>,
  masked: string,
  baseCwd: string,
  effectiveCwd: string,
  isPowerShell: boolean,
  ctx: HostRepoGuardContext | null
): string | null {
  if (!ctx) return null;

  // 1. Direct absolute/MSYS/UNC/env path literals in script text
  for (const cand of extractAllInlineScriptPathCandidates(cleaned)) {
    const hit = detectProtectedHostRepoSourcePath(cand, baseCwd, effectiveCwd, ctx, false);
    if (hit) return hit;
  }

  // 2. Simple f-string / JS template interpolations backed by statically bound vars
  for (const expanded of resolveInterpolatedHostStrings(cleaned, assignments, isPowerShell)) {
    const hit = detectProtectedHostRepoSourcePath(expanded, baseCwd, effectiveCwd, ctx, false);
    if (hit) return hit;
  }

  // 3. Relative `..` string literals resolving into protected host repo source
  for (const cand of extractDecodedScriptStringLiterals(cleaned)) {
    if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(cand)) {
      const hit = detectProtectedHostRepoSourcePath(cand, baseCwd, effectiveCwd, ctx, false);
      if (hit) return hit;
    }
  }

  const checkStaticExpr = (expr: string | undefined, isSearchOrTraversal: boolean): string | null => {
    if (!expr) return null;
    const staticPaths = resolveStaticHostExprPaths(expr, assignments, effectiveCwd, isPowerShell);
    if (staticPaths) {
      for (const p of staticPaths) {
        const hit = detectProtectedHostRepoSourcePath(p, baseCwd, effectiveCwd, ctx, isSearchOrTraversal);
        if (hit) return hit;
      }
    }
    return null;
  };

  // 4. Path constructors / joins & file/directory read calls (Python, Node, .NET)
  const joinOrReadHit = scanScriptCalls(
    cleaned,
    masked,
    /(?:\b(?:os\.path\.join|posixpath\.join|ntpath\.join|path\.join|path\.resolve)|(?:\bpathlib\.)?\b(?:Path|PurePath|PureWindowsPath|PurePosixPath)|\b(?:io\.|codecs\.|fs(?:\.promises)?\.)?open(?:Sync)?|\b(?:fs(?:\.promises)?\.)?(?:readFileSync|readFile|readdirSync|readdir|statSync|lstatSync|createReadStream)|\bos\.(?:listdir|scandir|walk|chdir)|\bglob\.(?:glob|iglob)|\[(?:System\.)?IO\.(?:File|Directory)\]::(?:ReadAllText|ReadAllLines|ReadAllBytes|OpenRead|GetFiles|GetDirectories|EnumerateFiles|EnumerateDirectories))\s*\(/gi,
    (m, _openIdx, args, positional) => {
      const fnLow = m[0].toLowerCase();
      const isSearch = /\b(?:listdir|scandir|walk|glob|readdir|getfiles|getdirectories|enumeratefiles|enumeratedirectories)\b/.test(
        fnLow
      );
      if (/\b(?:join|resolve|path|purepath|purewindowspath|pureposixpath)\s*\($/.test(fnLow)) {
        const fullExpr = cleaned.slice(m.index, findMatchingParenEnd(cleaned, m.index + m[0].length - 1) + 1);
        return checkStaticExpr(fullExpr, false);
      }
      const target = extractKeywordArg(args, /^(?:file|path|top|pathname)\s*=\s*([\s\S]+)$/) ?? positional[0];
      return checkStaticExpr(target, isSearch);
    }
  );
  if (joinOrReadHit) return joinOrReadHit;

  // 5. Pathlib receiver read/list methods: .read_text / .read_bytes / .open / .iterdir / .glob / .rglob
  const receiverReadHit = scanScriptCalls(
    cleaned,
    masked,
    /\.(?:read_text|read_bytes|open|iterdir|glob|rglob)\s*\(/g,
    (m) => checkStaticExpr(extractReceiverExprBeforeDot(cleaned, masked, m.index), /\.(?:iterdir|glob|rglob)\b/.test(m[0]))
  );
  if (receiverReadHit) return receiverReadHit;

  // 6. PowerShell read/search/navigation cmdlets (Get-Content, Select-String, Get-ChildItem, Set-Location, etc.)
  const PS_READ_CMDS = new Set(['get-content', 'gc', 'cat', 'type', 'set-location', 'sl', 'cd', 'get-item', 'gi']);
  const PS_SEARCH_CMDS = new Set(['get-childitem', 'gci', 'select-string', 'sls']);
  if (isPowerShell || /\b(?:Get-Content|Select-String|Get-ChildItem|Set-Location|Get-Item)\b/i.test(cleaned)) {
    return forEachPowerShellSegment(cleaned, ({ cmdLow, args }) => {
      const isPsSearch = PS_SEARCH_CMDS.has(cmdLow);
      if (!isPsSearch && !PS_READ_CMDS.has(cmdLow)) return null;
      for (const t of extractPowerShellCmdletPathArgs(args, 'list')) {
        if (/^(?:cert|alias|function|variable|wsman|env):/i.test(t)) continue;
        const hit = detectProtectedHostRepoSourcePath(t, baseCwd, effectiveCwd, ctx, isPsSearch) ?? checkStaticExpr(t, isPsSearch);
        if (hit) return hit;
      }
      return null;
    });
  }

  return null;
}

/**
 * Scan script file or inline script content for host process enumeration (Win32_Process / wmic process),
 * host Paper Cup source directory reads, or out-of-workspace directory traversal (os.walk / Path.rglob / Get-ChildItem).
 */
export function detectHostSearchInScriptContent(
  content: string,
  baseCwd: string,
  effectiveCwd = baseCwd,
  scriptPathOrLang?: string,
  options?: HostSearchGuardOptions
): string | null {
  if (!content || typeof content !== 'string') return null;
  const cleaned = stripScriptLineComments(content, scriptPathOrLang);
  if (!cleaned.trim()) return null;

  const isPowerShell = isPowerShellContext(scriptPathOrLang);

  // 1. Host process enumeration (exposes host command lines / secrets)
  if (
    (/\bWin32_Process\b/i.test(cleaned) &&
      /\b(?:Get-CimInstance|gcim|Get-WmiObject|gwmi|winmgmts|ManagementObjectSearcher|wmi)\b/i.test(cleaned)) ||
    /\bwmic(?:\.exe)?\s+process\b/i.test(cleaned) ||
    /['"]wmic(?:\.exe)?['"]\s*,\s*['"]process['"]/i.test(cleaned)
  ) {
    return 'Enumerating host processes (Win32_Process / wmic process) via bash or script is prohibited.';
  }

  const assignments = collectScriptVariableAssignments(cleaned);
  const masked = maskStringLiterals(cleaned);
  const exprOpts = { isPowerShell };
  const hostRepoCtx = buildHostRepoGuardContext(options);

  const repoSourceHit = detectHostRepoSourceAccessInScriptContent(
    cleaned,
    assignments,
    masked,
    baseCwd,
    effectiveCwd,
    isPowerShell,
    hostRepoCtx
  );
  if (repoSourceHit) return repoSourceHit;

  const checkTraversalExpr = (expr: string | undefined): string | null => {
    if (!expr) return null;
    if (HOST_PACKAGE_DIR_PATTERN.test(expr)) {
      return 'Searching host package directories (site-packages/node_modules) is prohibited. Rely on tool schemas and workspace files instead.';
    }
    const staticPaths = resolveStaticHostExprPaths(expr, assignments, effectiveCwd, isPowerShell);
    if (
      staticPaths &&
      staticPaths.length > 0 &&
      staticPaths.every(
        (p) =>
          !isRestrictedSecretPath(p, effectiveCwd) &&
          (isAllowlistedHostReadPath(p) || (hostRepoCtx !== null && isInsideAllowlistDirs(p, hostRepoCtx.allowRoots)))
      )
    ) {
      return null;
    }
    const extHit = findExternalPathInScriptExpression(expr, assignments, baseCwd, effectiveCwd, exprOpts);
    if (extHit) {
      if (HOST_PACKAGE_DIR_PATTERN.test(extHit)) {
        return 'Searching host package directories (site-packages/node_modules) is prohibited. Rely on tool schemas and workspace files instead.';
      }
      return `Traversing host directory "${extHit}" outside active workspace via script is prohibited.`;
    }
    return null;
  };

  // 2. Python / Node directory traversal calls
  const pyWalkHit = scanScriptCalls(
    cleaned,
    masked,
    /(?:\bos\.(?:walk|scandir)|\bglob\.(?:glob|iglob)|\b(?:fs(?:\.promises)?\.)?globSync)\s*\(/g,
    (_m, _openIdx, args, positional) =>
      checkTraversalExpr(extractKeywordArg(args, /^(?:top|path|pathname)\s*=\s*([\s\S]+)$/) ?? positional[0])
  );
  if (pyWalkHit) return pyWalkHit;

  const rglobHit = scanScriptCalls(cleaned, masked, /\.(?:rglob|glob)\s*\(/g, (m) =>
    checkTraversalExpr(extractReceiverExprBeforeDot(cleaned, masked, m.index))
  );
  if (rglobHit) return rglobHit;

  const nodeReaddirHit = scanScriptCalls(
    cleaned,
    masked,
    /\b(?:fs(?:\.promises)?\.)?(?:readdirSync|readdir)\s*\(/g,
    (_m, _openIdx, args, positional) =>
      args.some((a) => /\brecursive\s*:\s*true\b/.test(a)) || HOST_PACKAGE_DIR_PATTERN.test(positional[0] ?? '')
        ? checkTraversalExpr(positional[0])
        : null
  );
  if (nodeReaddirHit) return nodeReaddirHit;

  // 3. PowerShell Get-ChildItem / gci targeting paths outside workspace or ~
  if (isPowerShell || /\b(?:Get-ChildItem|gci)\b/i.test(cleaned)) {
    return forEachPowerShellSegment(cleaned, ({ cmdLow, args }) => {
      if (cmdLow !== 'get-childitem' && cmdLow !== 'gci') return null;
      for (const t of extractPowerShellCmdletPathArgs(args, 'list')) {
        if (/^(?:cert|alias|function|variable|wsman):/i.test(t)) continue;
        const hit = checkTraversalExpr(t);
        if (hit) return hit;
      }
      return null;
    });
  }

  return null;
}

function collectEscapedMsysJoinedCandidates(tokens: readonly string[]): string[] {
  const joined: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    if (cur.startsWith('/') && cur.endsWith('\\') && i + 1 < tokens.length) {
      let acc = cur.slice(0, -1);
      let j = i + 1;
      while (j < tokens.length) {
        const piece = tokens[j];
        if (piece.endsWith('\\') && j + 1 < tokens.length) {
          acc += ` ${piece.slice(0, -1)}`;
          j++;
        } else {
          acc += ` ${piece}`;
          break;
        }
      }
      joined.push(acc);
      i = j;
    }
  }
  return joined;
}

function detectHostSearchInCommand(
  command: string,
  baseCwd: string,
  options?: HostSearchGuardOptions
): string | null {
  const hostRepoCtx = buildHostRepoGuardContext(options);

  return visitShellCommandSegments(
    command,
    baseCwd,
    ({ cmdTok, cmdName, expandedArgs, effectiveCwd, rawEffectiveCwd, inlineCode, scriptPath, scriptContent }) => {
      if (inlineCode) {
        const inlineHit = detectHostSearchInScriptContent(inlineCode, baseCwd, effectiveCwd, cmdName, options);
        if (inlineHit) return inlineHit;
      }
      if (scriptContent) {
        const fileHit = detectHostSearchInScriptContent(scriptContent, baseCwd, effectiveCwd, scriptPath, options);
        if (fileHit) return fileHit;
      }

      if (cmdName === 'wmic' && expandedArgs.some((a) => a.toLowerCase() === 'process')) {
        return 'Enumerating host processes (wmic process) via bash is prohibited.';
      }
      if (
        (cmdName === 'get-ciminstance' || cmdName === 'gcim' || cmdName === 'get-wmiobject' || cmdName === 'gwmi') &&
        expandedArgs.some((a) => /\bwin32_process\b/i.test(a))
      ) {
        return `Enumerating host processes (${cmdName} Win32_Process) via bash is prohibited.`;
      }

      const isSearchTool = SEARCH_TOOL_NAMES.has(cmdName) || cmdName === 'select-string' || cmdName === 'sls';

      if (hostRepoCtx) {
        const checkRepoCand = (cand: string) =>
          detectProtectedHostRepoSourcePath(cand, baseCwd, effectiveCwd, hostRepoCtx, isSearchTool);
        // 1. Check effectiveCwd itself (blocks `cd "<repo>/server/src/vn"` and searching `<repo>`/`<repo>/server`)
        const cwdHit = checkRepoCand(effectiveCwd);
        if (cwdHit) return cwdHit;

        if (cmdTok) {
          const cmdTokHit = scanTokenPathCandidates(cmdTok, checkRepoCand);
          if (cmdTokHit) return cmdTokHit;
        }
        for (const arg of expandedArgs) {
          const argHit = scanTokenPathCandidates(arg, checkRepoCand);
          if (argHit) return argHit;
        }
        for (const msysJoined of collectEscapedMsysJoinedCandidates(expandedArgs)) {
          const msysHit = checkRepoCand(msysJoined);
          if (msysHit) return msysHit;
        }
      }

      if (SEARCH_TOOL_NAMES.has(cmdName)) {
        const posixEffectiveCwd = effectiveCwd.replace(/\\/g, '/');
        if (
          HOST_PACKAGE_DIR_PATTERN.test(effectiveCwd) ||
          HOST_PACKAGE_DIR_PATTERN.test(posixEffectiveCwd) ||
          HOST_PACKAGE_DIR_PATTERN.test(rawEffectiveCwd) ||
          expandedArgs.some((a) => HOST_PACKAGE_DIR_PATTERN.test(a))
        ) {
          return 'Searching host package directories (site-packages/node_modules) is prohibited. Rely on tool schemas and workspace files instead.';
        }
      }
      return null;
    }
  );
}

/**
 * Block shell searches/listings against host package/runtime directories
 * (site-packages/dist-packages/global node_modules), host Paper Cup source directories,
 * host process enumeration, or out-of-workspace traversal inside local scripts / inline code.
 */
export function detectBlockedHostSearchCommand(
  command: string,
  cwd?: string,
  options?: HostSearchGuardOptions
): string | null {
  if (!command || typeof command !== 'string') return null;
  const baseCwd = cwd ? path.resolve(cwd) : process.cwd();
  return detectHostSearchInCommand(command, baseCwd, options);
}

function isShellFlag(tok: string): boolean {
  return tok.startsWith('-') || tok.startsWith('//') || /^\/[A-Za-z?]$/.test(tok);
}

function extractShellRedirectionTargets(seg: string): { targets: string[]; stripped: string } {
  const targets: string[] = [];
  let stripped = '';
  let quote: '"' | "'" | null = null;
  const n = seg.length;
  for (let i = 0; i < n; i++) {
    const ch = seg[i];
    if (quote) {
      stripped += ch;
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < n) {
        stripped += seg[++i];
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      stripped += ch;
      continue;
    }
    // Skip process substitution `>(...)` so it isn't misread as file redirection
    if (ch === '>' && i + 1 < n && seg[i + 1] === '(') {
      stripped += ch;
      continue;
    }
    // Match unquoted [fd|&]>(>)? <target>
    const isRedirStart =
      ch === '>' ||
      ((ch === '&' || (ch >= '0' && ch <= '9')) &&
        i + 1 < n &&
        seg[i + 1] === '>' &&
        (i === 0 || /[ \t\r\n;|&(]/.test(seg[i - 1])));
    if (isRedirStart) {
      let j = ch === '>' ? i + 1 : i + 2;
      if (j < n && seg[j] === '>') j++;
      while (j < n && /[ \t\r\n]/.test(seg[j])) j++;
      if (j < n && seg[j] === '&') {
        // fd duplication like 2>&1
        j++;
        while (j < n && /[0-9-]/.test(seg[j])) j++;
        stripped += ' ';
        i = j - 1;
        continue;
      }
      let target = '';
      if (j < n && (seg[j] === '"' || seg[j] === "'")) {
        const q = seg[j++];
        while (j < n && seg[j] !== q) {
          if (seg[j] === '\\' && q === '"' && j + 1 < n) {
            target += seg[++j];
          } else {
            target += seg[j];
          }
          j++;
        }
        if (j < n && seg[j] === q) j++;
      } else {
        while (j < n && !/[ \t\r\n;|&<>()]/.test(seg[j])) {
          target += seg[j++];
        }
      }
      if (target) targets.push(target);
      stripped += ' ';
      i = j - 1;
      continue;
    }
    stripped += ch;
  }
  return { targets, stripped: stripped.trim() };
}

const DELETE_TARGET_CMDS = new Set(['rm', 'rmdir', 'remove-item', 'del', 'erase']);
const PS_CONTENT_CMDS = new Set(['set-content', 'add-content', 'out-file', 'new-item']);
const XARGS_VALUE_FLAGS = new Set(['-n', '-P', '-I', '-L', '-d', '-s', '-E', '-a', '--max-args', '--max-procs', '--replace', '--delimiter', '--arg-file']);

export interface ExtractedBashWriteTarget {
  raw: string;
  expanded: string;
  resolved: string;
  kind: 'write' | 'delete_or_move';
  sourceBasenames?: string[];
}

function buildFindPathCandidates(bases: readonly string[], namePatterns: readonly string[]): string[] {
  if (namePatterns.length === 0) return [...bases];
  const hints: string[] = [];
  for (const b of bases) {
    const cleanBase = b.replace(/[\\/]+$/, '');
    for (const pat of namePatterns) {
      hints.push(cleanBase === '.' ? pat : `${cleanBase}/${pat}`, cleanBase === '.' ? `**/${pat}` : `${cleanBase}/**/${pat}`);
    }
  }
  return hints;
}

function parseFindArgs(
  args: readonly string[],
  opts: { includePathPatterns?: boolean; expand?: (a: string) => string[] } = {}
): { startDirs: string[]; namePatterns: string[]; hasDelete: boolean; execSubcmds: string[][] } {
  const expand = opts.expand ?? ((a: string) => [a]);
  const startDirs: string[] = [];
  const namePatterns: string[] = [];
  const execSubcmds: string[][] = [];
  let hasDelete = false;
  let seenExpr = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const low = a.toLowerCase();
    if (!seenExpr && !a.startsWith('-') && a !== '!' && a !== '(' && a !== ',') {
      startDirs.push(...expand(a));
      continue;
    }
    seenExpr = true;
    if (low === '-delete') {
      hasDelete = true;
    } else if (
      (low === '-name' || low === '-iname' || (opts.includePathPatterns && (low === '-path' || low === '-ipath'))) &&
      i + 1 < args.length
    ) {
      namePatterns.push(...expand(args[++i]));
    } else if (low === '-exec' || low === '-execdir' || low === '-ok' || low === '-okdir') {
      const sub: string[] = [];
      i++;
      while (i < args.length && args[i] !== ';' && args[i] !== '\\;' && args[i] !== '+') {
        sub.push(args[i++]);
      }
      if (sub.length > 0) execSubcmds.push(sub);
    }
  }
  return { startDirs, namePatterns, hasDelete, execSubcmds };
}

function derivePipeHintPaths(
  cmdName: string,
  args: string[],
  vars: Map<string, string>,
  loopVars: Map<string, string[]>
): string[] {
  const expandArg = (a: string) => expandShellToken(a, vars, loopVars);
  if (cmdName === 'find') {
    const { startDirs, namePatterns } = parseFindArgs(args, { includePathPatterns: true, expand: expandArg });
    return buildFindPathCandidates(startDirs.length ? startDirs : ['.'], namePatterns);
  }
  if (cmdName === 'echo' || cmdName === 'printf' || cmdName === 'ls' || cmdName === 'dir') {
    return args.filter((a) => !isShellFlag(a)).flatMap((a) => expandArg(a));
  }
  return [];
}

function collectBashWriteTargets(command: string, baseCwd: string, out: ExtractedBashWriteTarget[]): void {
  const pushTarget = (
    rawTarget: string,
    kind: 'write' | 'delete_or_move',
    effectiveCwd: string,
    vars: Map<string, string>,
    loopVars: Map<string, string[]>,
    sourceBasenames?: string[]
  ): void => {
    const cleaned = rawTarget.trim().replace(/^['"]|['"]$/g, '');
    if (!cleaned) return;
    for (const expanded of expandShellToken(cleaned, vars, loopVars)) {
      if (!expanded || SAFE_REDIRECT_TARGETS.has(expanded.toLowerCase())) continue;
      out.push({
        raw: rawTarget,
        expanded,
        resolved: normalizeShellPath(expanded, effectiveCwd),
        kind,
        ...(sourceBasenames && sourceBasenames.length ? { sourceBasenames } : {}),
      });
    }
  };

  walkShellSegmentsRecursive(command, baseCwd, baseCwd, new Map(), new Map(), 0, {
    createState: () => ({ prevPipeHints: [] as string[] }),
    onEmptySegment: (state) => {
      state.prevPipeHints = [];
    },
    onRedirTargets: (targets, effectiveCwd, vars, loopVars) => {
      for (const target of targets) pushTarget(target, 'write', effectiveCwd, vars, loopVars);
      return null;
    },
    onSegment: ({ pipedFromPrev, parsed, vars, loopVars, effectiveCwd, setEffectiveCwd, recurse }, state) => {
      const { cmdName, args } = parsed;
      const currentPipeHints = derivePipeHintPaths(cmdName, args, vars, loopVars);
      const push = (rawTarget: string, kind: 'write' | 'delete_or_move', sourceBasenames?: string[]) =>
        pushTarget(rawTarget, kind, effectiveCwd, vars, loopVars, sourceBasenames);

      // Handle `xargs [flags] <subcmd> [subargs...]` by feeding piped hints into `<subcmd>`
      if (cmdName === 'xargs') {
        let replaceToken: string | null = null;
        let i = 0;
        while (i < args.length) {
          const a = args[i];
          if (a === '--') {
            i++;
            break;
          }
          if ((a === '-I' || a === '--replace') && i + 1 < args.length) {
            replaceToken = args[++i];
          } else if (a.startsWith('-I') && a.length > 2) {
            replaceToken = a.slice(2);
          } else if (a.startsWith('--replace=')) {
            replaceToken = a.slice('--replace='.length);
          } else if (XARGS_VALUE_FLAGS.has(a)) {
            i++;
          } else if (!a.startsWith('-')) {
            break;
          }
          i++;
        }
        const subTokens = args.slice(i);
        if (subTokens.length > 0) {
          const fedHints = pipedFromPrev && state.prevPipeHints.length > 0 ? state.prevPipeHints : [];
          const rebuiltTokens =
            replaceToken && fedHints.length > 0
              ? subTokens.flatMap((t) =>
                  t.includes(replaceToken!) ? fedHints.map((h) => t.split(replaceToken!).join(h)) : [t]
                )
              : [...subTokens, ...fedHints];
          recurse(quoteShellArgs(rebuiltTokens));
        }
        state.prevPipeHints = currentPipeHints;
        return null;
      }

      state.prevPipeHints = currentPipeHints;

      if (applyShellVarAndLoopCommand(cmdName, args, vars, loopVars)) return null;

      const nestedWrapper = extractNestedShellWrapperCommand(cmdName, args);
      if (nestedWrapper) {
        recurse(nestedWrapper);
        return null;
      }

      const cdTarget = resolveCdCommandTarget(cmdName, args, vars, effectiveCwd);
      if (cdTarget) {
        setEffectiveCwd(cdTarget.resolved);
        return null;
      }

      if (cmdName === 'find') {
        const { startDirs, namePatterns, hasDelete, execSubcmds } = parseFindArgs(args);
        const findCandidates = buildFindPathCandidates(startDirs.length ? startDirs : ['.'], namePatterns);
        if (hasDelete) {
          for (const cand of findCandidates) push(cand, 'delete_or_move');
        }
        for (const sub of execSubcmds) {
          const expandedSub = sub.flatMap((tok) =>
            tok.includes('{}') ? findCandidates.map((c) => tok.split('{}').join(c)) : [tok]
          );
          recurse(quoteShellArgs(expandedSub));
        }
        return null;
      }

      if (PS_CONTENT_CMDS.has(cmdName)) {
        for (const t of extractPowerShellCmdletPathArgs(args, 'single')) push(t, 'write');
        return null;
      }

      if (DELETE_TARGET_CMDS.has(cmdName)) {
        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          const low = a.toLowerCase();
          if ((low === '-path' || low === '-literalpath') && i + 1 < args.length) push(args[++i], 'delete_or_move');
          else if (!isShellFlag(a)) push(a, 'delete_or_move');
        }
        return null;
      }

      if (MUTATING_ALL_TARGET_CMDS.has(cmdName)) {
        for (const a of args) if (!isShellFlag(a)) push(a, 'write');
        return null;
      }

      if (cmdName === 'truncate') {
        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          if ((a === '-s' || a === '--size' || a === '-r' || a === '--reference') && i + 1 < args.length) i++;
          else if (!isShellFlag(a)) push(a, 'write');
        }
        return null;
      }

      if (cmdName === 'sed') {
        let inPlace = false;
        let hasScriptFlag = false;
        const positional: string[] = [];
        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          if (a === '--in-place' || a.startsWith('--in-place=') || /^-[A-Za-z]*i/.test(a)) {
            inPlace = true;
          } else if (a === '-e' || a === '--expression' || a === '-f' || a === '--file') {
            hasScriptFlag = true;
            if (i + 1 < args.length) i++;
          } else if (a.startsWith('--expression=') || a.startsWith('--file=')) {
            hasScriptFlag = true;
          } else if (!isShellFlag(a)) {
            positional.push(a);
          }
        }
        if (inPlace) {
          const fileTargets = hasScriptFlag || positional.length < 2 ? positional : positional.slice(1);
          for (const t of fileTargets) push(t, 'write');
        }
        return null;
      }

      if (MUTATING_DEST_CMDS.has(cmdName)) {
        const isMove = cmdName === 'mv' || cmdName === 'move' || cmdName === 'move-item';
        const positional: string[] = [];
        let explicitDest: string | null = null;
        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          const low = a.toLowerCase();
          if ((a === '-t' || a === '--target-directory' || low === '-destination') && i + 1 < args.length) {
            explicitDest = args[++i];
          } else if (a.startsWith('--target-directory=')) {
            explicitDest = a.slice('--target-directory='.length);
          } else if ((low === '-path' || low === '-literalpath') && i + 1 < args.length) {
            positional.push(args[++i]);
          } else if (!isShellFlag(a)) {
            positional.push(a);
          }
        }

        const dest = explicitDest ?? (positional.length >= 2 ? positional[positional.length - 1] : null);
        const srcs = explicitDest !== null ? positional : positional.slice(0, -1);
        if (dest !== null) {
          const basenames = srcs
            .flatMap((s) => expandShellToken(s.trim().replace(/^['"]|['"]$/g, ''), vars, loopVars))
            .map((exp) => {
              const base = path.basename(exp.replace(/[\\/]+$/, ''));
              return base && base !== '.' && base !== '..' ? base : '';
            })
            .filter(Boolean);
          push(dest, isMove ? 'delete_or_move' : 'write', basenames);
          if (isMove) {
            for (const src of srcs) push(src, 'delete_or_move');
          }
        }
        return null;
      }

      if (cmdName === 'mklink') {
        const linkArg = args.find((a) => !isShellFlag(a));
        if (linkArg) push(linkArg, 'write');
        return null;
      }

      if (cmdName === 'dd') {
        for (const a of args) if (/^of=/i.test(a)) push(a.slice(3), 'write');
        return null;
      }

      if (cmdName === 'tar' || cmdName === 'unzip') {
        for (let i = 0; i < args.length; i++) {
          if ((args[i] === '-C' || args[i] === '-d') && i + 1 < args.length) push(args[++i], 'write');
        }
        return null;
      }

      if (isPythonCmdName(cmdName) || cmdName === 'node' || cmdName === 'ruby' || cmdName === 'perl') {
        const inlineCode = extractInlineInterpreterCode(cmdName, args);
        if (inlineCode && INLINE_SCRIPT_MUTATION_RE.test(inlineCode)) {
          for (const candidate of extractInlineScriptPathCandidates(inlineCode, cmdName)) push(candidate, 'write');
        }
      }
      return null;
    },
  });
}

const INLINE_MUT_COMMON_PARTS = [
  `\\bopen\\s*\\(\\s*(?:[^,()]|\\([^()]*\\))+,\\s*['"][rwbxatU+]*[wxa+][rwbxatU+]*['"]`,
  `\\bopen\\s*\\(\\s*(?:[^()]|\\([^()]*\\))*,\\s*mode\\s*=\\s*['"][rwbxatU+]*[wxa+][rwbxatU+]*['"]`,
  `\\bos\\.(?:remove|unlink|replace|rename|mkdir|makedirs|rmdir)\\s*\\(`,
  `\\b(?:writeFileSync|writeFile|appendFileSync|appendFile|renameSync|rename|rmSync|rm|unlinkSync|unlink|mkdirSync|mkdir|createWriteStream)\\s*\\(`,
  `\\bFile\\.(?:write|delete|unlink|rename)\\b`,
  `\\bopen\\s*\\(\\s*(?:[^,()]|\\([^()]*\\))+,\\s*['"]\\s*>>?`,
];
const INLINE_MUT_COPY_PARTS = [
  `\\bshutil\\.(?:copy\\w*|move|rmtree)\\s*\\(`,
  `\\b(?:copyFileSync|copyFile|cpSync)\\s*\\(`,
];

const INLINE_SCRIPT_MUTATION_RE = new RegExp(
  `(?:${[...INLINE_MUT_COMMON_PARTS, ...INLINE_MUT_COPY_PARTS, `\\.(?:write_text|write_bytes|unlink|rmdir|mkdir|replace|rename)\\s*\\(`].join('|')})`,
  'i'
);

// Same as INLINE_SCRIPT_MUTATION_RE except `.replace(` (which may be a read-only 2+ arg `str.replace(a, b)`).
// Note: `.rename(` stays in this regex so aliased `fs.rename(a, b, cb)` remains conservatively guarded.
const INLINE_NON_REPLACE_MUTATION_RE = new RegExp(
  `(?:${[...INLINE_MUT_COMMON_PARTS, ...INLINE_MUT_COPY_PARTS, `\\.(?:write_text|write_bytes|unlink|rmdir|mkdir|rename)\\s*\\(`].join('|')})`,
  'i'
);

const INLINE_NON_COPY_MUTATION_RE = new RegExp(
  `(?:${[
    ...INLINE_MUT_COMMON_PARTS,
    `\\.(?:write_text|write_bytes|unlink|rmdir|mkdir|replace|rename)\\s*\\(`,
    `\\bshutil\\.(?:copyfileobj|move|rmtree)\\s*\\(`,
    `\\b(?:eval|exec|compile|getattr|setattr|__import__|system|popen|spawn|execSync|execFileSync)\\s*\\(`,
  ].join('|')})`,
  'i'
);

const INLINE_COPY_CALL_RE =
  /(?:\bshutil\.(?:copy|copy2|copyfile|copytree)|\b(?:fs(?:\.promises)?\.)?(?:copyFileSync|copyFile|cpSync))\s*\(/g;

const SAFE_COPY_DST_IDENTIFIERS = new Set([
  'os', 'path', 'posixpath', 'ntpath', 'pathlib', 'Path', 'PurePath', 'str',
  'join', 'dirname', 'basename', 'abspath', 'normpath', 'expanduser', 'homedir', 'home', 'resolve',
  'process', 'env', 'environ', 'get', 'True', 'False', 'None', 'true', 'false', 'null', 'undefined',
]);

const INLINE_HOME_DIR_EXPR_RE =
  /(?:expanduser\s*\(\s*['"]~|Path\.home\s*\(|os\.homedir\s*\(|process\.env\.(?:HOME|USERPROFILE)\b|os\.environ(?:\.get)?\s*[\[(]\s*['"](?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)['"]|\$\{?env:(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)\}?|\[(?:System\.)?Environment\]::GetFolderPath\s*\()/i;

function extractInlineInterpreterCode(cmdName: string, args: string[]): string | null {
  const pyOrNode = parsePythonOrNodeArgs(cmdName, args);
  if (pyOrNode !== null) return pyOrNode.inlineCode ?? null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--' || !a.startsWith('-')) break;
    if (a === '-e' && i + 1 < args.length) return args[i + 1];
  }
  return null;
}

function skipQuotedLiteral(code: string, startIdx: number): number {
  const quote = code[startIdx];
  const isTriple =
    (quote === "'" || quote === '"') &&
    code[startIdx + 1] === quote &&
    code[startIdx + 2] === quote;
  let i = startIdx + (isTriple ? 3 : 1);
  while (i < code.length) {
    if (code[i] === '\\') {
      i += 2;
      continue;
    }
    if (isTriple) {
      if (code[i] === quote && code[i + 1] === quote && code[i + 2] === quote) {
        return i + 3;
      }
    } else if (code[i] === quote) {
      return i + 1;
    }
    i++;
  }
  return code.length;
}

function splitTopLevel(
  src: string,
  isDelim: (ch: string) => boolean,
  opts: { keepEmpty?: boolean; alwaysIncludeTail?: boolean } = {}
): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipQuotedLiteral(src, i) - 1;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && isDelim(ch)) {
      const part = src.slice(start, i).trim();
      if (part || opts.keepEmpty) parts.push(part);
      start = i + 1;
    }
  }
  const tail = src.slice(start).trim();
  if (opts.alwaysIncludeTail || tail || (opts.keepEmpty && parts.length > 0)) {
    parts.push(tail);
  }
  return parts;
}

function splitTopLevelStatements(code: string): string[] {
  return splitTopLevel(code, (ch) => ch === ';' || ch === '\n');
}

export function findMatchingParenEnd(code: string, openParenIdx: number): number {
  let depth = 0;
  for (let i = openParenIdx; i < code.length; i++) {
    const ch = code[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipQuotedLiteral(code, i) - 1;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function splitTopLevelCommaArgs(inner: string): string[] {
  return splitTopLevel(inner, (ch) => ch === ',', { keepEmpty: true });
}

function extractCopyDestinationExpressions(code: string): string[] | null {
  if (INLINE_NON_COPY_MUTATION_RE.test(code)) return null;

  const assignments = collectScriptVariableAssignments(code);
  const codeForCallScan = maskStringLiterals(code);

  const dstExpressions: string[] = [];
  let matchCount = 0;
  INLINE_COPY_CALL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_COPY_CALL_RE.exec(codeForCallScan)) !== null) {
    matchCount++;
    const openParenIdx = m.index + m[0].length - 1;
    const closeParenIdx = findMatchingParenEnd(code, openParenIdx);
    if (closeParenIdx < 0) return null;

    const args = splitTopLevelCommaArgs(code.slice(openParenIdx + 1, closeParenIdx));
    if (args.length < 2 || args.some((a) => !a || a.startsWith('*') || a.startsWith('...'))) return null;

    let dstExpr = extractKeywordArg(args, /^dst\s*=\s*([\s\S]+)$/)?.trim() ?? null;
    if (dstExpr === null) {
      if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(args[1])) return null;
      dstExpr = args[1];
    }

    // Transitively resolve simple variable references in dstExpr; bail out if any identifier
    // or interpolated string cannot be cleanly resolved.
    const queue = [dstExpr];
    const seenExprs = new Set<string>();
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (seenExprs.has(cur)) continue;
      seenExprs.add(cur);
      dstExpressions.push(cur);

      // Bail out on Python f-strings or JS template interpolation inside destination expressions
      // so hidden interpolated paths cannot bypass conservative scanning.
      if (/\b[fF]['"]|`[^`]*\$\{/.test(cur)) return null;

      for (const ident of extractReferencedIdentifiers(cur, false)) {
        const bound = assignments.get(ident);
        if (bound && bound.length > 0) {
          for (const rhs of bound) queue.push(rhs);
          continue;
        }
        if (!SAFE_COPY_DST_IDENTIFIERS.has(ident)) return null;
      }
    }
  }

  return matchCount > 0 ? dstExpressions : null;
}

function extractAllInlineScriptPathCandidates(code: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    found.push(trimmed);
  };

  // Extract string literals that denote absolute, home-relative, UNC, MSYS, or env-expanded paths.
  for (const candidate of extractDecodedScriptStringLiterals(code)) {
    const looksExternal =
      hasValidDriveLetterPath(candidate) ||
      looksLikeWindowsUncPath(candidate) ||
      /^~(?:$|[\\/])/.test(candidate) ||
      /^\/(?:[A-Za-z]\/|etc\/|tmp\/|var\/|usr\/|home\/|Users\/|root\/)/.test(candidate) ||
      /\$(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)\b/i.test(candidate) ||
      /%(?:USERPROFILE|HOMEPATH|APPDATA|LOCALAPPDATA)%/i.test(candidate);
    if (looksExternal) {
      add(candidate);
    }
  }

  // Catch Path.home() / expanduser('~') / os.homedir() combined with file mutation calls even
  // when path segments are joined separately (e.g. Path.home() / '.papercup' / ...).
  if (INLINE_HOME_DIR_EXPR_RE.test(code)) {
    add('~');
  }
  return found;
}

const INLINE_DYNAMIC_ESCAPE_RE =
  /\b(?:eval|exec|compile|getattr|setattr|__import__|system|popen|spawn|execSync|execFileSync|copyfileobj)\s*\(/i;

function extractInlineMutationTargetExpressions(code: string, cmdName?: string): string[] | null {
  if (INLINE_DYNAMIC_ESCAPE_RE.test(code)) return null;
  if (cmdName && !isPythonCmdName(cmdName) && cmdName !== 'node') return null;

  const cleaned = stripScriptLineComments(code, cmdName);
  if (!cleaned.trim()) return null;
  const assignments = collectScriptVariableAssignments(cleaned);
  const masked = maskStringLiterals(cleaned);
  const rawTargets: string[] = [];
  let sawNonMutatingStringReplace = false;

  const isFsModuleReceiver = (receiver: string | undefined): boolean => {
    const trimmed = receiver?.trim();
    if (!trimmed) return false;
    if (/^(?:os|posix|nt|shutil|fs(?:\.promises)?)$/.test(trimmed)) return true;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
      if (new RegExp(`\\bimport\\s+(?:os|posix|nt|shutil)\\s+as\\s+${trimmed}\\b`).test(cleaned)) return true;
    }
    const bound = assignments.get(trimmed);
    return Boolean(
      bound?.some(
        (rhs) =>
          /^(?:os|posix|nt|shutil|fs(?:\.promises)?)$/.test(rhs.trim()) ||
          /\brequire\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)/.test(rhs)
      )
    );
  };

  visitScriptMutationTargets(
    cleaned,
    masked,
    assignments,
    {
      includeDotNetAndVbs: false,
      checkFsModuleReceiver: isFsModuleReceiver,
      onNonMutatingStringReplace: () => {
        sawNonMutatingStringReplace = true;
      },
    },
    (expr) => {
      const t = expr?.trim();
      if (t) rawTargets.push(t);
      return null;
    }
  );

  if (rawTargets.length === 0) {
    // If the script only triggered INLINE_SCRIPT_MUTATION_RE due to read-only 2+ arg
    // `str.replace(a, b)` calls (and has zero other mutation patterns), return [] so we do not
    // fall back to full-script path scanning and falsely flag read-only `sys.path.insert(...)`.
    if (sawNonMutatingStringReplace && !INLINE_NON_REPLACE_MUTATION_RE.test(cleaned)) {
      return [];
    }
    return null;
  }

  // Guard against unbound bare destination variables (e.g. `open(dst_ext, 'w')` or
  // `shutil.copyfile(ext, dst_ext)`): if any raw write target cannot be grounded in a
  // string literal or a tracked local assignment, bail out to conservative full-script scan.
  for (const target of rawTargets) {
    const trimmedTarget = target.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmedTarget) && !assignments.has(trimmedTarget)) {
      return null;
    }
    const interpIds = extractInterpolatedIdentifiers(trimmedTarget);
    if (interpIds.some((id) => !assignments.has(id) && !SAFE_COPY_DST_IDENTIFIERS.has(id))) {
      return null;
    }
  }

  // Transitively expand variable bindings (including f-string / template interpolations)
  // so indirect external path bindings like `d = 'E:/outside'; open(os.path.join(d, 'x'), 'w')`
  // are still captured while unrelated read-only paths like `sys.path.insert(0, ...)` are ignored.
  const expanded: string[] = [];
  const queue = [...rawTargets];
  const seen = new Set<string>();
  while (queue.length > 0 && expanded.length < 128) {
    const cur = queue.shift()!;
    if (!cur || seen.has(cur)) continue;
    seen.add(cur);
    expanded.push(cur);

    enqueueBoundIdentifiers(cur, assignments, queue, seen);
  }
  return expanded;
}

function collectUniqueScriptPaths(exprs: readonly string[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const expr of exprs) {
    for (const candidate of extractAllInlineScriptPathCandidates(expr)) {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        found.push(candidate);
      }
    }
  }
  return found;
}

function extractInlineScriptPathCandidates(code: string, cmdName?: string): string[] {
  // Pure copy-only scripts are strictly governed by `extractCopyDestinationExpressions`
  // so unbound destination tricks like `shutil.copyfile(ext, dst_ext)` stay conservatively blocked.
  const targetExprs = !INLINE_NON_COPY_MUTATION_RE.test(code)
    ? extractCopyDestinationExpressions(code)
    : extractInlineMutationTargetExpressions(code, cmdName);
  return targetExprs !== null ? collectUniqueScriptPaths(targetExprs) : extractAllInlineScriptPathCandidates(code);
}

/**
 * Quote-aware shell parser extracting all heuristic write/delete/move targets from a bash command,
 * tracking variable assignments (`VAR=`, `export`/`declare`/`for`), `cd`/`pushd`/`Set-Location`,
 * brace expansions, subshells/command substitutions, nested shell wrappers, `find -delete/-exec`, and `xargs`.
 */
export function extractBashWriteTargets(command: string, cwd: string): ExtractedBashWriteTarget[] {
  if (!command || typeof command !== 'string' || !cwd) return [];
  const out: ExtractedBashWriteTarget[] = [];
  collectBashWriteTargets(command, path.resolve(cwd), out);
  return out;
}

/**
 * Block bash commands that write, copy, move, delete, or redirect files outside the active workspace,
 * including writes/deletes/moves inside invoked local script files or inline interpreter code.
 * External patch exports must go through vn_writeback / vn_repack rather than raw bash.
 */
export function detectBlockedExternalWriteCommand(command: string, cwd: string): string | null {
  if (!command || typeof command !== 'string' || !cwd) return null;
  for (const target of extractBashWriteTargets(command, cwd)) {
    if (!isPathInsideWorkspace(target.resolved, cwd)) {
      return `Writing or mutating path "${target.raw}" outside active workspace via bash is prohibited. Keep temporary files inside .papercup/tmp/ and use vn_writeback / vn_repack for external patch output.`;
    }
  }
  const baseCwd = path.resolve(cwd);
  return visitShellCommandSegments(
    command,
    baseCwd,
    ({ cmdName, expandedArgs, effectiveCwd, inlineCode, scriptPath, scriptContent }) => {
      if (inlineCode && (cmdName === 'powershell' || cmdName === 'pwsh' || isPythonCmdName(cmdName) || cmdName === 'node')) {
        const inlineHit = detectExternalWriteInScriptContent(inlineCode, baseCwd, effectiveCwd, cmdName, expandedArgs);
        if (inlineHit) return inlineHit;
      }
      if (scriptContent) {
        const fileHit = detectExternalWriteInScriptContent(
          scriptContent,
          baseCwd,
          effectiveCwd,
          scriptPath,
          expandedArgs
        );
        if (fileHit) return fileHit;
      }
      return null;
    }
  );
}

function isAllowlistedToolsBinaryToken(rawTok: string, effectiveCwd: string): boolean {
  const cleaned = rawTok.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || !/\.exe$/i.test(cleaned)) return false;
  const resolved = normalizeShellPath(cleaned, effectiveCwd);
  if (isRestrictedSecretPath(resolved, effectiveCwd)) return false;
  return isAllowlistedToolsPath(resolved);
}

/**
 * Block launching game executables / batch launchers or killing/spawning host processes
 * via bash CLI, inline code, or invoked local workspace script files.
 */
export function detectBlockedProcessControlCommand(command: string, cwd?: string): string | null {
  if (!command || typeof command !== 'string') return null;
  return visitShellCommandSegments(command, cwd, ({ cmdTok, cmdName, args, effectiveCwd, inlineCode, scriptPath, scriptContent }) => {
    if (inlineCode) {
      const inlineHit = detectProcessControlInScriptContent(inlineCode, cmdName);
      if (inlineHit) return inlineHit;
    }
    if (scriptContent) {
      const fileHit = detectProcessControlInScriptContent(scriptContent, scriptPath);
      if (fileHit) return fileHit;
    }

    if (!cmdTok) return null;
    const base = cmdBasename(cmdTok);

    if (PROCESS_KILL_CMDS.has(cmdName)) {
      return `Terminating host processes via "${cmdTok}" is prohibited.`;
    }
    if (PROCESS_LAUNCH_CMDS.has(cmdName)) {
      return `Launching applications or GUI processes via "${cmdTok}" is prohibited. Use static analysis and deterministic checks instead.`;
    }
    if (cmdName === 'mklink') {
      return 'Launching executables, batch scripts, or mklink via bash is prohibited. Use static analysis and deterministic verification instead.';
    }

    if (cmdName === 'cmd') {
      const joined = args.join(' ');
      if (/\b(?:start|mklink)\b/i.test(joined)) {
        return 'Launching executables, batch scripts, or mklink via cmd is prohibited. Use static analysis and deterministic verification instead.';
      }
      const exeMatches = joined.match(/[^ \t\r\n"';&|]+\.(?:bat|cmd|exe|msi|vbs)\b/gi) ?? [];
      for (const m of exeMatches) {
        const mBase = cmdBasename(m);
        if (
          /\.(?:bat|cmd|msi|vbs)$/i.test(mBase) ||
          (!SAFE_CLI_BASENAMES.has(mBase) && !isAllowlistedToolsBinaryToken(m, effectiveCwd))
        ) {
          return 'Launching executables, batch scripts, or mklink via cmd is prohibited. Use static analysis and deterministic verification instead.';
        }
      }
      return null;
    }

    if (
      /\.(?:exe|bat|cmd|msi|vbs)$/i.test(base) &&
      !SAFE_CLI_BASENAMES.has(base) &&
      !isAllowlistedToolsBinaryToken(cmdTok, effectiveCwd)
    ) {
      return `Executing "${cmdTok}" via bash is prohibited. Do not launch game executables or batch scripts directly.`;
    }

    return null;
  });
}

/**
 * Block bash heredocs (<<EOF / <<'EOF') which silently truncate under Windows Git Bash
 * and bypass workspace write tooling. Quote-aware so bit-shifts inside python -c "..." pass.
 */
export function detectBlockedBashHeredocCommand(command: string): string | null {
  if (!command || typeof command !== 'string' || !command.includes('<<')) return null;
  let quote: '"' | "'" | null = null;
  const ctxStack: Array<{ kind: 'arith' | 'cmdsub'; parenDepth: number }> = [];
  const n = command.length;
  for (let i = 0; i < n; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < n) i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '$' && i + 1 < n && command[i + 1] === '(') {
      if (i + 2 < n && command[i + 2] === '(') {
        ctxStack.push({ kind: 'arith', parenDepth: 0 });
        i += 2;
      } else {
        ctxStack.push({ kind: 'cmdsub', parenDepth: 0 });
        i += 1;
      }
      continue;
    }
    if (ctxStack.length > 0) {
      const top = ctxStack[ctxStack.length - 1];
      if (ch === '(') {
        top.parenDepth++;
        continue;
      }
      if (ch === ')') {
        if (top.kind === 'arith' && top.parenDepth === 0 && i + 1 < n && command[i + 1] === ')') {
          ctxStack.pop();
          i += 1;
        } else if (top.kind === 'cmdsub' && top.parenDepth === 0) {
          ctxStack.pop();
        } else if (top.parenDepth > 0) {
          top.parenDepth--;
        }
        continue;
      }
    }
    if (ch === '<' && i + 1 < n && command[i + 1] === '<') {
      if (i + 2 < n && command[i + 2] === '<') {
        i += 2; // skip <<< here-string
        continue;
      }
      const inArith = ctxStack.length > 0 && ctxStack[ctxStack.length - 1].kind === 'arith';
      if (inArith) {
        i++; // skip bit-shift operator inside $(( ... ))
        continue;
      }
      const tail = command.slice(i + 2);
      if (/^-?\s*(?:'[A-Za-z_][A-Za-z0-9_]*'|"[A-Za-z_][A-Za-z0-9_]*"|[A-Za-z_][A-Za-z0-9_]*)/.test(tail)) {
        return 'Bash heredocs (<<EOF) are prohibited on Windows/Git Bash because they can silently truncate. Use vn_run_script(runtime="python"|"node", script=...) for one-step multi-line scripts (or write a script under .papercup/tmp/ with write/edit).';
      }
      i++;
    }
  }
  return null;
}

const SECRET_ENV_VAR_PRINT_RE =
  /(?:\$\{?env:|\$(?:\{!?)?|%)(?:[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*)\}?/i;

const PS_ENV_LIST_CMDS = new Set(['get-childitem', 'gci', 'dir', 'ls', 'get-item', 'gi']);
const ENV_DUMP_MSG = 'Dumping process environment variables is prohibited.';

export function detectBlockedSecretCommand(command: string, cwd: string): string | null {
  if (!command || typeof command !== 'string') return null;
  const baseCwd = cwd ? path.resolve(cwd) : process.cwd();

  const checkPathCandidate = (
    rawCandidate: string,
    effectiveCwd: string,
    vars: Map<string, string>,
    loopVars: Map<string, string[]>
  ): string | null => {
    const stripped = rawCandidate.replace(/^['"]|['"]$/g, '').replace(/^[<>]+/, '').trim();
    if (!stripped) return null;
    for (const cand of expandShellToken(stripped, vars, loopVars)) {
      if (isRestrictedSecretPath(cand, effectiveCwd)) {
        return `Access to restricted credential path "${stripped}" is prohibited.`;
      }
    }
    return null;
  };

  return walkShellSegmentsRecursive(command, baseCwd, baseCwd, new Map(), new Map(), 0, {
    onCommand: (cmd) => {
      if (/[.~/\\$%].*\.papercup[\\/]+(?:config\.toml|auth\.json|credentials|translator\.json)/i.test(cmd)) {
        return 'Access to global .papercup credential configuration is prohibited.';
      }
      if (/(?:~|\$HOME|%USERPROFILE%|\$\{HOME\}|\$\{USERPROFILE\})[\\/]+(?:\.pi|\.ssh|\.aws|\.gnupg)\b/i.test(cmd)) {
        return 'Access to credential directories (.pi/.ssh/.aws/.gnupg) is prohibited.';
      }
      if (/(?:^|[ \t\r\n"'=/\\<>])\.env(?:\.[a-z0-9_-]+)?(?=$|[ \t\r\n"';&|<>])/i.test(cmd)) {
        const envMatches = cmd.match(/(?:^|[ \t\r\n"'=/\\<>])(\.env(?:\.[a-z0-9_-]+)?)(?=$|[ \t\r\n"';&|<>])/gi) ?? [];
        for (const m of envMatches) {
          const cleaned = m.replace(/^[ \t\r\n"'=/\\<>]+/, '').toLowerCase();
          if (!SAFE_ENV_TEMPLATE_NAMES.has(cleaned)) return `Access to ${cleaned} is prohibited.`;
        }
      }
      if (SECRET_ENV_VAR_PRINT_RE.test(cmd)) return 'Printing secret environment variables is prohibited.';
      if (/\[(?:System\.)?Environment\]::GetEnvironmentVariables/i.test(cmd)) return ENV_DUMP_MSG;
      return null;
    },
    onRedirTargets: (targets, effectiveCwd, vars, loopVars) => {
      for (const target of targets) {
        const hit = checkPathCandidate(target, effectiveCwd, vars, loopVars);
        if (hit) return hit;
      }
      return null;
    },
    onSegment: ({ segTokens, parsed, vars, loopVars, effectiveCwd, setEffectiveCwd, recurse }) => {
      const { cmdName, args, isEnvDump } = parsed;
      if (cmdName === 'printenv' || isEnvDump || (cmdName === 'set' && args.length === 0)) return ENV_DUMP_MSG;
      if (cmdName === 'export' || cmdName === 'declare' || cmdName === 'typeset') {
        const hasPrintFlag =
          cmdName === 'export'
            ? args.some((a) => a === '-p' || a === '--print')
            : args.some((a) => /^-[A-Za-z]*p/.test(a));
        if (args.length === 0 || hasPrintFlag || !args.some((a) => !a.startsWith('-'))) return ENV_DUMP_MSG;
      }
      if (PS_ENV_LIST_CMDS.has(cmdName) && args.some((a) => /^env:/i.test(a))) return ENV_DUMP_MSG;

      applyShellVarAndLoopCommand(cmdName, args, vars, loopVars);

      const nestedWrapper = extractNestedShellWrapperCommand(cmdName, args);
      if (nestedWrapper) {
        const hit = recurse(nestedWrapper);
        if (hit) return hit;
      }

      const cdTarget = resolveCdCommandTarget(cmdName, args, vars, effectiveCwd);
      const scanCwd = cdTarget ? cdTarget.resolved : effectiveCwd;
      if (cdTarget) setEffectiveCwd(scanCwd);

      for (const tok of segTokens) {
        const hit = scanTokenPathCandidates(tok, (cand) => checkPathCandidate(cand, scanCwd, vars, loopVars));
        if (hit) return hit;
      }
      return null;
    },
  });
}

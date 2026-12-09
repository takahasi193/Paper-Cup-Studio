/**
 * Deterministic architectural boundary, zero-cycle invariant, and refactor contract tests
 * for `server/src/`.
 *
 * Uses pure Node.js stdlib for static TypeScript import/cycle analysis (no external AST parser
 * dependencies) and enforces:
 * 1. Strict unidirectional layer boundaries (security, subagents, runtime, vn)
 * 2. Zero circular dependencies across ALL modules in `server/src/` (global 0-cycle invariant)
 * 3. Required modular subpackage structure (VN L0, Security split, Runtime, API helpers,
 *    VN Adapters registry + 6 providers, VN Smoke subpackage + standalone win32-driver.cs,
 *    Subagents dual-engine subpackage)
 * 4. Behavioral contracts for Unified `GameAdapterRegistry` (priority & filter isolation)
 *    and Dual-Engine `SubagentManager` / `BatchWorkerPool` routing.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_GAME_ADAPTER_PROVIDERS,
  GameAdapterRegistry,
  createDefaultGameAdapterRegistry,
  detectWorkspaceAdapters,
  resolveMatchCapabilities,
  resolveWorkspaceCapabilities,
  resolveWorkspaceProvider,
  type AdapterDetectionMatch,
  type GameAdapterProvider,
} from '../src/vn/adapters/registry.js';
import {
  RuntimeAssembler,
  SCRIPT_OVERLAY_MODES,
  UI_ASSET_MODES,
  assemblePostBuildRuntime,
  mergePostBuildPatchAssets,
  resolveWorkspaceFontFamily,
  runAdapterCommand,
  validateAdapterManifestDetailed,
  type ResolvedGameAdapter,
} from '../src/vn/adapter.js';
import { NSA_MANIFEST, RPA_MANIFEST, packDeltaXp3, repackNsa, repackRpa } from '../src/vn/archives.js';
import type { PatchArtifactEntry } from '../src/vn/patch-utils.js';
import { mergePatchIniSection } from '../src/vn/win32-proxy.js';
import {
  MAX_PRESERVED_CRASH_SANDBOXES,
  PRESERVED_SANDBOX_MARKER,
  prepareSmokeSandbox,
} from '../src/vn/smoke/sandbox.js';
import {
  BOOT_MAX_INTERACTION_STEPS,
  LiveSmokeController,
  MIN_SIMPLIFIED_ONLY_PROBE_CHARS,
  buildWin32LiveSmokeDriverScript,
  readUiLocalizeManifestMtimeMs,
  uiManifestContainsConfigAssets,
  type LiveSmokeDriverExitInfo,
  type LiveSmokeDriverFactory,
  type LiveSmokeDriverLaunchParams,
} from '../src/vn/smoke/live-controller.js';
import {
  ZH_SC_ONLY_PROBE_CHARS,
  auditAdapterFontCoverage as auditBaseAdapterFontCoverage,
  countSimplifiedOnlyProbeChars,
} from '../src/vn/fonts.js';
import { auditAdapterFontCoverage } from '../src/vn/oracles.js';
import { createSmokeVisionBridge } from '../src/agent/smoke-vision.js';
import { SmokeError } from '../src/vn/smoke/rules.js';
import { getWindowsSmokeDriverSource } from '../src/vn/smoke/win32-host.js';
import {
  DEFAULT_SMOKE_CONFIG,
  getSmokeConfigState,
  loadGlobalSmokeConfig,
  mergeSmokeConfig,
  normalizeSmokeConfig,
  saveGlobalSmokeConfig,
} from '../src/vn/smoke-config.js';
import { createApiRouter } from '../src/api/routes.js';
import { createVnTools } from '../src/agent/vn-tools.js';
import { runGuardedWorkspaceScript } from '../src/security/script-runner.js';
import { detectBlockedBashHeredocCommand } from '../src/security/shell-policy.js';
import {
  BatchWorkerPool,
  SubagentManager,
  SubagentTaskTracker,
  type SubagentStreamDeltaEvent,
  type SubagentTaskSummary,
  type SubagentUsageEvent,
} from '../src/subagents/subagent-manager.js';
import {
  ENGINEERING_STATUS_CACHE_TTL_MS,
  WORKBENCH_STATE_CACHE_TTL_MS,
  WorkspaceProjectionCache,
  type WorkbenchStateResult,
} from '../src/agent/workbench-facade.js';
import { workspaceKey } from '../src/agent/session-repository.js';
import { AgentService, AppError } from '../src/agent/agent-service.js';
import { config, getResolvedBashPath } from '../src/config.js';

const SERVER_SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url));
const REPO_ROOT = path.resolve(SERVER_SRC_ROOT, '../..');

type ImportKind = 'import' | 'reexport' | 'dynamic';

interface RawImport {
  specifier: string;
  line: number;
  kind: ImportKind;
}

interface ModuleEdge {
  from: string;
  to: string;
  specifier: string;
  line: number;
  kind: ImportKind;
}

interface DependencyGraph {
  files: string[];
  edges: ModuleEdge[];
  adjacency: Map<string, Set<string>>;
  edgeDetails: Map<string, ModuleEdge[]>;
}

interface Token {
  kind: 'ident' | 'string' | 'template' | 'regex' | 'number' | 'punct';
  value: string;
  line: number;
}

const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'of',
  'else',
  'do',
  'export',
  'default',
]);

const IMPORT_CLAUSE_BAIL_KEYWORDS = new Set([
  'const',
  'let',
  'var',
  'function',
  'class',
  'interface',
  'enum',
  'export',
  'import',
  'return',
  'if',
  'for',
  'while',
  'switch',
  'try',
  'throw',
]);

const LAYER_FORBIDDEN_IMPORTS: Readonly<Record<string, ReadonlySet<string>>> = {
  security: new Set(['vn', 'agent', 'subagents', 'api']),
  subagents: new Set(['agent', 'api']),
  runtime: new Set(['agent', 'subagents', 'api']),
  vn: new Set(['agent', 'subagents', 'api', 'security']),
};

const REQUIRED_MODULAR_TS_MODULES: readonly string[] = [
  // Phase 1: L0 foundations, security split, runtime primitives, API helpers
  'vn/fs-safe.ts',
  'vn/encoding.ts',
  'vn/types.ts',
  'security/redaction.ts',
  'security/path-guard.ts',
  'security/shell-policy.ts',
  'security/script-runner.ts',
  'runtime/message-queue.ts',
  'runtime/compaction.ts',
  'runtime/image-attachments.ts',
  'runtime/reasoning-effort-fallback.ts',
  'api/http-helpers.ts',
  // Phase 2A: Unified GameAdapter provider registry + 6 providers
  'vn/adapters/types.ts',
  'vn/adapters/registry.ts',
  'vn/adapters/providers/v2-manifest.ts',
  'vn/adapters/providers/builtin-archives.ts',
  'vn/adapters/providers/rpgmaker.ts',
  'vn/adapters/providers/rgss.ts',
  'vn/adapters/providers/unity.ts',
  'vn/adapters/providers/legacy-skill-bridge.ts',
  // Phase 2B: Modular smoke subpackage
  'vn/smoke/rules.ts',
  'vn/smoke/sandbox.ts',
  'vn/smoke/win32-host.ts',
  'vn/smoke/probe-builder.ts',
  'vn/smoke/batch-runner.ts',
  'vn/smoke/live-controller.ts',
  // Phase 4A: Dual-engine subagents subpackage
  'subagents/types.ts',
  'subagents/task-tracker.ts',
  'subagents/batch-worker-pool.ts',
  'subagents/policy-hooks.ts',
  'subagents/interactive-subagent-manager.ts',
  // Phase 3: WorkspaceAgentRuntime decomposition collaborators
  'agent/global-config-store.ts',
  'agent/model-provider-registry.ts',
  'agent/session-repository.ts',
  'agent/turn-orchestrator.ts',
  'agent/workbench-facade.ts',
];

const REQUIRED_NON_TS_ASSETS: readonly string[] = ['vn/smoke/win32-driver.cs'];

function tokenizeTypeScript(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  const templateBraceStack: number[] = [];

  const canStartRegex = (): boolean => {
    if (tokens.length === 0) return true;
    const prev = tokens[tokens.length - 1];
    if (prev.kind === 'ident') return REGEX_PREV_KEYWORDS.has(prev.value);
    if (prev.kind === 'punct') {
      return !(prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--');
    }
    return false;
  };

  while (i < n) {
    const c = src[i];
    if (c === '\n') {
      line++;
      i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v') {
      i++;
      continue;
    }

    // Line comment
    if (c === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      continue;
    }

    // Block comment
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }

    // Regex literal
    if (c === '/' && canStartRegex()) {
      const startLine = line;
      const regexStart = i;
      i++;
      let inClass = false;
      while (i < n) {
        const ch = src[i];
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '[') {
          inClass = true;
          i++;
          continue;
        }
        if (ch === ']') {
          inClass = false;
          i++;
          continue;
        }
        if (ch === '/' && !inClass) {
          i++;
          break;
        }
        if (ch === '\n') {
          line++;
          break;
        }
        i++;
      }
      while (i < n && /[a-zA-Z]/.test(src[i])) i++;
      tokens.push({ kind: 'regex', value: src.slice(regexStart, i), line: startLine });
      continue;
    }

    // String literal
    if (c === "'" || c === '"') {
      const quote = c;
      const startLine = line;
      i++;
      let val = '';
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') line++;
          val += src[i + 1] ?? '';
          i += 2;
          continue;
        }
        if (src[i] === '\n') {
          line++;
          break;
        }
        val += src[i++];
      }
      if (i < n && src[i] === quote) i++;
      tokens.push({ kind: 'string', value: val, line: startLine });
      continue;
    }

    // Template literal (emits 'string' when static with no interpolation)
    if (c === '`') {
      const startLine = line;
      i++;
      let val = '';
      let isStatic = true;
      while (i < n) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') line++;
          val += src[i + 1] ?? '';
          i += 2;
          continue;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          isStatic = false;
          if (val.length > 0) {
            tokens.push({ kind: 'template', value: val, line: startLine });
          }
          i += 2;
          templateBraceStack.push(0);
          tokens.push({ kind: 'punct', value: '${', line: startLine });
          break;
        }
        if (src[i] === '`') {
          i++;
          tokens.push({ kind: isStatic ? 'string' : 'template', value: val, line: startLine });
          break;
        }
        if (src[i] === '\n') line++;
        val += src[i++];
      }
      continue;
    }

    // Nested braces inside template expressions
    if (c === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1]++;
      tokens.push({ kind: 'punct', value: '{', line });
      i++;
      continue;
    }
    if (c === '}' && templateBraceStack.length > 0) {
      if (templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop();
        tokens.push({ kind: 'punct', value: '}', line });
        i++;
        const startLine = line;
        let tailVal = '';
        while (i < n) {
          if (src[i] === '\\') {
            if (src[i + 1] === '\n') line++;
            tailVal += src[i + 1] ?? '';
            i += 2;
            continue;
          }
          if (src[i] === '$' && src[i + 1] === '{') {
            if (tailVal.length > 0) {
              tokens.push({ kind: 'template', value: tailVal, line: startLine });
            }
            i += 2;
            templateBraceStack.push(0);
            tokens.push({ kind: 'punct', value: '${', line });
            break;
          }
          if (src[i] === '`') {
            i++;
            tokens.push({ kind: 'template', value: tailVal, line: startLine });
            break;
          }
          if (src[i] === '\n') line++;
          tailVal += src[i++];
        }
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1]--;
      tokens.push({ kind: 'punct', value: '}', line });
      i++;
      continue;
    }

    // Identifier
    if (/[A-Za-z_$]/.test(c)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
      tokens.push({ kind: 'ident', value: src.slice(start, i), line });
      continue;
    }

    // Number
    if (/[0-9]/.test(c)) {
      const start = i;
      i++;
      while (i < n && /[0-9a-zA-Z_.]/.test(src[i])) i++;
      tokens.push({ kind: 'number', value: src.slice(start, i), line });
      continue;
    }

    // Punctuation (preserve ++ / -- for regex disambiguation)
    if ((c === '+' && src[i + 1] === '+') || (c === '-' && src[i + 1] === '-')) {
      tokens.push({ kind: 'punct', value: c + c, line });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', value: c, line });
    i++;
  }

  return tokens;
}

function extractRawImports(src: string): RawImport[] {
  const tokens = tokenizeTypeScript(src);
  const imports: RawImport[] = [];
  let braceDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'punct') {
      if (t.value === '{' || t.value === '${') braceDepth++;
      else if (t.value === '}') braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (t.kind !== 'ident') continue;

    const prev = tokens[i - 1];
    const isPropertyAccess = prev?.kind === 'punct' && prev.value === '.';

    // Dynamic import('spec') or TS type import('spec').T anywhere
    if (!isPropertyAccess && t.value === 'import' && tokens[i + 1]?.kind === 'punct' && tokens[i + 1].value === '(') {
      const arg = tokens[i + 2];
      if (arg?.kind === 'string') {
        imports.push({ specifier: arg.value, line: t.line, kind: 'dynamic' });
      }
      continue;
    }

    // Top-level static import / export-from statements only
    if (braceDepth !== 0 || isPropertyAccess) continue;

    if (t.value === 'import') {
      // Side-effect import: import './foo.js'
      if (tokens[i + 1]?.kind === 'string') {
        imports.push({ specifier: tokens[i + 1].value, line: t.line, kind: 'import' });
        i += 1;
        continue;
      }

      // Static import: import [type] <clause> from './foo.js'
      let j = i + 1;
      let innerBrace = 0;
      while (j < tokens.length) {
        const tj = tokens[j];
        if (tj.kind === 'punct' && tj.value === '{') {
          innerBrace++;
        } else if (tj.kind === 'punct' && tj.value === '}') {
          innerBrace = Math.max(0, innerBrace - 1);
        } else if (innerBrace === 0) {
          if (tj.kind === 'ident' && tj.value === 'from' && tokens[j + 1]?.kind === 'string') {
            imports.push({ specifier: tokens[j + 1].value, line: t.line, kind: 'import' });
            i = j + 1;
            break;
          }
          if (
            (tj.kind === 'punct' && (tj.value === ';' || tj.value === '=' || tj.value === '(' || tj.value === '[' || tj.value === '.')) ||
            (tj.kind === 'ident' && IMPORT_CLAUSE_BAIL_KEYWORDS.has(tj.value))
          ) {
            break;
          }
        }
        j++;
      }
    } else if (t.value === 'export') {
      let j = i + 1;
      if (tokens[j]?.kind === 'ident' && tokens[j].value === 'type') j++;

      if (tokens[j]?.kind === 'punct' && tokens[j].value === '*') {
        // export [type] * [as ns] from './foo.js'
        j++;
        if (tokens[j]?.kind === 'ident' && tokens[j].value === 'as') j += 2;
        if (tokens[j]?.kind === 'ident' && tokens[j].value === 'from' && tokens[j + 1]?.kind === 'string') {
          imports.push({ specifier: tokens[j + 1].value, line: t.line, kind: 'reexport' });
          i = j + 1;
        }
      } else if (tokens[j]?.kind === 'punct' && tokens[j].value === '{') {
        // export [type] { ... } from './foo.js'
        let innerBrace = 1;
        j++;
        while (j < tokens.length && innerBrace > 0) {
          if (tokens[j].kind === 'punct' && tokens[j].value === '{') innerBrace++;
          else if (tokens[j].kind === 'punct' && tokens[j].value === '}') innerBrace--;
          j++;
        }
        if (tokens[j]?.kind === 'ident' && tokens[j].value === 'from' && tokens[j + 1]?.kind === 'string') {
          imports.push({ specifier: tokens[j + 1].value, line: t.line, kind: 'reexport' });
          i = j + 1;
        }
      }
    }
  }

  return imports;
}

function collectTsFiles(rootDir: string): string[] {
  const results: string[] = [];

  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
        results.push(rel);
      }
    }
  };

  walk(rootDir);
  return results.sort();
}

function resolveRelativeModule(fromRel: string, specifier: string, knownFiles: ReadonlySet<string>): string | null {
  if (!specifier.startsWith('.')) return null;

  const baseDir = path.posix.dirname(fromRel);
  const normalized = path.posix.normalize(path.posix.join(baseDir, specifier));
  const candidates: string[] = [];

  if (normalized.endsWith('.js')) {
    candidates.push(`${normalized.slice(0, -3)}.ts`);
    candidates.push(`${normalized.slice(0, -3)}.tsx`);
  } else if (normalized.endsWith('.mjs')) {
    candidates.push(`${normalized.slice(0, -4)}.mts`);
  } else if (normalized.endsWith('.cjs')) {
    candidates.push(`${normalized.slice(0, -4)}.cts`);
  } else if (normalized.endsWith('.ts')) {
    candidates.push(normalized);
  } else {
    candidates.push(`${normalized}.ts`);
    candidates.push(`${normalized}/index.ts`);
  }

  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return null;
}

function buildDependencyGraph(rootDir: string): DependencyGraph {
  const files = collectTsFiles(rootDir);
  const knownFiles = new Set(files);
  const adjacency = new Map<string, Set<string>>();
  const edgeDetails = new Map<string, ModuleEdge[]>();
  const edges: ModuleEdge[] = [];

  for (const file of files) {
    adjacency.set(file, new Set());
  }

  for (const from of files) {
    const absPath = path.join(rootDir, ...from.split('/'));
    const src = fs.readFileSync(absPath, 'utf8');
    const rawImports = extractRawImports(src);

    for (const imp of rawImports) {
      const to = resolveRelativeModule(from, imp.specifier, knownFiles);
      if (!to) continue;

      const edge: ModuleEdge = {
        from,
        to,
        specifier: imp.specifier,
        line: imp.line,
        kind: imp.kind,
      };
      edges.push(edge);
      adjacency.get(from)!.add(to);

      const key = `${from} -> ${to}`;
      const list = edgeDetails.get(key) ?? [];
      list.push(edge);
      edgeDetails.set(key, list);
    }
  }

  return { files, edges, adjacency, edgeDetails };
}

/**
 * Computes all cyclic strongly connected components (SCCs) using Tarjan's algorithm.
 * Returns components with >= 2 nodes or a self-loop, sorted deterministically.
 */
function findCycleSccs(adjacency: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycleSccs: string[][] = [];

  const nodes = [...adjacency.keys()].sort();

  const strongconnect = (v: string): void => {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex++;
    stack.push(v);
    onStack.add(v);

    const neighbors = [...(adjacency.get(v) ?? [])].sort();
    for (const w of neighbors) {
      if (!adjacency.has(w)) continue;
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      const isSelfLoop = component.length === 1 && (adjacency.get(v)?.has(v) ?? false);
      if (component.length > 1 || isSelfLoop) {
        cycleSccs.push(component.sort());
      }
    }
  };

  for (const node of nodes) {
    if (!indices.has(node)) strongconnect(node);
  }

  return cycleSccs.sort((a, b) => a[0].localeCompare(b[0]));
}

function getLayer(relPath: string): string {
  const slashIdx = relPath.indexOf('/');
  return slashIdx === -1 ? '' : relPath.slice(0, slashIdx);
}

function formatEdgeWithLines(edgeKey: string, edgeDetails: ReadonlyMap<string, ModuleEdge[]>): string {
  const matches = edgeDetails.get(edgeKey) ?? [];
  if (matches.length === 0) return edgeKey;
  const lines = matches.map((m) => `L${m.line}`).join(',');
  return `${edgeKey} (${lines})`;
}

function getCycleEdgesInSccs(
  sccs: readonly (readonly string[])[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const cycleEdges: string[] = [];
  for (const comp of sccs) {
    const memberSet = new Set(comp);
    for (const u of comp) {
      for (const v of [...(adjacency.get(u) ?? [])].sort()) {
        if (memberSet.has(v)) {
          cycleEdges.push(`${u} -> ${v}`);
        }
      }
    }
  }
  return cycleEdges.sort();
}

const GENERIC_ENGINE_META_LABELS = new Set(['custom', 'generic', 'unknown']);

const CORE_ENGINE_AGNOSTIC_VN_FILES: readonly string[] = [
  'vn/oracles.ts',
  'vn/adapter.ts',
  'vn/adapters/registry.ts',
  'vn/adapters/providers/v2-manifest.ts',
  'vn/patch-utils.ts',
  'vn/win32-proxy.ts',
];

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectCommunityAdapterIds(adaptersRoot: string): {
  adapterCount: number;
  ids: string[];
} {
  if (!fs.existsSync(adaptersRoot)) {
    return { adapterCount: 0, ids: [] };
  }
  const idSet = new Set<string>();
  let adapterCount = 0;
  for (const entry of fs.readdirSync(adaptersRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(adaptersRoot, entry.name, 'adapter.json');
    if (!fs.existsSync(manifestPath)) continue;
    adapterCount++;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      name?: unknown;
      engine?: unknown;
    };
    if (typeof manifest.name === 'string' && manifest.name.trim().length > 0) {
      idSet.add(manifest.name.trim().toLowerCase());
    }
    if (typeof manifest.engine === 'string') {
      const normalizedEngine = manifest.engine.trim().toLowerCase();
      if (normalizedEngine.length > 0 && !GENERIC_ENGINE_META_LABELS.has(normalizedEngine)) {
        idSet.add(normalizedEngine);
      }
    }
  }
  return { adapterCount, ids: [...idSet].sort() };
}

function findCommunityAdapterCouplingViolations(
  relFile: string,
  src: string,
  communityIds: readonly string[],
): string[] {
  const idExactSet = new Set(communityIds);
  const idMatchers = communityIds.map((id) => ({
    id,
    flat: id.replace(/[^a-z0-9]/gi, '').toLowerCase(),
    wordRe: new RegExp(`(?<![a-z0-9])${escapeRegExpLiteral(id)}(?![a-z0-9])`, 'i'),
  }));
  const isHumanExampleProse = (text: string): boolean => /例如|\be\.g\./i.test(text);

  const tokens = tokenizeTypeScript(src);
  const violations: string[] = [];

  for (const token of tokens) {
    if (token.kind === 'regex') {
      for (const matcher of idMatchers) {
        if (matcher.wordRe.test(token.value)) {
          violations.push(
            `${relFile}:${token.line} regex literal ${token.value} matches community adapter ID '${matcher.id}'`,
          );
          break;
        }
      }
      continue;
    }

    if (token.kind === 'string' || token.kind === 'template') {
      const trimmedLower = token.value.trim().toLowerCase();
      if (idExactSet.has(trimmedLower)) {
        violations.push(
          `${relFile}:${token.line} ${token.kind} literal '${token.value}' directly references community adapter ID '${trimmedLower}'`,
        );
        continue;
      }
      if (isHumanExampleProse(token.value)) {
        continue;
      }
      for (const matcher of idMatchers) {
        if (matcher.wordRe.test(token.value)) {
          violations.push(
            `${relFile}:${token.line} ${token.kind} literal ${JSON.stringify(token.value)} matches community adapter ID '${matcher.id}'`,
          );
          break;
        }
      }
      continue;
    }

    if (token.kind === 'ident') {
      const identLower = token.value.toLowerCase();
      for (const matcher of idMatchers) {
        if (identLower === matcher.flat || (matcher.flat.length >= 4 && identLower.includes(matcher.flat))) {
          violations.push(
            `${relFile}:${token.line} identifier '${token.value}' couples to community adapter ID '${matcher.id}'`,
          );
          break;
        }
      }
    }
  }

  return violations;
}

describe('static TS import scanner & SCC detector self-checks', () => {
  it('extracts static imports, re-exports, and dynamic imports while ignoring comments/strings/templates/regexes', () => {
    const sample = `
      // import './ignored-line-comment.js';
      /*
        export * from './ignored-block-comment.js';
      */
      import './side-effect.js';
      import defaultExp, { a, type b as c } from './static-a.js';
      import type {
        MultiLineType,
      } from './static-type.js';
      export * from './reexport-star.js';
      export * as ns from './reexport-ns.js';
      export type { Foo } from './reexport-type.js';
      export { localOnly };
      const fake = "import './ignored-double-quote.js'";
      const fakeTpl = \`
        import './ignored-template.js';
        \${(() => import('./dynamic-inside-template.js'))()}
      \`;
      const regexWithQuote = /'import ".\/ignored-regex.js"'/g;
      const metaUrl = import.meta.url;
      const notImport = helper.import('./ignored-method-call.js');
      async function load() {
        return import('./dynamic-call.js');
      }
      type Lazy = import('./ts-type-import.js').Thing;
    `;

    const extracted = extractRawImports(sample).map((imp) => imp.specifier);
    assert.deepEqual(extracted, [
      './side-effect.js',
      './static-a.js',
      './static-type.js',
      './reexport-star.js',
      './reexport-ns.js',
      './reexport-type.js',
      './dynamic-inside-template.js',
      './dynamic-call.js',
      './ts-type-import.js',
    ]);
  });

  it('detects 2-node cycles, 3-node cycles, and self-loops while accepting pure DAGs', () => {
    const dag = new Map<string, Set<string>>([
      ['a.ts', new Set(['b.ts', 'c.ts'])],
      ['b.ts', new Set(['c.ts'])],
      ['c.ts', new Set()],
    ]);
    assert.deepEqual(findCycleSccs(dag), []);

    const cyclic = new Map<string, Set<string>>([
      ['a.ts', new Set(['b.ts'])],
      ['b.ts', new Set(['c.ts'])],
      ['c.ts', new Set(['a.ts'])],
      ['d.ts', new Set(['d.ts'])],
      ['e.ts', new Set(['a.ts'])],
    ]);
    assert.deepEqual(findCycleSccs(cyclic), [
      ['a.ts', 'b.ts', 'c.ts'],
      ['d.ts'],
    ]);
  });
});

describe('Paper Cup server/src architecture invariants', () => {
  const graph = buildDependencyGraph(SERVER_SRC_ROOT);
  const allCycleSccs = findCycleSccs(graph.adjacency);

  it('discovers TypeScript source modules under server/src/', () => {
    assert.ok(graph.files.length > 0, `Expected TypeScript files under ${SERVER_SRC_ROOT}`);
    assert.ok(graph.files.includes('index.ts'), 'Expected server/src/index.ts to be scanned');
  });

  it('enforces strict layer import boundaries with zero violations', () => {
    const violations: string[] = [];

    for (const edge of graph.edges) {
      const fromLayer = getLayer(edge.from);
      const toLayer = getLayer(edge.to);
      if (!fromLayer || !toLayer || fromLayer === toLayer) continue;

      const forbidden = LAYER_FORBIDDEN_IMPORTS[fromLayer];
      if (forbidden?.has(toLayer)) {
        violations.push(
          `${edge.from}:${edge.line} -> ${edge.to} (${edge.kind} '${edge.specifier}', forbidden ${fromLayer}/* -> ${toLayer}/*)`,
        );
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Layer boundary violation(s) detected:\n  - ${violations.join('\n  - ')}`,
    );
  });

  it('contains all expected modularized subpackage files and standalone assets', () => {
    const missingModules = REQUIRED_MODULAR_TS_MODULES.filter((mod) => !graph.adjacency.has(mod));
    assert.deepEqual(
      missingModules,
      [],
      `Missing expected modularized module(s):\n  - ${missingModules.join('\n  - ')}`,
    );

    const missingAssets = REQUIRED_NON_TS_ASSETS.filter(
      (rel) => !fs.existsSync(path.join(SERVER_SRC_ROOT, ...rel.split('/'))),
    );
    assert.deepEqual(
      missingAssets,
      [],
      `Missing expected non-TS subpackage asset(s):\n  - ${missingAssets.join('\n  - ')}`,
    );
  });

  it('keeps api/*, security/*, runtime/*, subagents/*, vn/adapters/*, vn/smoke/*, and ALL of server/src/ completely acyclic (0 cycles globally)', () => {
    const cycleEdges = getCycleEdgesInSccs(allCycleSccs, graph.adjacency);
    const details = cycleEdges.map((edgeKey) => formatEdgeWithLines(edgeKey, graph.edgeDetails));

    assert.deepEqual(
      allCycleSccs,
      [],
      `Zero-cycle invariant violated in server/src/!\nDetected cyclic SCC(s):\n  - ${allCycleSccs.map((c) => `[${c.join(', ')}]`).join('\n  - ')}\nCycle edge(s):\n  - ${details.join('\n  - ')}`,
    );
  });

  it('enforces 100% adapter-tool zero-coupling: core engine-agnostic VN modules never branch on community adapters/*/adapter.json IDs', () => {
    const adaptersRoot = path.join(REPO_ROOT, 'adapters');
    const { adapterCount, ids: communityIds } = collectCommunityAdapterIds(adaptersRoot);
    assert.ok(
      adapterCount >= 4 && communityIds.length >= 4,
      `Expected >= 4 community adapters under ${adaptersRoot}, found ${adapterCount} (${communityIds.join(', ')})`,
    );

    // Self-check detector precision & recall before scanning production modules
    const syntheticCouplingSample = `
      // Comment mentioning catsystem2 / artemis-pfs / qlie must be ignored
      /* Block comment mentioning nexas-pacf must be ignored */
      errors.push('缺少非空 engine 字段（例如 "krkr" / "catsystem2" / "custom"）');
      errors.push(\`extends 名称不合法（例如 rpgmaker-mv 或 artemis-pfs）：\${raw}\`);
      if (engine === 'catsystem2') return 1;
      switch (name) { case 'artemis-pfs': return 2; }
      if (engine.includes('qlie')) return 3;
      const blocked = new Set(['nexas-pacf']);
      const re = /catsystem2|artemis/i;
      const helper = isCatSystem2(engine);
      const tpl = \`catsystem2-\${suffix}\`;
    `;
    const syntheticViolations = findCommunityAdapterCouplingViolations(
      '<synthetic>',
      syntheticCouplingSample,
      communityIds,
    );
    assert.equal(
      syntheticViolations.length,
      7,
      `Expected detector to catch all 7 synthetic coupling patterns while ignoring comments & example prose; got:\n  - ${syntheticViolations.join('\n  - ')}`,
    );

    const smokeDir = path.join(SERVER_SRC_ROOT, 'vn', 'smoke');
    const smokeFiles = fs
      .readdirSync(smokeDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => `vn/smoke/${entry.name}`)
      .sort();
    assert.ok(smokeFiles.length >= 6, `Expected >= 6 TS modules under server/src/vn/smoke/, found ${smokeFiles.length}`);

    const targetModules = [...smokeFiles, ...CORE_ENGINE_AGNOSTIC_VN_FILES];
    const violations: string[] = [];
    for (const relFile of targetModules) {
      const fullPath = path.join(SERVER_SRC_ROOT, ...relFile.split('/'));
      assert.ok(fs.existsSync(fullPath), `Expected core engine-agnostic module to exist: server/src/${relFile}`);
      const src = fs.readFileSync(fullPath, 'utf8');
      violations.push(...findCommunityAdapterCouplingViolations(`server/src/${relFile}`, src, communityIds));
    }

    assert.deepEqual(
      violations,
      [],
      `Adapter-tool zero-coupling invariant (AGENTS.md #9) violated! Core engine-agnostic VN modules must never branch on or reference community adapter IDs (${communityIds.join(', ')}):\n  - ${violations.join('\n  - ')}`,
    );
  });
});

describe('Unified GameAdapterRegistry provider priority & filter contracts', () => {
  it('registers all 6 built-in providers in strict descending priority order', () => {
    const registry = createDefaultGameAdapterRegistry();
    const providers = registry.listProviders();

    assert.equal(providers.length, DEFAULT_GAME_ADAPTER_PROVIDERS.length);
    assert.deepEqual(
      providers.map((p) => p.id),
      ['v2-manifest', 'rpgmaker', 'rgss', 'unity', 'builtin-archives', 'legacy-skill-bridge'],
    );
    for (let i = 1; i < providers.length; i++) {
      assert.ok(
        providers[i - 1].priority > providers[i].priority,
        `Expected strictly decreasing priority between ${providers[i - 1].id} (${providers[i - 1].priority}) and ${providers[i].id} (${providers[i].priority})`,
      );
    }
  });

  it('detects empty workspaces cleanly and respects engine/adapterName filters on RPG Maker MV fixtures', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-arch-registry-'));
    try {
      const emptyDir = path.join(tmpRoot, 'empty');
      fs.mkdirSync(emptyDir, { recursive: true });
      const emptyReport = detectWorkspaceAdapters(emptyDir, { homeDir: tmpRoot });
      assert.deepEqual(emptyReport.matches, []);
      assert.deepEqual(emptyReport.errors, []);
      assert.equal(resolveWorkspaceProvider(emptyDir, { homeDir: tmpRoot }), null);

      const mvDir = path.join(tmpRoot, 'mv-game');
      fs.mkdirSync(path.join(mvDir, 'www', 'data'), { recursive: true });
      fs.mkdirSync(path.join(mvDir, 'www', 'js'), { recursive: true });
      fs.writeFileSync(path.join(mvDir, 'www', 'js', 'rpg_core.js'), '// RPG Maker MV core\n', 'utf8');
      fs.writeFileSync(
        path.join(mvDir, 'www', 'data', 'System.json'),
        JSON.stringify({ gameTitle: 'Demo MV', locale: 'ja_JP', startMapId: 1, terms: { basic: [] } }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(mvDir, 'www', 'data', 'MapInfos.json'),
        JSON.stringify([null, { id: 1, name: 'Intro' }]),
        'utf8',
      );
      fs.writeFileSync(
        path.join(mvDir, 'www', 'data', 'Map001.json'),
        JSON.stringify({ displayName: 'Intro', events: [] }),
        'utf8',
      );

      const resolved = resolveWorkspaceProvider(mvDir, { homeDir: tmpRoot });
      assert.ok(resolved, 'Expected RPG Maker MV fixture to resolve a provider');
      assert.equal(resolved.provider.id, 'rpgmaker');
      assert.equal(resolved.match.engine, 'rpgmaker-mv');

      const matchingEngine = resolveWorkspaceProvider(mvDir, { homeDir: tmpRoot, engine: 'rpgmaker-mv' });
      assert.equal(matchingEngine?.provider.id, 'rpgmaker');

      const mismatchedEngine = resolveWorkspaceProvider(mvDir, { homeDir: tmpRoot, engine: 'unity' });
      assert.equal(mismatchedEngine, null, 'Mismatched engine filter must not fall back to unrelated provider');

      const mismatchedAdapter = resolveWorkspaceProvider(mvDir, {
        homeDir: tmpRoot,
        adapterName: 'nonexistent-adapter-xyz',
      });
      assert.equal(
        mismatchedAdapter,
        null,
        'Explicit unknown adapterName filter must not silently fall back to unrelated provider',
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('orders multi-provider matches by priority and isolates provider detect() errors', () => {
    const makeStubProvider = (
      id: string,
      priority: number,
      detectImpl: () => AdapterDetectionMatch | null,
    ): GameAdapterProvider => ({
      id,
      kind: 'builtin',
      displayName: id,
      priority,
      capabilities: {
        extract: true,
        buildPatch: true,
        supportsDeltaPatch: true,
        requiresUnpack: false,
        supportsComposition: false,
        supportsStagedAssets: false,
        scriptOverlayMode: 'loose_files',
        uiAssetMode: 'platform_loose',
      },
      detect: detectImpl,
      extract: async () => {
        throw new Error('not called');
      },
      buildPatch: async () => {
        throw new Error('not called');
      },
    });

    const low = makeStubProvider('low-stub', 10, () => ({
      providerId: 'low-stub',
      kind: 'builtin',
      name: 'low',
      engine: 'demo',
      displayName: 'Low',
      priority: 10,
      verified: true,
    }));
    const high = makeStubProvider('high-stub', 90, () => ({
      providerId: 'high-stub',
      kind: 'v2',
      name: 'high',
      engine: 'demo',
      displayName: 'High',
      priority: 90,
      verified: true,
    }));
    const throwing = makeStubProvider('broken-stub', 100, () => {
      throw new Error('synthetic detect boom');
    });

    const registry = new GameAdapterRegistry([low, throwing, high]);
    const report = registry.detectAll('/virtual/workspace');

    assert.equal(report.errors.length, 1);
    assert.equal(report.errors[0].providerId, 'broken-stub');
    assert.match(report.errors[0].error, /synthetic detect boom/);
    assert.deepEqual(
      report.matches.map((m) => m.provider.id),
      ['high-stub', 'low-stub'],
    );
    assert.equal(registry.resolve('/virtual/workspace')?.provider.id, 'high-stub');
  });
});

describe('Dual-Engine SubagentManager & BatchWorkerPool routing contracts', () => {
  it('routes tool-less builtin roles directly to BatchWorkerPool streamSimple with full tracker observability', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-arch-subagent-'));
    try {
      const manager = new SubagentManager();
      const taskUpdates: SubagentTaskSummary[] = [];
      const streamDeltas: SubagentStreamDeltaEvent[] = [];
      const usageEvents: SubagentUsageEvent[] = [];

      manager.setOnTaskUpdated((summary) => taskUpdates.push(summary));
      manager.setOnStreamDelta((delta) => streamDeltas.push(delta));
      manager.setOnUsage((usage) => usageEvents.push(usage));

      let streamSimpleCalls = 0;
      const mockModelRuntime = {
        streamSimple: (_model: unknown, _context: unknown, _opts: unknown) => {
          streamSimpleCalls += 1;
          async function* gen() {
            yield { type: 'thinking_delta', delta: 'Checking character names...' };
            yield { type: 'text_delta', delta: 'All names consistent.' };
            yield {
              type: 'done',
              message: {
                role: 'assistant',
                provider: 'mock',
                model: 'mock-fast',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'All names consistent.' }],
                usage: {
                  input: 120,
                  output: 45,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 165,
                },
              },
            };
          }
          return gen();
        },
      };

      const roleCheckerResult = await manager.runSubagentWithMetrics('role-checker', 'Verify roster consistency', {
        cwd: tmpDir,
        sessionId: 'sess-arch-1',
        model: { provider: 'mock', id: 'mock-fast', api: 'openai-completions' },
        modelRuntime: mockModelRuntime,
      });

      assert.equal(streamSimpleCalls, 1, 'Expected role-checker to execute directly via BatchWorkerPool.streamSimple');
      assert.equal(roleCheckerResult.text, 'All names consistent.');
      assert.equal(roleCheckerResult.metrics.status, 'success');
      assert.equal(roleCheckerResult.metrics.usage.totalTokens, 165);
      assert.ok(
        taskUpdates.some((u) => u.role === 'role-checker' && u.status === 'completed'),
        'Expected SubagentTaskTracker to emit completed summary for BatchWorkerPool run',
      );
      assert.ok(
        streamDeltas.some((d) => d.role === 'role-checker' && d.kind === 'text' && d.delta.includes('All names consistent.')),
        'Expected SubagentTaskTracker to stream text deltas for interactive tool-less role',
      );
      assert.ok(
        streamDeltas.some((d) => d.role === 'role-checker' && d.kind === 'thinking' && d.delta.includes('Checking character names...')),
        'Expected SubagentTaskTracker to stream thinking deltas for interactive tool-less role',
      );
      assert.equal(usageEvents.length, 1);
      assert.equal(usageEvents[0].usage.totalTokens, 165);

      const translatorResult = await manager.runSubagentWithMetrics('translator', 'Translate 1 line', {
        cwd: tmpDir,
        sessionId: 'sess-arch-1',
        model: { provider: 'mock', id: 'mock-fast', api: 'openai-completions' },
        modelRuntime: mockModelRuntime,
      });
      assert.equal(streamSimpleCalls, 2, 'Expected translator to execute directly via BatchWorkerPool.streamSimple');
      assert.equal(translatorResult.metrics.status, 'success');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('falls back to InteractiveSubagentManager when session factory is overridden, resumeTaskId is set, or role has tools', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-arch-subagent-fallback-'));
    try {
      const tracker = new SubagentTaskTracker();
      const pool = new BatchWorkerPool(tracker);
      const mockModel = { provider: 'mock', id: 'mock-fast', api: 'openai-completions' };
      const mockRuntime = { streamSimple: () => (async function* () {})() };
      const toollessProfile = {
        name: 'translator',
        description: 'test',
        systemPrompt: 'test',
        allowedTools: [],
      };
      const toolBearingProfile = {
        name: 'translator',
        description: 'test',
        systemPrompt: 'test',
        allowedTools: ['read'],
      };

      assert.equal(
        pool.canHandle('translator', toollessProfile, mockModel, { cwd: tmpDir, modelRuntime: mockRuntime }, false),
        true,
      );
      assert.equal(
        pool.canHandle('translator', toollessProfile, mockModel, { cwd: tmpDir, modelRuntime: mockRuntime }, true),
        false,
        'Session factory override must bypass BatchWorkerPool',
      );
      assert.equal(
        pool.canHandle(
          'translator',
          toollessProfile,
          mockModel,
          { cwd: tmpDir, modelRuntime: mockRuntime, resumeTaskId: 'task-1' },
          false,
        ),
        false,
        'Resumable task must bypass BatchWorkerPool',
      );
      assert.equal(
        pool.canHandle('translator', toolBearingProfile, mockModel, { cwd: tmpDir, modelRuntime: mockRuntime }, false),
        false,
        'Tool-bearing role must bypass BatchWorkerPool',
      );
      assert.equal(
        pool.canHandle('custom-agent', toollessProfile, mockModel, { cwd: tmpDir, modelRuntime: mockRuntime }, false),
        false,
        'Non-builtin dynamic role must bypass BatchWorkerPool',
      );

      // End-to-end override fallback verification through SubagentManager Facade
      const manager = new SubagentManager();
      let streamSimpleCalled = false;
      let overriddenSessionCalled = false;

      (manager as any).createSubagentSession = async () => {
        overriddenSessionCalled = true;
        const listeners: Array<(ev: any) => void> = [];
        return {
          profile: manager.getProfile('translator')!,
          resolvedModel: mockModel,
          resolvedThinkingLevel: 'medium',
          session: {
            model: mockModel,
            thinkingLevel: 'medium',
            subscribe: (fn: (ev: any) => void) => {
              listeners.push(fn);
              return () => {};
            },
            prompt: async () => {
              for (const fn of listeners) {
                fn({
                  type: 'message_update',
                  assistantMessageEvent: { type: 'text_delta', delta: 'from overridden session' },
                });
              }
            },
            abort: async () => {},
            dispose: () => {},
            state: {
              messages: [
                {
                  role: 'assistant',
                  content: [{ type: 'text', text: 'from overridden session' }],
                  stopReason: 'stop',
                  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
                },
              ],
            },
          },
        };
      };

      const res = await manager.runSubagentWithMetrics('translator', 'Translate line', {
        cwd: tmpDir,
        model: mockModel,
        modelRuntime: {
          streamSimple: () => {
            streamSimpleCalled = true;
            return (async function* () {})();
          },
        },
      });

      assert.equal(overriddenSessionCalled, true, 'Expected overridden createSubagentSession to be used');
      assert.equal(streamSimpleCalled, false, 'Expected BatchWorkerPool streamSimple to be bypassed on override');
      assert.equal(res.text, 'from overridden session');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Unified WorkspaceProjectionCache shared hit & atomic invalidation contracts', () => {
  it('shares cached projections between WorkbenchState and EngineeringStatus, enforces TTLs, and invalidates atomically', () => {
    const cache = new WorkspaceProjectionCache();
    const view = cache.createWorkbenchStateView();
    const wsA = path.resolve(os.tmpdir(), 'papercup-proj-a');
    const wsB = path.resolve(os.tmpdir(), 'papercup-proj-b');
    const keyA = workspaceKey(wsA);
    const keyB = workspaceKey(wsB);
    const t0 = 1_000_000;

    const engStatusA1 = { workspace: wsA, engineId: 'rpgmaker-mv', hasBuild: false };
    const wbStateA = {
      workspace: wsA,
      engineeringStatus: engStatusA1,
    } as unknown as WorkbenchStateResult;
    const wbStateB = {
      workspace: wsB,
      engineeringStatus: { workspace: wsB, engineId: 'unity', hasBuild: true },
    } as unknown as WorkbenchStateResult;

    // 1. Populating WorkbenchState also populates EngineeringStatus under one entry
    cache.setWorkbenchState(keyA, wbStateA, t0);
    assert.equal(cache.getWorkbenchState(keyA, t0 + 1_000), wbStateA);
    assert.equal(cache.getEngineeringStatus(keyA, t0 + 1_000), engStatusA1);
    assert.equal(view.has(keyA), true);
    assert.equal(view.size, 1);

    // 2. Refreshing EngineeringStatus keeps cached WorkbenchState projection coherent in-place
    const engStatusA2 = { workspace: wsA, engineId: 'rpgmaker-mv', hasBuild: true };
    cache.setEngineeringStatus(keyA, engStatusA2, t0 + 5_000);
    assert.equal(cache.getEngineeringStatus(keyA, t0 + 5_000), engStatusA2);
    assert.equal(cache.getWorkbenchState(keyA, t0 + 5_000)?.engineeringStatus, engStatusA2);

    // 3. TTL boundaries (15s engineeringStatus vs 30s workbenchState)
    assert.equal(
      cache.getEngineeringStatus(keyA, t0 + 5_000 + ENGINEERING_STATUS_CACHE_TTL_MS),
      undefined,
      'EngineeringStatus projection must expire at ENGINEERING_STATUS_CACHE_TTL_MS',
    );
    assert.ok(
      cache.getWorkbenchState(keyA, t0 + 5_000 + ENGINEERING_STATUS_CACHE_TTL_MS),
      'WorkbenchState projection should remain valid until WORKBENCH_STATE_CACHE_TTL_MS',
    );
    assert.equal(
      cache.getWorkbenchState(keyA, t0 + WORKBENCH_STATE_CACHE_TTL_MS),
      undefined,
      'WorkbenchState projection must expire at WORKBENCH_STATE_CACHE_TTL_MS',
    );

    // 4. Scoped invalidation atomically evicts both projections for wsA without affecting wsB
    cache.setWorkbenchState(keyA, wbStateA, t0 + 50_000);
    cache.setWorkbenchState(keyB, wbStateB, t0 + 50_000);
    assert.equal(view.size, 2);

    cache.invalidate(wsA);
    assert.equal(cache.getWorkbenchState(keyA, t0 + 50_100), undefined);
    assert.equal(cache.getEngineeringStatus(keyA, t0 + 50_100), undefined);
    assert.equal(view.has(keyA), false);
    assert.equal(view.size, 1);
    assert.equal(cache.getWorkbenchState(keyB, t0 + 50_100), wbStateB);
    assert.equal(cache.getEngineeringStatus(keyB, t0 + 50_100), wbStateB.engineeringStatus);

    // 5. Global invalidation clears all workspace entries atomically
    cache.invalidate(undefined, true);
    assert.equal(cache.getWorkbenchState(keyB, t0 + 50_100), undefined);
    assert.equal(cache.getEngineeringStatus(keyB, t0 + 50_100), undefined);
    assert.equal(view.size, 0);
  });
});

describe('ServerConfig lazy bashPath getter/setter contract', () => {
  it('exposes bashPath as a lazy accessor synchronized with getResolvedBashPath() and preserves explicit undefined overrides', () => {
    const desc = Object.getOwnPropertyDescriptor(config, 'bashPath');
    assert.ok(desc, 'Expected config.bashPath own property descriptor to exist');
    assert.equal(typeof desc.get, 'function', 'Expected config.bashPath to be a lazy getter');
    assert.equal(typeof desc.set, 'function', 'Expected config.bashPath to define a setter');
    assert.equal('value' in desc, false, 'Expected config.bashPath not to be an eagerly evaluated data property');

    const originalBashPath = config.bashPath;
    try {
      const mockBash = path.join(os.tmpdir(), 'mock-git-bash.exe');
      config.bashPath = mockBash;
      assert.equal(config.bashPath, mockBash);
      assert.equal(getResolvedBashPath(), mockBash);

      // Explicitly setting undefined must remain cached rather than re-running shell resolution
      config.bashPath = undefined;
      assert.equal(config.bashPath, undefined);
      assert.equal(getResolvedBashPath(), undefined);
    } finally {
      config.bashPath = originalBashPath;
    }
    assert.equal(config.bashPath, originalBashPath);
  });
});

describe('AgentService multi-workspace session switching & runtime status contracts', () => {
  it('openWorkspaceSession supports updateGlobalActive=false, busy active-session reads vs 409 conflict, active-session hasSessionId, and session_ready status broadcast', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-arch-multiws-'));
    const wsA = path.join(tmpRoot, 'ws-alpha');
    const wsB = path.join(tmpRoot, 'ws-beta');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    const svc = new AgentService(wsA, { sessionMode: 'memory' });
    const globalEvents: Array<{ type: string; data: any; timestamp: string }> = [];
    const agentEvents: Array<{ type: string; data: any }> = [];
    const onGlobal = (ev: { type: string; data: any; timestamp: string }) => globalEvents.push(ev);
    const onAgent = (ev: { type: string; data: any }) => agentEvents.push(ev);
    svc.onGlobalEvent(onGlobal);
    svc.on('agent_event', onAgent);

    try {
      // Register wsB without clobbering global active wsA
      svc.setWorkspace(wsB, { updateGlobalActive: false });
      assert.equal(path.resolve(svc.getActiveWorkspace()), path.resolve(wsA));

      const rtB = svc.getWorkspaceRuntime(wsB);
      const sessionRepo = (svc as any).shared.sessionRepository;
      const sB1 = await rtB.createNewSession();
      const sidB1 = sB1.sessionId;
      assert.ok(sidB1, 'Expected initial sessionId on wsB');
      (rtB as any).sessionManager.appendMessage({
        role: 'user',
        content: [{ type: 'text', text: 'First session on wsB' }],
        timestamp: Date.now(),
      });
      sessionRepo.commitMemorySessionRecord(wsB, (rtB as any).sessionManager);

      const sB2 = await rtB.createNewSession();
      const sidB2 = sB2.sessionId;
      assert.ok(sidB2 && sidB1 !== sidB2, 'Expected two distinct sessions on wsB');
      (rtB as any).sessionManager.appendMessage({
        role: 'user',
        content: [{ type: 'text', text: 'Second session on wsB' }],
        timestamp: Date.now(),
      });
      sessionRepo.commitMemorySessionRecord(wsB, (rtB as any).sessionManager);
      assert.equal(rtB.getRuntimeStatus().sessionId, sidB2);

      // (a) updateGlobalActive: false switches wsB to sidB1, returns workspaces.active === wsB,
      //     and leaves global agentService.getActiveWorkspace() untouched at wsA
      agentEvents.length = 0;
      globalEvents.length = 0;
      const switched = await svc.openWorkspaceSession(wsB, sidB1, { updateGlobalActive: false });
      assert.equal(switched.session.sessionId, sidB1);
      assert.equal(path.resolve(switched.workspaces.active), path.resolve(wsB));
      assert.equal(
        path.resolve(svc.getActiveWorkspace()),
        path.resolve(wsA),
        'openWorkspaceSession({ updateGlobalActive: false }) must NOT clobber global activeWorkspace'
      );
      assert.equal(rtB.getRuntimeStatus().sessionId, sidB1);
      assert.equal(
        agentEvents.some((ev) => ev.type === 'workspace_changed'),
        false,
        'updateGlobalActive: false must not broadcast global workspace_changed'
      );
      assert.ok(
        globalEvents.some(
          (ev) =>
            ev.type === 'workspaces_status_changed' &&
            ev.data?.reason === 'workspace_session_opened' &&
            path.resolve(ev.data?.workspace) === path.resolve(wsB)
        ),
        'Expected workspaces_status_changed broadcast after openWorkspaceSession'
      );

      // (b) When wsB is busy on sidB1:
      //     - opening its currently running session (sidB1) succeeds via getSessionHistory()
      //     - opening a DIFFERENT session (sidB2) rejects with 409 AppError
      //     - when runtime sessionId is not yet set while busy, opening succeeds via getSessionHistory()
      (rtB as any).isRunningTurn = true;
      try {
        const busySameRes = await svc.openWorkspaceSession(wsB, sidB1, { updateGlobalActive: false });
        assert.equal(busySameRes.session.sessionId, sidB1);
        assert.equal(busySameRes.session.isRunning, true);
        assert.equal(path.resolve(busySameRes.workspaces.active), path.resolve(wsB));
        assert.equal(path.resolve(svc.getActiveWorkspace()), path.resolve(wsA));

        await assert.rejects(
          () => svc.openWorkspaceSession(wsB, sidB2, { updateGlobalActive: false }),
          (err: unknown) => {
            assert.ok(err instanceof AppError, `Expected AppError, got ${String(err)}`);
            assert.equal(err.status, 409);
            return true;
          }
        );

        const savedMgr = (rtB as any).sessionManager;
        try {
          (rtB as any).sessionManager = null;
          assert.equal(rtB.getRuntimeStatus().sessionId, null);
          const busyUnknownRes = await svc.openWorkspaceSession(wsB, sidB2, { updateGlobalActive: false });
          assert.equal(busyUnknownRes.session.isRunning, true);
          assert.equal(path.resolve(busyUnknownRes.workspaces.active), path.resolve(wsB));
        } finally {
          (rtB as any).sessionManager = savedMgr;
        }
      } finally {
        (rtB as any).isRunningTurn = false;
      }

      // (c) hasSessionId matches a newly created active session even before it is persisted/committed to repository
      const sB3 = await rtB.createNewSession();
      const unpersistedSid = sB3.sessionId;
      assert.ok(unpersistedSid, 'Expected newly created unpersisted sessionId');
      assert.equal(
        sessionRepo.hasSessionId(wsB, unpersistedSid),
        false,
        'Precondition: newly created empty session must not yet be in sessionRepository'
      );
      assert.equal(
        rtB.hasSessionId(unpersistedSid),
        true,
        'hasSessionId must return true for the active sessionManager session even if unpersisted'
      );
      assert.equal(rtB.hasSessionId('nonexistent-session-id-999'), false);

      // (d) Emitting session_ready on a runtime broadcasts workspaces_status_changed with reason 'session_ready'
      globalEvents.length = 0;
      rtB.emitEvent('session_ready', { sessionId: sidB1 });
      assert.ok(
        globalEvents.some(
          (ev) =>
            ev.type === 'workspaces_status_changed' &&
            ev.data?.reason === 'session_ready' &&
            path.resolve(ev.data?.workspace) === path.resolve(wsB)
        ),
        'Emitting session_ready must broadcast workspaces_status_changed so other tabs learn the runtime sessionId promptly'
      );
    } finally {
      svc.offGlobalEvent(onGlobal);
      svc.off('agent_event', onAgent);
      svc.disposeAllRuntimes();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

function buildMinimalPeExe(arch: 'x86' | 'x64' = 'x86'): Buffer {
  const buf = Buffer.alloc(128, 0);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(0x40, 0x3c); // e_lfanew = 64
  buf[0x40] = 0x50; // 'P'
  buf[0x41] = 0x45; // 'E'
  buf[0x42] = 0x00;
  buf[0x43] = 0x00;
  buf.writeUInt16LE(arch === 'x64' ? 0x8664 : 0x014c, 0x44);
  return buf;
}

function sha256Of(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseSimpleIni(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';') || line.startsWith('#') || line.startsWith('[')) continue;
    const eq = line.indexOf('=');
    if (eq > 0) {
      out[line.slice(0, eq).trim().toLowerCase()] = line.slice(eq + 1).trim();
    }
  }
  return out;
}

function writeStagedPrivateFont(
  ws: string,
  opts: {
    privateFamily?: string;
    installRel?: string;
    requiresProxyLoad?: boolean;
    mode?: string;
    extraEntries?: Array<Record<string, unknown>>;
  } = {}
): { patchedRel: string; installRel: string; bytes: Buffer } {
  const installRel = opts.installRel ?? 'papercup_font.ttf';
  const patchedRel = '.papercup/data/vn/fonts/papercup_font.ttf';
  const fontBytes = Buffer.from('OTTO-SYNTHETIC-PRIVATE-FONT-PAYLOAD', 'utf8');
  const absFont = path.join(ws, ...patchedRel.split('/'));
  fs.mkdirSync(path.dirname(absFont), { recursive: true });
  fs.writeFileSync(absFont, fontBytes);
  const manifestPath = path.join(ws, '.papercup', 'data', 'vn', 'fonts', 'manifest.json');
  const primaryEntry = {
    install_rel: installRel,
    patched_rel: patchedRel,
    mode: opts.mode ?? 'remap',
    private_family: opts.privateFamily ?? 'PCupFont',
    requires_proxy_load: opts.requiresProxyLoad ?? true,
    sha256: sha256Of(fontBytes),
    bytes: fontBytes.length,
  };
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ schema: 1, entries: [...(opts.extraEntries ?? []), primaryEntry] }, null, 2),
    'utf8'
  );
  return { patchedRel, installRel, bytes: fontBytes };
}

describe('Unified RuntimeAssembler & PAPERCUP_FONT_FAMILY contracts', () => {
  it('auto-assembles pure font-load proxy (version.dll + papercup_patch.ini with codepage=0, charset=128) for Path B private fonts without corrupting CP932', () => {
    assert.equal(RuntimeAssembler.assemble, assemblePostBuildRuntime);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-runtime-pathb-'));
    try {
      const ws = path.join(tmpRoot, 'ws');
      const patchDir = path.join(tmpRoot, 'patch');
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(path.join(patchDir, 'files'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'Game.exe'), buildMinimalPeExe('x86'));
      writeStagedPrivateFont(ws, { privateFamily: 'PCupFont', installRel: 'papercup_font.ttf', requiresProxyLoad: true });

      const dummyScriptBuf = Buffer.from('cp932-remapped-script-bytes', 'utf8');
      fs.writeFileSync(path.join(patchDir, 'files', 'scene.int'), dummyScriptBuf);
      const artifacts: PatchArtifactEntry[] = [
        {
          kind: 'replace_archive',
          patch_rel: 'files/scene.int',
          install_rel: 'scene.int',
          action: 'replace',
          sha256: sha256Of(dummyScriptBuf),
          bytes: dummyScriptBuf.length,
        },
      ];
      const manifest: Record<string, unknown> = {
        schema: 1,
        format: 'papercup-delta-patch',
        engine: 'catsystem2',
        encoding: { target: 'cp932', char_remap: true },
        hook: { needed: false, mode: 'none' },
        changed_files: ['scene.int'],
        artifacts,
      };
      fs.writeFileSync(path.join(patchDir, 'patch_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

      const merged = mergePostBuildPatchAssets({
        workspace: ws,
        patchDir,
        gameDir: ws,
        manifest,
        artifacts,
        adapterEngine: 'catsystem2',
        homeDir: tmpRoot,
      });

      assert.equal(merged.runtimeAssembly.assembled, true, 'Expected RuntimeAssembler to assemble Path B private font proxy');
      assert.equal(merged.runtimeAssembly.mode, 'win32_proxy_font_only');
      assert.equal(merged.runtimeAssembly.fontFamily, 'PCupFont');
      assert.equal(merged.runtimeAssembly.fontFile, 'papercup_font.ttf');
      assert.equal(merged.runtimeAssembly.proxyDll, 'version.dll');
      assert.equal(merged.runtimeAssembly.configFile, 'papercup_patch.ini');
      assert.ok(merged.addedCount >= 3, `Expected font + ini + proxy DLL added, got ${merged.addedCount}`);

      const iniPath = path.join(patchDir, 'files', 'papercup_patch.ini');
      assert.ok(fs.existsSync(iniPath), 'Expected files/papercup_patch.ini to be emitted');
      const iniKv = parseSimpleIni(fs.readFileSync(iniPath, 'utf8'));
      assert.equal(iniKv.codepage, '0', 'Path B pure font-load mode MUST keep codepage=0 to avoid corrupting CP932 bytes');
      assert.equal(iniKv.charset, '128', 'Path B pure font-load mode MUST preserve SHIFTJIS_CHARSET (128)');
      assert.equal(iniKv.font_name, 'PCupFont');
      assert.equal(iniKv.font_file, 'papercup_font.ttf');
      assert.equal(iniKv.force_font_name, '1');
      assert.equal(iniKv.enable_width_compat, '0');

      const proxyArt = artifacts.find((a) => a.kind === 'hook_proxy');
      assert.ok(proxyArt, 'Expected hook_proxy artifact to be added');
      assert.equal(proxyArt.install_rel, 'version.dll');
      const proxyAbs = path.join(patchDir, ...proxyArt.patch_rel.split('/'));
      assert.ok(fs.existsSync(proxyAbs), 'Expected prebuilt x86 version.dll to be copied into patch');
      assert.equal(sha256Of(fs.readFileSync(proxyAbs)), proxyArt.sha256);

      const hookMeta = manifest.hook as Record<string, unknown>;
      assert.equal(hookMeta.needed, true);
      assert.equal(hookMeta.mode, 'win32_proxy_font_only');
      assert.equal(hookMeta.codepage, 0);
      assert.equal(hookMeta.charset, 128);
      assert.equal(hookMeta.font_name, 'PCupFont');
      assert.equal(hookMeta.font_file, 'papercup_font.ttf');
      assert.equal(hookMeta.force_font_name, true);
      assert.equal(hookMeta.enable_width_compat, false);
      assert.equal(hookMeta.proxy_bundled, true);
      assert.ok(
        (manifest.changed_files as string[]).includes('papercup_patch.ini') &&
          (manifest.changed_files as string[]).includes('version.dll'),
        'Expected changed_files to include assembled papercup_patch.ini and version.dll'
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('merges private font into existing Path A papercup_patch.ini while preserving codepage/charset/comments and bundling missing proxy DLL', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-runtime-patha-'));
    try {
      const ws = path.join(tmpRoot, 'ws');
      const patchDir = path.join(tmpRoot, 'patch');
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(path.join(patchDir, 'files'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'Game.exe'), buildMinimalPeExe('x86'));
      writeStagedPrivateFont(ws, { privateFamily: 'PCupFont', installRel: 'papercup_font.ttf', requiresProxyLoad: true });

      const initialIni = [
        '; Custom Path A adapter header',
        '[patch]',
        'codepage=54936',
        'charset=134',
        'font_name=Microsoft YaHei',
        'force_font_name=1',
        'enable_width_compat=1',
        'custom_keep=yes',
        '',
      ].join('\r\n');
      const initialIniBuf = Buffer.from(initialIni, 'utf8');
      fs.writeFileSync(path.join(patchDir, 'files', 'papercup_patch.ini'), initialIniBuf);

      const artifacts: PatchArtifactEntry[] = [
        {
          kind: 'hook_config',
          patch_rel: 'files/papercup_patch.ini',
          install_rel: 'papercup_patch.ini',
          action: 'add',
          sha256: sha256Of(initialIniBuf),
          bytes: initialIniBuf.length,
        },
      ];
      const manifest: Record<string, unknown> = {
        schema: 1,
        format: 'papercup-delta-patch',
        encoding: { target: 'gb18030' },
        hook: {
          needed: true,
          mode: 'win32_proxy',
          codepage: 54936,
          charset: 134,
          font_name: 'Microsoft YaHei',
          force_font_name: true,
          enable_width_compat: true,
          config_file: 'papercup_patch.ini',
        },
        changed_files: ['papercup_patch.ini'],
        artifacts,
      };

      const res = RuntimeAssembler.assemble({
        workspace: ws,
        patchDir,
        gameDir: ws,
        manifest,
        artifacts,
        homeDir: tmpRoot,
      });

      assert.equal(res.assembled, true);
      assert.equal(res.mode, 'win32_proxy');
      assert.equal(res.updatedArtifacts.length, 1, 'Expected existing hook_config artifact to be updated in-place');
      assert.ok(
        res.addedArtifacts.some((a) => a.kind === 'hook_proxy' && a.install_rel === 'version.dll'),
        'Expected missing proxy DLL to be bundled'
      );

      const mergedIniText = fs.readFileSync(path.join(patchDir, 'files', 'papercup_patch.ini'), 'utf8');
      assert.match(mergedIniText, /; Custom Path A adapter header/, 'Existing INI comments must be preserved');
      const kv = parseSimpleIni(mergedIniText);
      assert.equal(kv.codepage, '54936', 'Path A codepage must be preserved');
      assert.equal(kv.charset, '134', 'Path A charset must be preserved');
      assert.equal(kv.enable_width_compat, '1', 'Path A width compat must be preserved');
      assert.equal(kv.custom_keep, 'yes', 'Untouched custom INI keys must be preserved');
      assert.equal(kv.font_name, 'PCupFont', 'Private font family must supersede hardcoded Microsoft YaHei');
      assert.equal(kv.font_file, 'papercup_font.ttf');
      assert.equal(kv.force_font_name, '1');
      assert.equal(
        mergedIniText.match(/^font_name=/gim)?.length ?? 0,
        1,
        'font_name key must not be duplicated in merged INI'
      );

      // Direct unit check on mergePatchIniSection section isolation
      const customMerged = mergePatchIniSection('[other]\nfont_name=KeepOther\n[patch]\ncodepage=936\n', {
        font_name: 'PCupFont',
        font_file: 'fonts/p.ttf',
      });
      assert.match(customMerged, /\[other\]\r\nfont_name=KeepOther\r\n/);
      assert.match(customMerged, /\[patch\]\r\ncodepage=936\r\nfont_name=PCupFont\r\nfont_file=fonts\/p\.ttf\r\n/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('resolves PAPERCUP_FONT_FAMILY prioritizing requires_proxy_load entries and propagates it to v2 build_patch env (overridable by extraEnv)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-font-env-'));
    try {
      const ws = path.join(tmpRoot, 'ws');
      const adapterDir = path.join(tmpRoot, 'demo-adapter');
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(adapterDir, { recursive: true });

      assert.equal(resolveWorkspaceFontFamily(ws), null, 'Empty workspace must resolve null font family');

      writeStagedPrivateFont(ws, {
        privateFamily: 'PCupPrivate',
        requiresProxyLoad: true,
        mode: 'remap',
        extraEntries: [
          {
            install_rel: 'subset.ttf',
            patched_rel: '.papercup/data/vn/fonts/subset.ttf',
            mode: 'subset',
            private_family: 'SubsetOnlyFont',
            requires_proxy_load: false,
          },
        ],
      });
      assert.equal(
        resolveWorkspaceFontFamily(ws),
        'PCupPrivate',
        'requires_proxy_load=true non-subset entry must take priority over subset entries'
      );

      const probeScript = path.join(adapterDir, 'dump_env.py');
      fs.writeFileSync(
        probeScript,
        `import json, os, sys\nwith open(sys.argv[1], 'w', encoding='utf-8') as f:\n    json.dump({'fontFamily': os.environ.get('PAPERCUP_FONT_FAMILY')}, f)\n`,
        'utf8'
      );
      const outJsonAuto = path.join(tmpRoot, 'env-auto.json');
      const outJsonOverride = path.join(tmpRoot, 'env-override.json');

      const fakeAdapter: ResolvedGameAdapter = {
        kind: 'v2',
        name: 'env-probe',
        engine: 'env-probe',
        tier: 'workspace',
        directory: adapterDir,
        manifestPath: path.join(adapterDir, 'adapter.json'),
        verified: true,
        manifest: {
          schema: 2,
          name: 'env-probe',
          engine: 'env-probe',
          extract: { command: ['{python}', '{adapter_dir}/dump_env.py', '{out_corpus}'] },
          build_patch: { command: ['{python}', '{adapter_dir}/dump_env.py', '{out_patch_dir}'] },
        },
      };

      await runAdapterCommand({
        workspace: ws,
        gameDir: ws,
        adapter: fakeAdapter,
        phase: 'build_patch',
        outPatchDir: outJsonAuto,
        homeDir: tmpRoot,
      });
      assert.deepEqual(JSON.parse(fs.readFileSync(outJsonAuto, 'utf8')), { fontFamily: 'PCupPrivate' });

      await runAdapterCommand({
        workspace: ws,
        gameDir: ws,
        adapter: fakeAdapter,
        phase: 'build_patch',
        outPatchDir: outJsonOverride,
        extraEnv: { PAPERCUP_FONT_FAMILY: 'ExplicitOverrideFont' },
        homeDir: tmpRoot,
      });
      assert.deepEqual(JSON.parse(fs.readFileSync(outJsonOverride, 'utf8')), {
        fontFamily: 'ExplicitOverrideFont',
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Declarative adapter capabilities across providers & repo adapters', () => {
  it('declares valid scriptOverlayMode & uiAssetMode on all 6 providers and validates v2 adapter.json fields strictly', () => {
    for (const provider of DEFAULT_GAME_ADAPTER_PROVIDERS) {
      assert.ok(
        (SCRIPT_OVERLAY_MODES as readonly string[]).includes(provider.capabilities.scriptOverlayMode),
        `Provider ${provider.id} has invalid scriptOverlayMode: ${String(provider.capabilities.scriptOverlayMode)}`
      );
      assert.ok(
        (UI_ASSET_MODES as readonly string[]).includes(provider.capabilities.uiAssetMode),
        `Provider ${provider.id} has invalid uiAssetMode: ${String(provider.capabilities.uiAssetMode)}`
      );
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-manifest-cap-'));
    try {
      const okDir = path.join(tmpDir, 'ok-adapter');
      const badDir = path.join(tmpDir, 'bad-adapter');
      fs.mkdirSync(okDir, { recursive: true });
      fs.mkdirSync(badDir, { recursive: true });
      const baseManifest = {
        schema: 2,
        name: 'demo-cap-adapter',
        engine: 'demo-cap',
        extract: { command: ['{python}', '{adapter_dir}/extract.py', '{game_dir}', '{out_corpus}'] },
        build_patch: { command: ['{python}', '{adapter_dir}/build_patch.py', '{game_dir}', '{translated_jsonl}', '{out_patch_dir}'] },
      };

      const okManifestPath = path.join(okDir, 'adapter.json');
      fs.writeFileSync(
        okManifestPath,
        JSON.stringify({
          ...baseManifest,
          script_overlay_mode: 'archive_overlay',
          ui_asset_mode: 'adapter_packed',
        }),
        'utf8'
      );
      const okRes = validateAdapterManifestDetailed(okManifestPath, 'demo-cap-adapter');
      assert.equal(okRes.errors.length, 0, `Expected valid capabilities to pass: ${okRes.errors.join('; ')}`);

      const badManifestPath = path.join(badDir, 'adapter.json');
      fs.writeFileSync(
        badManifestPath,
        JSON.stringify({
          ...baseManifest,
          script_overlay_mode: 'invalid_overlay_mode',
          ui_asset_mode: 'invalid_ui_mode',
        }),
        'utf8'
      );
      const badRes = validateAdapterManifestDetailed(badManifestPath, 'demo-cap-adapter');
      assert.ok(
        badRes.errors.some((e) => e.includes('script_overlay_mode')),
        `Expected script_overlay_mode error, got: ${badRes.errors.join('; ')}`
      );
      assert.ok(
        badRes.errors.some((e) => e.includes('ui_asset_mode')),
        `Expected ui_asset_mode error, got: ${badRes.errors.join('; ')}`
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves exact declarative capabilities for all 4 repo adapters, built-in archive kinds, and unmatched workspace defaults', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-caps-matrix-'));
    const repoAdaptersDir = path.join(REPO_ROOT, 'adapters');
    try {
      // Unmatched empty workspace -> safe backwards-compatible defaults
      const emptyWs = path.join(tmpRoot, 'empty');
      fs.mkdirSync(emptyWs, { recursive: true });
      const emptyCaps = resolveWorkspaceCapabilities(emptyWs, { homeDir: tmpRoot, repoAdaptersDir });
      assert.equal(emptyCaps.match, null);
      assert.equal(emptyCaps.scriptOverlayMode, 'loose_files');
      assert.equal(emptyCaps.uiAssetMode, 'platform_loose');

      // 4 repo v2 adapters
      const repoCases: Array<{
        dir: string;
        setup: (dir: string) => void;
        expectedName: string;
        expectedOverlay: 'loose_files' | 'archive_overlay' | 'replace_archive';
        expectedUi: 'platform_loose' | 'adapter_packed';
      }> = [
        {
          dir: 'artemis',
          setup: (d) => fs.writeFileSync(path.join(d, 'root.pfs'), Buffer.from('pf8\x00\x00\x00\x00\x00', 'latin1')),
          expectedName: 'artemis-pfs',
          expectedOverlay: 'archive_overlay',
          expectedUi: 'adapter_packed',
        },
        {
          dir: 'catsystem2',
          setup: (d) => fs.writeFileSync(path.join(d, 'scene.int'), Buffer.from('KIF\x00\x00\x00\x00\x00', 'latin1')),
          expectedName: 'catsystem2-kif',
          expectedOverlay: 'replace_archive',
          expectedUi: 'adapter_packed',
        },
        {
          dir: 'qlie',
          setup: (d) => {
            fs.writeFileSync(path.join(d, 'data0.pack'), Buffer.from('FilePackVer3.1\x00\x00', 'latin1'));
            fs.writeFileSync(path.join(d, 'EngineSetting.exe'), buildMinimalPeExe('x86'));
          },
          expectedName: 'qlie-pack',
          expectedOverlay: 'archive_overlay',
          expectedUi: 'adapter_packed',
        },
        {
          dir: 'nexas',
          setup: (d) => fs.writeFileSync(path.join(d, 'Script.pac'), Buffer.from('PACF\x00\x00\x00\x00\x00\x00\x00\x00', 'latin1')),
          expectedName: 'nexas-pacf',
          expectedOverlay: 'replace_archive',
          expectedUi: 'platform_loose',
        },
      ];

      for (const tc of repoCases) {
        const ws = path.join(tmpRoot, tc.dir);
        fs.mkdirSync(ws, { recursive: true });
        tc.setup(ws);
        const resolved = resolveWorkspaceCapabilities(ws, { homeDir: tmpRoot, repoAdaptersDir });
        assert.ok(resolved.match, `Expected ${tc.expectedName} to match fixture ${tc.dir}`);
        assert.equal(resolved.match.match.name, tc.expectedName);
        assert.equal(resolved.scriptOverlayMode, tc.expectedOverlay);
        assert.equal(resolved.uiAssetMode, tc.expectedUi);
        const viaMatch = resolveMatchCapabilities(resolved.match);
        assert.equal(viaMatch.scriptOverlayMode, tc.expectedOverlay);
        assert.equal(viaMatch.uiAssetMode, tc.expectedUi);
      }

      // Built-in archive per-match overrides: .rpa -> loose_files, .xp3 -> archive_overlay, .nsa -> replace_archive
      const rpaWs = path.join(tmpRoot, 'rpa-ws');
      const rpaSrc = path.join(tmpRoot, 'rpa-src');
      fs.mkdirSync(path.join(rpaWs, 'game'), { recursive: true });
      fs.mkdirSync(rpaSrc, { recursive: true });
      fs.writeFileSync(path.join(rpaSrc, 'script.rpy'), 'label start:\n    "hello"\n', 'utf8');
      fs.writeFileSync(
        path.join(rpaSrc, RPA_MANIFEST),
        JSON.stringify({ version: 'RPA-3.0', key: 0x12345678, entries: [{ path: 'script.rpy' }] }),
        'utf8'
      );
      repackRpa(rpaSrc, path.join(rpaWs, 'game', 'scripts.rpa'));
      assert.equal(
        resolveWorkspaceCapabilities(rpaWs, { homeDir: tmpRoot, repoAdaptersDir }).scriptOverlayMode,
        'loose_files'
      );

      const xp3Ws = path.join(tmpRoot, 'xp3-ws');
      fs.mkdirSync(xp3Ws, { recursive: true });
      packDeltaXp3([['scenario/init.ks', Buffer.from('*start\r\nhello[p]\r\n', 'utf8')]], path.join(xp3Ws, 'data.xp3'));
      assert.equal(
        resolveWorkspaceCapabilities(xp3Ws, { homeDir: tmpRoot, repoAdaptersDir }).scriptOverlayMode,
        'archive_overlay'
      );

      const nsaWs = path.join(tmpRoot, 'nsa-ws');
      const nsaSrc = path.join(tmpRoot, 'nsa-src');
      fs.mkdirSync(nsaWs, { recursive: true });
      fs.mkdirSync(nsaSrc, { recursive: true });
      fs.writeFileSync(path.join(nsaSrc, '0.txt'), '*define\r\ngame\r\n*start\r\nhello\\\r\n', 'utf8');
      fs.writeFileSync(
        path.join(nsaSrc, NSA_MANIFEST),
        JSON.stringify({ entries: [{ path: '0.txt', compression: 0 }] }),
        'utf8'
      );
      repackNsa(nsaSrc, path.join(nsaWs, 'arc.nsa'));
      assert.equal(
        resolveWorkspaceCapabilities(nsaWs, { homeDir: tmpRoot, repoAdaptersDir }).scriptOverlayMode,
        'replace_archive'
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('vn_smoke_live capability-aware sceneJumpOverlay & unexpected-exit sandbox forensics', () => {
  const TINY_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000000040001e221bc330000000049454e44ae426082',
    'hex'
  );

  function createControllableMockDriver(): {
    factory: LiveSmokeDriverFactory;
    triggerExit: (info: LiveSmokeDriverExitInfo) => void;
    launchedWorkDirs: string[];
  } {
    let activeExitListener: ((info: LiveSmokeDriverExitInfo) => void) | null = null;
    const launchedWorkDirs: string[] = [];
    let frameCounter = 0;

    const factory: LiveSmokeDriverFactory = (params) => {
      launchedWorkDirs.push(params.workDir);
      return {
        ready: Promise.resolve({
          pid: 5100 + launchedWorkDirs.length,
          windowTitle: 'Mock Live VN',
          width: 800,
          height: 600,
        }),
        async capture(format) {
          frameCounter += 1;
          return {
            buffer: MINIMAL_PNG,
            mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
            width: 800,
            height: 600,
            captureMethod: 'printwindow',
            uniform: false,
            hash: `mock-frame-${frameCounter}`,
            windowTitle: 'Mock Live VN',
          };
        },
        async sendInput() {},
        async stop() {},
        onExit(listener) {
          activeExitListener = listener;
          return () => {
            if (activeExitListener === listener) activeExitListener = null;
          };
        },
      };
    };

    return {
      factory,
      launchedWorkDirs,
      triggerExit(info) {
        activeExitListener?.(info);
      },
    };
  }

  it('surfaces scriptOverlayMode and archive-only sceneJumpOverlay warning/hints on archive engines vs loose_files engines', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-live-cap-'));
    try {
      // 1) Archive-only engine (Artemis .pfs -> scriptOverlayMode='archive_overlay')
      const artemisWs = path.join(tmpRoot, 'artemis-ws');
      fs.mkdirSync(path.join(artemisWs, '.papercup', 'tmp', 'scene-jump'), { recursive: true });
      fs.writeFileSync(path.join(artemisWs, 'Game.exe'), buildMinimalPeExe('x86'));
      fs.writeFileSync(path.join(artemisWs, 'root.pfs'), Buffer.from('pf8\x00\x00\x00\x00\x00', 'latin1'));
      fs.writeFileSync(path.join(artemisWs, '.papercup', 'tmp', 'scene-jump', 'start.ast'), '-- jump\n', 'utf8');

      const mockA = createControllableMockDriver();
      const ctrlA = new LiveSmokeController({
        workspace: artemisWs,
        homeDir: tmpRoot,
        driverFactory: mockA.factory,
      });
      const toolsA = createVnTools(() => artemisWs, {
        getHomeDir: () => tmpRoot,
        liveSmoke: ctrlA,
      });
      const liveToolA = toolsA.find((t) => t.name === 'vn_smoke_live')!;
      assert.ok(liveToolA, 'Expected vn_smoke_live tool');

      try {
        // Without sceneJumpOverlay: strict dual-track hint (forbids Title grinding even on archive engines)
        const startPlain = await liveToolA.execute(
          'call-1',
          { action: 'start', mode: 'raw', includeScreenshot: false } as any,
          undefined
        );
        const plainPayload = JSON.parse((startPlain.content[0] as any).text);
        assert.equal(plainPayload.scriptOverlayMode, 'archive_overlay');
        assert.equal(plainPayload.state.scriptOverlayMode, 'archive_overlay');
        assert.equal(plainPayload.state.smokeMode, 'boot');
        assert.equal(plainPayload.state.sceneJumpOverlayWarning, null);
        assert.match(plainPayload.nextStepHint, /archive_overlay/);
        assert.match(plainPayload.nextStepHint, /preTranslateProbe=true/);
        assert.match(plainPayload.nextStepHint, /严禁从 Title 点击开始游戏/);
        assert.match(plainPayload.nextStepHint, /smokeMode="direct_scene"/);

        // With loose sceneJumpOverlay: emits clear archive-only warning
        const startJump = await liveToolA.execute(
          'call-2',
          {
            action: 'start',
            mode: 'raw',
            sceneJumpOverlay: '.papercup/tmp/scene-jump',
            includeScreenshot: false,
          } as any,
          undefined
        );
        const jumpPayload = JSON.parse((startJump.content[0] as any).text);
        assert.equal(jumpPayload.scriptOverlayMode, 'archive_overlay');
        assert.ok(
          typeof jumpPayload.warning === 'string' && jumpPayload.warning.includes('archive_overlay'),
          `Expected archive-only sceneJumpOverlay warning, got: ${JSON.stringify(jumpPayload)}`
        );
        assert.equal(jumpPayload.state.sceneJumpOverlayWarning, jumpPayload.warning);
        assert.match(jumpPayload.nextStepHint, /preTranslateProbe=true/);
      } finally {
        await ctrlA.stop();
      }

      // 2) Loose-file workspace (no archive-only match -> scriptOverlayMode='loose_files')
      const looseWs = path.join(tmpRoot, 'loose-ws');
      fs.mkdirSync(path.join(looseWs, '.papercup', 'tmp', 'scene-jump'), { recursive: true });
      fs.writeFileSync(path.join(looseWs, 'Game.exe'), buildMinimalPeExe('x86'));
      fs.writeFileSync(path.join(looseWs, '.papercup', 'tmp', 'scene-jump', 'jump.txt'), 'jump\n', 'utf8');

      const mockL = createControllableMockDriver();
      const ctrlL = new LiveSmokeController({
        workspace: looseWs,
        homeDir: tmpRoot,
        driverFactory: mockL.factory,
      });
      const toolsL = createVnTools(() => looseWs, {
        getHomeDir: () => tmpRoot,
        liveSmoke: ctrlL,
      });
      const liveToolL = toolsL.find((t) => t.name === 'vn_smoke_live')!;

      try {
        const resL = await liveToolL.execute(
          'call-3',
          { action: 'start', mode: 'raw', includeScreenshot: false } as any,
          undefined
        );
        const payloadL = JSON.parse((resL.content[0] as any).text);
        assert.equal(payloadL.scriptOverlayMode, 'loose_files');
        assert.equal(payloadL.state.sceneJumpOverlayWarning, null);
        assert.equal(payloadL.warning, undefined);
        assert.match(payloadL.nextStepHint, /sceneJumpOverlay/);
      } finally {
        await ctrlL.stop();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('preserves sandbox + forensic patch_manifest.json on unexpected exit, bounds retention to MAX_PRESERVED_CRASH_SANDBOXES, and cleans up on explicit stop()', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-live-forensics-'));
    try {
      const ws = path.join(tmpRoot, 'ws');
      const patchDir = path.join(ws, 'patch');
      fs.mkdirSync(path.join(patchDir, 'files'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'Game.exe'), buildMinimalPeExe('x86'));
      const stagedPayload = Buffer.from('patched-script-data', 'utf8');
      fs.writeFileSync(path.join(patchDir, 'files', 'demo.txt'), stagedPayload);
      const manifestPath = path.join(patchDir, 'patch_manifest.json');
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            schema: 1,
            format: 'papercup-delta-patch',
            artifacts: [
              {
                kind: 'replace_file',
                patch_rel: 'files/demo.txt',
                install_rel: 'demo.txt',
                action: 'add',
                sha256: sha256Of(stagedPayload),
                bytes: stagedPayload.length,
              },
            ],
          },
          null,
          2
        ),
        'utf8'
      );

      const mock = createControllableMockDriver();
      const controller = new LiveSmokeController({
        workspace: ws,
        homeDir: tmpRoot,
        driverFactory: mock.factory,
      });
      const tools = createVnTools(() => ws, {
        getHomeDir: () => tmpRoot,
        liveSmoke: controller,
      });
      const liveTool = tools.find((t) => t.name === 'vn_smoke_live')!;

      const preservedDirs: string[] = [];
      for (let i = 1; i <= 3; i++) {
        const started = await controller.start({ mode: 'manifest', patchManifest: 'patch/patch_manifest.json' });
        assert.equal(started.status, 'running');

        // Simulate unexpected process crash
        mock.triggerExit({
          reason: `synthetic crash #${i}`,
          exitCode: -1073741819,
        });

        const afterExit = controller.getState();
        assert.equal(afterExit.status, 'exited');
        assert.ok(afterExit.preservedSandboxDir, `Run #${i} must surface preservedSandboxDir on unexpected exit`);
        assert.ok(!path.isAbsolute(afterExit.preservedSandboxDir!), 'preservedSandboxDir must be workspace-relative');
        assert.ok(!afterExit.preservedSandboxDir!.includes('\\'), 'preservedSandboxDir must be POSIX formatted');

        const absPreserved = path.resolve(ws, afterExit.preservedSandboxDir!);
        assert.ok(fs.existsSync(absPreserved), `Preserved sandbox directory must remain on disk: ${absPreserved}`);
        assert.ok(
          fs.existsSync(path.join(absPreserved, 'demo.txt')),
          'Preserved sandbox must retain staged patch artifacts for forensics'
        );
        assert.ok(
          fs.existsSync(path.join(absPreserved, 'patch_manifest.json')),
          'Preserved sandbox must contain forensic patch_manifest.json copy'
        );
        const markerPath = path.join(absPreserved, PRESERVED_SANDBOX_MARKER);
        assert.ok(fs.existsSync(markerPath), 'Preserved sandbox must contain .papercup_preserved.json marker');
        const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        assert.equal(marker.exitCode, -1073741819);
        assert.match(String(marker.reason), new RegExp(`synthetic crash #${i}`));

        preservedDirs.push(absPreserved);

        // vn_smoke_live(action="status") must surface forensic guidance
        const statusRes = await liveTool.execute('status-call', { action: 'status' } as any, undefined);
        const statusPayload = JSON.parse((statusRes.content[0] as any).text);
        assert.equal(statusPayload.state.preservedSandboxDir, afterExit.preservedSandboxDir);
        assert.match(String(statusPayload.nextStepHint), new RegExp(afterExit.preservedSandboxDir!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      }

      // Bounded retention: after 3 consecutive crashes, at most MAX_PRESERVED_CRASH_SANDBOXES (2) remain
      const smokeTmpDir = path.join(ws, '.papercup', 'tmp', 'smoke');
      const remainingPreserved = fs
        .readdirSync(smokeTmpDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && fs.existsSync(path.join(smokeTmpDir, d.name, PRESERVED_SANDBOX_MARKER)));
      assert.equal(
        remainingPreserved.length,
        MAX_PRESERVED_CRASH_SANDBOXES,
        `Expected preserved crash sandboxes to be bounded to ${MAX_PRESERVED_CRASH_SANDBOXES}, found ${remainingPreserved.length}`
      );
      assert.equal(fs.existsSync(preservedDirs[0]), false, 'Oldest preserved crash sandbox must be evicted');
      assert.equal(fs.existsSync(preservedDirs[2]), true, 'Newest preserved crash sandbox must remain retained');

      // Explicit stop() cleans up ALL preserved crash sandboxes and resets preservedSandboxDir
      const stopped = await controller.stop();
      assert.equal(stopped.status, 'idle');
      assert.equal(stopped.preservedSandboxDir, null);
      for (const dir of preservedDirs) {
        assert.equal(fs.existsSync(dir), false, `Explicit stop() must remove preserved crash sandbox: ${dir}`);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('vn_detect & GameAdapterRegistry unified detection alignment', () => {
  it('surfaces repo v2 adapters cleanly in vn_detect with matching capabilities instead of "未识别到封包"', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-detect-align-'));
    try {
      const fixtures: Array<{
        dir: string;
        setup: (ws: string) => void;
        adapterName: string;
        engine: string;
        overlayMode: string;
        uiMode: string;
      }> = [
        {
          dir: 'artemis',
          setup: (ws) => fs.writeFileSync(path.join(ws, 'root.pfs'), Buffer.from('pf8\x00\x00\x00\x00\x00', 'latin1')),
          adapterName: 'artemis-pfs',
          engine: 'artemis',
          overlayMode: 'archive_overlay',
          uiMode: 'adapter_packed',
        },
        {
          dir: 'catsystem2',
          setup: (ws) => fs.writeFileSync(path.join(ws, 'scene.int'), Buffer.from('KIF\x00\x00\x00\x00\x00', 'latin1')),
          adapterName: 'catsystem2-kif',
          engine: 'catsystem2',
          overlayMode: 'replace_archive',
          uiMode: 'adapter_packed',
        },
        {
          dir: 'nexas',
          setup: (ws) => fs.writeFileSync(path.join(ws, 'Script.pac'), Buffer.from('PACF\x00\x00\x00\x00\x00\x00\x00\x00', 'latin1')),
          adapterName: 'nexas-pacf',
          engine: 'nexas-pacf',
          overlayMode: 'replace_archive',
          uiMode: 'platform_loose',
        },
      ];

      for (const fx of fixtures) {
        const ws = path.join(tmpRoot, fx.dir);
        fs.mkdirSync(ws, { recursive: true });
        fx.setup(ws);

        const registryReport = detectWorkspaceAdapters(ws, { homeDir: tmpRoot });
        assert.ok(registryReport.matches.length > 0, `Expected registry match for ${fx.adapterName}`);
        assert.equal(registryReport.matches[0].match.name, fx.adapterName);

        const tools = createVnTools(() => ws, { getHomeDir: () => tmpRoot });
        const detectTool = tools.find((t) => t.name === 'vn_detect')!;
        assert.ok(detectTool, 'Expected vn_detect tool');

        const res = await detectTool.execute('detect-call', {} as any, undefined);
        const text = (res.content[0] as any).text as string;

        assert.doesNotMatch(
          text,
          /^未识别到封包。?/m,
          `vn_detect must not lead with "未识别到封包" when v2 adapter ${fx.adapterName} matches:\n${text}`
        );
        assert.match(text, /GameAdapterRegistry 匹配结果/);
        assert.match(text, new RegExp(`\\b${fx.adapterName}\\b`));
        assert.match(text, new RegExp(`scriptOverlayMode=${fx.overlayMode}`));
        assert.match(text, new RegExp(`uiAssetMode=${fx.uiMode}`));
        assert.match(text, /\[下一步指引\] 已识别可用引擎\/适配器/);
      }

      // Empty workspace keeps the Stage 0 unready guidance
      const emptyWs = path.join(tmpRoot, 'empty');
      fs.mkdirSync(emptyWs, { recursive: true });
      const emptyTools = createVnTools(() => emptyWs, { getHomeDir: () => tmpRoot });
      const emptyDetect = emptyTools.find((t) => t.name === 'vn_detect')!;
      const emptyRes = await emptyDetect.execute('detect-empty', {} as any, undefined);
      const emptyText = (emptyRes.content[0] as any).text as string;
      assert.match(emptyText, /\[下一步指引\] 尚未命中现成适配器/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Per-process smoke audio mute contracts (config, LiveSmokeController, REST API & Win32 driver)', () => {
  const TINY_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000000040001e221bc330000000049454e44ae426082',
    'hex'
  );

  it('defaults SmokeTestConfig.muteAudio to true, persists global config, and honors papercup.toml [vn.smoke] mute_audio / muteAudio overrides', () => {
    assert.equal(DEFAULT_SMOKE_CONFIG.muteAudio, true, 'DEFAULT_SMOKE_CONFIG.muteAudio must default to true');
    assert.equal(normalizeSmokeConfig({}).muteAudio, true);
    assert.equal(normalizeSmokeConfig({ muteAudio: false }).muteAudio, false);
    assert.equal(normalizeSmokeConfig({ muteAudio: 'nope' as any }).muteAudio, true);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-smoke-mute-cfg-'));
    try {
      const homeDir = path.join(tmpRoot, 'home');
      const ws = path.join(tmpRoot, 'ws');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(ws, { recursive: true });

      // Default state with no config files -> muteAudio = true
      const initial = getSmokeConfigState(ws, homeDir);
      assert.equal(initial.global.muteAudio, true);
      assert.equal(initial.effective.muteAudio, true);

      // Persist global muteAudio=false
      const saved = saveGlobalSmokeConfig({ ...DEFAULT_SMOKE_CONFIG, muteAudio: false }, homeDir);
      assert.equal(saved.muteAudio, false);
      assert.equal(loadGlobalSmokeConfig(homeDir).muteAudio, false);
      assert.equal(getSmokeConfigState(ws, homeDir).effective.muteAudio, false);

      // Workspace papercup.toml [vn.smoke] snake_case mute_audio = true overrides global false
      fs.writeFileSync(path.join(ws, 'papercup.toml'), '[vn.smoke]\nmute_audio = true\n', 'utf8');
      const snakeOverride = getSmokeConfigState(ws, homeDir);
      assert.equal(snakeOverride.workspaceOverride?.muteAudio, true);
      assert.equal(snakeOverride.effective.muteAudio, true);

      // Workspace papercup.toml [vn.smoke] camelCase muteAudio = false overrides global true
      saveGlobalSmokeConfig({ ...DEFAULT_SMOKE_CONFIG, muteAudio: true }, homeDir);
      fs.writeFileSync(path.join(ws, 'papercup.toml'), '[vn.smoke]\nmuteAudio = false\n', 'utf8');
      const camelOverride = getSmokeConfigState(ws, homeDir);
      assert.equal(camelOverride.workspaceOverride?.muteAudio, false);
      assert.equal(camelOverride.effective.muteAudio, false);
      assert.equal(mergeSmokeConfig(DEFAULT_SMOKE_CONFIG, { muteAudio: false }).muteAudio, false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('wires muteAudio into LiveSmokeController.start, LiveSmokeController.setMuted, and vn_smoke_live(action="mute")', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-smoke-mute-ctrl-'));
    try {
      const homeDir = path.join(tmpRoot, 'home');
      const ws = path.join(tmpRoot, 'ws');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(path.join(ws, 'Game.exe'), buildMinimalPeExe('x86'));

      const launchLog: LiveSmokeDriverLaunchParams[] = [];
      const driverMuteCalls: boolean[] = [];
      const mockFactory: LiveSmokeDriverFactory = (params) => {
        launchLog.push(params);
        let currentMuted = params.muteAudio !== false;
        return {
          ready: Promise.resolve({ pid: 6123, windowTitle: 'Mute Test VN', width: 800, height: 600 }),
          async capture(format) {
            return {
              buffer: TINY_PNG,
              mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
              width: 800,
              height: 600,
              captureMethod: 'printwindow',
              uniform: false,
              hash: 'mute-test-frame',
              windowTitle: 'Mute Test VN',
            };
          },
          async sendInput() {},
          async setMuted(muted: boolean) {
            driverMuteCalls.push(muted);
            currentMuted = muted;
            return { ok: true, muted: currentMuted };
          },
          async stop() {},
          onExit() {
            return () => {};
          },
        };
      };

      const controller = new LiveSmokeController({
        workspace: ws,
        homeDir,
        driverFactory: mockFactory,
      });
      const tools = createVnTools(() => ws, {
        getHomeDir: () => homeDir,
        liveSmoke: controller,
      });
      const liveTool = tools.find((t) => t.name === 'vn_smoke_live')!;

      try {
        // Default start uses effective muteAudio=true
        const started = await controller.start({ mode: 'raw' });
        assert.equal(started.status, 'running');
        assert.equal(started.muted, true);
        assert.equal(launchLog[0].muteAudio, true);

        // Live toggle via controller.setMuted(false) -> driver.setMuted(false)
        const unmuted = await controller.setMuted(false);
        assert.equal(unmuted.muted, false);
        assert.deepEqual(driverMuteCalls, [false]);

        // Live toggle via vn_smoke_live(action="mute", muted=true)
        const toolMuteRes = await liveTool.execute(
          'mute-call',
          { action: 'mute', muted: true } as any,
          undefined
        );
        const toolPayload = JSON.parse((toolMuteRes.content[0] as any).text);
        assert.equal(toolPayload.ok, true);
        assert.equal(toolPayload.state.muted, true);
        assert.deepEqual(driverMuteCalls, [false, true]);

        // Explicit start override muteAudio: false
        await controller.stop();
        const startedUnmuted = await controller.start({ mode: 'raw', muteAudio: false });
        assert.equal(startedUnmuted.status, 'running');
        assert.equal(startedUnmuted.muted, false);
        assert.equal(launchLog[1].muteAudio, false);
      } finally {
        await controller.stop();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('exposes POST /api/workbench/smoke/live/mute and POST /api/smoke/config muteAudio cleanly via Hono API router', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-smoke-mute-api-'));
    const homeDir = path.join(tmpRoot, 'home');
    const ws = path.join(tmpRoot, 'ws');
    const savedEnv = {
      PAPERCUP_HOME: process.env.PAPERCUP_HOME,
      USERPROFILE: process.env.USERPROFILE,
      HOME: process.env.HOME,
    };
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });

    try {
      delete process.env.PAPERCUP_HOME;
      process.env.USERPROFILE = homeDir;
      process.env.HOME = homeDir;

      const svc = new AgentService(ws, { sessionMode: 'memory' });
      const app = createApiRouter(svc);
      try {
        // Idle state defaults to muted=true
        const resState = await app.request('/api/workbench/smoke/live/state', {
          headers: { 'X-PaperCup-Workspace': ws },
        });
        assert.equal(resState.status, 200);
        const stateJson = await resState.json();
        assert.equal(stateJson.ok, true);
        assert.equal(stateJson.state.muted, true);

        // Validation: missing/non-boolean muted -> 400
        const resBad1 = await app.request('/api/workbench/smoke/live/mute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-PaperCup-Workspace': ws },
          body: JSON.stringify({}),
        });
        assert.equal(resBad1.status, 400);

        const resBad2 = await app.request('/api/workbench/smoke/live/mute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-PaperCup-Workspace': ws },
          body: JSON.stringify({ muted: 'false' }),
        });
        assert.equal(resBad2.status, 400);

        // Toggle mute false -> true via REST endpoint
        const resMuteFalse = await app.request('/api/workbench/smoke/live/mute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-PaperCup-Workspace': ws },
          body: JSON.stringify({ muted: false }),
        });
        assert.equal(resMuteFalse.status, 200);
        const muteFalseJson = await resMuteFalse.json();
        assert.equal(muteFalseJson.ok, true);
        assert.equal(muteFalseJson.state.muted, false);

        const resMuteTrue = await app.request('/api/workbench/smoke/live/mute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-PaperCup-Workspace': ws },
          body: JSON.stringify({ muted: true }),
        });
        assert.equal(resMuteTrue.status, 200);
        const muteTrueJson = await resMuteTrue.json();
        assert.equal(muteTrueJson.ok, true);
        assert.equal(muteTrueJson.state.muted, true);

        // POST /api/smoke/config persists muteAudio: false
        const resCfg = await app.request('/api/smoke/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-PaperCup-Workspace': ws },
          body: JSON.stringify({ muteAudio: false }),
        });
        assert.equal(resCfg.status, 200);
        const cfgJson = await resCfg.json();
        assert.equal(cfgJson.ok, true);
        assert.equal(cfgJson.global.muteAudio, false);
        assert.equal(cfgJson.effective.muteAudio, false);
      } finally {
        svc.disposeAllRuntimes();
      }
    } finally {
      if (savedEnv.PAPERCUP_HOME === undefined) delete process.env.PAPERCUP_HOME;
      else process.env.PAPERCUP_HOME = savedEnv.PAPERCUP_HOME;
      if (savedEnv.USERPROFILE === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedEnv.USERPROFILE;
      if (savedEnv.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = savedEnv.HOME;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('wires WASAPI ProcessTreeMuteGuard and --mute/--no-mute/set_mute in Win32 drivers and compiles win32-driver.cs cleanly with csc.exe', () => {
    const csPath = path.join(SERVER_SRC_ROOT, 'vn', 'smoke', 'win32-driver.cs');
    const csSource = fs.readFileSync(csPath, 'utf8');

    // Verify key native WASAPI COM interfaces and process-tree snapshot helpers
    for (const requiredSymbol of [
      'BCDE0395-E52F-467C-8E3D-C4579291692E',
      'A95664D2-9614-4F35-A746-DE8DB63617E6',
      '77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F',
      'BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D',
      '87CE5498-68D6-44E5-9215-6DA47EF883D8',
      'CreateToolhelp32Snapshot',
      'ProcessTreeMuteGuard',
      'SetJobAudioMute',
      'SafeReleaseCom',
    ]) {
      assert.ok(csSource.includes(requiredSymbol), `win32-driver.cs missing required symbol: ${requiredSymbol}`);
    }

    const batchPs1 = getWindowsSmokeDriverSource();
    assert.ok(batchPs1.includes('[int]$MuteAudio = 1'), 'Batch PS1 driver must default $MuteAudio = 1');
    assert.ok(batchPs1.includes("'--no-mute'") && batchPs1.includes("'--mute'"), 'Batch PS1 driver must accept --mute/--no-mute');
    assert.ok(batchPs1.includes('PaperCupSmoke.ProcessTreeMuteGuard'), 'Batch PS1 driver must instantiate ProcessTreeMuteGuard');

    const livePs1 = buildWin32LiveSmokeDriverScript();
    assert.ok(livePs1.includes('[int]$MuteAudio = 1'), 'Live PS1 driver must default $MuteAudio = 1');
    assert.ok(livePs1.includes('"--no-mute"') && livePs1.includes('"--mute"'), 'Live PS1 driver must accept --mute/--no-mute');
    assert.ok(livePs1.includes('if ($cmd -eq "set_mute")'), 'Live PS1 driver must handle set_mute JSON command');
    assert.ok(livePs1.includes('PaperCupSmoke.ProcessTreeMuteGuard'), 'Live PS1 driver must instantiate ProcessTreeMuteGuard');

    if (process.platform === 'win32') {
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const cscCandidates = [
        path.join(sysRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
        path.join(sysRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
      ];
      const cscExe = cscCandidates.find((p) => fs.existsSync(p));
      assert.ok(cscExe, 'Expected .NET Framework csc.exe on Windows host');
      const tmpOut = path.join(os.tmpdir(), `papercup-cs-verify-${process.pid}-${Date.now()}.dll`);
      try {
        const res = spawnSync(
          cscExe!,
          ['/nologo', '/warn:4', '/target:library', '/r:System.Drawing.dll', `/out:${tmpOut}`, csPath],
          { encoding: 'utf8', windowsHide: true }
        );
        assert.equal(
          res.status,
          0,
          `csc.exe compilation failed (status=${res.status}):\n${res.stdout}\n${res.stderr}`
        );
      } finally {
        fs.rmSync(tmpOut, { force: true });
      }
    }
  });
});

describe('Archive-level PAPERCUP_SCENE_JUMP_OVERLAY_DIR & dual-track vn_smoke_live hard gates', () => {
  const TINY_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000000040001e221bc330000000049454e44ae426082',
    'hex'
  );

  it('injects PAPERCUP_SCENE_JUMP_OVERLAY_DIR ONLY when sceneJumpOverlayDir is explicitly passed, blocks extraEnv smuggling/traversal, and honors full & partial archive consumption in prepareSmokeSandbox', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-scenejump-env-'));
    try {
      const ws = path.join(tmpRoot, 'ws');
      const adapterDir = path.join(tmpRoot, 'probe-adapter');
      const jumpDir = path.join(ws, '.papercup', 'tmp', 'scene-jump');
      fs.mkdirSync(jumpDir, { recursive: true });
      fs.mkdirSync(adapterDir, { recursive: true });
      fs.writeFileSync(path.join(ws, 'Game.exe'), buildMinimalPeExe('x86'));
      fs.writeFileSync(path.join(jumpDir, 'jump.ast'), '-- jump trigger\n', 'utf8');
      fs.writeFileSync(path.join(jumpDir, 'save.dat'), 'save payload\n', 'utf8');

      const dumpScript = path.join(adapterDir, 'dump_jump_env.py');
      fs.writeFileSync(
        dumpScript,
        `import json, os, sys\nwith open(sys.argv[1], 'w', encoding='utf-8') as f:\n    json.dump({'jumpDir': os.environ.get('PAPERCUP_SCENE_JUMP_OVERLAY_DIR')}, f)\n`,
        'utf8'
      );

      const fakeAdapter: ResolvedGameAdapter = {
        kind: 'v2',
        name: 'jump-env-probe',
        engine: 'jump-env-probe',
        tier: 'workspace',
        directory: adapterDir,
        manifestPath: path.join(adapterDir, 'adapter.json'),
        verified: true,
        manifest: {
          schema: 2,
          name: 'jump-env-probe',
          engine: 'jump-env-probe',
          extract: { command: ['{python}', '{adapter_dir}/dump_jump_env.py', '{out_corpus}'] },
          build_patch: { command: ['{python}', '{adapter_dir}/dump_jump_env.py', '{out_patch_dir}'] },
        },
      };

      // 1) Official build_patch (no sceneJumpOverlayDir) MUST NOT inject PAPERCUP_SCENE_JUMP_OVERLAY_DIR even though .papercup/tmp/scene-jump exists
      const outOfficial = path.join(tmpRoot, 'out-official.json');
      await runAdapterCommand({
        workspace: ws,
        gameDir: ws,
        adapter: fakeAdapter,
        phase: 'build_patch',
        outPatchDir: outOfficial,
        homeDir: tmpRoot,
      });
      assert.deepEqual(JSON.parse(fs.readFileSync(outOfficial, 'utf8')), { jumpDir: null });

      // 2) extraEnv smuggling MUST be blocked by PROTECTED_ADAPTER_ENV_KEYS
      const outSmuggle = path.join(tmpRoot, 'out-smuggle.json');
      await runAdapterCommand({
        workspace: ws,
        gameDir: ws,
        adapter: fakeAdapter,
        phase: 'build_patch',
        outPatchDir: outSmuggle,
        extraEnv: { PAPERCUP_SCENE_JUMP_OVERLAY_DIR: jumpDir },
        homeDir: tmpRoot,
      });
      assert.deepEqual(JSON.parse(fs.readFileSync(outSmuggle, 'utf8')), { jumpDir: null });

      // 3) Explicit sceneJumpOverlayDir injects real resolved directory path
      const outSmoke = path.join(tmpRoot, 'out-smoke.json');
      await runAdapterCommand({
        workspace: ws,
        gameDir: ws,
        adapter: fakeAdapter,
        phase: 'build_patch',
        outPatchDir: outSmoke,
        sceneJumpOverlayDir: '.papercup/tmp/scene-jump',
        homeDir: tmpRoot,
      });
      assert.equal(
        path.resolve(JSON.parse(fs.readFileSync(outSmoke, 'utf8')).jumpDir),
        path.resolve(fs.realpathSync(jumpDir))
      );

      // 4) Traversal outside workspace MUST be rejected
      await assert.rejects(
        () =>
          runAdapterCommand({
            workspace: ws,
            gameDir: ws,
            adapter: fakeAdapter,
            phase: 'build_patch',
            outPatchDir: path.join(tmpRoot, 'out-bad.json'),
            sceneJumpOverlayDir: '../probe-adapter',
            homeDir: tmpRoot,
          }),
        /越界|工作区/
      );

      // 5) prepareSmokeSandbox honors full consumption (scene_jump_overlay_handled=true -> skips loose copy)
      //    and partial consumption (scene_jump_overlay_consumed -> copies ONLY unconsumed files)
      const patchFullDir = path.join(ws, 'patch-full');
      const patchPartialDir = path.join(ws, 'patch-partial');
      fs.mkdirSync(path.join(patchFullDir, 'files'), { recursive: true });
      fs.mkdirSync(path.join(patchPartialDir, 'files'), { recursive: true });
      const arcBuf = Buffer.from('synthetic-overlay-archive', 'utf8');
      fs.writeFileSync(path.join(patchFullDir, 'files', 'root.pfs.000'), arcBuf);
      fs.writeFileSync(path.join(patchPartialDir, 'files', 'scene.int'), arcBuf);

      const fullManifestPath = path.join(patchFullDir, 'patch_manifest.json');
      fs.writeFileSync(
        fullManifestPath,
        JSON.stringify({
          schema: 1,
          format: 'papercup-delta-patch',
          scene_jump_overlay_handled: true,
          scene_jump_overlay_consumed: ['jump.ast', 'save.dat'],
          artifacts: [
            {
              kind: 'archive_overlay',
              patch_rel: 'files/root.pfs.000',
              install_rel: 'root.pfs.000',
              action: 'add',
              sha256: sha256Of(arcBuf),
              bytes: arcBuf.length,
            },
          ],
        }),
        'utf8'
      );
      const sbFull = prepareSmokeSandbox(ws, fullManifestPath, {
        homeDir: tmpRoot,
        sceneJumpOverlay: '.papercup/tmp/scene-jump',
      });
      try {
        assert.equal(sbFull.sceneJumpOverlayHandled, true);
        assert.deepEqual(sbFull.sceneJumpOverlayConsumed, ['jump.ast', 'save.dat']);
        assert.deepEqual(sbFull.sceneJumpFiles, []);
        assert.equal(fs.existsSync(path.join(sbFull.sandboxDir, 'jump.ast')), false, 'Consumed archive jump file must NOT be copied loose');
        assert.equal(fs.existsSync(path.join(sbFull.sandboxDir, 'save.dat')), false);
      } finally {
        sbFull.cleanup();
      }

      const partialManifestPath = path.join(patchPartialDir, 'patch_manifest.json');
      fs.writeFileSync(
        partialManifestPath,
        JSON.stringify({
          schema: 1,
          format: 'papercup-delta-patch',
          scene_jump_overlay_handled: false,
          scene_jump_overlay_consumed: ['jump.ast'],
          artifacts: [
            {
              kind: 'replace_archive',
              patch_rel: 'files/scene.int',
              install_rel: 'scene.int',
              action: 'add',
              sha256: sha256Of(arcBuf),
              bytes: arcBuf.length,
            },
          ],
        }),
        'utf8'
      );
      const sbPartial = prepareSmokeSandbox(ws, partialManifestPath, {
        homeDir: tmpRoot,
        sceneJumpOverlay: '.papercup/tmp/scene-jump',
      });
      try {
        assert.notEqual(sbPartial.sceneJumpOverlayHandled, true);
        assert.deepEqual(sbPartial.sceneJumpOverlayConsumed, ['jump.ast']);
        assert.deepEqual(
          (sbPartial.sceneJumpFiles ?? []).map((f) => f.rel),
          ['save.dat'],
          'Only unconsumed files must be overlaid as loose files'
        );
        assert.equal(fs.existsSync(path.join(sbPartial.sandboxDir, 'jump.ast')), false);
        assert.equal(fs.existsSync(path.join(sbPartial.sandboxDir, 'save.dat')), true);
      } finally {
        sbPartial.cleanup();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces all 4 dual-track hard gates in LiveSmokeController & vn_smoke_live (direct_scene require, boot advance block, boot 6-step budget, boot dialogue commit block)', async () => {
    assert.equal(BOOT_MAX_INTERACTION_STEPS, 6);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-dualtrack-gates-'));
    try {
      const ws = path.join(tmpRoot, 'ws');
      const jumpDir = path.join(ws, '.papercup', 'tmp', 'scene-jump');
      const patchDir = path.join(ws, 'patch');
      const patchHandledDir = path.join(ws, 'patch-handled');
      fs.mkdirSync(jumpDir, { recursive: true });
      fs.mkdirSync(path.join(patchDir, 'files'), { recursive: true });
      fs.mkdirSync(path.join(patchHandledDir, 'files'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'Game.exe'), buildMinimalPeExe('x86'));
      fs.writeFileSync(path.join(jumpDir, 'jump.txt'), 'jump trigger\n', 'utf8');

      const dummyArtBuf = Buffer.from('patched', 'utf8');
      fs.writeFileSync(path.join(patchDir, 'files', 'demo.txt'), dummyArtBuf);
      fs.writeFileSync(
        path.join(patchDir, 'patch_manifest.json'),
        JSON.stringify({
          schema: 1,
          format: 'papercup-delta-patch',
          artifacts: [
            {
              kind: 'replace_file',
              patch_rel: 'files/demo.txt',
              install_rel: 'demo.txt',
              action: 'add',
              sha256: sha256Of(dummyArtBuf),
              bytes: dummyArtBuf.length,
            },
          ],
        }),
        'utf8'
      );

      fs.writeFileSync(path.join(patchHandledDir, 'files', 'root.pfs.000'), dummyArtBuf);
      fs.writeFileSync(
        path.join(patchHandledDir, 'patch_manifest.json'),
        JSON.stringify({
          schema: 1,
          format: 'papercup-delta-patch',
          scene_jump_overlay_handled: true,
          scene_jump_overlay_consumed: ['script/start.ast'],
          artifacts: [
            {
              kind: 'archive_overlay',
              patch_rel: 'files/root.pfs.000',
              install_rel: 'root.pfs.000',
              action: 'add',
              sha256: sha256Of(dummyArtBuf),
              bytes: dummyArtBuf.length,
            },
          ],
        }),
        'utf8'
      );

      let frameIdx = 0;
      const mockFactory: LiveSmokeDriverFactory = () => ({
        ready: Promise.resolve({ pid: 7201, windowTitle: 'DualTrack VN', width: 800, height: 600 }),
        async capture(format) {
          frameIdx += 1;
          return {
            buffer: TINY_PNG,
            mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
            width: 800,
            height: 600,
            captureMethod: 'printwindow',
            uniform: false,
            hash: `dt-frame-${frameIdx}`,
            windowTitle: 'DualTrack VN',
          };
        },
        async sendInput() {
          return { inputMode: 'background', inputIgnoredBackground: false, inputEffective: true };
        },
        async stop() {},
        onExit() {
          return () => {};
        },
      });

      const controller = new LiveSmokeController({
        workspace: ws,
        homeDir: tmpRoot,
        driverFactory: mockFactory,
      });
      const tools = createVnTools(() => ws, {
        getHomeDir: () => tmpRoot,
        liveSmoke: controller,
      });
      const liveTool = tools.find((t) => t.name === 'vn_smoke_live')!;
      const profile = {
        sourceLang: 'ja',
        targetLang: 'zh-CN',
        style: 'natural',
        maxLenRatio: 2.0,
        maxLenAbs: 0,
        controlPattern: '',
      };

      try {
        // Gate 0: smokeMode="direct_scene" without sceneJumpOverlay (and manifest without scene_jump_overlay_handled) MUST reject
        await assert.rejects(
          () => controller.start({ patchManifest: 'patch/patch_manifest.json', smokeMode: 'direct_scene' }),
          (err: unknown) => err instanceof SmokeError && /direct_scene/.test(err.message)
        );

        // Start on Track 1 (boot)
        const bootState = await controller.start({
          patchManifest: 'patch/patch_manifest.json',
          smokeMode: 'boot',
        });
        assert.equal(bootState.smokeMode, 'boot');
        assert.equal(bootState.bootInteractionSteps, 0);

        // Gate 1: boot track MUST hard-reject advanceDialogue & vn_smoke_live(action="advance")
        await assert.rejects(
          () => controller.advanceDialogue({ steps: 2 }),
          (err: unknown) => err instanceof SmokeError && /boot/.test(err.message)
        );
        const advToolRes = (await liveTool.execute(
          'boot-adv-block',
          { action: 'advance', steps: 2 } as any,
          undefined
        )) as any;
        assert.equal(advToolRes.isError, true, 'vn_smoke_live(action="advance") must fail on boot track');

        // Gate 2: boot track allows move/wheel free + up to 6 click/key steps, then hard-rejects step 7
        await controller.sendInput({ type: 'move', xNorm: 0.3, yNorm: 0.3, skipPostCapture: true });
        await controller.sendInput({ type: 'wheel', delta: -1, skipPostCapture: true });
        assert.equal(controller.getState().bootInteractionSteps, 0, 'move/wheel must not consume boot click/key budget');

        for (let step = 1; step <= BOOT_MAX_INTERACTION_STEPS; step++) {
          const st = await controller.sendInput({
            type: step % 2 === 1 ? 'click' : 'key',
            ...(step % 2 === 1 ? { xNorm: 0.5, yNorm: 0.5 } : { key: 'escape' as const }),
            skipPostCapture: true,
          });
          assert.equal(st.bootInteractionSteps, step);
        }

        // 7th click/key via sendInput MUST reject
        await assert.rejects(
          () => controller.sendInput({ type: 'click', xNorm: 0.5, yNorm: 0.5, skipPostCapture: true }),
          (err: unknown) => err instanceof SmokeError && /6/.test(err.message)
        );
        // batch containing click/key when budget is full MUST reject
        await assert.rejects(
          () => controller.runBatch([{ type: 'key', key: 'enter' }]),
          (err: unknown) => err instanceof SmokeError && /6/.test(err.message)
        );

        // Gate 3: boot track commitReport rejects dialogue/dialogue_start/choice/backlog and direct_scene spoofing,
        //         while allowing title + config commits
        const fTitle = await controller.captureFrame({ format: 'png', saveToDisk: true });
        const fConfig = await controller.captureFrame({ format: 'png', saveToDisk: true });
        for (const forbiddenLabel of ['dialogue', 'dialogue_start', 'choice', 'backlog']) {
          await assert.rejects(
            () =>
              controller.commitReport({
                frames: [{ seq: fTitle.seq, label: forbiddenLabel as any }],
                profile,
                skipVision: true,
              }),
            (err: unknown) => err instanceof SmokeError && /boot/.test(err.message),
            `boot track must reject commitReport with label=${forbiddenLabel}`
          );
        }
        await assert.rejects(
          () =>
            controller.commitReport({
              frames: [{ seq: fTitle.seq, label: 'title' }],
              smokeMode: 'direct_scene',
              profile,
              skipVision: true,
            }),
          (err: unknown) => err instanceof SmokeError && /direct_scene/.test(err.message)
        );

        const bootCommit = await controller.commitReport({
          frames: [
            { seq: fTitle.seq, label: 'title' },
            { seq: fConfig.seq, label: 'config' },
          ],
          profile,
          skipVision: true,
        });
        assert.equal(bootCommit.report.ok, true);
        assert.equal(bootCommit.report.smokeMode, 'boot');

        // Track 2 (direct_scene) via archive-packed manifest (scene_jump_overlay_handled=true, NO loose sceneJumpOverlay needed!)
        const directArcState = await controller.start({
          patchManifest: 'patch-handled/patch_manifest.json',
          smokeMode: 'direct_scene',
        });
        assert.equal(directArcState.smokeMode, 'direct_scene');
        assert.equal(directArcState.sceneJumpOverlayHandled, true);
        assert.equal(directArcState.sceneJumpOverlayWarning, null);

        // > 6 interaction steps + advanceDialogue + dialogue_start commit all succeed on direct_scene
        for (let i = 0; i < 8; i++) {
          await controller.sendInput({ type: 'key', key: 'enter', skipPostCapture: true });
        }
        const advDirect = await controller.advanceDialogue({ steps: 2, stepTimeoutMs: 500 });
        assert.equal(advDirect.ok, true);
        const fDlg = await controller.captureFrame({ format: 'png', saveToDisk: true });
        const directCommit = await controller.commitReport({
          frames: [{ seq: fDlg.seq, label: 'dialogue_start' }],
          profile,
          skipVision: true,
        });
        assert.equal(directCommit.report.ok, true);
        assert.equal(directCommit.report.smokeMode, 'direct_scene');
      } finally {
        await controller.stop();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Guarded vn_run_script runtime & tool contracts', () => {
  it('executes multi-line python and node scripts in one step on a Unicode workspace path with exact argv passing and PAPERCUP_WORKSPACE injection', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-run-script-unicode-'));
    try {
      const unicodeWs = path.join(tmpRoot, '『テスト』体験版');
      fs.mkdirSync(unicodeWs, { recursive: true });
      const samplePayload = Buffer.from('PF8\x00日本語テスト', 'utf8');
      fs.writeFileSync(path.join(unicodeWs, 'sample.bin'), samplePayload);
      const expectedRealWs = fs.realpathSync(unicodeWs);

      // 1) Python runtime
      const pyArgs = ['hello world', '日本語引数', '--flag=a"b\'c'];
      const pyRes = await runGuardedWorkspaceScript({
        workspace: unicodeWs,
        runtime: 'python',
        saveAs: 'probe_unicode',
        pythonPath: config.pythonPath,
        args: pyArgs,
        script: [
          'import json, os, sys',
          'from pathlib import Path',
          'data = Path("sample.bin").read_bytes()',
          'print(json.dumps({',
          '    "cwd": os.path.realpath(os.getcwd()),',
          '    "ws": os.environ.get("PAPERCUP_WORKSPACE"),',
          '    "tmp": os.environ.get("PAPERCUP_TMP_DIR"),',
          '    "args": sys.argv[1:],',
          '    "magic": data[:3].decode("ascii"),',
          '    "len": len(data),',
          '}, ensure_ascii=False))',
        ].join('\n'),
      });

      assert.equal(pyRes.ok, true, `Python run failed: ${pyRes.stderr}`);
      assert.equal(pyRes.runtime, 'python');
      assert.equal(pyRes.exitCode, 0);
      assert.equal(pyRes.timedOut, false);
      assert.equal(pyRes.scriptPath, '.papercup/tmp/runs/probe_unicode.py');
      assert.ok(fs.existsSync(path.join(unicodeWs, '.papercup', 'tmp', 'runs', 'probe_unicode.py')));
      const pyOut = JSON.parse(pyRes.stdout.trim());
      assert.equal(pyOut.cwd.toLowerCase(), expectedRealWs.toLowerCase());
      assert.equal(pyOut.ws.toLowerCase(), expectedRealWs.toLowerCase());
      assert.equal(pyOut.tmp.toLowerCase(), path.join(expectedRealWs, '.papercup', 'tmp').toLowerCase());
      assert.deepEqual(pyOut.args, pyArgs);
      assert.equal(pyOut.magic, 'PF8');
      assert.equal(pyOut.len, samplePayload.length);

      // 2) Node (.mjs) runtime on the same Unicode workspace
      const nodeArgs = ['one two', '中文参数', 'x&y|z'];
      const nodeRes = await runGuardedWorkspaceScript({
        workspace: unicodeWs,
        runtime: 'node',
        saveAs: 'probe_node',
        args: nodeArgs,
        script: [
          'import fs from "node:fs";',
          'const buf = fs.readFileSync("sample.bin");',
          'console.log(JSON.stringify({',
          '  cwd: fs.realpathSync(process.cwd()),',
          '  ws: process.env.PAPERCUP_WORKSPACE,',
          '  args: process.argv.slice(2),',
          '  magic: buf.subarray(0, 3).toString("ascii"),',
          '  len: buf.length,',
          '}));',
        ].join('\n'),
      });

      assert.equal(nodeRes.ok, true, `Node run failed: ${nodeRes.stderr}`);
      assert.equal(nodeRes.runtime, 'node');
      assert.equal(nodeRes.exitCode, 0);
      assert.equal(nodeRes.timedOut, false);
      assert.equal(nodeRes.scriptPath, '.papercup/tmp/runs/probe_node.mjs');
      const nodeOut = JSON.parse(nodeRes.stdout.trim());
      assert.equal(nodeOut.cwd.toLowerCase(), expectedRealWs.toLowerCase());
      assert.equal(nodeOut.ws.toLowerCase(), expectedRealWs.toLowerCase());
      assert.deepEqual(nodeOut.args, nodeArgs);
      assert.equal(nodeOut.magic, 'PF8');
      assert.equal(nodeOut.len, samplePayload.length);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('spills oversized UTF-8 stdout to .papercup/tmp/runs/*.stdout.log and enforces timeoutSec clamping/termination', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-run-script-spill-'));
    try {
      // 1) Oversized multi-byte CJK stdout spill (> 8 KB default)
      const spillRes = await runGuardedWorkspaceScript({
        workspace: tmpRoot,
        runtime: 'node',
        saveAs: 'big_dump',
        script: [
          'const line = "行データ中文测试0123456789\\n";',
          'process.stdout.write(line.repeat(600));',
        ].join('\n'),
      });
      assert.equal(spillRes.ok, true, `Spill run failed: ${spillRes.stderr}`);
      assert.equal(spillRes.stdoutTruncated, true);
      assert.equal(spillRes.stdoutLogPath, '.papercup/tmp/runs/big_dump.stdout.log');
      assert.ok(spillRes.stdout.includes('big_dump.stdout.log'));
      assert.equal(spillRes.stdout.includes('\uFFFD'), false, 'UTF-8 preview slicing must not produce replacement chars');
      const fullLog = fs.readFileSync(path.join(tmpRoot, spillRes.stdoutLogPath!), 'utf8');
      assert.equal(fullLog, '行データ中文测试0123456789\n'.repeat(600));

      // 2) Timeout enforcement
      const timeoutRes = await runGuardedWorkspaceScript({
        workspace: tmpRoot,
        runtime: 'node',
        timeoutSec: 1,
        script: 'await new Promise((r) => setTimeout(r, 8000)); console.log("late");',
      });
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.timedOut, true);
      assert.ok(/timed out after 1s/i.test(timeoutRes.stderr), `Expected timeout message, got: ${timeoutRes.stderr}`);
      assert.ok(timeoutRes.durationMs < 6000, `Expected prompt kill after 1s timeout, took ${timeoutRes.durationMs}ms`);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('registers vn_run_script unconditionally in createVnTools and recommends it in heredoc block guidance', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-run-script-tool-'));
    try {
      const modernTools = createVnTools(() => tmpRoot, {
        includeLegacyTools: false,
        getPythonPath: () => config.pythonPath,
      });
      const vnRunScript = modernTools.find((t) => t.name === 'vn_run_script');
      assert.ok(vnRunScript, 'vn_run_script must be registered even when includeLegacyTools=false');

      const okRes = (await vnRunScript.execute(
        'vn-run-ok',
        { runtime: 'node', script: 'console.log("ok:" + process.argv[2]);', args: ['arg-1'] },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(okRes?.isError, true);
      const parsed = JSON.parse(String(okRes?.content?.[0]?.text || '{}'));
      assert.equal(parsed.ok, true);
      assert.equal(parsed.exitCode, 0);
      assert.equal(parsed.stdout.trim(), 'ok:arg-1');
      assert.ok(String(parsed.scriptPath).startsWith('.papercup/tmp/runs/'));

      const blockedRes = (await vnRunScript.execute(
        'vn-run-blocked',
        { runtime: 'python', script: 'print(open(".env").read())' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(blockedRes?.isError, true);
      assert.equal(blockedRes?.details?.blocked, true);

      const heredocReason = detectBlockedBashHeredocCommand('cat <<EOF\nhello\nEOF');
      assert.ok(heredocReason && heredocReason.includes('Bash heredocs (<<EOF) are prohibited'));
      assert.ok(heredocReason && heredocReason.includes('vn_run_script'));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

function buildMinimalSfntFont(options: { familyName: string; codepoints: number[] }): Buffer {
  const sortedCps = Array.from(new Set(options.codepoints)).sort((a, b) => a - b);
  const head = Buffer.alloc(54, 0);
  head.writeUInt32BE(0x00010000, 0);
  head.writeUInt32BE(0x5f0f3cf5, 12);
  head.writeUInt16BE(1024, 18); // unitsPerEm

  const maxp = Buffer.alloc(6, 0);
  maxp.writeUInt32BE(0x00005000, 0);
  maxp.writeUInt16BE(1 + sortedCps.length, 4);

  const os2 = Buffer.alloc(86, 0);
  os2.writeUInt16BE(1, 0);
  os2.writeInt16BE(1024, 2);
  os2.writeUInt32BE(1 << 17, 78); // Shift-JIS codepage bit

  const nameText = Buffer.from(options.familyName, 'latin1');
  const nameTable = Buffer.alloc(6 + 12 + nameText.length, 0);
  nameTable.writeUInt16BE(0, 0);
  nameTable.writeUInt16BE(1, 2); // count
  nameTable.writeUInt16BE(18, 4); // stringOffset
  nameTable.writeUInt16BE(1, 6); // platformID=1 (Mac)
  nameTable.writeUInt16BE(0, 8); // encodingID=0
  nameTable.writeUInt16BE(0, 10); // languageID=0
  nameTable.writeUInt16BE(1, 12); // nameID=1 (familyName)
  nameTable.writeUInt16BE(nameText.length, 14);
  nameTable.writeUInt16BE(0, 16);
  nameText.copy(nameTable, 18);

  // cmap format 12 (platform 3, encoding 10)
  const fmt12Len = 16 + sortedCps.length * 12;
  const cmap = Buffer.alloc(4 + 8 + fmt12Len, 0);
  cmap.writeUInt16BE(0, 0);
  cmap.writeUInt16BE(1, 2); // numTables
  cmap.writeUInt16BE(3, 4); // platformID=3
  cmap.writeUInt16BE(10, 6); // encodingID=10
  cmap.writeUInt32BE(12, 8); // subtable offset
  cmap.writeUInt16BE(12, 12); // format 12
  cmap.writeUInt32BE(fmt12Len, 16);
  cmap.writeUInt32BE(sortedCps.length, 24);
  sortedCps.forEach((cp, idx) => {
    const off = 28 + idx * 12;
    cmap.writeUInt32BE(cp, off);
    cmap.writeUInt32BE(cp, off + 4);
    cmap.writeUInt32BE(idx + 1, off + 8);
  });

  const entries: Array<[string, Buffer]> = [
    ['OS/2', os2],
    ['cmap', cmap],
    ['head', head],
    ['maxp', maxp],
    ['name', nameTable],
  ];
  const headerLen = 12 + entries.length * 16;
  const dirBuf = Buffer.alloc(headerLen, 0);
  dirBuf.writeUInt32BE(0x00010000, 0);
  dirBuf.writeUInt16BE(entries.length, 4);
  const chunks: Buffer[] = [dirBuf];
  let cursor = headerLen;
  entries.forEach(([tag, data], idx) => {
    const pad = (4 - (data.length % 4)) % 4;
    const padded = pad ? Buffer.concat([data, Buffer.alloc(pad)]) : data;
    const rec = 12 + idx * 16;
    dirBuf.write(tag, rec, 4, 'latin1');
    dirBuf.writeUInt32BE(cursor, rec + 8);
    dirBuf.writeUInt32BE(data.length, rec + 12);
    chunks.push(padded);
    cursor += padded.length;
  });
  return Buffer.concat(chunks);
}

describe('Archive font audit, hardened smoke gates, verify hints, vision prompts, and ui_localize geometry', () => {
  const MINIMAL_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
    'base64'
  );

  it('countSimplifiedOnlyProbeChars and auditAdapterFontCoverage distinguish script-only archive overlays from font-patched overlays while preserving bitmap suppression', () => {
    const scStats = countSimplifiedOnlyProbeChars('这是这测试语言针针');
    assert.equal(scStats.count, 3);
    assert.deepEqual(scStats.samples, ['这', '语', '针']);
    assert.equal(countSimplifiedOnlyProbeChars('日本語テキスト123').count, 0);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-font-audit-'));
    try {
      const jpTtf = buildMinimalSfntFont({ familyName: 'GameJP', codepoints: [0x0041, 0x3042] });
      const cleanBundled = path.join(tmpRoot, 'clean_bundled');
      const cleanTmpOnly = path.join(tmpRoot, 'clean_tmp_only');
      const wsTmp = path.join(tmpRoot, 'ws_tmp');
      const patchDir = path.join(tmpRoot, 'patch');

      fs.mkdirSync(path.join(cleanBundled, 'fonts'), { recursive: true });
      fs.writeFileSync(path.join(cleanBundled, 'fonts', 'game.ttf'), jpTtf);
      fs.writeFileSync(path.join(cleanBundled, 'fonts', 'atlas.tft'), Buffer.from('BITMAP_FONT', 'utf8'));

      fs.mkdirSync(cleanTmpOnly, { recursive: true });
      fs.mkdirSync(path.join(wsTmp, '.papercup', 'tmp', 'unpacked', 'font'), { recursive: true });
      fs.writeFileSync(path.join(wsTmp, '.papercup', 'tmp', 'unpacked', 'font', 'arc.ttf'), jpTtf);

      fs.mkdirSync(path.join(patchDir, 'files'), { recursive: true });
      fs.writeFileSync(path.join(patchDir, 'files', 'root.pfs.000'), Buffer.from('SCRIPT_ONLY_PFS', 'utf8'));

      const scriptOnlyOverlay = [
        {
          kind: 'archive_overlay',
          patch_rel: 'files/root.pfs.000',
          install_rel: 'root.pfs.000',
          action: 'add',
        },
      ];

      // 1) Script-only archive_overlay (fontsHandled=false, no patched_fonts) MUST STILL report missing SC glyphs
      //    for bundled TTF, while STILL suppressing pre-rendered bitmap (.tft) warnings via hasArchivePatch.
      const bundledWarnings = auditAdapterFontCoverage(cleanBundled, patchDir, scriptOnlyOverlay, 'zh-CN', {
        fontsHandled: false,
      });
      assert.equal(bundledWarnings.length, 1, `Expected 1 missing-glyph warning, got: ${JSON.stringify(bundledWarnings)}`);
      assert.ok(bundledWarnings[0].includes('fonts/game.ttf'));
      assert.ok(!bundledWarnings.some((w) => w.includes('预渲染点阵')), 'hasArchivePatch must still suppress bitmap font warnings');

      // 2) Unpacked TTF under .papercup/tmp/ also reports missing SC glyphs for script-only archive_overlay
      const tmpWarnings = auditBaseAdapterFontCoverage(cleanTmpOnly, patchDir, scriptOnlyOverlay, 'zh-CN', {
        workspaceDir: wsTmp,
        fontsHandled: false,
      });
      assert.equal(tmpWarnings.length, 1, `Expected 1 unpacked tmp font warning, got: ${JSON.stringify(tmpWarnings)}`);
      assert.ok(tmpWarnings[0].includes('arc.ttf'));

      // 3) Passing fontsHandled=true clears missing-glyph warning on both bundled and unpacked tmp fonts
      assert.deepEqual(
        auditAdapterFontCoverage(cleanBundled, patchDir, scriptOnlyOverlay, 'zh-CN', { fontsHandled: true }),
        []
      );
      assert.deepEqual(
        auditBaseAdapterFontCoverage(cleanTmpOnly, patchDir, scriptOnlyOverlay, 'zh-CN', {
          workspaceDir: wsTmp,
          fontsHandled: true,
        }),
        []
      );

      // 4) Passing patched_fonts >= 1 on the archive_overlay artifact also clears missing-glyph warning
      const fontPackedOverlay = [
        {
          kind: 'archive_overlay',
          patch_rel: 'files/root.pfs.000',
          install_rel: 'root.pfs.000',
          action: 'add',
          patched_fonts: 1,
        },
      ];
      assert.deepEqual(auditAdapterFontCoverage(cleanBundled, patchDir, fontPackedOverlay, 'zh-CN'), []);
      assert.deepEqual(
        auditBaseAdapterFontCoverage(cleanTmpOnly, patchDir, fontPackedOverlay, 'zh-CN', { workspaceDir: wsTmp }),
        []
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces LiveSmokeController UI manifest freshness, boot config-frame requirement, probeRows >=3 SC-only char gate, duplicate dialogue hash rejection, and stale frame pruning', async () => {
    assert.equal(MIN_SIMPLIFIED_ONLY_PROBE_CHARS, 3);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-smoke-hardgates-'));
    try {
      const ws = path.join(tmpRoot, 'ws');
      const dataDir = path.join(ws, 'data');
      const adapterDir = path.join(ws, '.papercup', 'adapters', 'synth-smoke-v2');
      const patchDir = path.join(ws, 'patch');
      const jumpDir = path.join(ws, '.papercup', 'tmp', 'scene-jump');
      const uiDir = path.join(ws, '.papercup', 'data', 'vn', 'ui-localize');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(adapterDir, { recursive: true });
      fs.mkdirSync(path.join(patchDir, 'files'), { recursive: true });
      fs.mkdirSync(jumpDir, { recursive: true });
      fs.mkdirSync(uiDir, { recursive: true });

      fs.writeFileSync(path.join(ws, 'Game.exe'), buildMinimalPeExe('x86'));
      fs.writeFileSync(path.join(ws, 'synth.sig'), 'SYNTH\n', 'utf8');
      fs.writeFileSync(path.join(jumpDir, 'jump.cfg'), 'JUMP=1\n', 'utf8');
      fs.writeFileSync(
        path.join(dataDir, 'ch01.json'),
        JSON.stringify([
          { id: 'ch01#1', kind: 'say', text: '「こんにちは、朝ですね。」' },
          { id: 'ch01#2', kind: 'say', text: '「次のセリフです。」' },
        ]),
        'utf8'
      );

      // Synthetic v2 adapter for testing probeRows SC-only char gate
      const extractPy = [
        'import json, sys',
        'from pathlib import Path',
        'game_dir = Path(sys.argv[1])',
        'out_path = Path(sys.argv[2])',
        'rows = json.loads((game_dir / "data" / "ch01.json").read_text(encoding="utf-8"))',
        'out_path.parent.mkdir(parents=True, exist_ok=True)',
        'with out_path.open("w", encoding="utf-8") as fh:',
        '    for idx, r in enumerate(rows, start=1):',
        '        fh.write(json.dumps({"id": r["id"], "file": "data/ch01.json", "line": idx, "kind": r["kind"], "track": "scenario", "source": r["text"]}, ensure_ascii=False) + "\\n")',
      ].join('\n');
      const buildPatchPy = [
        'import hashlib, json, sys',
        'from pathlib import Path',
        'game_dir, tr_jsonl, out_dir = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])',
        'rows = json.loads((game_dir / "data" / "ch01.json").read_text(encoding="utf-8"))',
        'tr_map = {}',
        'for ln in tr_jsonl.read_text(encoding="utf-8").splitlines():',
        '    if ln.strip():',
        '        obj = json.loads(ln)',
        '        if obj.get("target"):',
        '            tr_map[obj["id"]] = obj["target"]',
        'for r in rows:',
        '    if r["id"] in tr_map:',
        '        r["text"] = tr_map[r["id"]]',
        'payload = json.dumps(rows, ensure_ascii=False).encode("utf-8")',
        'dst = out_dir / "files" / "data" / "ch01.json"',
        'dst.parent.mkdir(parents=True, exist_ok=True)',
        'dst.write_bytes(payload)',
        'mf = {"schema": 1, "format": "papercup-delta-patch", "engine": "synth", "artifacts": [{"kind": "replace_file", "patch_rel": "files/data/ch01.json", "install_rel": "data/ch01.json", "action": "replace", "sha256": hashlib.sha256(payload).hexdigest(), "bytes": len(payload)}]}',
        '(out_dir / "patch_manifest.json").write_text(json.dumps(mf, ensure_ascii=False, indent=2), encoding="utf-8")',
      ].join('\n');
      fs.writeFileSync(path.join(adapterDir, 'extract.py'), extractPy, 'utf8');
      fs.writeFileSync(path.join(adapterDir, 'build_patch.py'), buildPatchPy, 'utf8');
      fs.writeFileSync(
        path.join(adapterDir, 'adapter.json'),
        JSON.stringify(
          {
            schema: 2,
            name: 'synth-smoke-v2',
            engine: 'synth',
            capabilities: ['extract', 'build_patch'],
            script_overlay_mode: 'loose_files',
            ui_asset_mode: 'platform_loose',
            match: { any_files: ['synth.sig'] },
            extract: { command: ['{python}', '{adapter_dir}/extract.py', '{game_dir}', '{out_corpus}'] },
            build_patch: { command: ['{python}', '{adapter_dir}/build_patch.py', '{game_dir}', '{translated_jsonl}', '{out_patch_dir}'] },
          },
          null,
          2
        ),
        'utf8'
      );

      const dummyArtBuf = Buffer.from('patched', 'utf8');
      fs.writeFileSync(path.join(patchDir, 'files', 'demo.txt'), dummyArtBuf);
      fs.writeFileSync(
        path.join(patchDir, 'patch_manifest.json'),
        JSON.stringify({
          schema: 1,
          format: 'papercup-delta-patch',
          artifacts: [
            {
              kind: 'replace_file',
              patch_rel: 'files/demo.txt',
              install_rel: 'demo.txt',
              action: 'add',
              sha256: sha256Of(dummyArtBuf),
              bytes: dummyArtBuf.length,
            },
          ],
        }),
        'utf8'
      );

      // Helper assertions: readUiLocalizeManifestMtimeMs & uiManifestContainsConfigAssets
      const uiManifestPath = path.join(uiDir, 'manifest.json');
      assert.equal(readUiLocalizeManifestMtimeMs(ws), 0);
      assert.equal(uiManifestContainsConfigAssets(ws), false);

      fs.writeFileSync(
        uiManifestPath,
        JSON.stringify({ schema: 1, entries: [{ rel: 'title/btn_start.png', install_rel: 'ui/title/btn_start.png' }] }),
        'utf8'
      );
      assert.ok(readUiLocalizeManifestMtimeMs(ws) > 0);
      assert.equal(uiManifestContainsConfigAssets(ws), false);

      fs.writeFileSync(
        uiManifestPath,
        JSON.stringify({
          schema: 1,
          entries: [
            { rel: 'title/btn_start.png', install_rel: 'ui/title/btn_start.png' },
            { rel: 'conf/btn_ok.png', install_rel: 'ui/conf/btn_ok.png' },
          ],
        }),
        'utf8'
      );
      assert.equal(uiManifestContainsConfigAssets(ws), true);

      let hashQueue: string[] = [];
      let capSeq = 0;
      const mockFactory: LiveSmokeDriverFactory = () => ({
        ready: Promise.resolve({ pid: 7301, windowTitle: 'HardGate VN', width: 800, height: 600 }),
        async capture(format) {
          capSeq += 1;
          const nextHash = hashQueue.length > 0 ? hashQueue.shift()! : `hg-frame-${capSeq}`;
          return {
            buffer: MINIMAL_PNG,
            mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
            width: 800,
            height: 600,
            captureMethod: 'printwindow',
            uniform: false,
            hash: nextHash,
            windowTitle: 'HardGate VN',
          };
        },
        async sendInput() {
          return { inputMode: 'background', inputIgnoredBackground: false, inputEffective: true };
        },
        async stop() {},
        onExit() {
          return () => {};
        },
      });

      const controller = new LiveSmokeController({
        workspace: ws,
        homeDir: tmpRoot,
        driverFactory: mockFactory,
      });
      const profile = {
        sourceLang: 'ja',
        targetLang: 'zh-CN',
        style: 'natural',
        maxLenRatio: 2.0,
        maxLenAbs: 0,
        controlPattern: '',
      };

      try {
        // 1) probeRows with < 3 distinct SC-only chars MUST reject; >= 3 MUST pass
        await assert.rejects(
          () =>
            controller.start({
              preTranslateProbe: true,
              adapterName: 'synth-smoke-v2',
              probeRows: [{ id: 'ch01#1', target: '「中文探针」' }], // only 1 SC-only char: 针
            }),
          (err: unknown) => err instanceof SmokeError && /纯简体独有字|3/.test(err.message)
        );
        const stProbeOk = await controller.start({
          preTranslateProbe: true,
          adapterName: 'synth-smoke-v2',
          probeRows: [{ id: 'ch01#1', target: '「这是中文语言探针」' }], // 这, 语, 针 = 3
        });
        assert.equal(stProbeOk.status, 'running');

        // 2) Gate 4a: UI manifest updated AFTER boot session launch MUST reject commitReport
        const past = new Date(Date.now() - 10_000);
        fs.utimesSync(uiManifestPath, past, past);
        await controller.start({ patchManifest: 'patch/patch_manifest.json', smokeMode: 'boot' });
        const fTitle1 = await controller.captureFrame({ format: 'png', saveToDisk: true });
        const fCfg1 = await controller.captureFrame({ format: 'png', saveToDisk: true });
        const future = new Date(Date.now() + 10_000);
        fs.utimesSync(uiManifestPath, future, future);
        await assert.rejects(
          () =>
            controller.commitReport({
              frames: [
                { seq: fTitle1.seq, label: 'title' },
                { seq: fCfg1.seq, label: 'config' },
              ],
              profile,
              verifyUiLocalization: true,
              skipVision: true,
            }),
          (err: unknown) => err instanceof SmokeError && /manifest\.json/.test(err.message)
        );

        // 3) Gate 4b: boot with conf/ UI assets rejects missing config frame, passes with config frame
        const beforeFreshBoot = new Date(Date.now() - 5_000);
        fs.utimesSync(uiManifestPath, beforeFreshBoot, beforeFreshBoot);
        await controller.start({ patchManifest: 'patch/patch_manifest.json', smokeMode: 'boot' });
        const fTitle2 = await controller.captureFrame({ format: 'png', saveToDisk: true });
        const fCfg2 = await controller.captureFrame({ format: 'png', saveToDisk: true });
        await assert.rejects(
          () =>
            controller.commitReport({
              frames: [{ seq: fTitle2.seq, label: 'title' }],
              profile,
              verifyUiLocalization: true,
              skipVision: true,
            }),
          (err: unknown) => err instanceof SmokeError && /label="config"/.test(err.message)
        );
        const bootWithCfg = await controller.commitReport({
          frames: [
            { seq: fTitle2.seq, label: 'title' },
            { seq: fCfg2.seq, label: 'config' },
          ],
          profile,
          verifyUiLocalization: true,
          skipVision: true,
        });
        assert.equal(bootWithCfg.report.ok, true);

        // 4) Gate 4b negative: title-only UI manifest passes boot commit without config frame
        fs.writeFileSync(
          uiManifestPath,
          JSON.stringify({ schema: 1, entries: [{ rel: 'title/btn_start.png', install_rel: 'ui/title/btn_start.png' }] }),
          'utf8'
        );
        fs.utimesSync(uiManifestPath, beforeFreshBoot, beforeFreshBoot);
        await controller.start({ patchManifest: 'patch/patch_manifest.json', smokeMode: 'boot' });
        const fTitleOnly = await controller.captureFrame({ format: 'png', saveToDisk: true });
        const bootTitleOnly = await controller.commitReport({
          frames: [{ seq: fTitleOnly.seq, label: 'title' }],
          profile,
          verifyUiLocalization: true,
          skipVision: true,
        });
        assert.equal(bootTitleOnly.report.ok, true);

        // 5) Gate 5: direct_scene duplicate dialogue hash rejects; distinct hashes pass + stale frame pruning
        const outFramesDir = path.join(ws, '.papercup', 'tmp', 'smoke', 'frames');
        fs.mkdirSync(outFramesDir, { recursive: true });
        fs.writeFileSync(path.join(outFramesDir, '99_title.png'), MINIMAL_PNG);
        fs.writeFileSync(path.join(outFramesDir, '99_dialogue_start.png'), MINIMAL_PNG);
        fs.writeFileSync(path.join(outFramesDir, '99_dialogue_mid.png'), MINIMAL_PNG);

        await controller.start({
          patchManifest: 'patch/patch_manifest.json',
          smokeMode: 'direct_scene',
          sceneJumpOverlay: '.papercup/tmp/scene-jump',
        });
        hashQueue = ['same_dlg_hash', 'same_dlg_hash', 'distinct_dlg_hash'];
        const d1 = await controller.captureFrame({ format: 'png', saveToDisk: true });
        const d2 = await controller.captureFrame({ format: 'png', saveToDisk: true });
        const d3 = await controller.captureFrame({ format: 'png', saveToDisk: true });
        assert.equal(d1.hash, 'same_dlg_hash');
        assert.equal(d2.hash, 'same_dlg_hash');
        assert.equal(d3.hash, 'distinct_dlg_hash');

        await assert.rejects(
          () =>
            controller.commitReport({
              frames: [
                { seq: d1.seq, label: 'dialogue_start' },
                { seq: d2.seq, label: 'dialogue_mid' },
              ],
              profile,
              skipVision: true,
            }),
          (err: unknown) => err instanceof SmokeError && /像素哈希完全一致/.test(err.message)
        );

        const directOk = await controller.commitReport({
          frames: [
            { seq: d1.seq, label: 'dialogue_start' },
            { seq: d3.seq, label: 'dialogue_mid' },
          ],
          profile,
          skipVision: true,
        });
        assert.equal(directOk.report.ok, true);

        // Stale direct_scene canonical frames MUST be pruned while boot track frames remain untouched
        assert.equal(fs.existsSync(path.join(outFramesDir, '99_dialogue_start.png')), false);
        assert.equal(fs.existsSync(path.join(outFramesDir, '99_dialogue_mid.png')), false);
        assert.equal(fs.existsSync(path.join(outFramesDir, '01_dialogue_start.png')), true);
        assert.equal(fs.existsSync(path.join(outFramesDir, '02_dialogue_mid.png')), true);
        assert.equal(fs.existsSync(path.join(outFramesDir, '99_title.png')), true, 'Other track frames must not be pruned');
      } finally {
        await controller.stop();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('vn_adapter_verify nextStepHint guides dual-track boot -> direct_scene + sceneJumpOverlay for archive_overlay adapters (no stale hint)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-verify-hint-'));
    try {
      const ws = path.join(tmpRoot, 'ws');
      const adapterDir = path.join(ws, '.papercup', 'adapters', 'synth-arc-hint');
      fs.mkdirSync(path.join(ws, 'data'), { recursive: true });
      fs.mkdirSync(adapterDir, { recursive: true });
      fs.writeFileSync(path.join(ws, 'Game.exe'), buildMinimalPeExe('x86'));
      fs.writeFileSync(path.join(ws, 'arc.sig'), 'ARC\n', 'utf8');
      fs.writeFileSync(
        path.join(ws, 'data', 'sc01.json'),
        JSON.stringify([
          { id: 'sc01#1', kind: 'say', text: '「おはようございます、今日はいい天気ですね。」' },
          { id: 'sc01#2', kind: 'say', text: '「これから学校へ行きましょう。」' },
          { id: 'sc01#3', kind: 'say', text: '「放課後にまた話しましょうね。」' },
          { id: 'sc01#4', kind: 'name', text: '美咲' },
        ]),
        'utf8'
      );

      fs.writeFileSync(
        path.join(adapterDir, 'extract.py'),
        [
          'import json, sys',
          'from pathlib import Path',
          'gd, out_p = Path(sys.argv[1]), Path(sys.argv[2])',
          'rows = json.loads((gd / "data" / "sc01.json").read_text(encoding="utf-8"))',
          'out_p.parent.mkdir(parents=True, exist_ok=True)',
          'with out_p.open("w", encoding="utf-8") as fh:',
          '    for i, r in enumerate(rows, 1):',
          '        fh.write(json.dumps({"id": r["id"], "file": "data/sc01.json", "line": i, "kind": r["kind"], "track": "scenario", "source": r["text"]}, ensure_ascii=False) + "\\n")',
        ].join('\n'),
        'utf8'
      );
      fs.writeFileSync(
        path.join(adapterDir, 'build_patch.py'),
        [
          'import hashlib, json, sys',
          'from pathlib import Path',
          'gd, tr_p, out_d = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])',
          'rows = json.loads((gd / "data" / "sc01.json").read_text(encoding="utf-8"))',
          'tmap = {o["id"]: o["target"] for o in (json.loads(l) for l in tr_p.read_text(encoding="utf-8").splitlines() if l.strip()) if o.get("target")}',
          'for r in rows:',
          '    if r["id"] in tmap:',
          '        r["text"] = tmap[r["id"]]',
          'raw = json.dumps(rows, ensure_ascii=False).encode("utf-8")',
          'dst = out_d / "files" / "data" / "sc01.json"',
          'dst.parent.mkdir(parents=True, exist_ok=True)',
          'dst.write_bytes(raw)',
          'mf = {"schema": 1, "format": "papercup-delta-patch", "engine": "synth-arc", "artifacts": [{"kind": "replace_file", "patch_rel": "files/data/sc01.json", "install_rel": "data/sc01.json", "action": "replace", "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}]}',
          '(out_d / "patch_manifest.json").write_text(json.dumps(mf, ensure_ascii=False, indent=2), encoding="utf-8")',
        ].join('\n'),
        'utf8'
      );
      fs.writeFileSync(
        path.join(adapterDir, 'adapter.json'),
        JSON.stringify(
          {
            schema: 2,
            name: 'synth-arc-hint',
            engine: 'synth-arc',
            capabilities: ['extract', 'build_patch'],
            script_overlay_mode: 'archive_overlay',
            ui_asset_mode: 'adapter_packed',
            match: { any_files: ['arc.sig'] },
            extract: { command: ['{python}', '{adapter_dir}/extract.py', '{game_dir}', '{out_corpus}'] },
            build_patch: { command: ['{python}', '{adapter_dir}/build_patch.py', '{game_dir}', '{translated_jsonl}', '{out_patch_dir}'] },
          },
          null,
          2
        ),
        'utf8'
      );

      const tools = createVnTools(() => ws, { getHomeDir: () => tmpRoot });
      const verifyTool = tools.find((t) => t.name === 'vn_adapter_verify')!;
      const res = (await verifyTool.execute(
        'verify-hint-check',
        { adapterName: 'synth-arc-hint', runSmoke: false } as any,
        undefined
      )) as any;
      assert.notEqual(res.isError, true, `vn_adapter_verify failed: ${res.content?.[0]?.text}`);
      const payload = JSON.parse(String(res.content?.[0]?.text || '{}')) as { ok?: boolean; nextStepHint?: string };
      assert.equal(payload.ok, true);
      if (process.platform === 'win32') {
        const hint = String(payload.nextStepHint || '');
        assert.ok(!hint.includes('无需散文件 sceneJumpOverlay'), `Stale hint leaked: ${hint}`);
        assert.ok(!hint.includes('封包驱动，无需'), `Stale hint leaked: ${hint}`);
        assert.ok(hint.includes('smokeMode="boot"'), `Expected boot track guidance in hint: ${hint}`);
        assert.ok(hint.includes('smokeMode="direct_scene"'), `Expected direct_scene track guidance in hint: ${hint}`);
        assert.ok(hint.includes('sceneJumpOverlay'), `Expected sceneJumpOverlay guidance in hint: ${hint}`);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('smoke-vision prompts check broken cutout border debris in boot UI mode and require >=1 translated dialogue frame in direct_scene pre_translate mode', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-vision-prompts-'));
    try {
      const framePath = path.join(tmpRoot, 'frame.png');
      fs.writeFileSync(framePath, MINIMAL_PNG);

      const capturedPrompts: string[] = [];
      const mockModel = { id: 'mock-vision', provider: 'mock', input: ['text', 'image'] } as any;
      const mockRuntime = {
        async completeSimple(_model: any, context: any) {
          const userMsg = context?.messages?.[0];
          const textPart = Array.isArray(userMsg?.content)
            ? userMsg.content.find((p: any) => p?.type === 'text')?.text ?? ''
            : '';
          capturedPrompts.push(String(textPart));
          return {
            role: 'assistant',
            stopReason: 'stop',
            content: [{ type: 'text', text: '{"defects": []}' }],
          };
        },
      } as any;

      const bridge = createSmokeVisionBridge({
        getModel: () => mockModel,
        getModelRuntime: () => mockRuntime,
      });

      const bootRes = await bridge.inspectFrames([{ label: 'title', path: framePath }], {
        targetLang: 'zh-CN',
        sampleTranslations: [],
        smokeMode: 'boot',
        verifyUiLocalization: true,
      });
      assert.equal(bootRes.status, 'checked');
      assert.equal(capturedPrompts.length, 1);
      assert.ok(
        capturedPrompts[0].includes('broken cutout border debris') &&
          capturedPrompts[0].includes('un-erased residual border/stroke fragments'),
        `Boot UI prompt missing cutout debris check: ${capturedPrompts[0]}`
      );

      const directRes = await bridge.inspectFrames([{ label: 'dialogue_start', path: framePath }], {
        targetLang: 'zh-CN',
        sampleTranslations: ['这是中文语言探针'],
        smokeMode: 'direct_scene',
        probeMode: 'pre_translate',
      });
      assert.equal(directRes.status, 'checked');
      assert.equal(capturedPrompts.length, 2);
      assert.ok(
        capturedPrompts[1].includes('AT LEAST ONE submitted dialogue frame clearly renders target-language translated text') &&
          capturedPrompts[1].includes('visual_issue'),
        `direct_scene pre_translate prompt missing translated dialogue requirement: ${capturedPrompts[1]}`
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('ui_localize.py classifies tightly-cropped stroked buttons as multistate_transparent with zero hover corner residue and harmonizes sibling button target heights', () => {
    const uiLocalizePy = path.join(
      SERVER_SRC_ROOT,
      'subagents',
      'vn-ui-localize',
      'scripts',
      'ui_localize.py'
    );
    assert.equal(fs.existsSync(uiLocalizePy), true);

    const pyScript = [
      'import importlib.util, json, os, sys, tempfile',
      'from pathlib import Path',
      'import numpy as np',
      'from PIL import Image',
      '',
      'spec = importlib.util.spec_from_file_location("ui_localize", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      '',
      'with tempfile.TemporaryDirectory(prefix="papercup-uiloc-") as td:',
      '    root = Path(td)',
      '    in_dir = root / "input" / "title"',
      '    work_dir = root / "work"',
      '    in_dir.mkdir(parents=True, exist_ok=True)',
      '',
      '    # 1) Tightly-cropped 2-state vertical stroked text button (transparent_ratio ~0.16, broken perimeter, wider hover glow)',
      '    fw, fh = 120, 44',
      '    arr = np.zeros((fh * 2, fw, 4), dtype=np.uint8)',
      '    # Frame 0 (normal): 3 distinct tightly-packed white-core dark-stroked glyph shapes (asymmetric widths so horizontal split is never triggered)',
      '    # Opaque area ~ 83% -> transparent_ratio ~ 0.17 (in [0.08, 0.25)); border is transparent -> border_transparent_ratio = 1.0 >= 0.12',
      '    blocks = [(2, 32), (36, 84), (88, 118)]',
      '    for idx, (x0, x1) in enumerate(blocks):',
      '        arr[2:42, x0:x1] = [28, 20, 42, 255]',
      '        arr[5:39, x0 + 3:x1 - 3] = [245, 245, 250, 255]',
      '        if idx == 0:',
      '            arr[14:30, x0 + 8:x1 - 8] = [28, 20, 42, 255]',
      '        elif idx == 1:',
      '            arr[20:26, x0 + 6:x1 - 6] = [28, 20, 42, 255]',
      '        else:',
      '            arr[8:36, x0 + 11:x0 + 17] = [28, 20, 42, 255]',
      '    # Frame 1 (hover): matching glyph shapes with hover tint + wider bright glow extending right to corners (0,0) and (119,43)',
      '    for idx, (x0, x1) in enumerate(blocks):',
      '        arr[fh + 2:fh + 42, x0:x1] = [80, 40, 120, 255]',
      '        arr[fh + 5:fh + 39, x0 + 3:x1 - 3] = [255, 250, 210, 255]',
      '        if idx == 0:',
      '            arr[fh + 14:fh + 30, x0 + 8:x1 - 8] = [80, 40, 120, 255]',
      '        elif idx == 1:',
      '            arr[fh + 20:fh + 26, x0 + 6:x1 - 6] = [80, 40, 120, 255]',
      '        else:',
      '            arr[fh + 8:fh + 36, x0 + 11:x0 + 17] = [80, 40, 120, 255]',
      '    # Corner & outer edge hover glow debris outside frame-0 bbox',
      '    arr[fh + 0:fh + 2, 0:6] = [255, 200, 90, 160]',
      '    arr[fh + 42:fh + 44, 114:120] = [255, 200, 90, 160]',
      '    btn_path = in_dir / "btn_start.png"',
      '    Image.fromarray(arr, "RGBA").save(btn_path)',
      '',
      '    # Direct analyze_multistate_button assertions',
      '    ms = {"axis": "vertical", "states": 2, "frame_w": fw, "frame_h": fh}',
      '    a0 = arr[:fh, :, 3]',
      '    tr0 = float(np.mean(a0 < 15))',
      '    assert 0.08 <= tr0 < 0.25, f"Expected transparent_ratio in [0.08, 0.25), got {tr0}"',
      '    analyzed = mod.analyze_multistate_button("title/btn_start.png", arr, ms)',
      '    assert analyzed["kind"] == "multistate_transparent", f"Expected multistate_transparent, got {analyzed}"',
      '    assert len(analyzed["regions"]) == 1',
      '    assert analyzed["regions"][0]["erase_box"] == [0, 0, fw, fh], analyzed["regions"][0]',
      '',
      '    # Full scan -> render roundtrip verifies zero corner residue in hover state',
      '    class ScanArgs:',
      '        input = str(root / "input")',
      '        out = str(work_dir)',
      '        include = ""',
      '        max_images = 20',
      '    mod.cmd_scan(ScanArgs())',
      '    scan_mf = json.loads((work_dir / "manifest.json").read_text(encoding="utf-8"))',
      '    asset = next(a for a in scan_mf["assets"] if a["rel"] == "title/btn_start.png")',
      '    assert asset["kind"] == "multistate_transparent", asset',
      '    reg_id = asset["regions"][0]["id"]',
      '    plan_path = work_dir / "plan.json"',
      '    plan_path.write_text(json.dumps({"items": [{"id": reg_id, "action": "translate", "zh": "开始"}]}, ensure_ascii=False), encoding="utf-8")',
      '    class RenderArgs:',
      '        work = str(work_dir)',
      '        plan = str(plan_path)',
      '        font = None',
      '        font_style = "sans"',
      '        out = None',
      '        preview = None',
      '    mod.cmd_render(RenderArgs())',
      '    out_im = np.array(Image.open(work_dir / "output" / "title" / "btn_start.png").convert("RGBA"))',
      '    hover_frame = out_im[fh:fh * 2, :, :]',
      '    assert int(hover_frame[0, 0, 3]) == 0, f"Top-left corner residue remained: {hover_frame[0, 0]}"',
      '    assert int(hover_frame[fh - 1, fw - 1, 3]) == 0, f"Bottom-right corner residue remained: {hover_frame[fh - 1, fw - 1]}"',
      '    assert int(hover_frame[:, :, 3].max()) > 120, "Rendered hover text missing"',
      '',
      '    # 2) _compute_sibling_button_target_heights harmonizes 36/36/44 sibling buttons to 36, respects explicit font_scale, and skips ratio > 1.45',
      '    sib_manifest = {',
      '        "assets": [',
      '            {"rel": "menu/btn_a.png", "kind": "multistate_transparent", "regions": [{"id": "menu/btn_a.png#1", "target_h": 36, "erase_box": [0, 0, 120, 44]}]},',
      '            {"rel": "menu/btn_b.png", "kind": "multistate_transparent", "regions": [{"id": "menu/btn_b.png#1", "target_h": 36, "erase_box": [0, 0, 120, 44]}]},',
      '            {"rel": "menu/btn_c.png", "kind": "multistate_transparent", "regions": [{"id": "menu/btn_c.png#1", "target_h": 44, "erase_box": [0, 0, 120, 48]}]},',
      '            {"rel": "menu/btn_scaled.png", "kind": "multistate_transparent", "regions": [{"id": "menu/btn_scaled.png#1", "target_h": 42, "erase_box": [0, 0, 120, 48]}]},',
      '            {"rel": "wide/btn_small.png", "kind": "multistate_transparent", "regions": [{"id": "wide/btn_small.png#1", "target_h": 20, "erase_box": [0, 0, 120, 24]}]},',
      '            {"rel": "wide/btn_big.png", "kind": "multistate_transparent", "regions": [{"id": "wide/btn_big.png#1", "target_h": 40, "erase_box": [0, 0, 120, 48]}]},',
      '        ]',
      '    }',
      '    sib_plan = {',
      '        "menu/btn_a.png#1": {"action": "translate", "zh": "开始"},',
      '        "menu/btn_b.png#1": {"action": "translate", "zh": "继续"},',
      '        "menu/btn_c.png#1": {"action": "translate", "zh": "设置"},',
      '        "menu/btn_scaled.png#1": {"action": "translate", "zh": "退出", "font_scale": 0.9},',
      '        "wide/btn_small.png#1": {"action": "translate", "zh": "小"},',
      '        "wide/btn_big.png#1": {"action": "translate", "zh": "大"},',
      '    }',
      '    harmonized = mod._compute_sibling_button_target_heights(sib_manifest, sib_plan)',
      '    assert harmonized == {"menu/btn_a.png#1": 36, "menu/btn_b.png#1": 36, "menu/btn_c.png#1": 36}, harmonized',
      '    print("UI_LOCALIZE_GEOM_OK")',
    ].join('\n');

    const pythonExec = process.env.PAPERCUP_PYTHON || 'python';
    const pyRes = spawnSync(pythonExec, ['-c', pyScript, uiLocalizePy], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
    assert.equal(
      pyRes.status,
      0,
      `ui_localize.py synthetic Pillow test failed (exit ${pyRes.status}):\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`
    );
    assert.ok(pyRes.stdout.includes('UI_LOCALIZE_GEOM_OK'), pyRes.stdout);
  });

  it('legacy Title-to-Start-Game flow stays removed from createSmokeVisionBridge and getWindowsSmokeDriverSource (with clean Win32 PS 5.1 AST parse)', () => {
    const bridge = createSmokeVisionBridge({
      getModel: () => ({ id: 'mock-vision', provider: 'mock', input: ['text', 'image'] } as any),
      getModelRuntime: () => ({ completeSimple: async () => ({ role: 'assistant', stopReason: 'stop', content: [] }) } as any),
    });
    assert.equal('locateStartButton' in bridge, false, 'locateStartButton must NOT be exposed on SmokeVisionBridge');
    assert.equal(typeof bridge.locateConfigButton, 'function', 'locateConfigButton must remain exposed');
    assert.equal(typeof bridge.inspectFrames, 'function', 'inspectFrames must remain exposed');

    const psSrc = getWindowsSmokeDriverSource();
    assert.equal(psSrc.includes('title_probe'), false, 'Legacy title_probe must NOT exist in Windows smoke driver');
    assert.equal(psSrc.includes('$probeTitleEnabled'), false, 'Legacy $probeTitleEnabled must NOT exist in Windows smoke driver');
    assert.ok(psSrc.includes('boot_title_ready'), 'boot_title_ready must remain in Windows smoke driver');

    if (process.platform === 'win32') {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-ps51-ast-'));
      try {
        const ps1Path = path.join(tmpRoot, 'smoke_driver.ps1');
        fs.writeFileSync(ps1Path, `\uFEFF${psSrc}`, 'utf8');
        const astCheck = spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${ps1Path.replace(/'/g, "''")}',[ref]$t,[ref]$e);if($e -and $e.Count -gt 0){throw (($e|ForEach-Object{$_.Message}) -join '; ')};Write-Output 'AST_OK'`,
          ],
          { encoding: 'utf8', timeout: 20_000, windowsHide: true }
        );
        assert.equal(
          astCheck.status,
          0,
          `Windows PowerShell 5.1 AST parse failed (exit ${astCheck.status}):\nSTDOUT:\n${astCheck.stdout}\nSTDERR:\n${astCheck.stderr}`
        );
        assert.ok(astCheck.stdout.includes('AST_OK'), astCheck.stdout);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }
  });
});

// Register Track 1/2/3 lazy session, subagent index/pagination, and character form followUp suites
// so `npm test` executes them automatically alongside architecture invariants.
import './session-loading-and-form-followup.test.js';

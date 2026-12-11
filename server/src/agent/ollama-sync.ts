/**
 * Local Ollama concurrency & performance synchronization utility.
 * Pure Node.js standard library implementation: detects loopback Ollama instances,
 * injects OLLAMA_NUM_PARALLEL alongside default optimization flags
 * (OLLAMA_FLASH_ATTENTION=1, OLLAMA_KV_CACHE_TYPE=q8_0, OLLAMA_CONTEXT_LENGTH=2048)
 * exclusively into the Paper Cup-managed child process environment (without mutating
 * user-level OS registry variables), restarts the local Ollama process on demand,
 * and polls readiness so settings take effect immediately.
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { safeIsFile } from '../vn/fs-safe.js';
import { pickPreferredLocalModel } from './local-translator.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_OLLAMA_OPTIMIZATION_ENV = {
  OLLAMA_FLASH_ATTENTION: '1',
  OLLAMA_KV_CACHE_TYPE: 'q8_0',
  OLLAMA_CONTEXT_LENGTH: '2048',
} as const;

export interface OllamaSyncOptimizations {
  flashAttention: boolean;
  kvCacheType: string;
  contextLength: number;
}

export interface OllamaSyncResult {
  attempted: boolean;
  synced: boolean;
  status: 'started' | 'restarted' | 'already_running' | 'skipped' | 'failed';
  concurrency: number;
  origin?: string;
  version?: string;
  reason?: string;
  managedByPaperCup?: boolean;
  binaryPath?: string;
  optimizations?: OllamaSyncOptimizations;
  syncSeq?: number;
  message: string;
}

export interface OllamaSyncInput {
  baseUrl: string;
  concurrency: number;
  ollamaPath?: string;
  forceRestart?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type OllamaSyncFn = (input: OllamaSyncInput) => Promise<OllamaSyncResult>;

export interface OllamaOriginDetection {
  isOllama: boolean;
  origin?: string;
  version?: string;
  reason?: string;
  running?: boolean;
  reachable?: boolean;
}

export interface OllamaBinaryInspection {
  binaryPath: string | null;
  source: 'custom' | 'auto' | 'none';
  invalidCustomPath?: boolean;
}

export interface OllamaStatusResult {
  isLocalTarget: boolean;
  running: boolean;
  origin?: string;
  version?: string;
  binaryPath: string | null;
  binarySource: 'custom' | 'auto' | 'none';
  invalidCustomPath?: boolean;
  models: Array<{ id: string; name: string }>;
  suggestedModel: string | null;
  managedByPaperCup: boolean;
  lastSyncedConcurrency?: number;
  optimizations?: OllamaSyncOptimizations;
  reason?: string;
}

let lastManagedState: {
  origin: string;
  concurrency: number;
  version?: string;
  updatedAt: number;
} | null = null;

const defaultOptimizations = (): OllamaSyncOptimizations => ({
  flashAttention: true,
  kvCacheType: DEFAULT_OLLAMA_OPTIMIZATION_ENV.OLLAMA_KV_CACHE_TYPE,
  contextLength: Number(DEFAULT_OLLAMA_OPTIMIZATION_ENV.OLLAMA_CONTEXT_LENGTH),
});

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

export function isLocalOllamaCandidate(rawBaseUrl: string): boolean {
  const trimmed = String(rawBaseUrl || '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      isLoopbackHostname(parsed.hostname) &&
      parsed.port === '11434';
  } catch {
    return false;
  }
}

export function inspectOllamaBinary(customPath?: string): OllamaBinaryInspection {
  const rawCustom = typeof customPath === 'string' ? customPath.trim().replace(/^"(.*)"$/, '$1').trim() : '';
  if (rawCustom) {
    try {
      const resolved = path.resolve(rawCustom);
      if (fs.existsSync(resolved)) {
        const st = fs.statSync(resolved);
        if (st.isDirectory()) {
          const cand = path.join(resolved, process.platform === 'win32' ? 'ollama.exe' : 'ollama');
          return safeIsFile(cand)
            ? { binaryPath: cand, source: 'custom' }
            : { binaryPath: null, source: 'none', invalidCustomPath: true };
        }
        if (st.isFile()) {
          if (process.platform === 'win32' && path.basename(resolved).toLowerCase() === 'ollama app.exe') {
            const siblingCli = path.join(path.dirname(resolved), 'ollama.exe');
            if (safeIsFile(siblingCli)) return { binaryPath: siblingCli, source: 'custom' };
          }
          return { binaryPath: resolved, source: 'custom' };
        }
      }
    } catch {
      // Fall through to invalid custom path
    }
    return { binaryPath: null, source: 'none', invalidCustomPath: true };
  }

  if (process.platform === 'win32') {
    const candidates = [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama.exe') : '',
      process.env.USERPROFILE
        ? path.join(process.env.USERPROFILE, 'AppData', 'Local', 'Programs', 'Ollama', 'ollama.exe')
        : '',
      process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Ollama', 'ollama.exe') : '',
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (safeIsFile(candidate)) return { binaryPath: candidate, source: 'auto' };
    }
    try {
      const out = execFileSync('where.exe', ['ollama'], { encoding: 'utf8', windowsHide: true, timeout: 2000 });
      const firstLine = out.split(/\r?\n/).map((line) => line.trim()).find((line) => line && safeIsFile(line));
      if (firstLine) return { binaryPath: firstLine, source: 'auto' };
    } catch {
      return { binaryPath: null, source: 'none' };
    }
    return { binaryPath: null, source: 'none' };
  }

  try {
    const found = execFileSync('which', ['ollama'], { encoding: 'utf8', timeout: 2000 }).trim();
    if (found && safeIsFile(found)) return { binaryPath: found, source: 'auto' };
  } catch {
    // Fallback to well-known locations
  }
  for (const candidate of ['/usr/local/bin/ollama', '/opt/homebrew/bin/ollama', '/usr/bin/ollama']) {
    if (safeIsFile(candidate)) return { binaryPath: candidate, source: 'auto' };
  }
  return { binaryPath: null, source: 'none' };
}

export function resolveOllamaBinary(customPath?: string): string | null {
  return inspectOllamaBinary(customPath).binaryPath;
}

type ParsedLoopbackUrl =
  | { ok: true; parsed: URL; origin: string }
  | { ok: false; origin?: string; reason: string };

function parseLoopbackUrl(rawBaseUrl: string): ParsedLoopbackUrl {
  const trimmed = String(rawBaseUrl || '').trim();
  if (!trimmed) return { ok: false, reason: 'empty_url' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'invalid_protocol' };
  }
  const origin = `${parsed.protocol}//${parsed.host}`;
  if (!isLoopbackHostname(parsed.hostname)) {
    return { ok: false, origin, reason: 'remote_endpoint' };
  }
  return { ok: true, parsed, origin };
}

async function fetchOllamaVersion(
  origin: string,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<{ ok: true; version: string } | { ok: false; reachable: boolean }> {
  try {
    const res = await fetchFn(`${origin}/api/version`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, reachable: true };
    const data: any = await res.json().catch(() => null);
    const version = typeof data?.version === 'string' ? data.version.trim() : '';
    return version ? { ok: true, version } : { ok: false, reachable: true };
  } catch {
    return { ok: false, reachable: false };
  }
}

export async function detectLocalOllamaOrigin(
  rawBaseUrl: string,
  fetchImpl?: typeof fetch,
  customOllamaPath?: string
): Promise<OllamaOriginDetection> {
  const parsed = parseLoopbackUrl(rawBaseUrl);
  if (!parsed.ok) {
    return { isOllama: false, ...(parsed.origin ? { origin: parsed.origin } : {}), reason: parsed.reason };
  }

  const probe = await fetchOllamaVersion(parsed.origin, fetchImpl ?? globalThis.fetch, 2000);
  if (probe.ok) {
    return { isOllama: true, origin: parsed.origin, version: probe.version, running: true, reachable: true };
  }
  if (!probe.reachable && parsed.parsed.port === '11434' && resolveOllamaBinary(customOllamaPath) !== null) {
    return { isOllama: true, origin: parsed.origin, running: false, reachable: false };
  }
  return { isOllama: false, origin: parsed.origin, reason: 'not_ollama', reachable: probe.reachable };
}

export async function getLocalOllamaStatus(input: {
  baseUrl: string;
  ollamaPath?: string;
  fetchImpl?: typeof fetch;
}): Promise<OllamaStatusResult> {
  const inspection = inspectOllamaBinary(input.ollamaPath);
  const baseFields = {
    binaryPath: inspection.binaryPath,
    binarySource: inspection.source,
    ...(inspection.invalidCustomPath ? { invalidCustomPath: true } : {}),
  };
  const emptyStatus = (reason: string, opts?: { isLocalTarget?: boolean; origin?: string }): OllamaStatusResult => ({
    isLocalTarget: opts?.isLocalTarget ?? false,
    running: false,
    ...(opts?.origin ? { origin: opts.origin } : {}),
    ...baseFields,
    models: [],
    suggestedModel: null,
    managedByPaperCup: false,
    reason,
  });

  const parsed = parseLoopbackUrl(input.baseUrl);
  if (!parsed.ok) return emptyStatus(parsed.reason, { origin: parsed.origin });

  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const probe = await fetchOllamaVersion(parsed.origin, fetchFn, 1500);
  if (!probe.ok) {
    if (probe.reachable) return emptyStatus('not_ollama', { origin: parsed.origin });
    const isCandidate = parsed.parsed.port === '11434';
    const reason = isCandidate
      ? inspection.invalidCustomPath
        ? 'invalid_custom_path'
        : inspection.binaryPath
          ? 'not_running'
          : 'binary_not_found'
      : 'not_ollama';
    return emptyStatus(reason, { isLocalTarget: isCandidate, origin: parsed.origin });
  }

  const models: Array<{ id: string; name: string }> = [];
  const seen = new Set<string>();
  try {
    const tagsRes = await fetchFn(`${parsed.origin}/api/tags`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(2000),
    });
    if (tagsRes.ok) {
      const tagsPayload: any = await tagsRes.json().catch(() => null);
      for (const item of Array.isArray(tagsPayload?.models) ? tagsPayload.models : []) {
        const raw = [item?.name, item?.model, item?.id].find((v) => typeof v === 'string' && v.trim());
        const id = typeof raw === 'string' ? raw.trim() : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push({ id, name: id });
      }
    }
  } catch {
    // Ignore /api/tags hiccup; version already confirmed running
  }

  const managed = lastManagedState?.origin === parsed.origin;
  return {
    isLocalTarget: true,
    running: true,
    origin: parsed.origin,
    version: probe.version,
    ...baseFields,
    models,
    suggestedModel: pickPreferredLocalModel(models),
    managedByPaperCup: managed,
    ...(managed && lastManagedState
      ? { lastSyncedConcurrency: lastManagedState.concurrency, optimizations: defaultOptimizations() }
      : {}),
  };
}

function clampConcurrency(raw: number): number {
  return Number.isFinite(raw) ? Math.max(1, Math.min(16, Math.round(raw))) : 1;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function mergeNoProxy(existing?: string | null): string {
  const base = (existing || '').trim();
  if (!base) return 'localhost,127.0.0.1,::1';
  return base.includes('127.0.0.1') ? base : `${base},localhost,127.0.0.1,::1`;
}

export function buildOllamaSpawnEnv(options: {
  origin: string;
  concurrency: number;
  baseEnv?: NodeJS.ProcessEnv;
  modelsDir?: string;
  noProxy?: string;
}): NodeJS.ProcessEnv {
  const base = options.baseEnv ?? process.env;
  return {
    ...base,
    ...(options.modelsDir ? { OLLAMA_MODELS: options.modelsDir } : {}),
    OLLAMA_HOST: options.origin,
    OLLAMA_NUM_PARALLEL: String(clampConcurrency(options.concurrency)),
    ...DEFAULT_OLLAMA_OPTIMIZATION_ENV,
    NO_PROXY: mergeNoProxy(options.noProxy ?? base.NO_PROXY),
  };
}

export function buildWindowsOllamaReadEnvScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    '$models = [Environment]::GetEnvironmentVariable("OLLAMA_MODELS", "User")',
    '$noProxy = [Environment]::GetEnvironmentVariable("NO_PROXY", "User")',
    'Write-Output (ConvertTo-Json @{ models = $models; noProxy = $noProxy } -Compress)',
  ].join('; ');
}

/**
 * @deprecated Paper Cup no longer mutates Windows User-level registry variables
 * (OLLAMA_NUM_PARALLEL / OLLAMA_CONTEXT_LENGTH / etc.) so other local apps are unaffected.
 * Optimization flags are passed exclusively via `buildOllamaSpawnEnv` to the managed child process.
 * Kept as a read-only compatibility alias returning `buildWindowsOllamaReadEnvScript()`.
 */
export function buildWindowsOllamaPersistScript(): string {
  return buildWindowsOllamaReadEnvScript();
}

async function readWindowsOllamaEnv(): Promise<{ modelsDir?: string; noProxy?: string }> {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', buildWindowsOllamaReadEnvScript()],
      { windowsHide: true, timeout: 4000 }
    );
    const parsed = JSON.parse(stdout.trim() || '{}');
    return {
      ...(typeof parsed?.models === 'string' && parsed.models.trim() ? { modelsDir: parsed.models.trim() } : {}),
      ...(typeof parsed?.noProxy === 'string' && parsed.noProxy.trim() ? { noProxy: parsed.noProxy.trim() } : {}),
    };
  } catch {
    return {
      ...(process.env.OLLAMA_MODELS?.trim() ? { modelsDir: process.env.OLLAMA_MODELS.trim() } : {}),
      ...(process.env.NO_PROXY?.trim() ? { noProxy: process.env.NO_PROXY.trim() } : {}),
    };
  }
}

async function forceStopExistingOllama(): Promise<void> {
  if (process.platform === 'win32') {
    for (const imageName of ['ollama app.exe', 'ollama.exe']) {
      try {
        await execFileAsync('taskkill.exe', ['/F', '/T', '/IM', imageName], { windowsHide: true, timeout: 4000 });
      } catch {
        // Ignore when target process is not running
      }
    }
    return;
  }
  try {
    await execFileAsync('pkill', ['-x', 'ollama'], { timeout: 4000 });
  } catch {
    // Ignore when target process is not running
  }
}

export async function syncLocalOllamaConcurrency(input: OllamaSyncInput): Promise<OllamaSyncResult> {
  const concurrency = clampConcurrency(input.concurrency);
  const forceRestart = input.forceRestart !== false;
  const inspection = inspectOllamaBinary(input.ollamaPath);
  const detection = await detectLocalOllamaOrigin(input.baseUrl, input.fetchImpl, input.ollamaPath);

  const fail = (reason: string, message: string, origin?: string): OllamaSyncResult => ({
    attempted: true,
    synced: false,
    status: 'failed',
    concurrency,
    ...(origin ? { origin } : {}),
    reason,
    message,
  });

  if (!detection.isOllama || !detection.origin) {
    if (isLocalOllamaCandidate(input.baseUrl) && detection.reachable === false && !inspection.binaryPath) {
      return fail(
        inspection.invalidCustomPath ? 'invalid_custom_path' : 'binary_not_found',
        inspection.invalidCustomPath
          ? '指定的 Ollama 程序路径无效，请重新选择 ollama.exe 或留空以自动检测。'
          : '未在本机找到 ollama 可执行文件，请先安装 Ollama 或点击「浏览…」手动选择 ollama.exe 路径。',
        detection.origin
      );
    }
    return {
      attempted: false,
      synced: false,
      status: 'skipped',
      concurrency,
      ...(detection.origin ? { origin: detection.origin } : {}),
      reason: detection.reason || 'not_ollama',
      message: '',
    };
  }

  const origin = detection.origin;
  const wasRunning = Boolean(detection.running);

  if (!forceRestart && wasRunning) {
    return {
      attempted: false,
      synced: true,
      status: 'already_running',
      concurrency,
      origin,
      ...(detection.version ? { version: detection.version } : {}),
      managedByPaperCup: lastManagedState?.origin === origin,
      ...(inspection.binaryPath ? { binaryPath: inspection.binaryPath } : {}),
      message: '本机 Ollama 已在运行。',
    };
  }

  const ollamaBin = inspection.binaryPath;
  if (!ollamaBin) {
    return fail(
      inspection.invalidCustomPath ? 'invalid_custom_path' : 'binary_not_found',
      inspection.invalidCustomPath
        ? '指定的 Ollama 程序路径无效，请重新选择 ollama.exe 或留空以自动检测。'
        : '未在本机找到 ollama 可执行文件，无法自动启动或同步并发。',
      origin
    );
  }

  const envMeta = process.platform === 'win32' ? await readWindowsOllamaEnv() : {};
  if (forceRestart || wasRunning) {
    await forceStopExistingOllama();
    await sleep(450);
  }

  const spawnEnv = buildOllamaSpawnEnv({
    origin,
    concurrency,
    modelsDir: envMeta.modelsDir,
    noProxy: envMeta.noProxy,
  });

  let spawnErrorMsg = '';
  try {
    const child = spawn(ollamaBin, ['serve'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: spawnEnv,
    });
    child.once('error', (err) => {
      spawnErrorMsg = String(err?.message || err);
    });
    child.unref();
  } catch (err: any) {
    return fail('spawn_failed', `启动 Ollama 进程失败：${String(err?.message || err)}`, origin);
  }

  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const deadline = Date.now() + Math.max(2000, input.timeoutMs ?? 25_000);
  while (Date.now() < deadline) {
    if (spawnErrorMsg) return fail('spawn_failed', `启动 Ollama 服务出错：${spawnErrorMsg}`, origin);
    try {
      const res = await fetchFn(`${origin}/api/version`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const data: any = await res.json().catch(() => null);
        const version = typeof data?.version === 'string' && data.version.trim() ? data.version.trim() : undefined;
        lastManagedState = { origin, concurrency, ...(version ? { version } : {}), updatedAt: Date.now() };
        return {
          attempted: true,
          synced: true,
          status: wasRunning ? 'restarted' : 'started',
          concurrency,
          origin,
          ...(version ? { version } : {}),
          managedByPaperCup: true,
          binaryPath: ollamaBin,
          optimizations: defaultOptimizations(),
          message: wasRunning
            ? `本机 Ollama 已在后台完成重启（原终端窗口已退出并由 Paper Cup 接管运行），并发=${concurrency}（FA=1 / KV=q8_0 / CTX=2048）已生效。`
            : `本机 Ollama 已在后台自动启动（由 Paper Cup 托管运行），并发=${concurrency}（FA=1 / KV=q8_0 / CTX=2048）已生效。`,
        };
      }
    } catch {
      // Wait for server socket to bind
    }
    await sleep(350);
  }

  return fail('restart_timeout', `Ollama 启动后在规定时间内未响应 (${origin})，请检查本机服务日志或 Ollama 路径。`, origin);
}

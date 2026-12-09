import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { DiscoveredLiveModel, ModelInputModality } from './provider-discovery.js';

export interface PersistedProviderAuth {
  apiKey?: string;
  baseUrl?: string;
  keyless?: boolean;
  customModels?: string[];
  liveModels?: DiscoveredLiveModel[];
  updatedAt?: string;
}

export interface PersistedApiAuthState {
  version: 1;
  activeProvider: string | null;
  preferredModel: string | null;
  preferredThinkingLevel: ThinkingLevel | null;
  providers: Record<string, PersistedProviderAuth>;
  updatedAt?: string;
}

const VALID_THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set([
  'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
]);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_CUSTOM_MODELS_PER_PROVIDER = 64;
const MAX_LIVE_MODELS_PER_PROVIDER = 1000;

const trimmed = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function parseHttpBaseUrl(raw: unknown): string | undefined {
  const s = trimmed(raw);
  if (!s) return undefined;
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return s.replace(/\/+$/, '');
    }
  } catch {
    // Ignore malformed persisted baseUrl
  }
  return undefined;
}

function normalizeCustomModels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const cleaned = trimmed(item);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= MAX_CUSTOM_MODELS_PER_PROVIDER) break;
  }
  return out;
}

function normalizeLiveModels(raw: unknown): DiscoveredLiveModel[] {
  if (!Array.isArray(raw)) return [];
  const out: DiscoveredLiveModel[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = trimmed(item.id);
    if (!id || seen.has(id) || typeof item.name !== 'string' || typeof item.reasoning !== 'boolean') {
      continue;
    }
    seen.add(id);
    const contextWindow =
      typeof item.contextWindow === 'number' &&
      Number.isFinite(item.contextWindow) &&
      Number.isInteger(item.contextWindow) &&
      item.contextWindow >= 2048
        ? item.contextWindow
        : undefined;
    let input: ModelInputModality[] | undefined;
    if (Array.isArray(item.input)) {
      if (item.input.includes('image')) input = ['text', 'image'];
      else if (item.input.includes('text')) input = ['text'];
    }
    out.push({
      id,
      name: item.name.trim() || id,
      reasoning: item.reasoning,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(input !== undefined ? { input } : {}),
    });
    if (out.length >= MAX_LIVE_MODELS_PER_PROVIDER) break;
  }
  return out;
}

export function createEmptyPersistedAuthState(): PersistedApiAuthState {
  return {
    version: 1,
    activeProvider: null,
    preferredModel: null,
    preferredThinkingLevel: null,
    providers: {},
  };
}

export function normalizePersistedAuthState(raw: unknown): PersistedApiAuthState {
  if (!isRecord(raw)) return createEmptyPersistedAuthState();

  const rawActive = trimmed(raw.activeProvider) ?? '';
  const rawPreferredModel = trimmed(raw.preferredModel) ?? '';
  const rawThinking = trimmed(raw.preferredThinkingLevel) ?? '';
  const preferredThinkingLevel: ThinkingLevel | null = VALID_THINKING_LEVELS.has(
    rawThinking as ThinkingLevel
  )
    ? (rawThinking as ThinkingLevel)
    : null;

  const providers: Record<string, PersistedProviderAuth> = {};
  if (isRecord(raw.providers)) {
    for (const [rawPid, rawEntry] of Object.entries(raw.providers)) {
      const pid = rawPid.trim();
      if (!pid || FORBIDDEN_KEYS.has(pid) || !isRecord(rawEntry)) continue;
      const apiKey = trimmed(rawEntry.apiKey);
      const baseUrl = parseHttpBaseUrl(rawEntry.baseUrl);
      const keyless = !apiKey && rawEntry.keyless === true ? true : undefined;
      const customModels = normalizeCustomModels(rawEntry.customModels);
      const liveModels = normalizeLiveModels(rawEntry.liveModels);
      if (!apiKey && !keyless && !baseUrl && customModels.length === 0 && liveModels.length === 0) {
        continue;
      }
      const updatedAt = trimmed(rawEntry.updatedAt);
      providers[pid] = {
        ...(apiKey ? { apiKey } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(keyless ? { keyless: true } : {}),
        ...(customModels.length > 0 ? { customModels } : {}),
        ...(liveModels.length > 0 ? { liveModels } : {}),
        ...(updatedAt ? { updatedAt } : {}),
      };
    }
  }

  const activeRec = rawActive ? providers[rawActive] : undefined;
  const activeProvider = rawActive && activeRec && (activeRec.apiKey || activeRec.keyless) ? rawActive : null;
  const updatedAt = trimmed(raw.updatedAt);

  return {
    version: 1,
    activeProvider,
    preferredModel: rawPreferredModel || null,
    preferredThinkingLevel,
    providers,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function loadPersistedAuthState(filePath: string): PersistedApiAuthState {
  try {
    if (!fs.existsSync(filePath) || fs.lstatSync(filePath).isSymbolicLink()) {
      return createEmptyPersistedAuthState();
    }
    const rawText = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return rawText.trim() ? normalizePersistedAuthState(JSON.parse(rawText)) : createEmptyPersistedAuthState();
  } catch {
    return createEmptyPersistedAuthState();
  }
}

export function savePersistedAuthState(filePath: string, state: PersistedApiAuthState): void {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error('Refusing to write credentials to a symbolic link.');
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamped: PersistedApiAuthState = {
    ...normalizePersistedAuthState(state),
    updatedAt: new Date().toISOString(),
  };
  const tmpPath = path.join(
    dir,
    `${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`
  );
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(stamped, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

export function collectPersistedSecrets(state: PersistedApiAuthState): string[] {
  const secrets: string[] = [];
  for (const entry of Object.values(state.providers)) {
    const key = trimmed(entry?.apiKey);
    if (key) secrets.push(key);
  }
  return secrets;
}

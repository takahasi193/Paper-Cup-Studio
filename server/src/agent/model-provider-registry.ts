/**
 * Shared model & provider registry for Paper Cup.
 *
 * Encapsulates persisted `auth.json` state, custom OpenAI-compatible gateways
 * (ModelScope, Volcengine Ark, SiliconFlow, Magpie), keyless fetch wrapping,
 * live provider/model discovery, and model/role/vision fallback resolution.
 */

import path from 'node:path';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import { streamSimple as openAiCompletionsStreamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { resolvePapercupConfigDir } from '../config.js';
import type { QaEnhanceConfig } from '../vn/qa-enhance-config.js';
import { resolveSubagentRoleConfigKey, type SubagentModelsConfig } from '../vn/subagent-config.js';
import {
  collectPersistedSecrets,
  createEmptyPersistedAuthState,
  loadPersistedAuthState,
  savePersistedAuthState,
  type PersistedApiAuthState,
} from './auth-store.js';
import { AppError, type SessionMode } from './global-config-store.js';
import { inferCustomModelInputModalities, modelSupportsImageInput } from '../runtime/image-attachments.js';
import {
  DEFAULT_MAGPIE_BASE_URL,
  MAGPIE_KEYLESS_RUNTIME_TOKEN,
  discoverProviderAndModels,
  inferContextWindowFromModelId,
  isSupportedLiveChatModel,
  normalizeMagpieBaseUrl,
  resolveDefaultMagpieBaseUrl,
  type DetectionMethod,
  type DiscoveredLiveModel,
  type ProviderProbeFetch,
} from './provider-discovery.js';
import {
  clearReasoningOffFallbackCache,
  wrapModelRuntimeWithReasoningOffFallback,
} from '../runtime/reasoning-effort-fallback.js';

export function createKeylessFetchWrapper(baseFetch?: typeof fetch): typeof fetch {
  const targetFetch = baseFetch ?? globalThis.fetch;
  return (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const nextInit: RequestInit = { ...(init ?? {}) };
    const headers = new Headers(nextInit.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.delete('authorization');
    nextInit.headers = headers;
    return targetFetch(input, nextInit);
  };
}

export interface ModelOption {
  key: string;
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  supportsImage?: boolean;
}

export type ProviderAuthSource = 'runtime' | 'stored' | 'environment' | null;

export interface ProviderStatusInfo {
  id: string;
  name: string;
  envVar?: string;
  configured: boolean;
  source: ProviderAuthSource;
  savedLocally?: boolean;
  modelCount: number;
  baseUrl?: string;
  defaultBaseUrl?: string;
  supportsBaseUrl?: boolean;
  apiKeyOptional?: boolean;
  hasApiKey?: boolean;
}

export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
  'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
];

export interface ModelsState {
  current: string | null;
  models: ModelOption[];
  providers: ProviderStatusInfo[];
  thinkingLevel: ThinkingLevel;
  availableThinkingLevels: ThinkingLevel[];
}

export interface ApiKeyUpdateResult extends ModelsState {
  detectedProvider?: string;
  detectedProviderName?: string;
  detectionMethod?: DetectionMethod;
  liveModelCount?: number;
  filteredOutCount?: number;
}

export interface ApiKeyDetectPreview {
  provider: string;
  providerName: string;
  detectionMethod: DetectionMethod;
  liveModelCount: number;
  filteredOutCount: number;
  sampleModels: string[];
}

interface FeaturedProviderMeta {
  id: string;
  name: string;
  envVar: string;
}

export type CustomOpenAIProviderId = 'modelscope' | 'volcengine' | 'siliconflow' | 'magpie';

interface CustomOpenAIPreset {
  id: string;
  name: string;
  reasoning?: boolean;
}

export interface CustomOpenAIProviderSpec {
  id: CustomOpenAIProviderId;
  name: string;
  envVar: string;
  baseUrlEnvVar?: string;
  modelEnvVar?: string;
  baseUrl: string;
  catalogUrl: string;
  thinkingFormat: 'qwen' | 'deepseek' | 'openai';
  inferThinkingFormat?: (id: string) => 'qwen' | 'deepseek' | 'openai';
  thinkingTokenBudgetField?: string;
  supportsReasoningEffort?: boolean;
  inferSupportsReasoningEffort?: (id: string) => boolean;
  supportsBaseUrl?: boolean;
  apiKeyOptional?: boolean;
  resolveDefaultBaseUrl?: () => string;
  normalizeBaseUrl?: (raw?: string | null, fallback?: string) => string;
  resolveApiKeyRef: () => string;
  inferReasoning: (id: string) => boolean;
  inferInput?: (id: string) => ('text' | 'image')[];
  requiresMandatoryThinking?: (id: string) => boolean;
  requiresReasoningContent: (id: string) => boolean;
  requiresToolsWithToolHistory?: (id: string) => boolean;
  presets: readonly CustomOpenAIPreset[];
}

const MODELSCOPE_BASE_URL = 'https://api-inference.modelscope.cn/v1';
const VOLCENGINE_ARK_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';
const SILICONFLOW_BASE_URL = 'https://api.siliconflow.cn/v1';

export const CUSTOM_OPENAI_PROVIDERS: Record<CustomOpenAIProviderId, CustomOpenAIProviderSpec> = {
  modelscope: {
    id: 'modelscope',
    name: 'ModelScope (魔搭)',
    envVar: 'MODELSCOPE_API_KEY',
    baseUrl: MODELSCOPE_BASE_URL,
    catalogUrl: `${MODELSCOPE_BASE_URL}/models`,
    thinkingFormat: 'qwen',
    thinkingTokenBudgetField: 'thinking_budget',
    resolveApiKeyRef: () => '$MODELSCOPE_API_KEY',
    inferReasoning: () => true,
    inferInput: inferCustomModelInputModalities,
    requiresReasoningContent: (id) => id.toLowerCase().includes('deepseek'),
    presets: [
      { id: 'Qwen/Qwen3.8-Flash-Next', name: 'Qwen3.8 Flash Next', reasoning: true },
      { id: 'Qwen/Qwen3.8-27B', name: 'Qwen3.8 27B', reasoning: true },
      { id: 'Qwen/Qwen3.5-397B-A17B', name: 'Qwen3.5 397B A17B', reasoning: true },
      { id: 'Qwen/Qwen3.5-122B-A10B', name: 'Qwen3.5 122B A10B', reasoning: true },
      { id: 'Qwen/Qwen3.5-35B-A3B', name: 'Qwen3.5 35B A3B', reasoning: true },
      { id: 'Qwen/Qwen3.5-27B', name: 'Qwen3.5 27B', reasoning: true },
      { id: 'deepseek-ai/DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash', reasoning: true },
      { id: 'deepseek-ai/DeepSeek-V4-Pro', name: 'DeepSeek V4 Pro', reasoning: true },
      { id: 'ZhipuAI/GLM-5.2', name: 'GLM-5.2', reasoning: true },
      { id: 'ZhipuAI/GLM-4.7-Flash', name: 'GLM-4.7 Flash', reasoning: true },
      { id: 'moonshotai/Kimi-K3.1-Pro', name: 'Kimi K3.1 Pro', reasoning: true },
      { id: 'MiniMax/MiniMax-M3', name: 'MiniMax M3', reasoning: true },
      { id: 'stepfun-ai/Step-5-Preview', name: 'Step-5 Preview', reasoning: true },
      { id: 'stepfun-ai/Step-3.7-Flash', name: 'Step-3.7 Flash', reasoning: true },
    ],
  },
  volcengine: {
    id: 'volcengine',
    name: '火山方舟 (Volcengine Ark)',
    envVar: 'ARK_API_KEY',
    baseUrl: VOLCENGINE_ARK_BASE_URL,
    catalogUrl: `${VOLCENGINE_ARK_BASE_URL}/models`,
    thinkingFormat: 'deepseek',
    inferSupportsReasoningEffort: (id) => /doubao-seed/i.test(id),
    resolveApiKeyRef: () => (!process.env.ARK_API_KEY && process.env.VOLCENGINE_API_KEY ? '$VOLCENGINE_API_KEY' : '$ARK_API_KEY'),
    inferReasoning: (id) => {
      const lower = id.toLowerCase();
      if (lower.startsWith('ep-')) return false;
      if (/(?:doubao-(?:1[.-]5|pro|lite)|translation|instruct|coder)/.test(lower) && !lower.includes('thinking')) {
        return false;
      }
      return /(?:doubao-seed|thinking|reasoner|deepseek-r1|deepseek-v3[.-][12]|deepseek-v4|kimi-k2|glm-4[.-][5-9]|glm-[5-9])/.test(lower);
    },
    inferInput: inferCustomModelInputModalities,
    requiresMandatoryThinking: (id) => /(?:deepseek-r1|kimi-k2-thinking)/i.test(id),
    requiresReasoningContent: (id) => /(?:deepseek|doubao-seed|kimi|glm)/i.test(id),
    presets: [
      { id: 'doubao-seed-2-0-pro-260215', name: 'Doubao Seed 2.0 Pro', reasoning: true },
      { id: 'doubao-seed-2-0-lite-260215', name: 'Doubao Seed 2.0 Lite', reasoning: true },
      { id: 'doubao-seed-1-6-flash-250828', name: 'Doubao Seed 1.6 Flash', reasoning: true },
      { id: 'doubao-seed-1-6-251015', name: 'Doubao Seed 1.6', reasoning: true },
      { id: 'doubao-seed-1-6-lite-251015', name: 'Doubao Seed 1.6 Lite', reasoning: true },
      { id: 'deepseek-v3-2-251201', name: 'DeepSeek V3.2', reasoning: true },
      { id: 'deepseek-r1-250528', name: 'DeepSeek R1', reasoning: true },
      { id: 'kimi-k2-thinking-251104', name: 'Kimi K2 Thinking', reasoning: true },
      { id: 'glm-4-7-251222', name: 'GLM-4.7', reasoning: true },
    ],
  },
  siliconflow: {
    id: 'siliconflow',
    name: 'SiliconFlow (硅基流动)',
    envVar: 'SILICONFLOW_API_KEY',
    baseUrl: SILICONFLOW_BASE_URL,
    catalogUrl: `${SILICONFLOW_BASE_URL}/models?type=text&sub_type=chat`,
    thinkingFormat: 'qwen',
    thinkingTokenBudgetField: 'thinking_budget',
    resolveApiKeyRef: () => '$SILICONFLOW_API_KEY',
    inferReasoning: (id) => {
      const lower = id.toLowerCase();
      if (/(?:qwen2|deepseek-v2|instruct|coder)/.test(lower) && !/(?:thinking|r1|qwq)/.test(lower)) return false;
      return /(?:thinking|reasoner|qwq|deepseek-r1|deepseek-v3[.-][12]|deepseek-v4|qwen3|glm-z1|glm-4[.-][5-9]|glm-[5-9]|kimi-k2[.-]5|kimi-k3|minimax-m|hunyuan-a13b)/.test(lower);
    },
    inferInput: inferCustomModelInputModalities,
    requiresReasoningContent: (id) => id.toLowerCase().includes('deepseek'),
    presets: [
      { id: 'deepseek-ai/DeepSeek-V3.2', name: 'DeepSeek V3.2', reasoning: true },
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3', reasoning: false },
      { id: 'deepseek-ai/DeepSeek-R1', name: 'DeepSeek R1', reasoning: true },
      { id: 'Qwen/Qwen3-235B-A22B', name: 'Qwen3 235B A22B', reasoning: true },
      { id: 'Qwen/Qwen3-32B', name: 'Qwen3 32B', reasoning: true },
      { id: 'Qwen/Qwen3-14B', name: 'Qwen3 14B', reasoning: true },
      { id: 'Qwen/Qwen3-8B', name: 'Qwen3 8B', reasoning: true },
      { id: 'Qwen/Qwen2.5-72B-Instruct', name: 'Qwen2.5 72B Instruct', reasoning: false },
      { id: 'zai-org/GLM-4.7', name: 'GLM-4.7', reasoning: true },
      { id: 'moonshotai/Kimi-K2-Instruct', name: 'Kimi K2 Instruct', reasoning: false },
      { id: 'moonshotai/Kimi-K2-Thinking', name: 'Kimi K2 Thinking', reasoning: true },
    ],
  },
  magpie: {
    id: 'magpie',
    name: 'Magpie (本地网关)',
    envVar: 'MAGPIE_API_KEY',
    baseUrlEnvVar: 'MAGPIE_BASE_URL',
    modelEnvVar: 'MAGPIE_MODEL',
    baseUrl: DEFAULT_MAGPIE_BASE_URL,
    catalogUrl: `${DEFAULT_MAGPIE_BASE_URL}/models`,
    thinkingFormat: 'openai',
    inferThinkingFormat: (id) =>
      /(?:^|[-_./])(?:deepseek|glm-(?:4\.[5-9]|5|z1)|doubao-seed)/i.test(id) ? 'deepseek' : 'openai',
    supportsReasoningEffort: true,
    supportsBaseUrl: true,
    apiKeyOptional: true,
    resolveDefaultBaseUrl: resolveDefaultMagpieBaseUrl,
    normalizeBaseUrl: normalizeMagpieBaseUrl,
    resolveApiKeyRef: () =>
      !process.env.MAGPIE_API_KEY && process.env.MAGPIE_BASE_URL?.trim()
        ? MAGPIE_KEYLESS_RUNTIME_TOKEN
        : '$MAGPIE_API_KEY',
    inferReasoning: (id) => {
      const lower = id.toLowerCase();
      if (/(?:chat-latest|non-thinking)/i.test(lower)) return false;
      if (/(?:instruct|coder)/i.test(lower) && !/(?:thinking|reasoner|deepseek-r1|qwq|gpt-5|gpt-6)/i.test(lower)) {
        return false;
      }
      return /(?:^|[-_./])(?:reason|reasoner|thinking|qwq|deepseek-r1|deepseek-v3[.-][12]|deepseek-v4|r1-distill|gpt-5|gpt-6|o1|o3|o4|claude-3[.-]7|claude-(?:opus|sonnet|haiku|fable)-(?:4|5)|gemini-(?:2\.5|3|4)|grok-4|qwen3|doubao-seed|kimi-k2[.-]5|kimi-k3|glm-(?:4\.[5-9]|5|z1)|minimax-m)/i.test(lower);
    },
    inferInput: inferCustomModelInputModalities,
    requiresReasoningContent: (id) => /(?:deepseek|kimi|glm|doubao-seed)/i.test(id),
    requiresToolsWithToolHistory: (id) => id.toLowerCase().includes('claude'),
    presets: [],
  },
};

export const CUSTOM_OPENAI_PROVIDER_LIST: readonly CustomOpenAIProviderSpec[] = Object.values(CUSTOM_OPENAI_PROVIDERS);

export function isCustomOpenAIProviderId(providerId: string): providerId is CustomOpenAIProviderId {
  return Object.hasOwn(CUSTOM_OPENAI_PROVIDERS, providerId);
}

function validContextWindow(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 2048 ? Math.floor(v) : undefined;
}

function normalizeInputOverride(raw?: readonly ('text' | 'image')[]): ('text' | 'image')[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  if (raw.includes('image')) return ['text', 'image'];
  if (raw.includes('text')) return ['text'];
  return undefined;
}

function normalizeSpecBaseUrl(spec: CustomOpenAIProviderSpec, raw: string, fallback?: string): string {
  const defaultUrl = fallback ?? spec.resolveDefaultBaseUrl?.() ?? spec.baseUrl;
  return spec.normalizeBaseUrl ? spec.normalizeBaseUrl(raw, defaultUrl) : raw.replace(/\/+$/, '');
}

export function buildCustomOpenAIModelDefinition(
  spec: CustomOpenAIProviderSpec,
  id: string,
  name?: string,
  reasoningOverride?: boolean,
  baseUrlOverride?: string,
  contextWindowOverride?: number,
  inputOverride?: readonly ('text' | 'image')[]
) {
  const reasoning = reasoningOverride ?? spec.inferReasoning(id);
  const mandatoryThinking = reasoning && Boolean(spec.requiresMandatoryThinking?.(id));
  const input: ('text' | 'image')[] = normalizeInputOverride(inputOverride) ?? (spec.inferInput ? spec.inferInput(id) : ['text']);
  const contextWindow = validContextWindow(contextWindowOverride) ?? inferContextWindowFromModelId(id) ?? 131072;
  return {
    id,
    name: name ?? id,
    type: 'chat' as const,
    api: 'openai-completions' as const,
    provider: spec.id,
    baseUrl: baseUrlOverride ?? spec.baseUrl,
    reasoning,
    ...(mandatoryThinking ? { thinkingLevelMap: { off: null } } : {}),
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 16384,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: spec.inferSupportsReasoningEffort
        ? spec.inferSupportsReasoningEffort(id)
        : Boolean(spec.supportsReasoningEffort),
      supportsLongCacheRetention: false,
      requiresReasoningContentOnAssistantMessages: reasoning && spec.requiresReasoningContent(id),
      ...(spec.requiresToolsWithToolHistory?.(id) ? { requiresToolsWithToolHistory: true } : {}),
      maxTokensField: 'max_tokens' as const,
      supportsStrictMode: false,
      thinkingFormat: spec.inferThinkingFormat ? spec.inferThinkingFormat(id) : spec.thinkingFormat,
      ...(spec.thinkingTokenBudgetField ? { thinkingTokenBudgetField: spec.thinkingTokenBudgetField } : {}),
    },
  };
}

export const DEFAULT_CUSTOM_PROVIDER_MODELS: Record<CustomOpenAIProviderId, any[]> = Object.fromEntries(
  CUSTOM_OPENAI_PROVIDER_LIST.map((spec) => [
    spec.id,
    spec.presets.map((p) => buildCustomOpenAIModelDefinition(spec, p.id, p.name, p.reasoning)),
  ])
) as Record<CustomOpenAIProviderId, any[]>;

export const FEATURED_PROVIDERS: readonly FeaturedProviderMeta[] = [
  { id: 'google', name: 'Google AI Studio (Gemini)', envVar: 'GEMINI_API_KEY' },
  { id: 'anthropic', name: 'Anthropic (Claude)', envVar: 'ANTHROPIC_API_KEY' },
  { id: 'openai', name: 'OpenAI', envVar: 'OPENAI_API_KEY' },
  { id: 'deepseek', name: 'DeepSeek', envVar: 'DEEPSEEK_API_KEY' },
  { id: 'openrouter', name: 'OpenRouter', envVar: 'OPENROUTER_API_KEY' },
  { id: 'xai', name: 'xAI (Grok)', envVar: 'XAI_API_KEY' },
  { id: 'modelscope', name: 'ModelScope (魔搭)', envVar: 'MODELSCOPE_API_KEY' },
  { id: 'volcengine', name: '火山方舟 (Volcengine Ark)', envVar: 'ARK_API_KEY' },
  { id: 'siliconflow', name: 'SiliconFlow (硅基流动)', envVar: 'SILICONFLOW_API_KEY' },
  { id: 'magpie', name: 'Magpie (本地网关)', envVar: 'MAGPIE_API_KEY' },
  { id: 'groq', name: 'Groq', envVar: 'GROQ_API_KEY' },
  { id: 'moonshotai', name: 'Moonshot (Kimi)', envVar: 'MOONSHOT_API_KEY' },
  { id: 'minimax', name: 'MiniMax', envVar: 'MINIMAX_API_KEY' },
];

const PROVIDER_API_PRELOADERS: Record<string, () => Promise<unknown>> = {
  'openai-completions': () => import('@earendil-works/pi-ai/api/openai-completions'),
  'openai-responses': () => import('@earendil-works/pi-ai/api/openai-responses'),
  'google-generative-ai': () => import('@earendil-works/pi-ai/api/google-generative-ai'),
  'anthropic-messages': () => import('@earendil-works/pi-ai/api/anthropic-messages'),
  'openai-codex-responses': () => import('@earendil-works/pi-ai/api/openai-codex-responses'),
  'azure-openai-responses': () => import('@earendil-works/pi-ai/api/azure-openai-responses'),
  'bedrock-converse-stream': () => import('@earendil-works/pi-ai/api/bedrock-converse-stream'),
  'mistral-conversations': () => import('@earendil-works/pi-ai/api/mistral-conversations'),
  'google-vertex': () => import('@earendil-works/pi-ai/api/google-vertex'),
};

const warmedApis = new Set<string>();
const warmingApiPromises = new Map<string, Promise<void>>();

function applyPreferredThinkingSafe(session: any, prefThinking: ThinkingLevel | null): void {
  if (prefThinking && typeof session?.setThinkingLevel === 'function') {
    try {
      session.setThinkingLevel(prefThinking);
    } catch {
      // Ignore model clamping edge errors
    }
  }
}

export interface ModelProviderRegistryOptions {
  sessionMode: SessionMode;
  probeFetch?: ProviderProbeFetch;
  resolveConfigDir?: () => string;
}

export interface WorkspaceModelContext {
  workspace: string;
  isBusy: () => boolean;
  isAnyBusy: () => boolean;
  initSession: () => Promise<void>;
  getCurrentSession: () => any;
  getPreferredModelKey: () => string | null;
  setPreferredModelKey: (key: string | null) => void;
  getPreferredThinkingLevel: () => ThinkingLevel | null;
  setPreferredThinkingLevel: (level: ThinkingLevel | null) => void;
  syncMainCompactionSettings: () => void;
  emitLocal: (type: string, data: any) => void;
  emitGlobal: (type: string, data: any) => void;
  emitTokenUsage: () => void;
  syncOtherRuntimesAfterGlobalAuthChange: (excludeWorkspace: string) => Promise<void>;
}

export interface InitialSessionModelReconcileContext {
  session: any;
  isStale: () => boolean;
  cleanupSession: (target: any) => void;
  getPreferredModelKey: () => string | null;
  setPreferredModelKey: (key: string | null) => void;
  getPreferredThinkingLevel: () => ThinkingLevel | null;
}

export class ModelProviderRegistry {
  readonly sessionMode: SessionMode;
  private readonly probeFetch?: ProviderProbeFetch;
  private readonly resolveConfigDirFn: () => string;

  sharedModelRuntime: any = null;
  sharedModelRuntimePromise: Promise<any> | null = null;
  customProvidersInitialized = false;
  persistedAuth: PersistedApiAuthState;
  defaultPreferredModelKey: string | null;
  defaultPreferredThinkingLevel: ThinkingLevel | null;

  readonly runtimeApiKeys = new Map<string, string>();
  readonly keylessRuntimeProviders = new Set<string>();
  readonly customProviderBaseUrls = new Map<CustomOpenAIProviderId, string>();
  readonly clearedProviders = new Set<string>();
  readonly liveCustomProviderModels = new Map<CustomOpenAIProviderId, any[]>();
  readonly customProviderModels = new Map<CustomOpenAIProviderId, Map<string, any>>();
  readonly liveProviderModelAllowlist = new Map<string, Set<string>>();
  readonly liveDynamicProviderModels = new Map<string, any[]>();

  constructor(options: ModelProviderRegistryOptions) {
    this.sessionMode = options.sessionMode;
    this.probeFetch = options.probeFetch;
    this.resolveConfigDirFn = options.resolveConfigDir ?? resolvePapercupConfigDir;

    this.persistedAuth =
      this.sessionMode === 'persist'
        ? loadPersistedAuthState(this.resolveAuthConfigPath())
        : createEmptyPersistedAuthState();
    this.defaultPreferredModelKey = this.persistedAuth.preferredModel ?? null;
    this.defaultPreferredThinkingLevel = this.persistedAuth.preferredThinkingLevel ?? null;
    this.bootstrapCustomModelsFromPersistedAuth();
  }

  resolveAuthConfigPath(): string {
    return path.join(this.resolveConfigDirFn(), 'auth.json');
  }

  savePersistedAuth(): void {
    if (this.sessionMode !== 'persist') return;
    savePersistedAuthState(this.resolveAuthConfigPath(), this.persistedAuth);
  }

  recordCustomModelInPersistedAuth(providerId: CustomOpenAIProviderId, cleanModelId: string): void {
    if (this.sessionMode !== 'persist' || !cleanModelId) return;
    const rec = this.persistedAuth.providers[providerId];
    if (!rec) return;
    const existing = Array.isArray(rec.customModels) ? [...rec.customModels] : [];
    if (!existing.includes(cleanModelId)) {
      existing.push(cleanModelId);
      rec.customModels = existing;
      rec.updatedAt = new Date().toISOString();
    }
  }

  bootstrapCustomModelsFromPersistedAuth(): void {
    for (const [pid, rec] of Object.entries(this.persistedAuth.providers)) {
      if (!isCustomOpenAIProviderId(pid)) continue;
      const spec = CUSTOM_OPENAI_PROVIDERS[pid];
      if (rec.baseUrl && spec.supportsBaseUrl) {
        try {
          this.customProviderBaseUrls.set(pid, normalizeSpecBaseUrl(spec, rec.baseUrl));
        } catch {
          // Ignore invalid persisted baseUrl
        }
      }
      for (const cm of rec.customModels ?? []) this.registerCustomProviderModel(pid, cm);
    }
  }

  *getKnownSecrets(): Iterable<string> {
    yield* this.runtimeApiKeys.values();
    yield* collectPersistedSecrets(this.persistedAuth);
  }

  toModelOption(model: any): ModelOption {
    return {
      key: `${model.provider}/${model.id}`,
      provider: String(model.provider),
      id: String(model.id),
      name: String(model.name || model.id),
      reasoning: Boolean(model.reasoning),
      supportsImage: modelSupportsImageInput(model),
    };
  }

  isSameModelRef(model: any, modelRef: string): boolean {
    if (!model) return false;
    const lower = modelRef.trim().toLowerCase();
    return `${model.provider}/${model.id}`.toLowerCase() === lower || String(model.id).toLowerCase() === lower;
  }

  isCurrentModel(activeModel: any, modelRef: string): boolean {
    const trimmed = modelRef.trim();
    return Boolean(trimmed && activeModel && this.isSameModelRef(activeModel, trimmed));
  }

  getCustomProviderBaseUrl(providerId: CustomOpenAIProviderId): string {
    const override = this.customProviderBaseUrls.get(providerId);
    if (override) return override;
    const spec = CUSTOM_OPENAI_PROVIDERS[providerId];
    const defaultBaseUrl = spec.resolveDefaultBaseUrl?.() ?? spec.baseUrl;
    const persisted = this.persistedAuth.providers[providerId]?.baseUrl;
    if (persisted && spec.supportsBaseUrl) {
      try {
        return normalizeSpecBaseUrl(spec, persisted, defaultBaseUrl);
      } catch {
        // Fallback to default
      }
    }
    return defaultBaseUrl;
  }

  isProviderKeyless(providerId: CustomOpenAIProviderId, resolvedApiKey?: string): boolean {
    const spec = CUSTOM_OPENAI_PROVIDERS[providerId];
    if (!spec?.apiKeyOptional || this.runtimeApiKeys.has(providerId)) return false;
    if (this.keylessRuntimeProviders.has(providerId)) return true;
    const trimmed = String(resolvedApiKey ?? '').trim();
    if (!trimmed || trimmed === MAGPIE_KEYLESS_RUNTIME_TOKEN) {
      return !(spec.envVar && process.env[spec.envVar]?.trim());
    }
    return false;
  }

  isProviderConfiguredInRuntime(runtime: any, providerId: string): boolean {
    if (this.clearedProviders.has(providerId)) return false;
    return Boolean(
      runtime?.getProviderAuthStatus?.(providerId)?.configured ||
        runtime?.hasConfiguredAuth?.(providerId) ||
        this.runtimeApiKeys.has(providerId) ||
        this.keylessRuntimeProviders.has(providerId)
    );
  }

  isUserCustomModel(providerId: string, modelId: string): boolean {
    return isCustomOpenAIProviderId(providerId) && Boolean(this.customProviderModels.get(providerId)?.has(modelId));
  }

  private providerExistsInRuntime(runtime: any, knownProviders: readonly any[], providerId: string): boolean {
    return Boolean(runtime?.getProvider?.(providerId) || knownProviders.some((p) => p.id === providerId));
  }

  private markOtherProvidersCleared(runtime: any, knownProviders: readonly any[], activeProvider: string): void {
    for (const p of knownProviders) {
      const pid = String(p.id);
      if (pid !== activeProvider && this.isProviderConfiguredInRuntime(runtime, pid)) {
        this.clearedProviders.add(pid);
      }
    }
    for (const m of runtime?.getAvailableSnapshot?.() ?? []) {
      const pid = String(m.provider);
      if (pid !== activeProvider) this.clearedProviders.add(pid);
    }
    this.clearedProviders.delete(activeProvider);
  }

  private async activateRuntimeCredential(runtime: any, providerId: string, apiKey?: string): Promise<void> {
    if (apiKey) {
      await runtime.setRuntimeApiKey(providerId, apiKey);
      this.runtimeApiKeys.set(providerId, apiKey);
      this.keylessRuntimeProviders.delete(providerId);
    } else {
      await runtime.setRuntimeApiKey(providerId, MAGPIE_KEYLESS_RUNTIME_TOKEN);
      this.runtimeApiKeys.delete(providerId);
      this.keylessRuntimeProviders.add(providerId);
    }
  }

  private isModelAllowedForProvider(provider: string, modelId: string): boolean {
    if (this.isUserCustomModel(provider, modelId)) return true;
    if (!isSupportedLiveChatModel(provider, modelId)) return false;
    const allowlist = this.liveProviderModelAllowlist.get(provider);
    return !allowlist || allowlist.has(modelId);
  }

  getAvailableModels(runtime: any): any[] {
    const filtered: any[] = [];
    const seenKeys = new Set<string>();
    const addIfAllowed = (m: any, provider: string) => {
      const id = String(m.id);
      if (!this.isModelAllowedForProvider(provider, id)) return;
      const key = `${provider}/${id}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        filtered.push(m);
      }
    };

    for (const m of runtime?.getAvailableSnapshot?.() ?? []) {
      const provider = String(m.provider);
      if (!this.clearedProviders.has(provider)) addIfAllowed(m, provider);
    }
    for (const [provider, dynamicList] of this.liveDynamicProviderModels) {
      if (this.clearedProviders.has(provider) || !this.isProviderConfiguredInRuntime(runtime, provider)) continue;
      for (const m of dynamicList) addIfAllowed(m, provider);
    }
    return filtered;
  }

  private findAvailableModelMatch(available: readonly any[], trimmed: string, throwOnAmbiguous: boolean): any {
    const lower = trimmed.toLowerCase();
    const exact = available.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower);
    if (exact) return exact;
    const bare = available.filter((m) => String(m.id).toLowerCase() === lower);
    if (bare.length === 1) return bare[0];
    if (bare.length > 1 && throwOnAmbiguous) {
      throw new Error(`Ambiguous model "${trimmed}"; specify provider/id (${bare.map((m) => `${m.provider}/${m.id}`).join(', ')}).`);
    }
    return undefined;
  }

  resolveModelFromRuntime(currentSession: any, modelRef: string): any {
    const trimmed = modelRef.trim();
    if (!trimmed) throw new Error('Model identifier cannot be empty.');
    if (
      currentSession?.model &&
      !this.clearedProviders.has(String(currentSession.model.provider)) &&
      this.isSameModelRef(currentSession.model, trimmed)
    ) {
      return currentSession.model;
    }

    const runtime = currentSession?.modelRuntime;
    const matched = this.findAvailableModelMatch(this.getAvailableModels(runtime), trimmed, true);
    if (matched) return matched;

    const slashIndex = trimmed.indexOf('/');
    if (slashIndex > 0 && slashIndex < trimmed.length - 1 && runtime?.getModel) {
      const provider = trimmed.slice(0, slashIndex);
      if (!this.clearedProviders.has(provider)) {
        const modelId = trimmed.slice(slashIndex + 1);
        const exactRegistered = runtime.getModel(provider, modelId);
        if (exactRegistered && this.isModelAllowedForProvider(provider, modelId)) {
          return exactRegistered;
        }
      }
    }
    throw new Error(`Model not found or unavailable: ${trimmed}`);
  }

  resolveSmokeVisionFallbackModel(currentSession: any, visionModelSpec: string): any {
    if (!currentSession?.modelRuntime) return undefined;
    return this.resolveConfiguredModelById(currentSession, visionModelSpec);
  }

  resolveConfiguredModelById(currentSession: any, spec: string): any {
    const runtime = currentSession?.modelRuntime ?? this.sharedModelRuntime;
    const configured = spec.trim();
    if (!runtime || !configured) return undefined;
    const matched = this.findAvailableModelMatch(this.getAvailableModels(runtime), configured, false);
    if (matched) return matched;

    if (currentSession?.modelRuntime) {
      try {
        const resolved = this.resolveModelFromRuntime(currentSession, configured);
        if (resolved && this.isProviderConfiguredInRuntime(runtime, String(resolved.provider))) return resolved;
      } catch {
        // Ignore missing or unavailable configured model
      }
    } else {
      const slash = configured.indexOf('/');
      if (slash > 0 && slash < configured.length - 1 && typeof runtime.getModel === 'function') {
        const provider = configured.slice(0, slash);
        if (!this.clearedProviders.has(provider) && this.isProviderConfiguredInRuntime(runtime, provider)) {
          try {
            const direct = runtime.getModel(provider, configured.slice(slash + 1));
            if (direct) return direct;
          } catch {
            // Ignore missing or unavailable configured model
          }
        }
      }
    }
    return undefined;
  }

  resolveQaEnhanceModel(currentSession: any, effective: QaEnhanceConfig, requireEnabled = false): any {
    if (!currentSession?.modelRuntime || (requireEnabled && !effective.enabled)) return undefined;
    const configured = effective.model.trim();
    return configured ? this.resolveConfiguredModelById(currentSession, configured) : undefined;
  }

  resolveSubagentExecutionConfig(opts: {
    roleName: string;
    currentSession: any;
    profile?: { model?: string; defaultThinkingLevel?: ThinkingLevel };
    subagentEffective: SubagentModelsConfig;
    qaEnhanceEffective: QaEnhanceConfig;
  }): { model: any; thinkingLevel?: ThinkingLevel } {
    const mainModel = opts.currentSession?.model;
    const roleConfigKey = resolveSubagentRoleConfigKey(opts.roleName);
    const roleCfg = opts.subagentEffective.roles[roleConfigKey];

    const resolveOrWarn = (spec: string | undefined, label: string): any => {
      const trimmed = typeof spec === 'string' ? spec.trim() : '';
      if (!trimmed) return undefined;
      const resolved = this.resolveConfiguredModelById(opts.currentSession, trimmed);
      if (!resolved) {
        console.warn(`[PaperCup] Subagent ${label} model "${trimmed}" could not be resolved in model registry; falling back safely.`);
      }
      return resolved;
    };

    const roleThinking = roleCfg.thinkingLevel !== 'default' ? roleCfg.thinkingLevel : undefined;
    if (roleConfigKey === 'custom') {
      const thinkingLevel = opts.profile?.defaultThinkingLevel ?? roleThinking;
      return {
        model:
          resolveOrWarn(opts.profile?.model, `role '${opts.roleName}' profile`) ??
          resolveOrWarn(roleCfg.model, `role 'custom' config`) ??
          mainModel,
        ...(thinkingLevel ? { thinkingLevel } : {}),
      };
    }

    const configModel = resolveOrWarn(roleCfg.model, `role '${roleConfigKey}' config`);
    const qaFallbackModel =
      roleConfigKey !== 'translator'
        ? this.resolveQaEnhanceModel(opts.currentSession, opts.qaEnhanceEffective, roleConfigKey === 'role-checker')
        : undefined;
    return {
      model: configModel ?? qaFallbackModel ?? mainModel,
      ...(roleThinking ? { thinkingLevel: roleThinking } : {}),
    };
  }

  buildProvidersList(runtime: any, available: readonly any[]): ProviderStatusInfo[] {
    const runtimeProviders: readonly any[] = runtime?.getProviders?.() ?? [];
    const byId = new Map<string, any>(runtimeProviders.map((p) => [String(p.id), p]));
    const featuredIds = new Set(FEATURED_PROVIDERS.map((p) => p.id));

    const toStatus = (id: string, name: string, envVar?: string): ProviderStatusInfo => {
      const isCleared = this.clearedProviders.has(id);
      const authStatus = runtime?.getProviderAuthStatus?.(id);
      const persistedRec = this.sessionMode === 'persist' ? this.persistedAuth.providers[id] : undefined;
      const hasSavedLocalKey = Boolean(persistedRec?.apiKey || persistedRec?.keyless);
      const hasRuntimeAuth = this.runtimeApiKeys.has(id) || this.keylessRuntimeProviders.has(id);
      const configured = !isCleared && Boolean(authStatus?.configured || runtime?.hasConfiguredAuth?.(id) || hasRuntimeAuth);
      const source: ProviderAuthSource = !configured
        ? null
        : hasSavedLocalKey && hasRuntimeAuth
          ? 'stored'
          : authStatus?.source === 'runtime' || hasRuntimeAuth
            ? 'runtime'
            : authStatus?.source === 'stored'
              ? 'stored'
              : 'environment';

      const availableCount = available.filter((m) => m.provider === id).length;
      const supportedCatalogCount =
        runtime?.getModels?.(id)?.filter((m: any) => isSupportedLiveChatModel(id, String(m.id))).length ?? 0;
      const modelCount = this.liveProviderModelAllowlist.has(id)
        ? availableCount
        : Math.max(availableCount, supportedCatalogCount);

      const customSpec = isCustomOpenAIProviderId(id) ? CUSTOM_OPENAI_PROVIDERS[id] : undefined;
      const supportsBaseUrl = Boolean(customSpec?.supportsBaseUrl);
      const apiKeyOptional = Boolean(customSpec?.apiKeyOptional);

      return {
        id,
        name,
        ...(envVar ? { envVar } : {}),
        configured,
        source,
        ...(hasSavedLocalKey ? { savedLocally: true } : {}),
        modelCount,
        ...(supportsBaseUrl && customSpec
          ? {
              supportsBaseUrl: true,
              baseUrl: this.getCustomProviderBaseUrl(customSpec.id),
              defaultBaseUrl: customSpec.resolveDefaultBaseUrl?.() ?? customSpec.baseUrl,
            }
          : {}),
        ...(apiKeyOptional && customSpec
          ? {
              apiKeyOptional: true,
              hasApiKey: Boolean(
                this.runtimeApiKeys.has(id) ||
                  persistedRec?.apiKey ||
                  (customSpec.envVar && process.env[customSpec.envVar]?.trim())
              ),
            }
          : {}),
      };
    };

    const providers = FEATURED_PROVIDERS
      .filter((f) => byId.has(f.id) || runtimeProviders.length === 0)
      .map((f) => toStatus(f.id, f.name, f.envVar));
    const others = runtimeProviders
      .filter((p) => !featuredIds.has(String(p.id)))
      .map((p) => toStatus(String(p.id), String(p.name || p.id)))
      .filter((p) => p.modelCount > 0 || p.configured || p.savedLocally)
      .sort((a, b) => a.name.localeCompare(b.name));
    return [...providers, ...others];
  }

  resolveThinkingState(
    currentSession: any,
    preferredThinkingLevel: ThinkingLevel | null,
    fallbackModel?: any
  ): { thinkingLevel: ThinkingLevel; availableThinkingLevels: ThinkingLevel[] } {
    const activeModel = currentSession?.model ?? fallbackModel;
    const rawAvailable: readonly ThinkingLevel[] =
      typeof currentSession?.getAvailableThinkingLevels === 'function' && currentSession?.model
        ? currentSession.getAvailableThinkingLevels()
        : activeModel && activeModel.reasoning === false
          ? ['off']
          : ['off', 'low', 'medium', 'high'];
    const filtered = rawAvailable.filter((lvl) => VALID_THINKING_LEVELS.includes(lvl));
    const currentLevel: ThinkingLevel =
      (currentSession?.thinkingLevel as ThinkingLevel) || preferredThinkingLevel || 'low';
    const available = filtered.length > 0 ? Array.from(new Set(filtered)) : ['off', 'low', 'medium', 'high'];
    if (!available.includes(currentLevel)) available.push(currentLevel);
    return { thinkingLevel: currentLevel, availableThinkingLevels: available as ThinkingLevel[] };
  }

  async syncRuntimeApiKeysToRuntime(runtime: any): Promise<void> {
    if ((this.runtimeApiKeys.size === 0 && this.keylessRuntimeProviders.size === 0) || !runtime?.setRuntimeApiKey) {
      return;
    }
    const runtimeEntries: Array<[string, string]> = [
      ...Array.from(this.runtimeApiKeys.entries()),
      ...Array.from(this.keylessRuntimeProviders)
        .filter((pid) => !this.runtimeApiKeys.has(pid))
        .map((pid): [string, string] => [pid, MAGPIE_KEYLESS_RUNTIME_TOKEN]),
    ];
    for (const [providerId, key] of runtimeEntries) {
      const authStatus = runtime?.getProviderAuthStatus?.(providerId);
      if (authStatus?.configured && authStatus?.source === 'runtime') continue;
      try {
        await runtime.setRuntimeApiKey(providerId, key);
      } catch (err) {
        console.warn(`Failed to restore runtime API key for ${providerId}:`, err);
      }
    }
  }

  resolveLazyDisplayModel(
    runtime: any,
    preferredModelKey: string | null,
    sessionManager?: { getBranch?: () => readonly any[] } | null
  ): any {
    if (!runtime) return undefined;
    const available = this.getAvailableModels(runtime);
    const findBySpec = (spec: string | null | undefined): any => {
      const clean = String(spec || '').trim();
      if (!clean) return undefined;
      return available.find((m) => this.isSameModelRef(m, clean));
    };
    const fromPreferred = findBySpec(preferredModelKey);
    if (fromPreferred) return fromPreferred;

    if (sessionManager && typeof sessionManager.getBranch === 'function') {
      const branch = sessionManager.getBranch();
      for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (entry?.type === 'model_change' && entry.provider && entry.modelId) {
          const hit = findBySpec(`${entry.provider}/${entry.modelId}`);
          if (hit) return hit;
        }
        if (entry?.type === 'message' && entry.message?.role === 'assistant' && entry.message.model) {
          const provider = entry.message.provider ? `${entry.message.provider}/` : '';
          const hit = findBySpec(`${provider}${entry.message.model}`);
          if (hit) return hit;
        }
      }
    }
    return this.pickDefaultProviderModel(available);
  }

  buildModelsState(
    currentSession: any,
    preferredThinkingLevel: ThinkingLevel | null,
    fallback?: { runtime?: any; activeModel?: any }
  ): ModelsState {
    const runtime = currentSession?.modelRuntime ?? fallback?.runtime;
    const available = this.getAvailableModels(runtime);
    const byKey = new Map<string, ModelOption>();
    for (const model of available) {
      const opt = this.toModelOption(model);
      if (!byKey.has(opt.key)) byKey.set(opt.key, opt);
    }

    const active = currentSession?.model ?? fallback?.activeModel;
    const activeProvider = active ? String(active.provider) : '';
    const activeKey = active ? `${active.provider}/${active.id}` : null;
    const keepActive = Boolean(
      active &&
        activeKey &&
        !this.clearedProviders.has(activeProvider) &&
        (byKey.has(activeKey) || this.isProviderConfiguredInRuntime(runtime, activeProvider))
    );
    if (keepActive && active && activeKey && !byKey.has(activeKey)) {
      byKey.set(activeKey, this.toModelOption(active));
    }
    return {
      current: keepActive ? activeKey : null,
      models: Array.from(byKey.values()),
      providers: this.buildProvidersList(runtime, available),
      ...this.resolveThinkingState(currentSession, preferredThinkingLevel, keepActive ? active : undefined),
    };
  }

  pickDefaultProviderModel(models: readonly any[], preferredCustomModelId?: string): any {
    const isSpecializedPreview = (m: any) =>
      /(?:deep-research|computer-use|robotics)/.test(String(m?.id || '').toLowerCase());
    return (
      (preferredCustomModelId ? models.find((m) => m.id === preferredCustomModelId) : undefined) ??
      models.find((m) => !isSpecializedPreview(m) && String(m.id).toLowerCase().includes('flash')) ??
      models.find((m) => !isSpecializedPreview(m)) ??
      models[0]
    );
  }

  registerCustomProviderModel(providerId: CustomOpenAIProviderId, modelId: string): string {
    const spec = CUSTOM_OPENAI_PROVIDERS[providerId];
    const escapedPrefix = providerId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cleanId = modelId.trim().replace(new RegExp(`^${escapedPrefix}/`, 'i'), '').trim();
    if (!cleanId) return '';

    const effectiveBaseUrl = this.getCustomProviderBaseUrl(providerId);
    const baseModels = this.liveCustomProviderModels.get(providerId) ?? DEFAULT_CUSTOM_PROVIDER_MODELS[providerId];
    let customMap = this.customProviderModels.get(providerId);
    if (!customMap) {
      customMap = new Map<string, any>();
      this.customProviderModels.set(providerId, customMap);
    }
    if (!baseModels.some((m) => m.id === cleanId)) {
      const existing = customMap.get(cleanId);
      if (!existing || existing.baseUrl !== effectiveBaseUrl) {
        customMap.set(cleanId, buildCustomOpenAIModelDefinition(spec, cleanId, undefined, undefined, effectiveBaseUrl));
      }
    }
    return cleanId;
  }

  applyDiscoveredLiveModels(
    runtime: any,
    providerId: string,
    liveModels: readonly DiscoveredLiveModel[] | null,
    rawModelCount: number
  ): void {
    if (!liveModels || (liveModels.length === 0 && rawModelCount === 0)) {
      this.liveProviderModelAllowlist.delete(providerId);
      this.liveDynamicProviderModels.delete(providerId);
      if (liveModels && isCustomOpenAIProviderId(providerId)) this.liveCustomProviderModels.delete(providerId);
      return;
    }

    this.liveProviderModelAllowlist.set(providerId, new Set(liveModels.map((m) => m.id)));

    if (isCustomOpenAIProviderId(providerId)) {
      const spec = CUSTOM_OPENAI_PROVIDERS[providerId];
      const effectiveBaseUrl = this.getCustomProviderBaseUrl(providerId);
      const defaults = DEFAULT_CUSTOM_PROVIDER_MODELS[providerId];
      const defaultById = new Map(defaults.map((m) => [m.id, m]));
      const liveById = new Map(liveModels.map((m) => [m.id, m]));
      const ordered: any[] = [];

      for (const preset of defaults) {
        const liveItem = liveById.get(preset.id);
        if (!liveItem) continue;
        const validCtx = validContextWindow(liveItem.contextWindow);
        const validInput = Array.isArray(liveItem.input) && liveItem.input.length > 0 ? [...liveItem.input] : undefined;
        ordered.push(
          preset.baseUrl === effectiveBaseUrl && validCtx === undefined && validInput === undefined
            ? preset
            : {
                ...preset,
                baseUrl: effectiveBaseUrl,
                ...(validCtx !== undefined ? { contextWindow: validCtx } : {}),
                ...(validInput !== undefined ? { input: validInput } : {}),
              }
        );
      }
      for (const item of liveModels) {
        if (!defaultById.has(item.id)) {
          ordered.push(
            buildCustomOpenAIModelDefinition(spec, item.id, item.name, item.reasoning, effectiveBaseUrl, item.contextWindow, item.input)
          );
        }
      }
      if (ordered.length > 0) this.liveCustomProviderModels.set(providerId, ordered);
      else this.liveCustomProviderModels.delete(providerId);
      this.liveDynamicProviderModels.delete(providerId);
      return;
    }

    const runtimeCatalog: readonly any[] = runtime?.getModels?.(providerId) ?? [];
    if (runtimeCatalog.length === 0) {
      this.liveDynamicProviderModels.delete(providerId);
      return;
    }
    const catalogById = new Map(runtimeCatalog.map((m) => [String(m.id), m]));
    const supportedCatalog = runtimeCatalog.filter((m) => isSupportedLiveChatModel(providerId, String(m.id)));
    const synthesized: any[] = [];

    for (const item of liveModels) {
      if (catalogById.has(item.id)) continue;
      const template =
        supportedCatalog.find((m) => Boolean(m.reasoning) === item.reasoning) ?? supportedCatalog[0] ?? runtimeCatalog[0];
      if (!template) continue;
      const clonedCompat =
        template.compat && typeof template.compat === 'object'
          ? { ...template.compat, ...(!item.reasoning ? { requiresReasoningContentOnAssistantMessages: false } : {}) }
          : template.compat;
      const validCtx = validContextWindow(item.contextWindow) ?? inferContextWindowFromModelId(item.id);
      const validInput = Array.isArray(item.input) && item.input.length > 0 ? [...item.input] : undefined;
      synthesized.push({
        ...template,
        id: item.id,
        name: item.name || item.id,
        reasoning: item.reasoning,
        ...(validCtx !== undefined ? { contextWindow: validCtx } : {}),
        ...(validInput !== undefined ? { input: validInput } : {}),
        ...(clonedCompat ? { compat: clonedCompat } : {}),
      });
    }

    if (synthesized.length > 0) this.liveDynamicProviderModels.set(providerId, synthesized);
    else this.liveDynamicProviderModels.delete(providerId);
  }

  async detectApiKeyProvider(apiKey: string): Promise<ApiKeyDetectPreview> {
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) throw new Error('API Key cannot be empty.');
    const discovery = await discoverProviderAndModels({
      requestedProvider: 'auto',
      apiKey: trimmedKey,
      fetchImpl: this.probeFetch,
    });
    return {
      provider: discovery.provider,
      providerName: discovery.providerName,
      detectionMethod: discovery.detectionMethod,
      liveModelCount: discovery.liveModels?.length ?? 0,
      filteredOutCount: discovery.filteredOutCount,
      sampleModels: discovery.liveModels ? discovery.liveModels.slice(0, 6).map((m) => m.id) : [],
    };
  }

  async ensureCustomProvidersRegistered(runtime: any, targetIds?: readonly CustomOpenAIProviderId[]): Promise<void> {
    if (!runtime?.registerProvider) return;
    const specs = targetIds ? targetIds.map((id) => CUSTOM_OPENAI_PROVIDERS[id]) : CUSTOM_OPENAI_PROVIDER_LIST;
    for (const spec of specs) {
      const effectiveBaseUrl = this.getCustomProviderBaseUrl(spec.id);
      const mergedById = new Map<string, any>();
      const addModel = (model: any) => {
        if (!mergedById.has(model.id)) {
          mergedById.set(model.id, model.baseUrl === effectiveBaseUrl ? model : { ...model, baseUrl: effectiveBaseUrl });
        }
      };
      for (const model of this.liveCustomProviderModels.get(spec.id) ?? DEFAULT_CUSTOM_PROVIDER_MODELS[spec.id]) {
        addModel(model);
      }
      for (const model of this.customProviderModels.get(spec.id)?.values() ?? []) addModel(model);

      runtime.registerProvider(spec.id, {
        name: spec.name,
        baseUrl: effectiveBaseUrl,
        api: 'openai-completions',
        apiKey: spec.resolveApiKeyRef(),
        models: Array.from(mergedById.values()),
        ...(spec.apiKeyOptional
          ? {
              streamSimple: (model: any, context: any, streamOptions?: any) => {
                if (!this.isProviderKeyless(spec.id, streamOptions?.apiKey)) {
                  return openAiCompletionsStreamSimple(model, context, streamOptions);
                }
                const nextHeaders = streamOptions?.headers
                  ? Object.fromEntries(
                      Object.entries(streamOptions.headers).filter(([k]) => k.toLowerCase() !== 'authorization')
                    )
                  : undefined;
                return openAiCompletionsStreamSimple(model, context, {
                  ...streamOptions,
                  apiKey: streamOptions?.apiKey || MAGPIE_KEYLESS_RUNTIME_TOKEN,
                  ...(nextHeaders ? { headers: nextHeaders } : {}),
                  fetch: createKeylessFetchWrapper(streamOptions?.fetch),
                });
              },
            }
          : {}),
      });
    }
    await runtime.refresh?.({ allowNetwork: false, providers: specs.map((s) => s.id) });
  }

  private async clearRuntimeKey(runtime: any, providerId: string): Promise<void> {
    await runtime.removeRuntimeApiKey(providerId);
    this.runtimeApiKeys.delete(providerId);
    this.keylessRuntimeProviders.delete(providerId);
  }

  private async refreshProviderCatalogBestEffort(
    runtime: any,
    providerId: string,
    apiKey: string,
    baseUrl: string | undefined,
    timeoutMs: number,
    onDiscovered?: (liveModels: DiscoveredLiveModel[]) => void
  ): Promise<void> {
    try {
      const discovery = await discoverProviderAndModels({
        requestedProvider: providerId,
        apiKey,
        ...(baseUrl ? { baseUrl } : {}),
        fetchImpl: this.probeFetch,
        timeoutMs,
      });
      if (!discovery.liveModels?.length) return;
      onDiscovered?.(discovery.liveModels);
      this.applyDiscoveredLiveModels(runtime, providerId, discovery.liveModels, discovery.rawModelCount);
      if (isCustomOpenAIProviderId(providerId)) await this.ensureCustomProvidersRegistered(runtime, [providerId]);
    } catch {
      // Non-fatal: fall back to persisted/preset catalog when offline or unreachable
    }
  }

  async hydratePersistedAuthIntoRuntime(runtime: any): Promise<void> {
    if (this.sessionMode === 'persist') {
      const activeProvider = this.persistedAuth.activeProvider;
      const activeRec = activeProvider ? this.persistedAuth.providers[activeProvider] : undefined;
      if (activeProvider && activeRec && (activeRec.apiKey || activeRec.keyless)) {
        const knownProviders: readonly any[] = runtime?.getProviders?.() ?? [];
        if (!this.providerExistsInRuntime(runtime, knownProviders, activeProvider)) return;

        if (activeRec.baseUrl && isCustomOpenAIProviderId(activeProvider) && CUSTOM_OPENAI_PROVIDERS[activeProvider].supportsBaseUrl) {
          try {
            this.customProviderBaseUrls.set(
              activeProvider,
              normalizeSpecBaseUrl(CUSTOM_OPENAI_PROVIDERS[activeProvider], activeRec.baseUrl)
            );
          } catch {
            // Ignore malformed persisted baseUrl
          }
        }

        let hydratedLiveModels = activeRec.liveModels;
        const needsRefresh =
          !hydratedLiveModels?.length ||
          hydratedLiveModels.some((m) => m.input === undefined || m.contextWindow === undefined);
        if (needsRefresh && (process.env.PI_OFFLINE === undefined || Boolean(this.probeFetch))) {
          const refreshBaseUrl =
            isCustomOpenAIProviderId(activeProvider) && CUSTOM_OPENAI_PROVIDERS[activeProvider].supportsBaseUrl
              ? this.getCustomProviderBaseUrl(activeProvider)
              : activeRec.baseUrl;
          const refreshPromise = this.refreshProviderCatalogBestEffort(
            runtime,
            activeProvider,
            activeRec.apiKey || '',
            refreshBaseUrl,
            2000,
            (liveModels) => {
              hydratedLiveModels = liveModels;
              activeRec.liveModels = [...liveModels];
              try {
                this.savePersistedAuth();
              } catch {
                // Non-fatal: runtime still receives refreshed live metadata
              }
            }
          );

          const hasLocalCatalog =
            Boolean(hydratedLiveModels?.length) ||
            (isCustomOpenAIProviderId(activeProvider)
              ? CUSTOM_OPENAI_PROVIDERS[activeProvider].presets.length > 0 || Boolean(activeRec.customModels?.length)
              : true);
          if (Boolean(this.probeFetch) || !hasLocalCatalog) await refreshPromise;
          else void refreshPromise;
        }

        if (hydratedLiveModels?.length) {
          this.applyDiscoveredLiveModels(runtime, activeProvider, hydratedLiveModels, hydratedLiveModels.length);
        }
        if (isCustomOpenAIProviderId(activeProvider)) {
          for (const cm of activeRec.customModels ?? []) this.registerCustomProviderModel(activeProvider, cm);
          await this.ensureCustomProvidersRegistered(runtime, [activeProvider]);
        }

        this.markOtherProvidersCleared(runtime, knownProviders, activeProvider);
        await this.activateRuntimeCredential(runtime, activeProvider, activeRec.apiKey);
        return;
      }
    }

    // Best-effort env-var hydration for baseUrl-configurable custom providers (e.g. Magpie)
    for (const spec of CUSTOM_OPENAI_PROVIDER_LIST) {
      if (!spec.supportsBaseUrl || this.clearedProviders.has(spec.id)) continue;
      const envKey = spec.envVar ? process.env[spec.envVar]?.trim() || '' : '';
      const envBase = spec.baseUrlEnvVar ? process.env[spec.baseUrlEnvVar]?.trim() || '' : '';
      const envModel = spec.modelEnvVar ? process.env[spec.modelEnvVar]?.trim() || '' : '';
      if (!envKey && !envBase) continue;

      const effectiveBase = spec.resolveDefaultBaseUrl?.() ?? spec.baseUrl;
      this.customProviderBaseUrls.set(spec.id, effectiveBase);
      if (!envKey && spec.apiKeyOptional) this.keylessRuntimeProviders.add(spec.id);

      if (process.env.PI_OFFLINE === undefined || Boolean(this.probeFetch)) {
        const discoveryPromise = this.refreshProviderCatalogBestEffort(runtime, spec.id, envKey, effectiveBase, 2500);
        if (Boolean(this.probeFetch) || !(spec.presets.length > 0 || Boolean(envModel))) await discoveryPromise;
        else void discoveryPromise;
      }
      if (envModel) {
        this.registerCustomProviderModel(spec.id, envModel);
        await this.ensureCustomProvidersRegistered(runtime, [spec.id]);
      }
    }
  }

  async getOrCreateModelRuntime(): Promise<any> {
    if (this.sharedModelRuntime) return this.sharedModelRuntime;
    if (this.sharedModelRuntimePromise) return this.sharedModelRuntimePromise;
    const pending = (async () => {
      const runtime = wrapModelRuntimeWithReasoningOffFallback(await ModelRuntime.create());
      if (!this.customProvidersInitialized) {
        await this.ensureCustomProvidersRegistered(runtime);
        this.customProvidersInitialized = true;
      }
      await this.hydratePersistedAuthIntoRuntime(runtime);
      this.sharedModelRuntime = runtime;
      return runtime;
    })().finally(() => {
      if (this.sharedModelRuntimePromise === pending) this.sharedModelRuntimePromise = null;
    });
    this.sharedModelRuntimePromise = pending;
    return pending;
  }

  async warmProviderApi(apiName?: string): Promise<void> {
    const targetApi = (apiName || 'openai-completions').trim();
    const loader = PROVIDER_API_PRELOADERS[targetApi];
    if (!loader || warmedApis.has(targetApi)) return;
    const existing = warmingApiPromises.get(targetApi);
    if (existing) return existing;
    const pending = loader()
      .then(() => {
        warmedApis.add(targetApi);
      })
      .catch(() => {
        // Non-fatal prewarm failure falls back to lazy load during request
      })
      .finally(() => {
        if (warmingApiPromises.get(targetApi) === pending) warmingApiPromises.delete(targetApi);
      });
    warmingApiPromises.set(targetApi, pending);
    return pending;
  }

  clearActiveSessionModel(
    currentSession: any,
    setPreferredModelKey: (key: string | null) => void,
    emitLocal: (type: string, data: any) => void,
    shouldEmit: boolean
  ): void {
    if (currentSession?.agent?.state) currentSession.agent.state.model = undefined;
    setPreferredModelKey(null);
    if (shouldEmit) emitLocal('model_changed', { model: null });
  }

  private async switchSessionModel(
    ctx: WorkspaceModelContext,
    session: any,
    target: any,
    options: { applyThinking?: boolean; setPreferredKey?: boolean; emitTokenUsage?: boolean } = {}
  ): Promise<string> {
    await session.setModel(target);
    ctx.syncMainCompactionSettings();
    if (options.applyThinking !== false) {
      applyPreferredThinkingSafe(session, ctx.getPreferredThinkingLevel());
    }
    const nextKey = `${target.provider}/${target.id}`;
    if (options.setPreferredKey) ctx.setPreferredModelKey(nextKey);
    ctx.emitLocal('model_changed', {
      model: nextKey,
      provider: target.provider,
      id: target.id,
      name: target.name || target.id,
    });
    if (options.emitTokenUsage) ctx.emitTokenUsage();
    return nextKey;
  }

  async setThinkingLevel(ctx: WorkspaceModelContext, level: string): Promise<ModelsState> {
    if (ctx.isBusy()) throw new AppError('Cannot change thinking level while a turn is in progress.', 409);
    const normalized = level.trim().toLowerCase() as ThinkingLevel;
    if (!VALID_THINKING_LEVELS.includes(normalized)) throw new Error(`Invalid thinking level: ${level}`);
    await ctx.initSession();
    const session = ctx.getCurrentSession();
    if (typeof session?.setThinkingLevel === 'function') session.setThinkingLevel(normalized);
    const resolved = (session?.thinkingLevel as ThinkingLevel) || normalized;
    ctx.setPreferredThinkingLevel(resolved);
    this.defaultPreferredThinkingLevel = resolved;
    if (this.sessionMode === 'persist') {
      this.persistedAuth.preferredThinkingLevel = resolved;
      this.savePersistedAuth();
    }
    const nextState = this.buildModelsState(session, ctx.getPreferredThinkingLevel());
    ctx.emitLocal('thinking_changed', { thinkingLevel: nextState.thinkingLevel });
    ctx.emitLocal('models_updated', nextState);
    return nextState;
  }

  async selectModelInternal(ctx: WorkspaceModelContext, modelRef: string): Promise<ModelsState> {
    await ctx.initSession();
    const session = ctx.getCurrentSession();
    const trimmedRef = modelRef.trim();
    const slashIdx = trimmedRef.indexOf('/');
    if (slashIdx > 0) {
      const refProvider = trimmedRef.slice(0, slashIdx);
      const runtime = session?.modelRuntime;
      if (isCustomOpenAIProviderId(refProvider) && !this.clearedProviders.has(refProvider) && this.isProviderConfiguredInRuntime(runtime, refProvider)) {
        const customId = trimmedRef.slice(slashIdx + 1).trim();
        if (customId && !runtime?.getModel?.(refProvider, customId)) {
          this.registerCustomProviderModel(refProvider, customId);
          await this.ensureCustomProvidersRegistered(runtime, [refProvider]);
        }
      }
    }
    const target = this.resolveModelFromRuntime(session, modelRef);
    const targetKey = `${target.provider}/${target.id}`;
    const current = session?.model;
    if (!current || `${current.provider}/${current.id}` !== targetKey) {
      await this.switchSessionModel(ctx, session, target, { applyThinking: true, emitTokenUsage: true });
    }
    void this.warmProviderApi(target?.api);
    ctx.setPreferredModelKey(targetKey);
    this.defaultPreferredModelKey = targetKey;
    if (this.sessionMode === 'persist') {
      this.persistedAuth.preferredModel = targetKey;
      if (isCustomOpenAIProviderId(target.provider) && this.isUserCustomModel(target.provider, target.id)) {
        this.recordCustomModelInPersistedAuth(target.provider, target.id);
      }
      this.savePersistedAuth();
    }
    return this.buildModelsState(session, ctx.getPreferredThinkingLevel());
  }

  private persistProviderAuthAfterUpdate(
    ctx: WorkspaceModelContext,
    session: any,
    params: {
      isClear: boolean;
      providerId: string;
      effectiveKey: string;
      effectiveBaseUrl?: string;
      preferredCustomModelId: string;
      discoveredLiveModels: readonly DiscoveredLiveModel[] | null;
    }
  ): void {
    if (this.sessionMode !== 'persist') return;
    if (params.isClear) {
      delete this.persistedAuth.providers[params.providerId];
      if (this.persistedAuth.activeProvider === params.providerId) this.persistedAuth.activeProvider = null;
      if (this.persistedAuth.preferredModel?.startsWith(`${params.providerId}/`)) this.persistedAuth.preferredModel = null;
      this.savePersistedAuth();
      return;
    }

    const prevRec = this.persistedAuth.providers[params.providerId];
    const seenCustom = new Set<string>();
    const mergedCustom: string[] = [];
    const pushCustom = (id: string) => {
      const clean = id.trim();
      if (clean && !seenCustom.has(clean)) {
        seenCustom.add(clean);
        mergedCustom.push(clean);
      }
    };
    for (const cm of prevRec?.customModels ?? []) pushCustom(cm);
    if (isCustomOpenAIProviderId(params.providerId)) {
      for (const cm of this.customProviderModels.get(params.providerId)?.keys() ?? []) pushCustom(cm);
    }
    if (params.preferredCustomModelId) pushCustom(params.preferredCustomModelId);

    const nextLiveModels = params.discoveredLiveModels?.length
      ? [...params.discoveredLiveModels]
      : params.discoveredLiveModels === null
        ? prevRec?.liveModels
        : undefined;

    this.persistedAuth.providers[params.providerId] = {
      ...(params.effectiveKey ? { apiKey: params.effectiveKey } : { keyless: true }),
      ...(params.effectiveBaseUrl ? { baseUrl: params.effectiveBaseUrl } : {}),
      ...(mergedCustom.length > 0 ? { customModels: mergedCustom } : {}),
      ...(nextLiveModels?.length ? { liveModels: nextLiveModels } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.persistedAuth.activeProvider = params.providerId;
    const activeSessionModel = session?.model ? `${session.model.provider}/${session.model.id}` : null;
    if (!ctx.getPreferredModelKey() && activeSessionModel) ctx.setPreferredModelKey(activeSessionModel);
    this.persistedAuth.preferredModel = ctx.getPreferredModelKey() ?? activeSessionModel;
    this.persistedAuth.preferredThinkingLevel = ctx.getPreferredThinkingLevel();
    this.savePersistedAuth();
  }

  async setProviderApiKey(
    ctx: WorkspaceModelContext,
    providerId: string,
    apiKey: string,
    customModelId?: string,
    options?: { useStored?: boolean; baseUrl?: string; clear?: boolean }
  ): Promise<ApiKeyUpdateResult> {
    if (ctx.isAnyBusy()) throw new AppError('Cannot update API key while a turn is in progress.', 409);
    const requestedClear = options?.clear === true;
    const useStored = options?.useStored === true;
    const trimmedKey = apiKey.trim();
    const rawProvider = providerId.trim();
    const isAuto = !rawProvider || rawProvider.toLowerCase() === 'auto';
    if (!rawProvider && !trimmedKey) throw new Error('Provider identifier cannot be empty.');
    if (requestedClear && isAuto) throw new Error('请先选择具体的提供商以清除配置。');
    if (useStored && isAuto) throw new Error('请先选择具体的提供商以启用已保存的本地凭据。');

    await ctx.initSession();
    const session = ctx.getCurrentSession();
    const runtime = session?.modelRuntime;
    const knownProviders: readonly any[] = runtime?.getProviders?.() ?? [];

    let savedRecord = !isAuto && this.sessionMode === 'persist' ? this.persistedAuth.providers[rawProvider] : undefined;
    const isOptionalKeyProvider =
      !isAuto && isCustomOpenAIProviderId(rawProvider) && Boolean(CUSTOM_OPENAI_PROVIDERS[rawProvider].apiKeyOptional);
    const isClear = requestedClear || (!isOptionalKeyProvider && !trimmedKey && !useStored);

    let effectiveKey = trimmedKey;
    if (!isClear && useStored && !effectiveKey) {
      if (savedRecord?.apiKey) effectiveKey = savedRecord.apiKey;
      else if (isOptionalKeyProvider && savedRecord?.keyless) effectiveKey = '';
      else if (!isOptionalKeyProvider) throw new Error('该提供商尚未保存本地凭据，请先输入 API Key。');
    }

    let effectiveBaseUrl: string | undefined;
    if (!isClear && !isAuto && isCustomOpenAIProviderId(rawProvider) && CUSTOM_OPENAI_PROVIDERS[rawProvider].supportsBaseUrl) {
      const spec = CUSTOM_OPENAI_PROVIDERS[rawProvider];
      effectiveBaseUrl = normalizeSpecBaseUrl(
        spec,
        options?.baseUrl?.trim() || savedRecord?.baseUrl || this.getCustomProviderBaseUrl(rawProvider)
      );
    }

    let trimmedProvider = rawProvider;
    let detectionMeta: Omit<ApiKeyUpdateResult, keyof ModelsState> = {};
    let discoveredLiveModels: readonly DiscoveredLiveModel[] | null = null;

    if (!isClear) {
      if (!isAuto && !this.providerExistsInRuntime(runtime, knownProviders, trimmedProvider)) {
        throw new Error(`Unknown provider: ${trimmedProvider}`);
      }
      const discovery = await discoverProviderAndModels({
        requestedProvider: isAuto ? 'auto' : trimmedProvider,
        apiKey: effectiveKey,
        ...(effectiveBaseUrl ? { baseUrl: effectiveBaseUrl } : {}),
        fetchImpl: this.probeFetch,
      });
      trimmedProvider = discovery.provider;
      savedRecord = this.sessionMode === 'persist' ? this.persistedAuth.providers[trimmedProvider] : undefined;
      if (!this.providerExistsInRuntime(runtime, knownProviders, trimmedProvider)) {
        throw new Error(`Unknown provider: ${trimmedProvider}`);
      }

      discoveredLiveModels = discovery.liveModels;
      const fallbackCached = discovery.liveModels === null && useStored && savedRecord?.liveModels?.length ? savedRecord.liveModels : null;
      const effectiveLiveModels = discovery.liveModels ?? fallbackCached;
      const effectiveRawCount = discovery.liveModels ? discovery.rawModelCount : (fallbackCached?.length ?? 0);

      if (
        isCustomOpenAIProviderId(trimmedProvider) &&
        CUSTOM_OPENAI_PROVIDERS[trimmedProvider].presets.length === 0 &&
        discovery.liveModels !== null &&
        discovery.liveModels.length === 0 &&
        !customModelId?.trim() &&
        !savedRecord?.customModels?.length
      ) {
        const spec = CUSTOM_OPENAI_PROVIDERS[trimmedProvider];
        throw new Error(
          `已连接 ${spec.name} (${effectiveBaseUrl ?? this.getCustomProviderBaseUrl(trimmedProvider)})，但 /models 未返回可用的对话模型；请先在网关中配置上游渠道，或在下方填写自定义模型 ID。`
        );
      }

      if (effectiveBaseUrl && isCustomOpenAIProviderId(trimmedProvider)) {
        this.customProviderBaseUrls.set(trimmedProvider, effectiveBaseUrl);
        clearReasoningOffFallbackCache(trimmedProvider);
      }
      this.applyDiscoveredLiveModels(runtime, trimmedProvider, effectiveLiveModels, effectiveRawCount);
      detectionMeta = {
        detectedProvider: trimmedProvider,
        detectedProviderName: discovery.providerName,
        detectionMethod: discovery.detectionMethod,
        ...(discovery.liveModels
          ? { liveModelCount: discovery.liveModels.length, filteredOutCount: discovery.filteredOutCount }
          : {}),
      };
    } else {
      if (!this.providerExistsInRuntime(runtime, knownProviders, trimmedProvider)) {
        throw new Error(`Unknown provider: ${trimmedProvider}`);
      }
      this.liveProviderModelAllowlist.delete(trimmedProvider);
      this.liveDynamicProviderModels.delete(trimmedProvider);
      if (isCustomOpenAIProviderId(trimmedProvider)) {
        this.customProviderModels.delete(trimmedProvider);
        this.liveCustomProviderModels.delete(trimmedProvider);
        this.customProviderBaseUrls.delete(trimmedProvider);
        clearReasoningOffFallbackCache(trimmedProvider);
      }
    }

    let preferredCustomModelId = '';
    if (isCustomOpenAIProviderId(trimmedProvider)) {
      if (!isClear) {
        for (const cm of savedRecord?.customModels ?? []) this.registerCustomProviderModel(trimmedProvider, cm);
        if (customModelId?.trim()) preferredCustomModelId = this.registerCustomProviderModel(trimmedProvider, customModelId);
      }
      await this.ensureCustomProvidersRegistered(runtime, [trimmedProvider]);
    }

    if (!isClear) {
      for (const prev of new Set([...this.runtimeApiKeys.keys(), ...this.keylessRuntimeProviders])) {
        if (prev !== trimmedProvider) await this.clearRuntimeKey(runtime, prev);
      }
      this.markOtherProvidersCleared(runtime, knownProviders, trimmedProvider);
      await this.activateRuntimeCredential(runtime, trimmedProvider, effectiveKey || undefined);
    } else {
      await this.clearRuntimeKey(runtime, trimmedProvider);
      this.clearedProviders.add(trimmedProvider);
    }

    const available = this.getAvailableModels(runtime);
    const current = session?.model;
    const currentKey = current ? `${current.provider}/${current.id}` : null;
    const isCurrentAvailable = Boolean(currentKey && available.some((m) => `${m.provider}/${m.id}` === currentKey));
    const currentBaseUrlChanged = Boolean(
      effectiveBaseUrl && current && current.provider === trimmedProvider && current.baseUrl !== effectiveBaseUrl
    );

    if (!isClear) {
      if (
        !current ||
        !isCurrentAvailable ||
        current.provider !== trimmedProvider ||
        Boolean(preferredCustomModelId && current.id !== preferredCustomModelId) ||
        currentBaseUrlChanged
      ) {
        const providerModels = available.filter((m) => m.provider === trimmedProvider);
        const keepSameId = currentBaseUrlChanged && !preferredCustomModelId && current?.id ? String(current.id) : undefined;
        const nextModel = this.pickDefaultProviderModel(providerModels, preferredCustomModelId || keepSameId);
        if (nextModel) {
          await this.switchSessionModel(ctx, session, nextModel, { applyThinking: true, setPreferredKey: true });
        } else if (current && !isCurrentAvailable) {
          this.clearActiveSessionModel(session, ctx.setPreferredModelKey, ctx.emitLocal, true);
        }
      }
    } else if (current && !isCurrentAvailable) {
      const fallbackModel = available[0];
      if (fallbackModel) {
        await this.switchSessionModel(ctx, session, fallbackModel, { applyThinking: false, setPreferredKey: true });
      } else {
        this.clearActiveSessionModel(session, ctx.setPreferredModelKey, ctx.emitLocal, true);
      }
    }

    this.persistProviderAuthAfterUpdate(ctx, session, {
      isClear,
      providerId: trimmedProvider,
      effectiveKey,
      effectiveBaseUrl,
      preferredCustomModelId,
      discoveredLiveModels,
    });

    const nextState = this.buildModelsState(session, ctx.getPreferredThinkingLevel());
    this.defaultPreferredModelKey = ctx.getPreferredModelKey() ?? nextState.current ?? null;
    await ctx.syncOtherRuntimesAfterGlobalAuthChange(ctx.workspace);
    void this.warmProviderApi(session?.model?.api);
    ctx.emitLocal('models_updated', nextState);
    ctx.emitGlobal('global_models_updated', { sourceWorkspace: ctx.workspace });
    return { ...nextState, ...detectionMeta };
  }

  async syncSessionAfterGlobalAuthChange(ctx: WorkspaceModelContext): Promise<void> {
    const session = ctx.getCurrentSession();
    if (!session || ctx.isBusy()) return;
    const available = this.getAvailableModels(session.modelRuntime);
    const current = session.model;
    const currentKey = current ? `${current.provider}/${current.id}` : null;
    if (
      current &&
      currentKey &&
      !this.clearedProviders.has(String(current.provider)) &&
      available.some((m) => `${m.provider}/${m.id}` === currentKey)
    ) {
      return;
    }
    const fallback =
      (this.defaultPreferredModelKey
        ? available.find((m) => `${m.provider}/${m.id}` === this.defaultPreferredModelKey)
        : undefined) ??
      this.pickDefaultProviderModel(available) ??
      available[0];
    if (fallback) {
      try {
        await this.switchSessionModel(ctx, session, fallback, { applyThinking: true, setPreferredKey: true });
      } catch {
        // Ignore non-fatal sync error on idle background workspace
      }
    } else if (current) {
      this.clearActiveSessionModel(session, ctx.setPreferredModelKey, ctx.emitLocal, true);
    }
  }

  async reconcileInitialSessionModels(ctx: InitialSessionModelReconcileContext): Promise<boolean> {
    const { session, isStale, cleanupSession } = ctx;
    const prefThinking = ctx.getPreferredThinkingLevel();

    const trySelect = async (
      model: any,
      warnMsg: string,
      onSelected?: () => void
    ): Promise<boolean> => {
      try {
        await session.setModel(model);
        onSelected?.();
        applyPreferredThinkingSafe(session, prefThinking);
      } catch (err) {
        console.warn(warnMsg, err);
      }
      if (isStale()) {
        cleanupSession(session);
        return false;
      }
      return true;
    };

    if ((this.runtimeApiKeys.size > 0 || this.keylessRuntimeProviders.size > 0) && session.modelRuntime?.setRuntimeApiKey) {
      const runtimeEntries: Array<[string, string]> = [
        ...Array.from(this.runtimeApiKeys.entries()),
        ...Array.from(this.keylessRuntimeProviders)
          .filter((pid) => !this.runtimeApiKeys.has(pid))
          .map((pid): [string, string] => [pid, MAGPIE_KEYLESS_RUNTIME_TOKEN]),
      ];
      for (const [providerId, key] of runtimeEntries) {
        const authStatus = session.modelRuntime?.getProviderAuthStatus?.(providerId);
        if (authStatus?.configured && authStatus?.source === 'runtime') continue;
        try {
          await session.modelRuntime.setRuntimeApiKey(providerId, key);
        } catch (err) {
          console.warn(`Failed to restore runtime API key for ${providerId}:`, err);
        }
        if (isStale()) {
          cleanupSession(session);
          return false;
        }
      }
      if (!session.model && !ctx.getPreferredModelKey()) {
        const firstAvailable = this.pickDefaultProviderModel(this.getAvailableModels(session.modelRuntime));
        if (firstAvailable && !(await trySelect(firstAvailable, 'Failed to select restored runtime model:'))) return false;
      }
    }

    const prefKey = ctx.getPreferredModelKey();
    if (prefKey && !this.isSameModelRef(session.model, prefKey)) {
      try {
        await session.setModel(this.resolveModelFromRuntime(session, prefKey));
        applyPreferredThinkingSafe(session, prefThinking);
      } catch (err) {
        console.warn(`Failed to restore preferred model ${prefKey}:`, err);
        ctx.setPreferredModelKey(null);
      }
      if (isStale()) {
        cleanupSession(session);
        return false;
      }
    }

    if (
      !session.model &&
      !ctx.getPreferredModelKey() &&
      (this.runtimeApiKeys.size > 0 ||
        this.keylessRuntimeProviders.size > 0 ||
        CUSTOM_OPENAI_PROVIDER_LIST.some((spec) => this.isProviderConfiguredInRuntime(session.modelRuntime, spec.id)))
    ) {
      const firstAvailable = this.pickDefaultProviderModel(this.getAvailableModels(session.modelRuntime));
      if (firstAvailable && !(await trySelect(firstAvailable, 'Failed to select custom provider model:'))) return false;
    }

    const sessionAvailable = this.getAvailableModels(session.modelRuntime);
    if (session.model) {
      const sessionProvider = String(session.model.provider);
      const sessionModelId = String(session.model.id);
      const sessionModelKey = `${sessionProvider}/${sessionModelId}`;
      const isModelInAvailable = sessionAvailable.some((m) => `${m.provider}/${m.id}` === sessionModelKey);
      const isModelSupported = this.isModelAllowedForProvider(sessionProvider, sessionModelId);
      if (
        this.clearedProviders.has(sessionProvider) ||
        !isModelSupported ||
        (!isModelInAvailable && !this.isProviderConfiguredInRuntime(session.modelRuntime, sessionProvider))
      ) {
        const fallback = this.pickDefaultProviderModel(sessionAvailable) ?? sessionAvailable[0];
        if (fallback) {
          if (
            !(await trySelect(fallback, 'Failed to switch away from cleared provider model:', () => {
              ctx.setPreferredModelKey(`${fallback.provider}/${fallback.id}`);
            }))
          ) {
            return false;
          }
        } else {
          this.clearActiveSessionModel(session, ctx.setPreferredModelKey, () => {}, false);
        }
      }
    }

    return true;
  }
}

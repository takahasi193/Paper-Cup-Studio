/**
 * API Key 自动识别与各厂商可用对话模型探测引擎（纯 Node 内置 fetch，零外部依赖）。
 * - 依据密钥格式进行前缀快速识别与并发 /models 探活；
 * - 剔除各厂商已下线、过时或非对话模态模型，仅保留当前受支持且可对话模型；
 * - 全程严禁在返回值、日志或错误信息中回显原始 API Key。
 */

export const DEFAULT_MAGPIE_BASE_URL = 'http://127.0.0.1:3425/v1';
export const MAGPIE_KEYLESS_RUNTIME_TOKEN = 'magpie';

export function normalizeMagpieBaseUrl(
  raw?: string | null,
  fallback = DEFAULT_MAGPIE_BASE_URL
): string {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Magpie 网关地址格式无效：${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Magpie 网关地址仅支持 http:// 或 https:// 协议：${trimmed}`);
  }
  const cleanPathname = parsed.pathname.replace(/\/+$/, '');
  return cleanPathname ? `${parsed.origin}${cleanPathname}${parsed.search}` : `${parsed.origin}/v1`;
}

export function resolveDefaultMagpieBaseUrl(): string {
  const envUrl = process.env.MAGPIE_BASE_URL?.trim();
  if (!envUrl) return DEFAULT_MAGPIE_BASE_URL;
  try {
    return normalizeMagpieBaseUrl(envUrl, DEFAULT_MAGPIE_BASE_URL);
  } catch {
    return DEFAULT_MAGPIE_BASE_URL;
  }
}

export type ProviderProbeFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type ModelInputModality = 'text' | 'image';

export interface DiscoveredLiveModel {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow?: number;
  input?: ModelInputModality[];
}

export type DetectionMethod =
  | 'prefix-verified'
  | 'probe'
  | 'prefix-offline'
  | 'manual-verified'
  | 'manual-offline';

export interface ProviderDiscoveryResult {
  provider: string;
  providerName: string;
  detectionMethod: DetectionMethod;
  liveModels: DiscoveredLiveModel[] | null;
  rawModelCount: number;
  filteredOutCount: number;
}

export interface KeyPrefixHint {
  exactProvider?: string;
  candidates: readonly string[];
  fallbackCandidates?: readonly string[];
  ambiguous: boolean;
  label: string;
}

interface ProviderProbeSpec {
  id: string;
  name: string;
  modelsUrl: string;
  authVerifyUrl?: string;
  supportsBaseUrl?: boolean;
  apiKeyOptional?: boolean;
  resolveDefaultBaseUrl?: () => string;
  normalizeBaseUrl?: (raw?: string | null, fallback?: string) => string;
  buildHeaders: (apiKey: string) => Record<string, string>;
  parseModels: (payload: any, providerId: string) => { models: DiscoveredLiveModel[]; rawCount: number };
}

const JWT_RE = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const NON_CHAT_MODEL_RE =
  /(?:^|[-_/.:])(?:embed|embedding|embeddings|rerank|reranker|whisper|tts|asr|audio|speech|realtime|transcribe|transcription|moderation|dall-e|imagen|veo|sora|video|image-edit|text-to-image|image-to-image|stable-diffusion|sdxl|flux|kolors|cosyvoice|fish-speech|sensevoice|wan2|cogvideo|hunyuanvideo|babbage|davinci|curie|ada|robotics|computer-use|deep-research|aqa|lyria|chirp|search-preview|seedream|seedance|t2i|i2v|t2v|safeguard|shieldgemma)(?:$|[-_/.:])|^(?:dall-e|whisper|tts|text-embedding|omni-moderation|babbage|davinci)/i;

const DEPRECATED_META_STATUS_RE = /^(?:deprecated|retired|disabled|inactive|shutdown|sunset|legacy|archived)$/i;
const DEPRECATED_TEXT_META_RE = /\b(?:deprecated|discontinued|retired|shut\s*down|has been turned down|no longer supported)\b/i;
const MIN_VALID_CONTEXT_WINDOW = 2048;
const EXPLICIT_WINDOW_TAG_RE = /@(\d+(?:\.\d+)?)\s*([km])(?=$|[@\-_/:)\s])/i;
const SUFFIX_WINDOW_TAG_RE = /(?:^|[\-_/:(])(\d+(?:\.\d+)?)\s*([km])(?=$|[@\-_/:)\s])/i;

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function inferGenericReasoning(id: string): boolean {
  const lower = id.toLowerCase();
  return (
    /(?:^|[-_./])(?:reason|reasoner|thinking|qwq|deepseek-r1|deepseek-v3[.-][12]|deepseek-v4|r1-distill|gpt-5|gpt-6|o1|o3|o4|claude-3[.-]7|claude-(?:opus|sonnet|haiku|fable)-(?:4|5)|gemini-(?:2\.5|3|4)|grok-4|qwen3|doubao-seed|kimi-k2[.-]5|kimi-k3|glm-(?:4\.[5-9]|5|z1)|minimax-m)/i.test(
      lower
    ) && !/(?:chat-latest|non-thinking)/i.test(lower)
  );
}

function isPastDateString(value: unknown): boolean {
  if (typeof value !== 'string' || !value.trim()) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed < Date.now();
}

const OUTDATED_VENDOR_PATTERNS: ReadonlyArray<readonly [readonly string[], readonly RegExp[]]> = [
  [
    ['openai', 'azure-openai-responses'],
    [
      /^gpt-3(?:\.5)?(?:$|-)/,
      /^gpt-4$/,
      /^gpt-4-(?:0314|0613|32k|turbo|vision|1106|0125)(?:$|-)/,
      /^gpt-4\.5(?:-|$)/,
      /^chatgpt-4o-latest$/,
      /^o1-(?:preview|mini)(?:$|-)/,
      /^ft:/,
      /^(?:text|code)-(?:davinci|curie|babbage|ada|cushman)/,
    ],
  ],
  [
    ['google', 'google-vertex'],
    [
      /^gemini-1(?:\.0|\.5)?(?:-|$)/,
      /^gemini-2\.0(?:-|$)/,
      /^gemini-(?:pro|ultra)(?:-vision)?$/,
      /^gemma-2(?:-|$)/,
      /^(?:palm|chat-bison|text-bison|code-bison|codechat-bison|learnlm)/,
    ],
  ],
  [['anthropic'], [/^claude-(?:instant|2(?:\.[01])?)(?:$|-)/, /^claude-3(?:$|[.-](?:opus|sonnet|haiku|5))/]],
  [['deepseek'], [/^deepseek-coder$/, /^deepseek-v2(?:\.5)?(?:$|-)/]],
  [['x-ai', 'xai'], [/^grok-(?:1|2|beta|vision-beta)(?:$|-)/]],
  [['groq'], [/^llama2(?:$|-)/, /^llama-?3-[0-9]+b(?!.*3\.[13])/, /^mixtral-8x7b/, /^gemma(?:2-9b|-7b)/]],
  [['moonshotai', 'moonshot'], [/^moonshot-v1(?:$|-)/]],
  [['minimax'], [/^(?:abab[0-9]|minimax-01)/]],
];

const CN_AGGREGATOR_OUTDATED_RE =
  /(?:^|\/)(?:qwen1\.5|qwen-?(?:7b|14b|72b)-chat|qwen2(?:\.0)?-|chatglm(?:2|3)?-|baichuan2?-|yi-1\.5-|deepseek-v2(?:\.5)?-|doubao-(?:lite|pro)-4k)/i;

function isOutdatedProviderModelId(providerId: string, modelId: string): boolean {
  const p = providerId.toLowerCase();
  const id = modelId.trim().toLowerCase();
  if (!id || (p === 'openrouter' && id.startsWith('~'))) return true;

  const slashIdx = p === 'openrouter' ? id.indexOf('/') : -1;
  const effectiveVendor = slashIdx >= 0 ? id.slice(0, slashIdx) : p;
  const bareId = slashIdx >= 0 ? id.slice(slashIdx + 1) : id;

  for (const [vendors, patterns] of OUTDATED_VENDOR_PATTERNS) {
    if (vendors.includes(effectiveVendor) && patterns.some((re) => re.test(bareId))) return true;
  }
  if ((p === 'modelscope' || p === 'siliconflow' || p === 'volcengine') && CN_AGGREGATOR_OUTDATED_RE.test(bareId)) {
    return true;
  }
  return false;
}

/**
 * 统一判断模型是否属于当前可支持且未过时/非下线的对话模型。
 */
export function isSupportedLiveChatModel(providerId: string, modelId: string, rawEntry?: any): boolean {
  const p = providerId.trim().toLowerCase();
  const id = modelId.trim();
  if (!p || !id) return false;
  if (p === 'faux') return true;

  if (rawEntry && typeof rawEntry === 'object') {
    if (rawEntry.deprecated === true || rawEntry.disabled === true || rawEntry.is_deprecated === true) return false;
    const status = typeof rawEntry.status === 'string' ? rawEntry.status.trim() : '';
    if (status && DEPRECATED_META_STATUS_RE.test(status)) return false;
    if (isPastDateString(rawEntry.deprecation_date) || isPastDateString(rawEntry.sunset_date)) return false;
    const desc =
      typeof rawEntry.description === 'string'
        ? rawEntry.description
        : typeof rawEntry.displayName === 'string'
          ? rawEntry.displayName
          : '';
    if (desc && DEPRECATED_TEXT_META_RE.test(desc)) return false;
    if (p === 'google' && Array.isArray(rawEntry.supportedGenerationMethods)) {
      const methods: string[] = rawEntry.supportedGenerationMethods.map((x: unknown) => String(x));
      if (methods.length > 0 && !methods.includes('generateContent')) return false;
    }
    if (p === 'siliconflow') {
      const subType = typeof rawEntry.sub_type === 'string' ? rawEntry.sub_type.toLowerCase() : '';
      if (subType && subType !== 'chat') return false;
    }
    if (p === 'volcengine') {
      const domain = typeof rawEntry.domain === 'string' ? rawEntry.domain : '';
      const taskType = typeof rawEntry.task_type === 'string' ? rawEntry.task_type : '';
      if ((domain && NON_CHAT_MODEL_RE.test(domain)) || (taskType && NON_CHAT_MODEL_RE.test(taskType))) return false;
    }
    if (p === 'modelscope' && /image-edit/i.test(id)) return false;
  }

  return !NON_CHAT_MODEL_RE.test(id) && !isOutdatedProviderModelId(p, id);
}

function parsePositiveContextWindow(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && Number.isInteger(value) && value >= MIN_VALID_CONTEXT_WINDOW ? value : undefined;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed >= MIN_VALID_CONTEXT_WINDOW ? parsed : undefined;
  }
  return undefined;
}

/**
 * Infer a model's context window from standard naming conventions such as
 * `@500k`, `-128k`, `-200k`, or `-1m` when the gateway omits numeric metadata.
 */
export function inferContextWindowFromModelId(modelId: string): number | undefined {
  const trimmed = String(modelId ?? '').trim();
  if (!trimmed) return undefined;
  const match = EXPLICIT_WINDOW_TAG_RE.exec(trimmed) ?? SUFFIX_WINDOW_TAG_RE.exec(trimmed);
  if (!match) return undefined;
  const num = Number.parseFloat(match[1]);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const unit = match[2].toLowerCase();
  if (unit === 'k') return num >= 8 && num <= 10_000 ? Math.round(num * 1000) : undefined;
  if (unit === 'm') return num >= 0.5 && num <= 10 ? Math.round(num * 1_000_000) : undefined;
  return undefined;
}

function extractModelContextWindow(rawEntry: unknown, modelId?: string): number | undefined {
  const entry = rawEntry && typeof rawEntry === 'object' ? (rawEntry as Record<string, unknown>) : undefined;
  const idFallback =
    typeof modelId === 'string' && modelId.trim()
      ? modelId.trim()
      : typeof entry?.id === 'string'
        ? entry.id.trim()
        : '';
  if (!entry) return idFallback ? inferContextWindowFromModelId(idFallback) : undefined;

  const topProvider = asRecord(entry.top_provider);
  const limits = asRecord(entry.limits);
  const candidates: unknown[] = [
    entry.context_length,
    entry.context_window,
    entry.max_model_len,
    entry.max_context_length,
    entry.max_context_tokens,
    entry.context_size,
    entry.input_token_limit,
    entry.max_input_tokens,
    entry.inputTokenLimit,
    entry.contextWindow,
    limits?.context,
    topProvider?.context_length,
    topProvider?.context_window,
  ];
  for (const candidate of candidates) {
    const parsed = parsePositiveContextWindow(candidate);
    if (parsed !== undefined) return parsed;
  }
  return idFallback ? inferContextWindowFromModelId(idFallback) : undefined;
}

function normalizeInputModalityList(raw: unknown): ModelInputModality[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  let hasImage = false;
  let hasText = false;
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const token = item.trim().toLowerCase();
    if (token === 'image' || token === 'vision' || token === 'image_url') hasImage = true;
    else if (token === 'text') hasText = true;
  }
  return hasImage ? ['text', 'image'] : hasText ? ['text'] : undefined;
}

/**
 * Extract declared input modalities from upstream `/models` catalog metadata when available.
 * Returns `undefined` when upstream metadata does not declare modality or vision flags so callers
 * can cleanly fall back to model-ID heuristics.
 */
export function extractModelInputModalities(rawEntry: unknown): ModelInputModality[] | undefined {
  const entry = asRecord(rawEntry);
  if (!entry) return undefined;
  const modalitiesObj = asRecord(entry.modalities);
  const architectureObj = asRecord(entry.architecture);
  const capabilitiesObj = asRecord(entry.capabilities);

  for (const candidate of [
    modalitiesObj?.input,
    architectureObj?.input_modalities,
    entry.input_modalities,
    entry.input,
    Array.isArray(entry.modalities) ? entry.modalities : undefined,
  ]) {
    const parsed = normalizeInputModalityList(candidate);
    if (parsed !== undefined) return parsed;
  }

  if (typeof architectureObj?.modality === 'string' && architectureObj.modality.trim()) {
    const inputSide = architectureObj.modality.split('->')[0]?.toLowerCase() ?? '';
    if (/(?:image|vision)/.test(inputSide)) return ['text', 'image'];
    if (/\btext\b/.test(inputSide)) return ['text'];
  }

  for (const flag of [capabilitiesObj?.vision, entry.supports_vision, entry.supportsVision, entry.vision]) {
    if (typeof flag === 'boolean') return flag ? ['text', 'image'] : ['text'];
  }
  return entry.multimodal === true ? ['text', 'image'] : undefined;
}

function parseOpenAIStyleCatalog(
  payload: any,
  providerId: string
): { models: DiscoveredLiveModel[]; rawCount: number } {
  const entries: any[] = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload)
        ? payload
        : [];
  const models: DiscoveredLiveModel[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const id = typeof entry === 'string' ? entry.trim() : typeof entry?.id === 'string' ? entry.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (!isSupportedLiveChatModel(providerId, id, typeof entry === 'object' ? entry : undefined)) continue;
    const rawName = [entry?.display_name, entry?.name].find((v) => typeof v === 'string' && v.trim());
    const contextWindow = extractModelContextWindow(entry, id);
    const input = extractModelInputModalities(entry);
    models.push({
      id,
      name: typeof rawName === 'string' ? rawName.trim() : id,
      reasoning: typeof entry?.reasoning === 'boolean' ? entry.reasoning : inferGenericReasoning(id),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(input !== undefined ? { input } : {}),
    });
  }
  return { models, rawCount: seen.size };
}

function parseGoogleCatalog(payload: any, providerId: string): { models: DiscoveredLiveModel[]; rawCount: number } {
  const entries: any[] = Array.isArray(payload?.models) ? payload.models : [];
  const models: DiscoveredLiveModel[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const id = typeof entry?.name === 'string' ? entry.name.trim().replace(/^models\//i, '').trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (!isSupportedLiveChatModel(providerId, id, entry)) continue;
    const displayName = typeof entry?.displayName === 'string' && entry.displayName.trim() ? entry.displayName.trim() : id;
    const contextWindow = extractModelContextWindow(entry, id);
    models.push({
      id,
      name: displayName,
      reasoning: inferGenericReasoning(id),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    });
  }
  return { models, rawCount: seen.size };
}

const bearerHeaders = (apiKey: string): Record<string, string> => ({
  Accept: 'application/json',
  Authorization: `Bearer ${apiKey}`,
});

const openAIProbeSpec = (
  id: string,
  name: string,
  modelsUrl: string,
  extra?: Partial<ProviderProbeSpec>
): ProviderProbeSpec => ({
  id,
  name,
  modelsUrl,
  buildHeaders: bearerHeaders,
  parseModels: parseOpenAIStyleCatalog,
  ...extra,
});

const PROVIDER_PROBE_SPECS: Record<string, ProviderProbeSpec> = {
  google: {
    id: 'google',
    name: 'Google AI Studio (Gemini)',
    modelsUrl: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200',
    buildHeaders: (apiKey) => ({ Accept: 'application/json', 'x-goog-api-key': apiKey }),
    parseModels: parseGoogleCatalog,
  },
  anthropic: openAIProbeSpec('anthropic', 'Anthropic (Claude)', 'https://api.anthropic.com/v1/models?limit=100', {
    buildHeaders: (apiKey) => ({ Accept: 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }),
  }),
  openai: openAIProbeSpec('openai', 'OpenAI', 'https://api.openai.com/v1/models'),
  deepseek: openAIProbeSpec('deepseek', 'DeepSeek', 'https://api.deepseek.com/models'),
  openrouter: openAIProbeSpec('openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1/models', {
    authVerifyUrl: 'https://openrouter.ai/api/v1/auth/key',
  }),
  xai: openAIProbeSpec('xai', 'xAI (Grok)', 'https://api.x.ai/v1/models'),
  groq: openAIProbeSpec('groq', 'Groq', 'https://api.groq.com/openai/v1/models'),
  moonshotai: openAIProbeSpec('moonshotai', 'Moonshot (Kimi)', 'https://api.moonshot.ai/v1/models'),
  minimax: openAIProbeSpec('minimax', 'MiniMax', 'https://api.minimax.io/v1/models'),
  modelscope: openAIProbeSpec('modelscope', 'ModelScope (魔搭)', 'https://api-inference.modelscope.cn/v1/models'),
  volcengine: openAIProbeSpec('volcengine', '火山方舟 (Volcengine Ark)', 'https://ark.cn-beijing.volces.com/api/v3/models'),
  siliconflow: openAIProbeSpec('siliconflow', 'SiliconFlow (硅基流动)', 'https://api.siliconflow.cn/v1/models?type=text&sub_type=chat'),
  magpie: openAIProbeSpec('magpie', 'Magpie (本地网关)', `${DEFAULT_MAGPIE_BASE_URL}/models`, {
    supportsBaseUrl: true,
    apiKeyOptional: true,
    resolveDefaultBaseUrl: resolveDefaultMagpieBaseUrl,
    normalizeBaseUrl: normalizeMagpieBaseUrl,
    buildHeaders: (apiKey) => (apiKey.trim() ? bearerHeaders(apiKey.trim()) : { Accept: 'application/json' }),
  }),
};

const AMBIGUOUS_SK_CANDIDATES = ['openai', 'deepseek', 'siliconflow', 'moonshotai', 'modelscope', 'minimax'] as const;
const GENERIC_NON_SK_CANDIDATES = ['volcengine', 'modelscope', 'siliconflow', 'deepseek', 'moonshotai', 'openai', 'minimax'] as const;

const EXACT_KEY_RULES: ReadonlyArray<readonly [RegExp, string, string, boolean?]> = [
  [/^AIza[0-9A-Za-z_-]{20,}$/, 'google', 'Google AI Studio (Gemini)'],
  [/^sk-ant-/i, 'anthropic', 'Anthropic (Claude)'],
  [/^sk-or-/i, 'openrouter', 'OpenRouter'],
  [/^xai-/i, 'xai', 'xAI (Grok)'],
  [/^gsk_/i, 'groq', 'Groq'],
  [/^ms-/i, 'modelscope', 'ModelScope (魔搭)'],
  [/^sk-(?:proj|svcacct|admin)-/i, 'openai', 'OpenAI'],
  [/^sk-api-/i, 'minimax', 'MiniMax'],
  [JWT_RE, 'minimax', 'MiniMax / JWT 兼容网关', true],
  [UUID_RE, 'volcengine', '火山方舟 (Volcengine Ark) / UUID 兼容网关', true],
];

/**
 * 仅根据 API Key 前缀/结构特征推断可能的提供商，绝不记录或返回密钥本身。
 */
export function inferProviderHintsFromKey(apiKey: string): KeyPrefixHint {
  const key = apiKey.trim();
  for (const [pattern, provider, label, withFallback] of EXACT_KEY_RULES) {
    if (pattern.test(key)) {
      return {
        exactProvider: provider,
        candidates: [provider],
        ...(withFallback ? { fallbackCandidates: GENERIC_NON_SK_CANDIDATES.filter((p) => p !== provider) } : {}),
        ambiguous: false,
        label,
      };
    }
  }
  if (/^sk-/i.test(key)) {
    return {
      candidates: AMBIGUOUS_SK_CANDIDATES,
      ambiguous: true,
      label: 'OpenAI / DeepSeek / 硅基流动 / Moonshot / 魔搭（通用 sk- 格式）',
    };
  }
  return {
    candidates: GENERIC_NON_SK_CANDIDATES,
    ambiguous: true,
    label: '火山方舟 / 魔搭 / 其他兼容网关',
  };
}

type ProbeOutcome =
  | { kind: 'ok'; provider: string; providerName: string; models: DiscoveredLiveModel[]; rawCount: number }
  | { kind: 'auth_error'; provider: string; providerName: string; status: number }
  | { kind: 'unavailable'; provider: string; providerName: string; status?: number };

async function probeSingleProvider(
  spec: ProviderProbeSpec,
  apiKey: string,
  fetchFn: ProviderProbeFetch,
  timeoutMs = 4500
): Promise<ProbeOutcome> {
  const headers = spec.buildHeaders(apiKey);
  const checkRes = (res: Response): ProbeOutcome | null => {
    if (res.status === 401 || res.status === 403) {
      return { kind: 'auth_error', provider: spec.id, providerName: spec.name, status: res.status };
    }
    if (!res.ok) {
      return { kind: 'unavailable', provider: spec.id, providerName: spec.name, status: res.status };
    }
    return null;
  };
  try {
    if (spec.authVerifyUrl) {
      const authErr = checkRes(
        await fetchFn(spec.authVerifyUrl, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) })
      );
      if (authErr) return authErr;
    }
    const res = await fetchFn(spec.modelsUrl, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
    const err = checkRes(res);
    if (err) return err;
    const { models, rawCount } = spec.parseModels(await res.json(), spec.id);
    return { kind: 'ok', provider: spec.id, providerName: spec.name, models, rawCount };
  } catch {
    return { kind: 'unavailable', provider: spec.id, providerName: spec.name };
  }
}

export interface DiscoverProviderOptions {
  requestedProvider: string;
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: ProviderProbeFetch;
  offline?: boolean;
  timeoutMs?: number;
}

const offlineDiscovery = (
  provider: string,
  providerName: string,
  detectionMethod: 'prefix-offline' | 'manual-offline'
): ProviderDiscoveryResult => ({
  provider,
  providerName,
  detectionMethod,
  liveModels: null,
  rawModelCount: 0,
  filteredOutCount: 0,
});

const verifiedDiscovery = (
  provider: string,
  providerName: string,
  detectionMethod: 'prefix-verified' | 'probe' | 'manual-verified',
  models: DiscoveredLiveModel[],
  rawCount: number
): ProviderDiscoveryResult => ({
  provider,
  providerName,
  detectionMethod,
  liveModels: models,
  rawModelCount: rawCount,
  filteredOutCount: Math.max(0, rawCount - models.length),
});

/**
 * 自动或校验指定提供商的 API Key，并从官方 /models 端点实时提取“受支持且未过时”的对话模型。
 */
export async function discoverProviderAndModels(options: DiscoverProviderOptions): Promise<ProviderDiscoveryResult> {
  const trimmedKey = options.apiKey.trim();
  const requested = (options.requestedProvider || 'auto').trim();
  const requestedLower = requested.toLowerCase();
  const isAuto = !requested || requestedLower === 'auto';
  const baseSpec = !isAuto ? PROVIDER_PROBE_SPECS[requestedLower] ?? PROVIDER_PROBE_SPECS[requested] : undefined;
  const offline = options.offline ?? process.env.PI_OFFLINE !== undefined;
  const skipNetwork = offline && !options.fetchImpl;
  const fetchFn: ProviderProbeFetch = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 4500;

  if (!trimmedKey && !baseSpec?.apiKeyOptional) {
    throw new Error('API Key cannot be empty.');
  }

  if (isAuto) {
    const hint = inferProviderHintsFromKey(trimmedKey);

    if (hint.exactProvider) {
      const spec = PROVIDER_PROBE_SPECS[hint.exactProvider];
      if (!spec) return offlineDiscovery(hint.exactProvider, hint.label, 'prefix-offline');
      if (skipNetwork) return offlineDiscovery(spec.id, spec.name, 'prefix-offline');

      const outcome = await probeSingleProvider(spec, trimmedKey, fetchFn, timeoutMs);
      if (outcome.kind === 'ok') {
        return verifiedDiscovery(spec.id, spec.name, 'prefix-verified', outcome.models, outcome.rawCount);
      }

      const fallbackSpecs = (hint.fallbackCandidates ?? [])
        .map((id) => PROVIDER_PROBE_SPECS[id])
        .filter((s): s is ProviderProbeSpec => Boolean(s));
      if (fallbackSpecs.length > 0) {
        const fallbackResults = await Promise.all(
          fallbackSpecs.map((s) => probeSingleProvider(s, trimmedKey, fetchFn, timeoutMs))
        );
        const fallbackMatched = fallbackResults.find((r): r is Extract<ProbeOutcome, { kind: 'ok' }> => r.kind === 'ok');
        if (fallbackMatched) {
          return verifiedDiscovery(
            fallbackMatched.provider,
            fallbackMatched.providerName,
            'probe',
            fallbackMatched.models,
            fallbackMatched.rawCount
          );
        }
        if (outcome.kind === 'auth_error' || fallbackResults.some((r) => r.kind === 'auth_error')) {
          const tried = [spec.id, ...fallbackSpecs.map((s) => s.id)].join(' / ');
          throw new Error(`已自动探测 ${tried}，均返回鉴权失败；请检查密钥是否正确或手动选择对应提供商。`);
        }
      }

      if (outcome.kind === 'auth_error') {
        throw new Error(
          `已识别为 ${spec.name} 密钥格式，但网关鉴权被拒绝 (HTTP ${outcome.status})，请检查 API Key 是否有效。`
        );
      }
      return offlineDiscovery(spec.id, spec.name, 'prefix-offline');
    }

    if (skipNetwork) {
      throw new Error('当前处于离线模式且该密钥前缀为通用格式，请先手动选择具体提供商或开启网络连接后重试。');
    }

    const candidateSpecs = hint.candidates
      .map((id) => PROVIDER_PROBE_SPECS[id])
      .filter((s): s is ProviderProbeSpec => Boolean(s));
    const results = await Promise.all(candidateSpecs.map((s) => probeSingleProvider(s, trimmedKey, fetchFn, timeoutMs)));
    const matched = results.find((r): r is Extract<ProbeOutcome, { kind: 'ok' }> => r.kind === 'ok');
    if (matched) {
      return verifiedDiscovery(matched.provider, matched.providerName, 'probe', matched.models, matched.rawCount);
    }

    const tried = candidateSpecs.map((s) => s.id).join(' / ');
    if (results.some((r) => r.kind === 'auth_error')) {
      throw new Error(`已自动探测 ${tried}，均返回鉴权失败；请检查密钥是否正确或手动选择对应提供商。`);
    }
    throw new Error(`无法连接到候选网关完成自动识别 (${tried})，请检查网络或手动指定提供商。`);
  }

  if (!baseSpec) return offlineDiscovery(requested, requested, 'manual-offline');

  let effectiveSpec = baseSpec;
  if (baseSpec.supportsBaseUrl) {
    const defaultBaseUrl = baseSpec.resolveDefaultBaseUrl?.() ?? baseSpec.modelsUrl.replace(/\/models$/i, '');
    const normalizedBaseUrl = baseSpec.normalizeBaseUrl
      ? baseSpec.normalizeBaseUrl(options.baseUrl, defaultBaseUrl)
      : options.baseUrl?.trim().replace(/\/+$/, '') || defaultBaseUrl;
    effectiveSpec = { ...baseSpec, modelsUrl: `${normalizedBaseUrl}/models` };
  }

  if (skipNetwork) return offlineDiscovery(effectiveSpec.id, effectiveSpec.name, 'manual-offline');

  const outcome = await probeSingleProvider(effectiveSpec, trimmedKey, fetchFn, timeoutMs);
  if (outcome.kind === 'auth_error') {
    throw new Error(
      effectiveSpec.apiKeyOptional
        ? `${effectiveSpec.name} 鉴权失败 (HTTP ${outcome.status})，请在 API Key 栏填写正确的访问令牌。`
        : `${effectiveSpec.name} 鉴权失败 (HTTP ${outcome.status})，请检查该 API Key 是否属于 ${effectiveSpec.name} 且处于有效状态。`
    );
  }
  if (outcome.kind === 'ok') {
    return verifiedDiscovery(effectiveSpec.id, effectiveSpec.name, 'manual-verified', outcome.models, outcome.rawCount);
  }
  if (effectiveSpec.supportsBaseUrl) {
    throw new Error(
      `无法连接 ${effectiveSpec.name} (${effectiveSpec.modelsUrl})${
        outcome.status ? ` (HTTP ${outcome.status})` : ''
      }，请确认网关已启动且地址与端口配置正确。`
    );
  }
  return offlineDiscovery(effectiveSpec.id, effectiveSpec.name, 'manual-offline');
}

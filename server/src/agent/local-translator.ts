/**
 * Local OpenAI-compatible dedicated MT client (SakuraLLM / HY-MT / plain-lines)
 * using Node's built-in fetch with zero external dependencies.
 */

import { redactSecrets } from '../security/secrets.js';
import { NON_CHAT_MODEL_RE } from './provider-discovery.js';
import type { LocalMtPreset, TranslatorMode, TranslatorOverrideConfig } from '../vn/profile.js';
import { detectModelFamily, estimateTextTokens } from '../vn/tokens.js';
import type {
  TranslationContextPair,
  TranslationPacket,
  TranslationUnit,
} from '../vn/translation-packet.js';

export interface LocalTranslatorConfig {
  mode: TranslatorMode;
  baseUrl: string;
  model: string;
  ollamaPath: string;
  apiKey: string;
  preset: LocalMtPreset;
  packetLines: number;
  concurrency: number;
  contextWindow: number;
  timeoutMs: number;
  escalateFailedRows: boolean;
  useTmCache: boolean;
  disableThinking: boolean;
}

export interface PublicLocalTranslatorConfig extends Omit<LocalTranslatorConfig, 'apiKey'> {
  hasApiKey: boolean;
}

export interface LocalEndpointPresetInfo {
  id: string;
  name: string;
  baseUrl: string;
}

export const LOCAL_ENDPOINT_PRESETS: readonly LocalEndpointPresetInfo[] = [
  { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  { id: 'magpie', name: 'Magpie', baseUrl: 'http://127.0.0.1:3425/v1' },
  { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
  { id: 'llamacpp', name: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080/v1' },
  { id: 'vllm', name: 'vLLM', baseUrl: 'http://127.0.0.1:8000/v1' },
];

export const DEFAULT_LOCAL_CONCURRENCY = 6;
export const MAX_LOCAL_CONCURRENCY = 16;

export const DEFAULT_LOCAL_TRANSLATOR_CONFIG: LocalTranslatorConfig = {
  mode: 'cloud_subagent',
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: '',
  ollamaPath: '',
  apiKey: '',
  preset: 'sakura',
  packetLines: 8,
  concurrency: DEFAULT_LOCAL_CONCURRENCY,
  contextWindow: 4,
  timeoutMs: 120_000,
  escalateFailedRows: true,
  useTmCache: true,
  disableThinking: true,
};

export class LocalTranslatorEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalTranslatorEndpointError';
  }
}

export function normalizeLocalBaseUrl(rawUrl: string): string {
  const trimmed = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`本地端点 URL 格式无效：${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`本地端点 URL 仅支持 http:// 或 https:// 协议：${trimmed}`);
  }
  return trimmed;
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === 'number' ? val : typeof val === 'string' && val.trim() ? Number(val) : NaN;
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

export function normalizeTranslatorConfig(
  raw: Partial<LocalTranslatorConfig> | Record<string, unknown> | null | undefined,
  base: LocalTranslatorConfig = DEFAULT_LOCAL_TRANSLATOR_CONFIG
): LocalTranslatorConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const mode: TranslatorMode =
    src.mode === 'local_mt' || src.mode === 'cloud_subagent' ? src.mode : base.mode;
  const preset: LocalMtPreset =
    src.preset === 'sakura' || src.preset === 'hy-mt' || src.preset === 'plain-lines' ? src.preset : base.preset;

  let baseUrl = base.baseUrl;
  if (typeof src.baseUrl === 'string') {
    const trimmed = src.baseUrl.trim();
    baseUrl = trimmed ? normalizeLocalBaseUrl(trimmed) : '';
  }

  return {
    mode,
    baseUrl,
    model: typeof src.model === 'string' ? src.model.trim() : base.model,
    ollamaPath:
      typeof src.ollamaPath === 'string'
        ? src.ollamaPath.trim().replace(/^"(.*)"$/, '$1').trim()
        : base.ollamaPath,
    apiKey: typeof src.apiKey === 'string' ? src.apiKey.trim() : base.apiKey,
    preset,
    packetLines: clampInt(src.packetLines, base.packetLines, 1, 50),
    concurrency: clampInt(src.concurrency, base.concurrency, 1, MAX_LOCAL_CONCURRENCY),
    contextWindow: clampInt(src.contextWindow, base.contextWindow, 0, 12),
    timeoutMs: clampInt(src.timeoutMs, base.timeoutMs, 5_000, 600_000),
    escalateFailedRows:
      typeof src.escalateFailedRows === 'boolean' ? src.escalateFailedRows : base.escalateFailedRows,
    useTmCache: typeof src.useTmCache === 'boolean' ? src.useTmCache : base.useTmCache,
    disableThinking: typeof src.disableThinking === 'boolean' ? src.disableThinking : base.disableThinking,
  };
}

export function toPublicTranslatorConfig(cfg: LocalTranslatorConfig): PublicLocalTranslatorConfig {
  const { apiKey, ...rest } = cfg;
  return { ...rest, hasApiKey: Boolean(apiKey.trim()) };
}

export function pickPreferredLocalModel(models: readonly LocalProbeModel[]): string | null {
  if (!Array.isArray(models) || models.length === 0) return null;
  const chatCandidates = models.filter(
    (m) => m && typeof m.id === 'string' && m.id.trim() && !NON_CHAT_MODEL_RE.test(m.id) && !NON_CHAT_MODEL_RE.test(m.name || '')
  );
  if (chatCandidates.length === 0) return null;
  const pick = (re: RegExp) => chatCandidates.find((m) => re.test(m.id) || re.test(m.name));
  return pick(/sakura/i)?.id ?? pick(/hy[-_]?mt/i)?.id ?? chatCandidates[0].id ?? null;
}

export function mergeTranslatorConfig(
  globalCfg: LocalTranslatorConfig = DEFAULT_LOCAL_TRANSLATOR_CONFIG,
  wsOverride?: TranslatorOverrideConfig | null,
  callOverride?: Partial<LocalTranslatorConfig> | null
): LocalTranslatorConfig {
  let merged = normalizeTranslatorConfig(globalCfg, DEFAULT_LOCAL_TRANSLATOR_CONFIG);
  if (wsOverride && typeof wsOverride === 'object') {
    merged = normalizeTranslatorConfig(wsOverride, merged);
  }
  if (callOverride && typeof callOverride === 'object') {
    const patch = Object.fromEntries(Object.entries(callOverride).filter(([, v]) => v !== undefined));
    merged = normalizeTranslatorConfig(patch, merged);
  }
  return merged;
}

export interface LocalProbeModel {
  id: string;
  name: string;
}

export interface LocalProbeResult {
  ok: true;
  baseUrl: string;
  models: LocalProbeModel[];
}

function buildJsonHeaders(apiKey: string, withContentType = false): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (withContentType) headers['Content-Type'] = 'application/json';
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

export async function probeLocalTranslatorEndpoint(
  rawBaseUrl: string,
  options: { apiKey?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): Promise<LocalProbeResult> {
  const baseUrl = normalizeLocalBaseUrl(rawBaseUrl);
  if (!baseUrl) throw new LocalTranslatorEndpointError('本地端点 URL 不能为空。');

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const apiKey = options.apiKey?.trim() || '';
  const secrets = apiKey ? [apiKey] : undefined;
  const url = `${baseUrl}/models`;

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'GET',
      headers: buildJsonHeaders(apiKey),
      signal: AbortSignal.timeout(options.timeoutMs ?? 6000),
    });
  } catch (err: any) {
    throw new LocalTranslatorEndpointError(`无法连接本地模型端点 (${url}): ${redactSecrets(String(err?.message || err), secrets)}`);
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const safeDetail = redactSecrets(bodyText.slice(0, 200), secrets);
    throw new LocalTranslatorEndpointError(`本地端点探测失败 (HTTP ${res.status})${safeDetail ? `: ${safeDetail}` : ''}`);
  }

  let payload: any;
  try {
    payload = await res.json();
  } catch (err: any) {
    throw new LocalTranslatorEndpointError(`本地端点返回了无效的 JSON：${String(err?.message || err)}`);
  }

  const rawEntries: any[] = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload)
        ? payload
        : [];

  const models: LocalProbeModel[] = [];
  const seen = new Set<string>();
  for (const item of rawEntries) {
    const rawId = typeof item === 'string'
      ? item
      : [item?.id, item?.model, item?.name].find((v) => typeof v === 'string' && v.trim());
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawName = [item?.name, item?.display_name].find((v) => typeof v === 'string' && v.trim());
    models.push({ id, name: typeof rawName === 'string' ? rawName.trim() : id });
  }

  return { ok: true, baseUrl, models };
}

export function detectTranslationDegeneration(source: string, target: string): boolean {
  const trimmed = target.trim();
  if (!trimmed || trimmed.length > Math.max(240, source.length * 6)) return true;
  if (!/([\s\S])\1{7,}/.test(source) && /([^\s…—.。！!？?\-~～])\1{9,}/.test(trimmed)) return true;
  return /([^\s…—.。！!？?\-~～]{3,}?)\1{4,}/.test(trimmed);
}

function stripThinkingAndFences(rawText: string): string {
  let out = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
  if (out.startsWith('```')) {
    const lines = out.split(/\r?\n/);
    if (lines.length >= 2 && lines[lines.length - 1].trim().startsWith('```')) {
      out = lines.slice(1, -1).join('\n').trim();
    }
  }
  return out;
}

function parsePresetLines(
  rawText: string,
  expectedCount: number,
  preset: LocalMtPreset,
  units: TranslationUnit[]
): string[] | null {
  const cleaned = stripThinkingAndFences(rawText);
  if (!cleaned) return null;

  if (expectedCount === 1) {
    let single = cleaned.replace(/\s*[\r\n]+\s*/g, ' ').trim();
    if (preset === 'plain-lines' && !/^\d+\s*[.:：、]/.test(units[0]?.cleanSource || '')) {
      single = single.replace(/^1\s*[.:：、]\s*/, '').trim();
    }
    return single ? [single] : null;
  }

  const nonEmptyLines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  if (preset === 'plain-lines' && nonEmptyLines.length === expectedCount) {
    const byIndex = new Map<number, string>();
    let matchedAll = true;
    for (const line of nonEmptyLines) {
      const m = /^(\d+)\s*[.:：、]\s*(.*)$/.exec(line);
      const num = m ? Number(m[1]) : 0;
      if (!m || num < 1 || num > expectedCount || byIndex.has(num)) {
        matchedAll = false;
        break;
      }
      byIndex.set(num, m[2].trim());
    }
    if (matchedAll && byIndex.size === expectedCount) {
      const ordered = Array.from({ length: expectedCount }, (_, i) => byIndex.get(i + 1) ?? '');
      return ordered.every(Boolean) ? ordered : null;
    }
  }

  if (nonEmptyLines.length !== expectedCount) return null;

  const allNumbered = nonEmptyLines.every((l, idx) => new RegExp(`^${idx + 1}\\s*[.:：、]\\s*`).test(l));
  const sourcesNumbered = units.some((u) => /^\d+\s*[.:：、]/.test(u.cleanSource));
  return allNumbered && !sourcesNumbered
    ? nonEmptyLines.map((l) => l.replace(/^\d+\s*[.:：、]\s*/, '').trim())
    : nonEmptyLines;
}

function buildMessagesForPacket(
  packet: TranslationPacket,
  preset: LocalMtPreset,
  contextWindow: number
): Array<{ role: 'system' | 'user'; content: string }> {
  const { context, units } = packet;
  const glossary = Object.entries(context.glossarySlice);
  const speakers = Object.entries(context.speakerHints);
  const prevPairs = contextWindow > 0 ? context.prevContext.slice(-contextWindow) : [];
  const blocks: string[] = [];

  const pushCtx = (
    glossaryTitle: string,
    glossarySep: string,
    speakerTitle: string | null,
    prevTitle: string,
    fmtPrev: (p: TranslationContextPair) => string
  ) => {
    if (glossary.length > 0) blocks.push(`${glossaryTitle}\n${glossary.map(([s, t]) => `${s}${glossarySep}${t}`).join('\n')}`);
    if (speakerTitle && speakers.length > 0) {
      blocks.push(`${speakerTitle}\n${speakers.map(([s, h]) => `${s}: ${h}`).join('\n')}`);
    }
    if (prevPairs.length > 0) blocks.push(`${prevTitle}\n${prevPairs.map(fmtPrev).join('\n')}`);
  };

  if (preset === 'sakura') {
    const systemContent =
      context.sourceLang.startsWith('ja') && context.targetLang.startsWith('zh')
        ? '你是一个轻小说翻译模型，可以流畅通顺地以日本轻小说的风格将日文翻译成简体中文，并联系上下文正确使用人称代词，不擅自添加原文中没有的代词。'
        : `You are a visual-novel translation model. Translate naturally from ${context.sourceLang} into ${context.targetLang}.`;
    pushCtx('根据以下术语表：', '->', '角色语气参考：', '参考上文：', (p) => `${p.speaker ? `${p.speaker}：` : ''}${p.target}`);
    const instruction =
      units.length === 1
        ? '将下面的文本翻译成中文，保留原文中的 ⟦0⟧ 类占位符，只输出译文：'
        : `将下面的文本逐行翻译成中文（共${units.length}行，每行对应一句，保留原文中的 ⟦0⟧ 类占位符，不要输出编号或解释）：`;
    blocks.push(`${instruction}\n${units.map((u) => u.cleanSource).join('\n')}`);
    return [{ role: 'system', content: systemContent }, { role: 'user', content: blocks.join('\n\n') }];
  }

  if (preset === 'hy-mt') {
    pushCtx(
      '参考术语表翻译，将以下术语按指定译法翻译：',
      ' -> ',
      null,
      '前文语境：',
      (p) => `${p.speaker ? `[${p.speaker}] ` : ''}${p.source} => ${p.target}`
    );
    const targetName = context.targetLang.startsWith('zh') ? '中文' : context.targetLang;
    const instruction =
      units.length === 1
        ? `将以下文本翻译为${targetName}，保留 ⟦0⟧ 占位符，只输出译文，不要额外解释。`
        : `将以下${units.length}行文本逐行翻译为${targetName}，保持严格一一对应的${units.length}行输出，保留 ⟦0⟧ 占位符，不要额外解释。`;
    blocks.push(`${instruction}\n\n${units.map((u) => u.cleanSource).join('\n')}`);
    return [
      { role: 'system', content: `你是一个专业的游戏本地化翻译模型，只输出准确自然的${targetName}译文。` },
      { role: 'user', content: blocks.join('\n\n') },
    ];
  }

  pushCtx(
    '术语表：',
    ' => ',
    '角色参考：',
    '前文：',
    (p) => `${p.speaker ? `[${p.speaker}] ` : ''}${p.source} => ${p.target}`
  );
  const targetName = context.targetLang.startsWith('zh') ? '简体中文' : context.targetLang;
  blocks.push(
    units.length === 1
      ? `将下面一行${context.sourceLang}视觉小说文本翻译成${targetName}，保留所有 ⟦0⟧ 占位符，仅输出译文：\n${units[0].cleanSource}`
      : `将下面 ${units.length} 行${context.sourceLang}视觉小说文本逐行翻译成${targetName}，严格按 "1: 译文" 格式输出 ${units.length} 行，保留所有 ⟦0⟧ 占位符：\n${units.map((u, i) => `${i + 1}: ${u.cleanSource}`).join('\n')}`
  );
  return [
    { role: 'system', content: `将视觉小说文本翻译为${targetName}，只输出译文。` },
    { role: 'user', content: blocks.join('\n\n') },
  ];
}

function linkAbortSignals(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`本地模型请求超时 (${timeoutMs}ms)`)), timeoutMs);
  const onExt = () => ctrl.abort((external as any)?.reason ?? new Error('Aborted'));
  if (external) {
    if (external.aborted) onExt();
    else external.addEventListener('abort', onExt, { once: true });
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onExt);
    },
  };
}

export interface LocalUsageDelta {
  input: number;
  output: number;
  totalTokens: number;
  estimated: boolean;
  model: string;
}

export interface LocalPacketTranslateResult {
  targets: string[];
  calls: number;
  usage: { input: number; output: number; totalTokens: number; estimated?: boolean };
}

export class LocalTranslatorClient {
  private fetchFn: typeof fetch;
  private chatTemplateKwargsRejected = false;

  constructor(
    private readonly config: LocalTranslatorConfig,
    fetchImpl?: typeof fetch,
    private readonly onUsage?: (delta: LocalUsageDelta) => void
  ) {
    this.fetchFn = fetchImpl ?? globalThis.fetch;
  }

  private async requestChatCompletion(
    messages: Array<{ role: 'system' | 'user'; content: string }>,
    options: { temperature: number; frequencyPenalty?: number; signal?: AbortSignal }
  ): Promise<{ text: string; inputTokens: number; outputTokens: number; totalTokens: number; estimated: boolean }> {
    const baseUrl = normalizeLocalBaseUrl(this.config.baseUrl);
    if (!baseUrl) throw new LocalTranslatorEndpointError('未配置本地模型端点 URL。');
    if (!this.config.model.trim()) throw new LocalTranslatorEndpointError('未配置本地翻译模型名称。');

    const endpointUrl = `${baseUrl}/chat/completions`;
    const apiKey = this.config.apiKey.trim();
    const secrets = apiKey ? [apiKey] : undefined;
    const headers = buildJsonHeaders(apiKey, true);

    const sendOnce = async (includeThinkingKwargs: boolean) => {
      const body: Record<string, unknown> = {
        model: this.config.model.trim(),
        messages,
        stream: false,
        temperature: options.temperature,
        ...(options.frequencyPenalty && options.frequencyPenalty > 0 ? { frequency_penalty: options.frequencyPenalty } : {}),
        ...(includeThinkingKwargs ? { chat_template_kwargs: { enable_thinking: false } } : {}),
      };

      const linked = linkAbortSignals(this.config.timeoutMs, options.signal);
      let res: Response;
      try {
        res = await this.fetchFn(endpointUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: linked.signal,
        });
      } catch (err: any) {
        if (options.signal?.aborted) throw err;
        throw new LocalTranslatorEndpointError(`本地模型连接失败 (${endpointUrl}): ${redactSecrets(String(err?.message || err), secrets)}`);
      } finally {
        linked.cleanup();
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const safeErrBody = redactSecrets(errBody.slice(0, 300), secrets);
        if (
          (res.status === 400 || res.status === 422) &&
          includeThinkingKwargs &&
          /chat_template_kwargs|enable_thinking|extra_forbidden|unknown|unrecognized|invalid/i.test(errBody)
        ) {
          return { retryWithoutThinkingKwargs: true as const };
        }
        throw new LocalTranslatorEndpointError(
          `本地模型返回 HTTP ${res.status} (${endpointUrl})${safeErrBody ? `: ${safeErrBody}` : ''}`
        );
      }

      const payload: any = await res.json().catch((err: any) => {
        throw new LocalTranslatorEndpointError(`本地模型响应 JSON 解析失败：${String(err?.message || err)}`);
      });
      const content = payload?.choices?.[0]?.message?.content;
      const text =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.filter((p: any) => p && typeof p.text === 'string').map((p: any) => p.text).join('\n')
            : '';

      const usage = payload?.usage ?? {};
      const family = detectModelFamily(this.config.model);
      const rawIn = Number(usage.prompt_tokens || 0);
      const rawOut = Number(usage.completion_tokens || 0);
      const rawTotal = Number(usage.total_tokens || 0);

      let inputTokens = Number.isFinite(rawIn) && rawIn > 0 ? rawIn : 0;
      let outputTokens = Number.isFinite(rawOut) && rawOut > 0 ? rawOut : 0;
      let estimated = false;

      if (inputTokens <= 0 && messages.some((m) => Boolean(m.content?.trim()))) {
        inputTokens = messages.reduce((sum, m) => sum + estimateTextTokens(m.content, family) + 4, 0);
        estimated = true;
      }
      if (outputTokens <= 0 && text.trim().length > 0) {
        outputTokens = estimateTextTokens(text, family);
        estimated = true;
      }
      const componentTotal = inputTokens + outputTokens;
      const totalTokens = !estimated && Number.isFinite(rawTotal) && rawTotal > 0
        ? Math.max(rawTotal, componentTotal)
        : componentTotal;

      return { retryWithoutThinkingKwargs: false as const, text, inputTokens, outputTokens, totalTokens, estimated };
    };

    const first = await sendOnce(this.config.disableThinking && !this.chatTemplateKwargsRejected);
    if (first.retryWithoutThinkingKwargs) {
      this.chatTemplateKwargsRejected = true;
      const retried = await sendOnce(false);
      if (retried.retryWithoutThinkingKwargs) {
        throw new LocalTranslatorEndpointError('本地模型端点拒绝请求参数 (HTTP 400/422)。');
      }
      return retried;
    }
    return first;
  }

  async translatePacketWithBinarySplit(
    packet: TranslationPacket,
    signal?: AbortSignal
  ): Promise<LocalPacketTranslateResult> {
    const accUsage: LocalPacketTranslateResult['usage'] = { input: 0, output: 0, totalTokens: 0 };
    let totalCalls = 0;

    const addCallUsage = (res: { inputTokens: number; outputTokens: number; totalTokens: number; estimated: boolean }) => {
      totalCalls++;
      accUsage.input += res.inputTokens;
      accUsage.output += res.outputTokens;
      accUsage.totalTokens += res.totalTokens;
      if (res.estimated) accUsage.estimated = true;
      if (res.inputTokens > 0 || res.outputTokens > 0 || res.totalTokens > 0) {
        this.onUsage?.({
          input: res.inputTokens,
          output: res.outputTokens,
          totalTokens: res.totalTokens,
          estimated: res.estimated,
          model: this.config.model.trim() || 'local',
        });
      }
    };

    const translateSlice = async (
      units: TranslationUnit[],
      prevContext: TranslationContextPair[],
      suffix: string
    ): Promise<string[]> => {
      if (units.length === 0) return [];
      if (signal?.aborted) throw new Error('Batch translation aborted.');

      const subPacket: TranslationPacket = {
        ...packet,
        packetId: `${packet.packetId}${suffix}`,
        context: { ...packet.context, prevContext },
        units,
      };
      const messages = buildMessagesForPacket(subPacket, this.config.preset, this.config.contextWindow);
      const res = await this.requestChatCompletion(messages, { temperature: 0.1, signal });
      addCallUsage(res);

      const parsed = parsePresetLines(res.text, units.length, this.config.preset, units);
      const hasDegeneration =
        parsed !== null && parsed.some((line, idx) => detectTranslationDegeneration(units[idx].cleanSource, line));
      if (parsed && !hasDegeneration) return parsed;

      if (units.length === 1) {
        const retryRes = await this.requestChatCompletion(messages, {
          temperature: 0.25,
          frequencyPenalty: 0.25,
          signal,
        });
        addCallUsage(retryRes);
        const retryParsed = parsePresetLines(retryRes.text, 1, this.config.preset, units);
        if (retryParsed && retryParsed[0]?.trim()) return retryParsed;
        return [parsed?.[0]?.trim() || retryParsed?.[0]?.trim() || ''];
      }

      const mid = Math.floor(units.length / 2);
      const leftUnits = units.slice(0, mid);
      const rightUnits = units.slice(mid);
      const leftTargets = await translateSlice(leftUnits, prevContext, `${suffix}.L`);

      const updatedPrev = [...prevContext];
      for (let i = 0; i < leftUnits.length; i++) {
        if (leftTargets[i]?.trim()) {
          updatedPrev.push({
            ...(leftUnits[i].speaker ? { speaker: leftUnits[i].speaker } : {}),
            source: leftUnits[i].cleanSource,
            target: leftTargets[i],
          });
        }
      }
      const rightPrev = this.config.contextWindow > 0 ? updatedPrev.slice(-this.config.contextWindow) : [];
      const rightTargets = await translateSlice(rightUnits, rightPrev, `${suffix}.R`);
      return [...leftTargets, ...rightTargets];
    };

    const targets = await translateSlice(packet.units, packet.context.prevContext, '');
    return { targets, calls: totalCalls, usage: accUsage };
  }
}

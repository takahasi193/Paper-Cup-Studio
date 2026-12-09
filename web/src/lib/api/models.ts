/**
 * Model selection, provider API keys, thinking level, translator/Ollama, QA-enhance, and UI-localize config endpoints.
 */

import { apiRequest } from './client.js';
import type {
  ApiKeyDetectionMeta,
  LocalTranslatorProbeResult,
  ModelsState,
  OllamaStartResult,
  OllamaStatusResult,
  QaEnhanceConfig,
  QaEnhanceConfigState,
  ThinkingLevel,
  TranslatorConfigState,
  TranslatorConfigUpdatePayload,
  TranslatorConfigUpdateResponse,
  UiLocalizeConfig,
  UiLocalizeConfigState,
} from './types.js';

export function fetchModels(signal?: AbortSignal): Promise<ModelsState> {
  return apiRequest('/api/models', 'Failed to load models', { signal });
}

export function selectModel(model: string): Promise<ModelsState & { ok: boolean }> {
  return apiRequest('/api/models/select', 'Failed to switch model', {
    method: 'POST',
    body: { model },
  });
}

export function updateProviderApiKey(
  provider: string,
  apiKey: string,
  customModel?: string,
  options?: { useStored?: boolean; baseUrl?: string; clear?: boolean }
): Promise<ModelsState & ApiKeyDetectionMeta & { ok: boolean }> {
  return apiRequest('/api/models/key', 'Failed to update API key', {
    method: 'POST',
    body: {
      provider,
      apiKey,
      ...(customModel ? { customModel } : {}),
      ...(options?.useStored ? { useStored: true } : {}),
      ...(options?.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options?.clear ? { clear: true } : {}),
    },
  });
}

export function updateThinkingLevel(
  thinkingLevel: ThinkingLevel
): Promise<ModelsState & { ok: boolean }> {
  return apiRequest('/api/models/thinking', 'Failed to update thinking level', {
    method: 'POST',
    body: { thinkingLevel },
  });
}

export function fetchTranslatorConfig(signal?: AbortSignal): Promise<TranslatorConfigState> {
  return apiRequest('/api/translator/config', 'Failed to load translator configuration', { signal });
}

export function updateTranslatorConfig(
  payload: TranslatorConfigUpdatePayload
): Promise<TranslatorConfigUpdateResponse> {
  return apiRequest('/api/translator/config', 'Failed to update translator configuration', {
    method: 'POST',
    body: payload,
  });
}

export function probeLocalTranslator(
  baseUrl: string,
  options?: string | { apiKey?: string; ollamaPath?: string; autoStartOllama?: boolean; concurrency?: number }
): Promise<LocalTranslatorProbeResult> {
  const opts = typeof options === 'string' ? { apiKey: options } : options || {};
  return apiRequest('/api/translator/probe', 'Failed to probe local translator endpoint', {
    method: 'POST',
    body: {
      baseUrl,
      ...(opts.apiKey !== undefined && opts.apiKey.trim() ? { apiKey: opts.apiKey.trim() } : {}),
      ...(opts.ollamaPath !== undefined ? { ollamaPath: opts.ollamaPath } : {}),
      ...(opts.autoStartOllama !== undefined ? { autoStartOllama: opts.autoStartOllama } : {}),
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
    },
  });
}

export function pickOllamaBinary(
  initialPath?: string
): Promise<{ ok: boolean; canceled: boolean; path: string | null }> {
  return apiRequest('/api/translator/ollama/pick', 'Failed to pick Ollama executable', {
    method: 'POST',
    body: initialPath ? { initialPath } : {},
  });
}

export function fetchLocalOllamaStatus(
  params?: { baseUrl?: string; ollamaPath?: string },
  signal?: AbortSignal
): Promise<OllamaStatusResult> {
  const search = new URLSearchParams();
  if (params?.baseUrl) search.set('baseUrl', params.baseUrl);
  if (params?.ollamaPath !== undefined) search.set('ollamaPath', params.ollamaPath);
  const qs = search.toString();
  return apiRequest(
    `/api/translator/ollama/status${qs ? `?${qs}` : ''}`,
    'Failed to query local Ollama status',
    { signal }
  );
}

export function startLocalOllama(payload?: {
  baseUrl?: string;
  ollamaPath?: string;
  concurrency?: number;
  forceRestart?: boolean;
}): Promise<OllamaStartResult> {
  return apiRequest('/api/translator/ollama/start', 'Failed to start local Ollama service', {
    method: 'POST',
    body: payload || {},
  });
}

export function fetchQaEnhanceConfig(signal?: AbortSignal): Promise<QaEnhanceConfigState> {
  return apiRequest('/api/qa-enhance/config', '读取翻译质量增强配置失败', { signal });
}

export function updateQaEnhanceConfig(
  payload: Partial<QaEnhanceConfig>
): Promise<QaEnhanceConfigState & { ok: boolean }> {
  return apiRequest('/api/qa-enhance/config', '保存翻译质量增强配置失败', {
    method: 'POST',
    body: payload,
  });
}

export function fetchUiLocalizeConfig(signal?: AbortSignal): Promise<UiLocalizeConfigState> {
  return apiRequest('/api/ui-localize/config', '读取 UI 美术汉化配置失败', { signal });
}

export function updateUiLocalizeConfig(
  payload: Partial<UiLocalizeConfig>
): Promise<UiLocalizeConfigState & { ok: boolean }> {
  return apiRequest('/api/ui-localize/config', '保存 UI 美术汉化配置失败', {
    method: 'POST',
    body: payload,
  });
}

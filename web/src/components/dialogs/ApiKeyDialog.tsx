import * as React from 'react';
import { Check, CircleAlert, Eye, EyeOff, KeyRound, Sparkles, Trash2 } from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog.js';
import { ModelsState, ProviderStatusInfo, updateProviderApiKey } from '@/lib/api.js';
import { cn } from '@/lib/utils.js';

interface ApiKeyDialogProps {
  isOpen: boolean;
  onClose: () => void;
  providers: ProviderStatusInfo[];
  currentModel: string | null;
  busy?: boolean;
  onModelsUpdated: (state: ModelsState) => void;
}

const FALLBACK_PROVIDERS: ProviderStatusInfo[] = (
  [
    ['google', 'Google AI Studio (Gemini)', 'GEMINI_API_KEY'],
    ['anthropic', 'Anthropic (Claude)', 'ANTHROPIC_API_KEY'],
    ['openai', 'OpenAI', 'OPENAI_API_KEY'],
    ['deepseek', 'DeepSeek', 'DEEPSEEK_API_KEY'],
    ['openrouter', 'OpenRouter', 'OPENROUTER_API_KEY'],
    ['xai', 'xAI (Grok)', 'XAI_API_KEY'],
    ['modelscope', 'ModelScope (魔搭)', 'MODELSCOPE_API_KEY'],
    ['volcengine', '火山方舟 (Volcengine Ark)', 'ARK_API_KEY'],
    ['siliconflow', 'SiliconFlow (硅基流动)', 'SILICONFLOW_API_KEY'],
    [
      'magpie',
      'Magpie (本地网关)',
      'MAGPIE_API_KEY',
      {
        supportsBaseUrl: true,
        baseUrl: 'http://127.0.0.1:3425/v1',
        defaultBaseUrl: 'http://127.0.0.1:3425/v1',
        apiKeyOptional: true,
        hasApiKey: false,
      },
    ],
    ['groq', 'Groq', 'GROQ_API_KEY'],
    ['moonshotai', 'Moonshot (Kimi)', 'MOONSHOT_API_KEY'],
    ['minimax', 'MiniMax', 'MINIMAX_API_KEY'],
  ] as ReadonlyArray<[string, string, string, Partial<ProviderStatusInfo>?]>
).map(([id, name, envVar, extra]) => ({
  id,
  name,
  envVar,
  configured: false,
  source: null,
  modelCount: 0,
  ...extra,
}));

const QUICK_PROVIDER_COUNT = 10;

const QUICK_PROVIDER_SHORT_NAMES: Record<string, string> = {
  google: 'Google AI Studio',
  modelscope: 'ModelScope',
  volcengine: '火山方舟',
  siliconflow: '硅基流动',
  moonshotai: 'Moonshot',
};

const CUSTOM_MODEL_FIELD_META: Record<string, { label: string; placeholder: string }> = {
  modelscope: {
    label: '自定义模型 ID（可选）',
    placeholder: '如 Qwen/Qwen3.8-Flash-Next 或 deepseek-ai/DeepSeek-V4.1-Flash',
  },
  volcengine: {
    label: '自定义模型 / 接入点 ID（可选）',
    placeholder: '如 doubao-seed-2-0-pro-260215 或 ep-xxxxxxxx-xxxxx',
  },
  siliconflow: {
    label: '自定义模型 ID（可选）',
    placeholder: '如 deepseek-ai/DeepSeek-V3.2 或 Qwen/Qwen3-32B',
  },
};

const FIELD_CLS =
  'h-9 w-full rounded-xl border border-field bg-well px-3 font-mono text-[0.8125rem] text-ink placeholder:text-ink-3 transition-colors focus:border-string focus:outline-none';
const QUICK_PILL_CLS =
  'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer';

const getProviderShortName = (provider?: ProviderStatusInfo): string =>
  provider ? (QUICK_PROVIDER_SHORT_NAMES[provider.id] ?? provider.name.split(' ')[0]) : '';

function validateGatewayBaseUrl(rawUrl: string, providerLabel: string, exampleUrl: string): string {
  const trimmed = rawUrl.trim();
  const hint = exampleUrl ? `，例如 ${exampleUrl}` : '';
  if (!trimmed) return `请输入 ${providerLabel} 网关地址${hint}。`;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? ''
      : `网关地址需以 http:// 或 https:// 开头${hint}。`;
  } catch {
    return `网关地址格式无效，请输入完整 URL${hint}。`;
  }
}

function resolveInitialActiveBadge(
  providers: ProviderStatusInfo[],
  currentModel: string | null
): ProviderStatusInfo | undefined {
  const currentProvider = currentModel?.split('/')[0];
  if (currentProvider) {
    const found = providers.find((p) => p.id === currentProvider && p.configured);
    if (found) return found;
  }
  return providers.find((p) => p.configured) ?? providers.find((p) => p.savedLocally);
}

function formatSourceLabel(provider?: ProviderStatusInfo): string {
  if (!provider?.configured) return provider?.savedLocally ? '本地已保存 · 未启用' : '未配置';
  return provider.source === 'runtime'
    ? '已配置 · 运行时'
    : provider.source === 'stored'
      ? '已配置 · 本地持久'
      : '已配置 · 环境变量';
}

export function ApiKeyDialog({
  isOpen,
  onClose,
  providers,
  currentModel,
  busy = false,
  onModelsUpdated,
}: ApiKeyDialogProps) {
  const inputRef = React.useRef<HTMLInputElement>(null);
  const baseUrlInputRef = React.useRef<HTMLInputElement>(null);
  const closeTimerRef = React.useRef<number | null>(null);
  const uid = React.useId();
  const ids = {
    provider: `${uid}-p`,
    baseUrl: `${uid}-u`,
    baseUrlHint: `${uid}-uh`,
    baseUrlErr: `${uid}-ue`,
    key: `${uid}-k`,
    customModel: `${uid}-cm`,
    hint: `${uid}-h`,
    error: `${uid}-e`,
  };

  const availableProviders = providers.length > 0 ? providers : FALLBACK_PROVIDERS;
  const quickProviders = availableProviders.slice(0, QUICK_PROVIDER_COUNT);

  const [selectedProvider, setSelectedProvider] = React.useState<string>('auto');
  const [baseUrl, setBaseUrl] = React.useState('');
  const [baseUrlTouched, setBaseUrlTouched] = React.useState(false);
  const [baseUrlError, setBaseUrlError] = React.useState('');
  const [apiKey, setApiKey] = React.useState('');
  const [connectKeyless, setConnectKeyless] = React.useState(false);
  const [customModel, setCustomModel] = React.useState('');
  const [showKey, setShowKey] = React.useState(false);
  const [error, setError] = React.useState('');
  const [statusMessage, setStatusMessage] = React.useState('');
  const [saving, setSaving] = React.useState(false);

  const clearCloseTimer = React.useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => clearCloseTimer, [clearCloseTimer]);

  const clearTransientFields = React.useCallback(() => {
    clearCloseTimer();
    setCustomModel('');
    setConnectKeyless(false);
    setError('');
    setBaseUrlError('');
    setBaseUrlTouched(false);
    setStatusMessage('');
  }, [clearCloseTimer]);

  const syncProviderFields = React.useCallback(
    (nextProviderId: string) => {
      clearTransientFields();
      setSelectedProvider(nextProviderId);
      const target = availableProviders.find((p) => p.id === nextProviderId);
      if (target?.supportsBaseUrl) setBaseUrl(target.baseUrl || target.defaultBaseUrl || '');
    },
    [availableProviders, clearTransientFields]
  );

  React.useEffect(() => {
    if (isOpen) {
      clearTransientFields();
      setApiKey('');
      setShowKey(false);
      setSelectedProvider('auto');
      const firstGateway = availableProviders.find((p) => p.supportsBaseUrl);
      setBaseUrl(firstGateway?.baseUrl || firstGateway?.defaultBaseUrl || '');
    } else {
      clearCloseTimer();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearCloseTimer, clearTransientFields, isOpen]);

  React.useEffect(() => {
    if (selectedProvider !== 'auto' && !availableProviders.some((p) => p.id === selectedProvider)) {
      setSelectedProvider('auto');
    }
  }, [availableProviders, selectedProvider]);

  const isAutoMode = selectedProvider === 'auto';
  const activeProvider = isAutoMode
    ? resolveInitialActiveBadge(availableProviders, currentModel)
    : availableProviders.find((p) => p.id === selectedProvider) ?? availableProviders[0];
  const activeLabel = activeProvider?.name || selectedProvider;
  const activeShortName = getProviderShortName(activeProvider) || selectedProvider;
  const supportsBaseUrl = !isAutoMode && Boolean(activeProvider?.supportsBaseUrl);
  const defaultBaseUrl = activeProvider?.defaultBaseUrl || '';
  const isOptionalKey = !isAutoMode && Boolean(activeProvider?.apiKeyOptional);
  const canUseStored = !isAutoMode && Boolean(activeProvider?.savedLocally);
  const hasSavedSecretKey = Boolean(canUseStored && (!isOptionalKey || activeProvider?.hasApiKey));
  const canSubmitWithoutKey = isOptionalKey || canUseStored;
  const disabled = saving || busy;

  const customModelMeta = isAutoMode
    ? undefined
    : CUSTOM_MODEL_FIELD_META[selectedProvider] ??
      (supportsBaseUrl
        ? { label: '自定义模型 ID（可选）', placeholder: '留空自动拉取 /v1/models，或手填具体模型 ID' }
        : undefined);

  const keyFormatHint = isAutoMode
    ? apiKey.trim()
      ? '已输入密钥 · 保存时将由服务端自动探测归属网关并同步当前受支持的对话模型'
      : '粘贴任意厂商 API Key 后点击保存，系统将由服务端自动识别提供商、过滤不可用模型并加载当前受支持的对话模型；密钥将持久保存于本机 ~/.papercup/auth.json，重启后自动恢复。'
    : isOptionalKey
      ? hasSavedSecretKey
        ? connectKeyless
          ? `将以无密钥模式连接 ${activeLabel}（不沿用本地已保存令牌）。`
          : `已检测到本地保存的 ${activeShortName} 访问令牌（~/.papercup/auth.json），留空沿用当前令牌并刷新模型，或输入新令牌覆盖。`
        : `${activeLabel} 默认无需密钥，可直接留空点击连接；若网关已启用鉴权令牌，请在此填写并自动持久保存。`
      : canUseStored
        ? `手动指定 ${activeLabel} · 已检测到本地持久化密钥（~/.papercup/auth.json），留空可直接启用/刷新模型，或输入新密钥覆盖`
        : `手动指定 ${activeLabel} · 保存时将校验密钥并持久保存至本机（~/.papercup/auth.json），重启后自动恢复`;

  const keyPlaceholder = isAutoMode
    ? '直接粘贴 Gemini / Claude / OpenAI / DeepSeek / OpenRouter 等 Key…'
    : isOptionalKey
      ? hasSavedSecretKey && !connectKeyless
        ? '已本地保存令牌（留空沿用当前令牌，或输入新令牌覆盖）…'
        : `本地网关默认可留空；若已开启鉴权请填写 ${activeShortName} 令牌…`
      : canUseStored
        ? activeProvider?.configured
          ? '已本地保存（留空直接刷新模型，或输入新密钥覆盖）…'
          : '已本地保存（留空直接启用该厂商，或输入新密钥覆盖）…'
        : activeProvider?.configured
          ? '输入新密钥以覆盖…'
          : '粘贴 API Key…';

  const submitLabel = isAutoMode
    ? '自动识别并保存'
    : isOptionalKey
      ? !apiKey.trim() &&
        !connectKeyless &&
        activeProvider?.configured &&
        baseUrl.trim().replace(/\/+$/, '') === (activeProvider.baseUrl || defaultBaseUrl).replace(/\/+$/, '')
        ? `刷新 ${activeShortName} 模型`
        : '连接并拉取模型'
      : !apiKey.trim() && canUseStored
        ? activeProvider?.configured
          ? '刷新模型'
          : '启用已保存密钥'
        : '保存并刷新模型';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = apiKey.trim();
    const trimmedBaseUrl = baseUrl.trim();

    if (supportsBaseUrl) {
      const urlErr = validateGatewayBaseUrl(trimmedBaseUrl, activeShortName, defaultBaseUrl);
      if (urlErr) {
        setBaseUrlError(urlErr);
        setBaseUrlTouched(true);
        setError('');
        setStatusMessage('');
        baseUrlInputRef.current?.focus();
        return;
      }
      setBaseUrlError('');
    }

    const useStored = !isAutoMode && !trimmed && hasSavedSecretKey && !(isOptionalKey && connectKeyless);
    if (!trimmed && !canSubmitWithoutKey) {
      setError('请输入 API Key。');
      setStatusMessage('');
      inputRef.current?.focus();
      return;
    }
    clearCloseTimer();
    setError('');
    setStatusMessage(
      isOptionalKey
        ? `正在连接 ${activeLabel} (${trimmedBaseUrl}) 并拉取可用模型…`
        : useStored
          ? `正在使用本地保存的 ${activeLabel} 凭据同步模型…`
          : isAutoMode
            ? '正在自动识别密钥归属并拉取可用模型…'
            : '正在校验密钥并同步受支持模型…'
    );
    setSaving(true);
    try {
      const updated = await updateProviderApiKey(
        selectedProvider,
        useStored ? '' : trimmed,
        !isAutoMode && customModel.trim() ? customModel.trim() : undefined,
        { ...(useStored ? { useStored: true } : {}), ...(supportsBaseUrl ? { baseUrl: trimmedBaseUrl } : {}) }
      );
      onModelsUpdated(updated);
      setApiKey('');
      setCustomModel('');

      const providerLabel = updated.detectedProviderName || updated.detectedProvider || selectedProvider;
      const liveText =
        typeof updated.liveModelCount === 'number'
          ? `已加载 ${updated.liveModelCount} 个可用模型${updated.filteredOutCount ? `（已过滤 ${updated.filteredOutCount} 个过时/非对话模型）` : ''}`
          : `共 ${updated.models.length} 个可用模型`;
      setStatusMessage(`已启用 ${providerLabel} · ${liveText}`);

      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        onClose();
      }, 650);
    } catch (err: unknown) {
      setStatusMessage('');
      setError(err instanceof Error ? err.message : '保存 API Key 失败');
      (supportsBaseUrl ? baseUrlInputRef : inputRef).current?.focus();
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async () => {
    if (isAutoMode) return;
    clearCloseTimer();
    setError('');
    setBaseUrlError('');
    setStatusMessage('');
    setSaving(true);
    try {
      const updated = await updateProviderApiKey(selectedProvider, '', undefined, { clear: true });
      onModelsUpdated(updated);
      setApiKey('');
      setCustomModel('');
      if (supportsBaseUrl) {
        setBaseUrl(defaultBaseUrl);
        setBaseUrlTouched(false);
      }
      setStatusMessage(
        isOptionalKey
          ? `已清除 ${activeLabel} 的本地连接配置`
          : activeProvider?.savedLocally
            ? `已清除 ${activeLabel} 的本地持久化密钥`
            : `已清除 ${activeLabel} 密钥`
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '清除 API Key 失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title="API Key 与模型同步"
      icon={<KeyRound className="size-4 text-string" aria-hidden="true" />}
    >
      <form method="post" onSubmit={handleSubmit} noValidate className="space-y-4 p-5">
        {error && (
          <div id={ids.error} role="alert" className="flex items-start gap-2 rounded-xl border border-danger/35 bg-danger-soft px-3 py-2 text-xs leading-5 text-danger">
            <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {statusMessage && !error && (
          <div role="status" aria-live="polite" className="flex items-center gap-2 rounded-xl border border-ok/35 bg-ok-soft px-3 py-2 text-xs leading-5 text-ok">
            {saving ? <progress className="pc-spinner text-ok" aria-hidden="true" /> : <Check className="size-4 shrink-0" aria-hidden="true" />}
            <span>{statusMessage}</span>
          </div>
        )}

        <div className="flex flex-wrap gap-1.5" role="group" aria-label="快速选择提供商或自动识别">
          <button
            type="button"
            disabled={disabled}
            aria-pressed={isAutoMode}
            onClick={() => syncProviderFields('auto')}
            className={cn(
              QUICK_PILL_CLS,
              isAutoMode ? 'border-string bg-string-soft text-string-ink' : 'border-line bg-canvas text-ink-2 hover:border-line-strong hover:text-ink'
            )}
          >
            <Sparkles className="size-3 shrink-0 text-string" aria-hidden="true" />
            <span>自动识别</span>
          </button>

          {quickProviders.map((provider) => {
            const active = provider.id === selectedProvider;
            return (
              <button
                key={provider.id}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onClick={() => syncProviderFields(provider.id)}
                className={cn(
                  QUICK_PILL_CLS,
                  active ? 'border-string bg-string-soft text-string-ink' : 'border-line bg-canvas text-ink-2 hover:border-line-strong hover:text-ink'
                )}
              >
                {provider.configured ? (
                  <Check className="size-3 shrink-0 text-ok" aria-hidden="true" />
                ) : provider.savedLocally ? (
                  <KeyRound className="size-3 shrink-0 text-string" aria-hidden="true" />
                ) : (
                  <span className="size-1.5 shrink-0 rounded-full bg-ink-3/50" aria-hidden="true" />
                )}
                <span>{getProviderShortName(provider)}</span>
              </button>
            );
          })}
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={ids.provider} className="text-xs font-medium text-ink-2">提供商识别模式</label>
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium',
                activeProvider?.configured
                  ? 'border-ok/35 bg-ok-soft text-ok'
                  : activeProvider?.savedLocally
                    ? 'border-string/35 bg-string-soft text-string-ink'
                    : 'border-line bg-canvas text-ink-3'
              )}
            >
              {activeProvider?.configured ? (
                <Check className="size-3" aria-hidden="true" />
              ) : activeProvider?.savedLocally ? (
                <KeyRound className="size-3" aria-hidden="true" />
              ) : null}
              {isAutoMode && activeProvider?.configured
                ? `当前：${getProviderShortName(activeProvider)}`
                : isAutoMode && activeProvider?.savedLocally
                  ? `本地已存：${getProviderShortName(activeProvider)}`
                  : formatSourceLabel(activeProvider)}
            </span>
          </div>
          <select
            id={ids.provider}
            name="provider"
            value={selectedProvider}
            disabled={disabled}
            onChange={(e) => syncProviderFields(e.target.value)}
            className="pc-select h-9 w-full rounded-xl border border-field bg-well px-3 text-[0.8125rem] font-medium text-ink cursor-pointer"
          >
            <option value="auto">自动识别提供商（推荐 · 仅加载当前可用模型）</option>
            {availableProviders.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name}
                {provider.modelCount > 0 ? ` (${provider.modelCount})` : ''}
                {provider.configured ? ' ✓' : provider.savedLocally ? '（已保存）' : ''}
              </option>
            ))}
          </select>
        </div>

        {supportsBaseUrl && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={ids.baseUrl} className="block text-xs font-medium text-ink-2">
                本地网关地址 (Base URL)
                <span className="ml-1 text-string-ink" aria-hidden="true">*</span>
              </label>
              {baseUrl.trim() !== defaultBaseUrl && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    setBaseUrl(defaultBaseUrl);
                    setBaseUrlError('');
                    setBaseUrlTouched(false);
                  }}
                  className="text-[11px] font-medium text-string-ink underline-offset-2 hover:underline disabled:opacity-45 cursor-pointer"
                >
                  恢复默认
                </button>
              )}
            </div>
            <p id={ids.baseUrlHint} className="text-[11px] leading-4 text-ink-3">
              默认 {defaultBaseUrl}，兼容 OpenAI 协议（/v1/models 与 /v1/chat/completions），可按本地端口自定义。
            </p>
            <input
              ref={baseUrlInputRef}
              id={ids.baseUrl}
              name="baseUrl"
              type="url"
              inputMode="url"
              value={baseUrl}
              onChange={(e) => {
                const nextVal = e.target.value;
                setBaseUrl(nextVal);
                setBaseUrlTouched(true);
                if (
                  isOptionalKey &&
                  hasSavedSecretKey &&
                  activeProvider?.baseUrl &&
                  nextVal.trim().replace(/\/+$/, '') !== activeProvider.baseUrl.replace(/\/+$/, '')
                ) {
                  setConnectKeyless(true);
                }
                if (baseUrlError) setBaseUrlError('');
                if (error) setError('');
              }}
              onBlur={() => {
                if (baseUrlTouched) setBaseUrlError(validateGatewayBaseUrl(baseUrl, activeShortName, defaultBaseUrl));
              }}
              disabled={disabled}
              required
              autoComplete="url"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="next"
              aria-invalid={baseUrlError ? 'true' : 'false'}
              aria-describedby={baseUrlError ? `${ids.baseUrlHint} ${ids.baseUrlErr}` : ids.baseUrlHint}
              placeholder={defaultBaseUrl}
              className={cn(
                'h-9 w-full rounded-xl border bg-well px-3 font-mono text-[0.8125rem] text-ink placeholder:text-ink-3 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-string-ink',
                baseUrlError ? 'border-danger focus:border-danger' : 'border-field focus:border-string'
              )}
            />
            {baseUrlError && (
              <p id={ids.baseUrlErr} className="flex items-start gap-1.5 text-[11px] leading-4 text-danger">
                <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>{baseUrlError}</span>
              </p>
            )}
          </div>
        )}

        <div className="space-y-1.5">
          <label htmlFor={ids.key} className="block text-xs font-medium text-ink-2">
            {isAutoMode
              ? 'API Key（自动探测厂商与最新模型）'
              : isOptionalKey
                ? `API Key（可选${activeProvider?.envVar ? ` · ${activeProvider.envVar}` : ''}）`
                : activeProvider?.envVar || 'API Key'}
            {!canSubmitWithoutKey && <span className="ml-1 text-string-ink" aria-hidden="true">*</span>}
          </label>
          <div className="relative flex items-center">
            <input
              ref={inputRef}
              id={ids.key}
              name="apiKey"
              type={showKey ? 'text' : 'password'}
              value={apiKey}
              disabled={disabled}
              onChange={(e) => {
                setApiKey(e.target.value);
                if (e.target.value.trim()) setConnectKeyless(false);
                if (error) setError('');
              }}
              data-autofocus=""
              required={!canSubmitWithoutKey}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="done"
              aria-invalid={error ? 'true' : 'false'}
              aria-describedby={error ? `${ids.hint} ${ids.error}` : ids.hint}
              placeholder={keyPlaceholder}
              className="h-9 w-full rounded-xl border border-field bg-well pr-10 pl-3 font-mono text-[0.8125rem] text-ink placeholder:text-ink-3 transition-colors focus:border-string focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
            />
            <button
              type="button"
              disabled={disabled}
              onClick={() => setShowKey((v) => !v)}
              aria-pressed={showKey}
              aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
              className="absolute right-1 inline-flex size-7 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-sheet hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
            >
              {showKey ? <EyeOff className="size-3.5" aria-hidden="true" /> : <Eye className="size-3.5" aria-hidden="true" />}
            </button>
          </div>
          {isOptionalKey && hasSavedSecretKey && !apiKey.trim() && (
            <label className="pc-checkbox-label flex items-center gap-2 pt-0.5 text-[11px] text-ink-2">
              <input
                type="checkbox"
                checked={connectKeyless}
                disabled={disabled}
                onChange={(e) => setConnectKeyless(e.target.checked)}
                className="size-3.5 shrink-0"
              />
              <span>无密钥直连（不使用已保存令牌）</span>
            </label>
          )}
          <p id={ids.hint} className="text-[11px] leading-4 text-ink-3">{keyFormatHint}</p>
        </div>

        {customModelMeta && (
          <div className="space-y-1.5">
            <label htmlFor={ids.customModel} className="block text-xs font-medium text-ink-2">
              {customModelMeta.label}
            </label>
            <input
              id={ids.customModel}
              name="customModel"
              type="text"
              value={customModel}
              onChange={(e) => setCustomModel(e.target.value)}
              disabled={disabled}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={customModelMeta.placeholder}
              className={FIELD_CLS}
            />
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
          <div>
            {!isAutoMode && (activeProvider?.configured || activeProvider?.savedLocally) && (
              <button
                type="button"
                onClick={() => void handleClearKey()}
                disabled={disabled}
                className="inline-flex items-center gap-1.5 rounded-xl border border-danger/35 px-3 py-1.5 text-xs font-medium text-danger transition-colors hover:bg-danger-soft disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                <span>{isOptionalKey ? '清除本地配置' : activeProvider?.savedLocally ? '清除本地密钥' : '清除密钥'}</span>
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="inline-flex items-center justify-center rounded-xl border border-line px-3.5 py-1.5 text-[0.8125rem] font-medium text-ink-2 transition-colors hover:bg-well hover:text-ink disabled:opacity-45 cursor-pointer"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={disabled}
              className="inline-flex items-center gap-1.5 rounded-xl bg-string px-4 py-1.5 text-[0.8125rem] font-medium text-on-string transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
            >
              {saving && <progress className="pc-spinner text-on-string" aria-hidden="true" />}
              <span>{submitLabel}</span>
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}

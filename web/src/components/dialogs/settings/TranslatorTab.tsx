import * as React from 'react';
import { CircleAlert, Cpu, FolderOpen, Play, RefreshCw, RotateCw } from 'lucide-react';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import {
  fetchLocalOllamaStatus,
  pickOllamaBinary,
  probeLocalTranslator,
  startLocalOllama,
  updateTranslatorConfig,
  type LocalEndpointPresetInfo,
  type LocalMtPreset,
  type OllamaStatusResult,
  type TranslatorConfigState,
  type TranslatorConfigUpdateResponse,
  type TranslatorMode,
} from '@/lib/api.js';
import { cn } from '@/lib/utils.js';
import { SettingsCheckboxRow, SettingsFeedbackBanner, SettingsSaveButton } from './SettingsShared.js';

function parseHttpUrl(rawUrl: string): URL | null {
  try {
    const u = new URL(rawUrl.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

export function isLoopbackHttpUrl(rawUrl: string): boolean {
  const u = parseHttpUrl(rawUrl);
  if (!u) return false;
  const host = u.hostname.trim().toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

export function isDefaultLocalOllamaUrl(rawUrl: string): boolean {
  const u = parseHttpUrl(rawUrl);
  return Boolean(u && isLoopbackHttpUrl(rawUrl) && u.port === '11434');
}

function getUrlOriginSafe(rawUrl: string): string | null {
  try {
    return new URL(rawUrl.trim()).origin;
  } catch {
    return null;
  }
}

function parseConcurrency(raw: string): number | undefined {
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 1 && n <= 16 ? n : undefined;
}

function isTargetLocalOllama(url: string, matchedStatus: OllamaStatusResult | null, customPath: string): boolean {
  return (
    isDefaultLocalOllamaUrl(url) ||
    (isLoopbackHttpUrl(url) && (Boolean(matchedStatus?.isLocalTarget) || customPath.trim().length > 0))
  );
}

const FALLBACK_ENDPOINT_PRESETS: LocalEndpointPresetInfo[] = [
  { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  { id: 'magpie', name: 'Magpie', baseUrl: 'http://127.0.0.1:3425/v1' },
  { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
  { id: 'llamacpp', name: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080/v1' },
  { id: 'vllm', name: 'vLLM', baseUrl: 'http://127.0.0.1:8000/v1' },
];

const PRESET_OPTIONS = [
  { id: 'sakura', title: 'SakuraLLM', desc: '轻小说/Gal 术语表' },
  { id: 'hy-mt', title: 'HY-MT', desc: '混元翻译极简模板' },
  { id: 'plain-lines', title: '通用纯行', desc: 'TranslateGemma 等' },
] as const;

const INPUT_CLS =
  'h-10 rounded-xl border border-field bg-well px-3 font-mono text-[0.8125rem] text-ink placeholder:text-ink-3 transition-colors focus:border-string focus:outline-none';
const ACTION_BTN_CLS =
  'inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl border border-line-strong bg-sheet px-3 text-xs font-medium text-ink transition-colors hover:border-string hover:text-string-ink disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer';

type FieldErrors = { baseUrl: string; model: string; packetLines: string; concurrency: string };
const EMPTY_FIELD_ERRORS: FieldErrors = { baseUrl: '', model: '', packetLines: '', concurrency: '' };

export interface TranslatorTabProps {
  isOpen: boolean;
  onClose: () => void;
  translatorConfig: TranslatorConfigState | null;
  onTranslatorConfigUpdated: (state: TranslatorConfigUpdateResponse) => void;
  onOllamaSyncSeq?: (seq: number) => void;
  onShowToast?: (toast: Omit<ToastItem, 'id'>) => void;
  busy?: boolean;
}

export function TranslatorTab({
  isOpen,
  onClose,
  translatorConfig,
  onTranslatorConfigUpdated,
  onOllamaSyncSeq,
  onShowToast,
  busy = false,
}: TranslatorTabProps) {
  const uid = React.useId();
  const ids = {
    heading: `${uid}-hd`,
    baseUrl: `${uid}-url`,
    baseUrlHint: `${uid}-url-h`,
    baseUrlErr: `${uid}-url-e`,
    ollamaPath: `${uid}-opath`,
    ollamaPathHint: `${uid}-opath-h`,
    model: `${uid}-mod`,
    modelHint: `${uid}-mod-h`,
    modelErr: `${uid}-mod-e`,
    datalist: `${uid}-dl`,
    apiKey: `${uid}-key`,
    packetLines: `${uid}-pkt`,
    packetLinesErr: `${uid}-pkt-e`,
    concurrency: `${uid}-conc`,
    concurrencyErr: `${uid}-conc-e`,
  };

  const baseUrlInputRef = React.useRef<HTMLInputElement>(null);
  const modelInputRef = React.useRef<HTMLInputElement>(null);
  const packetLinesInputRef = React.useRef<HTMLInputElement>(null);
  const concurrencyInputRef = React.useRef<HTMLInputElement>(null);

  const [mode, setMode] = React.useState<TranslatorMode>('cloud_subagent');
  const [baseUrl, setBaseUrl] = React.useState('http://127.0.0.1:11434/v1');
  const [ollamaPath, setOllamaPath] = React.useState('');
  const [model, setModel] = React.useState('');
  const [apiKeyDraft, setApiKeyDraft] = React.useState('');
  const [clearApiKey, setClearApiKey] = React.useState(false);
  const [preset, setPreset] = React.useState<LocalMtPreset>('sakura');
  const [packetLinesText, setPacketLinesText] = React.useState('8');
  const [concurrencyText, setConcurrencyText] = React.useState('6');
  const [escalateFailedRows, setEscalateFailedRows] = React.useState(true);
  const [useTmCache, setUseTmCache] = React.useState(true);
  const [disableThinking, setDisableThinking] = React.useState(true);

  const [probedModels, setProbedModels] = React.useState<Array<{ id: string; name: string }>>([]);
  const [ollamaStatus, setOllamaStatus] = React.useState<OllamaStatusResult | null>(null);
  const [ollamaBusy, setOllamaBusy] = React.useState<'checking' | 'starting' | 'restarting' | null>(null);
  const [pickingOllamaPath, setPickingOllamaPath] = React.useState(false);
  const [probing, setProbing] = React.useState(false);
  const [savingTranslator, setSavingTranslator] = React.useState(false);
  const [statusMessage, setStatusMessage] = React.useState('');
  const [submitError, setSubmitError] = React.useState('');
  const [fieldErrors, setFieldErrors] = React.useState<FieldErrors>(EMPTY_FIELD_ERRORS);

  const setFieldError = (key: keyof FieldErrors, value: string) =>
    setFieldErrors((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));

  const wasOpenRef = React.useRef(false);
  const initializedForOpenRef = React.useRef(false);
  const latestRef = React.useRef({ isOpen, model, baseUrl, ollamaPath, concurrencyText, onOllamaSyncSeq });
  latestRef.current = { isOpen, model, baseUrl, ollamaPath, concurrencyText, onOllamaSyncSeq };
  const autoBootstrappedRef = React.useRef(false);
  const ollamaOpSeqRef = React.useRef(0);

  React.useEffect(() => {
    const justOpened = isOpen && !wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (!isOpen) {
      initializedForOpenRef.current = false;
      autoBootstrappedRef.current = false;
      ollamaOpSeqRef.current += 1;
      setOllamaBusy(null);
      return;
    }

    if (justOpened) {
      initializedForOpenRef.current = false;
      autoBootstrappedRef.current = false;
      setOllamaBusy(null);
      setOllamaStatus(null);
      setApiKeyDraft('');
      setClearApiKey(false);
      setStatusMessage('');
      setSubmitError('');
      setFieldErrors(EMPTY_FIELD_ERRORS);
    }

    const g = translatorConfig?.global;
    if (g && !initializedForOpenRef.current) {
      initializedForOpenRef.current = true;
      setMode(g.mode);
      setBaseUrl(g.baseUrl || 'http://127.0.0.1:11434/v1');
      setOllamaPath(g.ollamaPath || '');
      setModel(g.model || '');
      setPreset(g.preset);
      setPacketLinesText(String(g.packetLines));
      setConcurrencyText(String(g.concurrency));
      setEscalateFailedRows(g.escalateFailedRows);
      setUseTmCache(g.useTmCache);
      setDisableThinking(g.disableThinking);
    }
  }, [isOpen, translatorConfig]);

  const endpointPresets =
    translatorConfig?.endpointPresets && translatorConfig.endpointPresets.length > 0
      ? translatorConfig.endpointPresets
      : FALLBACK_ENDPOINT_PRESETS;

  const isLoopbackTarget = isLoopbackHttpUrl(baseUrl);
  const isDefaultOllamaTarget = isDefaultLocalOllamaUrl(baseUrl);
  const currentOrigin = getUrlOriginSafe(baseUrl);
  const matchedOllamaStatus =
    ollamaStatus && currentOrigin && ollamaStatus.origin === currentOrigin ? ollamaStatus : null;
  const isLocalOllamaTarget = isTargetLocalOllama(baseUrl, matchedOllamaStatus, ollamaPath);
  const anyOllamaControlBusy = probing || savingTranslator || busy || pickingOllamaPath || ollamaBusy !== null;

  React.useEffect(() => {
    if (!isOpen || mode !== 'local_mt' || !isLoopbackTarget || isDefaultOllamaTarget) return undefined;
    const targetUrl = baseUrl.trim();
    const targetPath = ollamaPath.trim();
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchLocalOllamaStatus({ baseUrl: targetUrl, ollamaPath: targetPath }, controller.signal)
        .then((st) => {
          if (controller.signal.aborted || !latestRef.current.isOpen) return;
          if (getUrlOriginSafe(latestRef.current.baseUrl) === getUrlOriginSafe(targetUrl)) setOllamaStatus(st);
        })
        .catch(() => {});
    }, 320);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [baseUrl, isDefaultOllamaTarget, isLoopbackTarget, isOpen, mode, ollamaPath]);

  const applyDetectedModels = React.useCallback(
    (nextModels: Array<{ id: string; name: string }>, suggested: string | null, prefixMessage?: string) => {
      setProbedModels(nextModels);
      if (nextModels.length === 0) {
        setStatusMessage(
          prefixMessage
            ? `${prefixMessage} 尚未检测到任何本地模型，请先通过 ollama pull 下载后再探测。`
            : '已连接 Ollama 服务，但当前未检测到任何已下载的本地模型。'
        );
        return;
      }
      const autoPick = suggested || nextModels[0]?.id || '';
      const prefix = prefixMessage ? `${prefixMessage} ` : '';
      if (!latestRef.current.model.trim() && autoPick) {
        setModel(autoPick);
        setFieldError('model', '');
        setStatusMessage(`${prefix}已检测到 ${nextModels.length} 个本地模型，并自动填入：${autoPick}。`);
      } else {
        setStatusMessage(`${prefix}已检测到 ${nextModels.length} 个本地模型。`);
      }
    },
    []
  );

  const launchOllamaAndApply = React.useCallback(
    async (
      params: { baseUrl: string; ollamaPath: string; concurrency: number; forceRestart: boolean },
      opSeq: number,
      fallbackErr: string,
      isCancelled?: () => boolean
    ) => {
      const res = await startLocalOllama(params);
      if (typeof res.ollamaSync?.syncSeq === 'number') latestRef.current.onOllamaSyncSeq?.(res.ollamaSync.syncSeq);
      if (isCancelled?.() || !latestRef.current.isOpen || opSeq !== ollamaOpSeqRef.current) return;
      setOllamaStatus(res.status);
      if (res.ok) {
        applyDetectedModels(res.models, res.suggestedModel, res.ollamaSync.message);
      } else {
        setSubmitError(res.ollamaSync.message || fallbackErr);
        setStatusMessage('');
      }
    },
    [applyDetectedModels]
  );

  const runStartOrRestartOllama = React.useCallback(
    async (opts?: { baseUrlOverride?: string; ollamaPathOverride?: string; forceRestart?: boolean }) => {
      const targetUrl = (opts?.baseUrlOverride ?? latestRef.current.baseUrl).trim() || 'http://127.0.0.1:11434/v1';
      const targetPath = (opts?.ollamaPathOverride ?? latestRef.current.ollamaPath).trim();
      const conc = parseConcurrency(latestRef.current.concurrencyText) ?? 6;
      const restarting = Boolean(opts?.forceRestart);
      const opSeq = ++ollamaOpSeqRef.current;

      setSubmitError('');
      setOllamaBusy(restarting ? 'restarting' : 'starting');
      setStatusMessage(
        restarting
          ? `正在后台重启本机 Ollama 并应用最优参数（并发=${conc}，FA=1 / KV=q8_0 / CTX=2048；若原手动终端窗口退出属正常接管）…`
          : `正在后台自动启动本机 Ollama（并发=${conc}，FA=1 / KV=q8_0 / CTX=2048）并扫描本地模型…`
      );
      try {
        await launchOllamaAndApply(
          { baseUrl: targetUrl, ollamaPath: targetPath, concurrency: conc, forceRestart: restarting },
          opSeq,
          '自动启动本机 Ollama 失败，请检查 Ollama 程序路径。'
        );
      } catch (err) {
        if (!latestRef.current.isOpen || opSeq !== ollamaOpSeqRef.current) return;
        setSubmitError(err instanceof Error ? err.message : '启动本机 Ollama 服务失败');
        setStatusMessage('');
      } finally {
        if (opSeq === ollamaOpSeqRef.current) setOllamaBusy(null);
      }
    },
    [launchOllamaAndApply]
  );

  React.useEffect(() => {
    if (!isOpen || mode !== 'local_mt' || !isDefaultOllamaTarget || autoBootstrappedRef.current) return undefined;
    autoBootstrappedRef.current = true;
    const targetUrl = latestRef.current.baseUrl.trim() || 'http://127.0.0.1:11434/v1';
    const targetPath = latestRef.current.ollamaPath.trim();
    const opSeq = ++ollamaOpSeqRef.current;
    let cancelled = false;

    void (async () => {
      setOllamaBusy('checking');
      try {
        const st = await fetchLocalOllamaStatus({ baseUrl: targetUrl, ollamaPath: targetPath });
        if (cancelled || !latestRef.current.isOpen || opSeq !== ollamaOpSeqRef.current) return;
        setOllamaStatus(st);
        if (st.running) {
          applyDetectedModels(st.models, st.suggestedModel);
          return;
        }
        if (st.isLocalTarget && st.binaryPath) {
          setOllamaBusy('starting');
          setStatusMessage('检测到本机 Ollama 尚未运行，正在后台自动启动并拉取可用模型…');
          await launchOllamaAndApply(
            {
              baseUrl: targetUrl,
              ollamaPath: targetPath,
              concurrency: parseConcurrency(latestRef.current.concurrencyText) ?? 6,
              forceRestart: false,
            },
            opSeq,
            '自动拉起本机 Ollama 失败。',
            () => cancelled
          );
        }
      } catch {
        // Silent fallback: user can still inspect status / browse path / probe manually
      } finally {
        if (opSeq === ollamaOpSeqRef.current) setOllamaBusy(null);
      }
    })();

    return () => {
      cancelled = true;
      if (opSeq === ollamaOpSeqRef.current) setOllamaBusy(null);
    };
  }, [applyDetectedModels, isDefaultOllamaTarget, isOpen, launchOllamaAndApply, mode]);

  const handleBrowseOllamaPath = async () => {
    if (anyOllamaControlBusy) return;
    setSubmitError('');
    setPickingOllamaPath(true);
    let pickedPath: string | null = null;
    try {
      const res = await pickOllamaBinary(ollamaPath.trim() || ollamaStatus?.binaryPath || undefined);
      if (!res.canceled && res.path) pickedPath = res.path;
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : '打开本机文件选择器失败');
    } finally {
      setPickingOllamaPath(false);
    }
    if (pickedPath && latestRef.current.isOpen) {
      setOllamaPath(pickedPath);
      await runStartOrRestartOllama({ ollamaPathOverride: pickedPath, forceRestart: Boolean(ollamaStatus?.running) });
    }
  };

  const handleProbeEndpoint = async () => {
    const trimmedUrl = baseUrl.trim();
    if (!trimmedUrl || !parseHttpUrl(trimmedUrl)) {
      setFieldError('baseUrl', !trimmedUrl ? '请先填写本地模型端点 URL。' : '端点 URL 必须以 http:// 或 https:// 开头。');
      baseUrlInputRef.current?.focus();
      return;
    }

    setFieldError('baseUrl', '');
    setSubmitError('');
    setProbing(true);
    const willProbeLocalOllama = isTargetLocalOllama(trimmedUrl, matchedOllamaStatus, ollamaPath);
    setStatusMessage(
      willProbeLocalOllama && !ollamaStatus?.running
        ? '正在检查并自动拉起本机 Ollama 后探测模型…'
        : '正在探测本地端点可用模型…'
    );
    try {
      const res = await probeLocalTranslator(trimmedUrl, {
        apiKey: apiKeyDraft || undefined,
        ollamaPath: ollamaPath.trim(),
        autoStartOllama: true,
        concurrency: parseConcurrency(concurrencyText),
      });
      if (typeof res.ollamaSyncSeq === 'number') latestRef.current.onOllamaSyncSeq?.(res.ollamaSyncSeq);
      const note = res.ollamaAutoStarted
        ? `Ollama 已自动在后台启动${res.ollamaVersion ? ` (v${res.ollamaVersion})` : ''}。`
        : undefined;
      applyDetectedModels(res.models, res.suggestedModel ?? null, note);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : '探测本地端点失败');
      setStatusMessage('');
    } finally {
      if (isLoopbackHttpUrl(trimmedUrl)) {
        void fetchLocalOllamaStatus({ baseUrl: trimmedUrl, ollamaPath: ollamaPath.trim() })
          .then((st) => {
            if (latestRef.current.isOpen) setOllamaStatus(st);
          })
          .catch(() => undefined);
      }
      setProbing(false);
    }
  };

  const handleSaveTranslator = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError('');
    setStatusMessage('');

    const nextErrors: FieldErrors = { ...EMPTY_FIELD_ERRORS };
    let firstInvalid: HTMLInputElement | null = null;
    const trimmedUrl = baseUrl.trim();
    const trimmedModel = model.trim();
    const parsedPacket = Number(packetLinesText.trim());
    const parsedConcurrency = Number(concurrencyText.trim());

    if (mode === 'local_mt') {
      if (!trimmedUrl) {
        nextErrors.baseUrl = '本地翻译模式需要填写本地端点 URL。';
        firstInvalid ??= baseUrlInputRef.current;
      } else if (!parseHttpUrl(trimmedUrl)) {
        nextErrors.baseUrl = '请输入合法的 http:// 或 https:// 本地端点地址。';
        firstInvalid ??= baseUrlInputRef.current;
      }
      if (!trimmedModel) {
        nextErrors.model = '请填写或探测选择本地翻译模型 ID。';
        firstInvalid ??= modelInputRef.current;
      }
      if (!Number.isInteger(parsedPacket) || parsedPacket < 1 || parsedPacket > 50) {
        nextErrors.packetLines = '单包行数需为 1 到 50 之间的整数。';
        firstInvalid ??= packetLinesInputRef.current;
      }
      if (!Number.isInteger(parsedConcurrency) || parsedConcurrency < 1 || parsedConcurrency > 16) {
        nextErrors.concurrency = '本地并发通道需为 1 到 16 之间的整数。';
        firstInvalid ??= concurrencyInputRef.current;
      }
    }

    setFieldErrors(nextErrors);
    if (firstInvalid) {
      firstInvalid.focus();
      return;
    }

    const restartingLocalOllama = mode === 'local_mt' && isTargetLocalOllama(trimmedUrl, matchedOllamaStatus, ollamaPath);
    setSavingTranslator(true);
    setStatusMessage(
      restartingLocalOllama
        ? `正在保存配置并在后台重启本机 Ollama（并发=${parsedConcurrency}，FA=1 / KV=q8_0 / CTX=2048；若原手动终端窗口消失属正常后台接管）…`
        : '正在保存翻译引擎配置…'
    );
    try {
      const updated = await updateTranslatorConfig({
        mode,
        baseUrl: trimmedUrl,
        ...(mode === 'local_mt' ? { ollamaPath: ollamaPath.trim() } : {}),
        model: trimmedModel,
        ...(clearApiKey ? { clearApiKey: true } : apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
        preset,
        ...(mode === 'local_mt'
          ? { packetLines: parsedPacket, concurrency: parsedConcurrency, escalateFailedRows, useTmCache, disableThinking }
          : {}),
      });
      if (typeof updated.ollamaSync?.syncSeq === 'number') latestRef.current.onOllamaSyncSeq?.(updated.ollamaSync.syncSeq);
      onTranslatorConfigUpdated(updated);
      setApiKeyDraft('');
      setClearApiKey(false);

      if (updated.ollamaSync?.status === 'failed') {
        setSubmitError(`翻译配置已保存，但自动重启/拉起本机 Ollama 失败：${updated.ollamaSync.message}`);
        setStatusMessage('');
        return;
      }

      const toastPayload: Omit<ToastItem, 'id'> =
        updated.ollamaSync?.status === 'restarted' || updated.ollamaSync?.status === 'started'
          ? {
              tone: 'success',
              title: 'Ollama 后台服务已就绪，配置已生效',
              message: `模型 ${updated.effective.model || 'Ollama'} 正在后台托管运行${updated.ollamaSync.version ? `（v${updated.ollamaSync.version}）` : ''}，并发=${updated.ollamaSync.concurrency}（FA=1 / KV=q8_0 / CTX=2048）。`,
              durationMs: 7500,
            }
          : {
              tone: 'success',
              title: '翻译配置已生效',
              message:
                updated.effective.mode === 'local_mt'
                  ? `已切换至本地翻译模型：${updated.effective.model || '未命名'}（并发 ${updated.effective.concurrency}）`
                  : '已切换至默认云端 Subagent 批译模式。',
              durationMs: 6500,
            };

      setStatusMessage(`${toastPayload.title}：${toastPayload.message}`);
      if (onShowToast) {
        onShowToast(toastPayload);
        onClose();
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : '保存翻译配置失败');
      setStatusMessage('');
    } finally {
      setSavingTranslator(false);
    }
  };

  const formDisabled = savingTranslator || busy;

  return (
    <form
      aria-labelledby={ids.heading}
      onSubmit={(e) => void handleSaveTranslator(e)}
      noValidate
      className="space-y-4 border-t border-line pt-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 id={ids.heading} className="flex items-center gap-1.5 text-xs font-semibold text-ink-2">
          <Cpu className="size-3.5 text-string" aria-hidden="true" />
          <span>Translator 翻译引擎</span>
        </h3>
        {translatorConfig?.effective && (
          <span className="rounded-full border border-line bg-well px-2 py-0.5 font-mono text-[11px] text-ink-2">
            {translatorConfig.effective.mode === 'local_mt' ? '本地 MT' : '云端 Subagent'}
          </span>
        )}
      </div>

      {translatorConfig?.workspaceOverride && (
        <div className="rounded-xl border border-string/35 bg-string-soft/45 px-3 py-2 text-xs text-ink-2">
          当前工作区配置文件（<span className="font-mono">papercup.toml [vn.translator]</span>）正在覆盖全局设置，实际生效模式为{' '}
          <span className="font-mono font-medium text-ink">
            {translatorConfig.effective.mode === 'local_mt'
              ? `local_mt (${translatorConfig.effective.model || '未指定'})`
              : 'cloud_subagent'}
          </span>
          。
        </div>
      )}

      <fieldset className="space-y-2">
        <legend className="text-xs font-medium text-ink-2">翻译路由模式</legend>
        {(
          [
            ['cloud_subagent', '云端 Subagent（原有模式）', '由主模型同源的云端 Subagent 批译 JSONL，适合短篇或高质量一步到位'],
            ['local_mt', '本地翻译专用模型 + 确定性交接', '程序剥离/还原控制符与引号、TM 去重并投喂本地纯文本，仅 QA 失败行升舱云端'],
          ] as const
        ).map(([val, title, desc]) => (
          <label key={val} className="pc-radio-card">
            <input
              type="radio"
              name="translatorMode"
              value={val}
              checked={mode === val}
              disabled={formDisabled}
              onChange={() => {
                if (val === 'local_mt') autoBootstrappedRef.current = false;
                else setFieldErrors(EMPTY_FIELD_ERRORS);
                setMode(val);
                setSubmitError('');
              }}
              className="size-4 shrink-0"
            />
            <span className="flex flex-1 flex-col">
              <span className="text-[0.8125rem] font-medium text-ink">{title}</span>
              <span className="text-xs text-ink-3">{desc}</span>
            </span>
          </label>
        ))}
      </fieldset>

      {mode === 'local_mt' && (
        <div className="space-y-4 rounded-2xl border border-line bg-sheet/55 p-3.5">
          {isLocalOllamaTarget && (
            <div className="space-y-2 rounded-xl border border-line bg-well/75 p-3 text-xs">
              {ollamaBusy ? (
                <div className="flex items-center gap-2 text-ink">
                  <progress className="pc-spinner text-string" aria-hidden="true" />
                  <span className="font-medium">
                    {ollamaBusy === 'checking'
                      ? '正在检测本机 Ollama 服务与模型列表…'
                      : ollamaBusy === 'restarting'
                        ? '正在后台重启并接管 Ollama（原手动终端窗口消失属正常切换）…'
                        : '正在后台自动启动本机 Ollama 服务并扫描模型…'}
                  </span>
                </div>
              ) : ollamaStatus?.running ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="size-2 shrink-0 rounded-full bg-ok" aria-hidden="true" />
                    <span className="font-medium text-ink">本机 Ollama 后台运行中</span>
                    {ollamaStatus.version && (
                      <span className="rounded-full border border-line bg-sheet px-1.5 py-0.5 font-mono text-[10.5px] text-ink-2">
                        v{ollamaStatus.version}
                      </span>
                    )}
                    {ollamaStatus.managedByPaperCup && (
                      <span className="rounded-full border border-ok/35 bg-ok-soft px-1.5 py-0.5 text-[10.5px] font-medium text-ok">
                        Paper Cup 后台托管
                      </span>
                    )}
                    <span className="text-[11px] text-ink-3">
                      {probedModels.length > 0 ? `${probedModels.length} 个模型可用` : '暂无本地模型'}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={anyOllamaControlBusy}
                    onClick={() => void runStartOrRestartOllama({ forceRestart: true })}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-line-strong bg-sheet px-2 py-1 text-[11px] font-medium text-ink transition-colors hover:border-string hover:text-string-ink disabled:opacity-45 cursor-pointer"
                  >
                    <RotateCw className="size-3" aria-hidden="true" />
                    <span>重启服务</span>
                  </button>
                </div>
              ) : ollamaStatus && (!ollamaStatus.binaryPath || ollamaStatus.invalidCustomPath) ? (
                <div role="status" className="flex items-start gap-2 text-danger">
                  <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <div className="space-y-0.5">
                    <div className="font-medium">
                      {ollamaStatus.invalidCustomPath ? '指定的 Ollama 程序路径无效' : '未在本机检测到 Ollama 可执行文件'}
                    </div>
                    <p className="text-[11px] leading-4 text-ink-2">
                      {ollamaStatus.invalidCustomPath
                        ? '请重新点击下方「浏览…」选择正确的 ollama.exe，或清空路径以恢复自动检测。'
                        : '请先安装 Ollama，或在下方输入框填写 / 点击「浏览…」手动指定本机 ollama.exe 路径；选好后将自动后台拉起。'}
                    </p>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5 text-ink-2">
                    <span className="size-2 shrink-0 rounded-full bg-warn" aria-hidden="true" />
                    <span>本机 Ollama 未运行（探测或保存时将自动在后台启动）</span>
                  </div>
                  <button
                    type="button"
                    disabled={anyOllamaControlBusy}
                    onClick={() => void runStartOrRestartOllama({ forceRestart: false })}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-string/45 bg-string-soft px-2.5 py-1 text-[11px] font-medium text-string-ink transition-colors hover:bg-string hover:text-on-string disabled:opacity-45 cursor-pointer"
                  >
                    <Play className="size-3" aria-hidden="true" />
                    <span>一键启动并探测</span>
                  </button>
                </div>
              )}

              {!ollamaBusy && ollamaStatus?.running && ollamaStatus.models.length === 0 && probedModels.length === 0 && (
                <div role="status" className="rounded-lg border border-warn/45 bg-warn-soft/55 px-2.5 py-2 text-[11px] leading-4 text-ink">
                  <div className="font-medium text-warn">服务已启动，但本机尚未检测到任何已拉取的本地模型</div>
                  <p className="mt-0.5 text-ink-2">
                    请先运行 <code className="font-mono">ollama pull hf.co/SakuraLLM/Sakura-7B-Qwen2.5-v1.0-GGUF</code> 等命令下载模型，或确认自定义 <code className="font-mono">OLLAMA_MODELS</code> 目录配置正确，再点「探测模型」。
                  </p>
                </div>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor={ids.baseUrl} className="block text-xs font-medium text-ink-2">
              本地 OpenAI 兼容端点 URL
              <span className="ml-1 text-string-ink" aria-hidden="true">*</span>
            </label>
            <div className="flex flex-wrap gap-1.5">
              {endpointPresets.map((ep) => (
                <button
                  key={ep.id}
                  type="button"
                  disabled={anyOllamaControlBusy}
                  onClick={() => {
                    setBaseUrl(ep.baseUrl);
                    setFieldError('baseUrl', '');
                  }}
                  className={cn(
                    'rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-45',
                    baseUrl.trim() === ep.baseUrl
                      ? 'border-string bg-string-soft text-string-ink'
                      : 'border-line bg-well text-ink-2 hover:border-line-strong hover:text-ink'
                  )}
                >
                  {ep.name}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <input
                ref={baseUrlInputRef}
                id={ids.baseUrl}
                name="translatorBaseUrl"
                type="url"
                value={baseUrl}
                onChange={(e) => {
                  setBaseUrl(e.target.value);
                  if (fieldErrors.baseUrl) setFieldError('baseUrl', '');
                }}
                disabled={formDisabled}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="next"
                placeholder="http://127.0.0.1:11434/v1"
                aria-invalid={fieldErrors.baseUrl ? 'true' : undefined}
                aria-describedby={fieldErrors.baseUrl ? `${ids.baseUrlHint} ${ids.baseUrlErr}` : ids.baseUrlHint}
                className={cn(INPUT_CLS, 'min-w-0 flex-1')}
              />
              <button type="button" onClick={() => void handleProbeEndpoint()} disabled={anyOllamaControlBusy} className={ACTION_BTN_CLS}>
                <RefreshCw className={cn('size-3.5', (probing || ollamaBusy === 'starting') && 'animate-spin')} aria-hidden="true" />
                <span>{probing ? '探测中…' : isLocalOllamaTarget && ollamaStatus && !ollamaStatus.running ? '启动并探测' : '探测模型'}</span>
              </button>
            </div>
            <p id={ids.baseUrlHint} className="text-[11px] leading-4 text-ink-3">
              支持 Ollama、LM Studio、llama.cpp、vLLM 等本地 OpenAI 兼容服务；指向本机 Ollama 时无需手动开启终端窗口。
            </p>
            {fieldErrors.baseUrl && <p id={ids.baseUrlErr} className="text-[11px] text-danger">{fieldErrors.baseUrl}</p>}
          </div>

          {isLocalOllamaTarget && (
            <div className="space-y-1.5">
              <label htmlFor={ids.ollamaPath} className="block text-xs font-medium text-ink-2">
                本机 Ollama 程序路径（可选，留空自动检测）
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  id={ids.ollamaPath}
                  name="ollamaExecutablePath"
                  type="text"
                  value={ollamaPath}
                  onChange={(e) => setOllamaPath(e.target.value)}
                  disabled={anyOllamaControlBusy}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder={ollamaStatus?.binaryPath ? `自动检测：${ollamaStatus.binaryPath}` : '留空自动检测，或输入 / 浏览选择 ollama.exe'}
                  aria-describedby={ids.ollamaPathHint}
                  className={cn(INPUT_CLS, 'min-w-[12rem] flex-1 disabled:opacity-60')}
                />
                <button
                  type="button"
                  onClick={() => void handleBrowseOllamaPath()}
                  disabled={anyOllamaControlBusy}
                  title="通过系统文件选择器选择 ollama.exe"
                  className={ACTION_BTN_CLS}
                >
                  {pickingOllamaPath ? (
                    <>
                      <progress className="pc-spinner text-string" aria-label="等待选择 Ollama 文件" />
                      <span>选择中</span>
                    </>
                  ) : (
                    <>
                      <FolderOpen className="size-3.5 text-string" aria-hidden="true" />
                      <span>浏览…</span>
                    </>
                  )}
                </button>
              </div>
              <p id={ids.ollamaPathHint} className="text-[11px] leading-4 text-ink-3">
                输入或选择 <code className="font-mono">ollama.exe</code> 后，服务将在后台自动启动并扫描模型；重装或自定义安装路径时可直接指定。
              </p>
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor={ids.model} className="block text-xs font-medium text-ink-2">
              本地模型 ID
              <span className="ml-1 text-string-ink" aria-hidden="true">*</span>
            </label>
            <input
              ref={modelInputRef}
              id={ids.model}
              name="translatorModel"
              type="text"
              list={ids.datalist}
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
                if (fieldErrors.model) setFieldError('model', '');
              }}
              disabled={formDisabled}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="next"
              placeholder="如 sakura-14b-qwen2.5-v1.0 或 hy-mt1.5-7b"
              aria-invalid={fieldErrors.model ? 'true' : undefined}
              aria-describedby={fieldErrors.model ? `${ids.modelHint} ${ids.modelErr}` : ids.modelHint}
              className={cn(INPUT_CLS, 'w-full')}
            />
            <datalist id={ids.datalist}>
              {probedModels.map((m) => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </datalist>
            {probedModels.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {probedModels.slice(0, 8).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    disabled={formDisabled}
                    onClick={() => {
                      setModel(m.id);
                      setFieldError('model', '');
                    }}
                    className={cn(
                      'rounded-lg border px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer',
                      model.trim() === m.id
                        ? 'border-string bg-string-soft text-string-ink'
                        : 'border-line bg-well text-ink-2 hover:border-line-strong hover:text-ink'
                    )}
                  >
                    {m.id}
                  </button>
                ))}
              </div>
            )}
            <p id={ids.modelHint} className="text-[11px] leading-4 text-ink-3">
              保留本地完整量化/GGUF 模型名；不可达时会直接报错中止，绝不静默改走全量云端。
            </p>
            {fieldErrors.model && <p id={ids.modelErr} className="text-[11px] text-danger">{fieldErrors.model}</p>}
          </div>

          <div className="space-y-1.5">
            <label htmlFor={ids.apiKey} className="block text-xs font-medium text-ink-2">
              本地服务密钥（可选，仅在本地网关启用鉴权时填写）
            </label>
            <div className="flex items-center gap-2">
              <input
                id={ids.apiKey}
                name="translatorApiKey"
                type="password"
                value={apiKeyDraft}
                onChange={(e) => {
                  setApiKeyDraft(e.target.value);
                  if (clearApiKey) setClearApiKey(false);
                }}
                disabled={formDisabled}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={translatorConfig?.global.hasApiKey && !clearApiKey ? '已保存本地密钥（留空保持不变）' : '通常留空即可'}
                className={cn(INPUT_CLS, 'min-w-0 flex-1')}
              />
              {translatorConfig?.global.hasApiKey && !clearApiKey && (
                <button
                  type="button"
                  disabled={formDisabled}
                  onClick={() => {
                    setApiKeyDraft('');
                    setClearApiKey(true);
                  }}
                  className="h-10 shrink-0 rounded-xl border border-danger/35 px-2.5 text-xs font-medium text-danger hover:bg-danger-soft cursor-pointer"
                >
                  清除
                </button>
              )}
            </div>
          </div>

          <fieldset className="space-y-2">
            <legend className="text-xs font-medium text-ink-2">模型模板预设</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {PRESET_OPTIONS.map((opt) => (
                <label key={opt.id} className="pc-radio-card px-2.5 py-2">
                  <input
                    type="radio"
                    name="translatorPreset"
                    value={opt.id}
                    checked={preset === opt.id}
                    disabled={formDisabled}
                    onChange={() => setPreset(opt.id)}
                    className="size-4 shrink-0"
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="text-xs font-medium text-ink">{opt.title}</span>
                    <span className="truncate text-[11px] text-ink-3">{opt.desc}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {(
              [
                ['packetLines', ids.packetLines, ids.packetLinesErr, 'packetLines', '单包行数（1–50）', packetLinesText, setPacketLinesText, packetLinesInputRef],
                ['concurrency', ids.concurrency, ids.concurrencyErr, 'translatorConcurrency', '本地并发通道（1–16）', concurrencyText, setConcurrencyText, concurrencyInputRef],
              ] as const
            ).map(([errKey, id, errId, name, label, val, setter, ref]) => (
              <div key={errKey} className="space-y-1">
                <label htmlFor={id} className="block text-xs font-medium text-ink-2">{label}</label>
                <input
                  ref={ref}
                  id={id}
                  name={name}
                  type="text"
                  inputMode="numeric"
                  value={val}
                  onChange={(e) => {
                    setter(e.target.value);
                    if (fieldErrors[errKey]) setFieldError(errKey, '');
                  }}
                  disabled={formDisabled}
                  aria-invalid={fieldErrors[errKey] ? 'true' : undefined}
                  aria-describedby={fieldErrors[errKey] ? errId : undefined}
                  className={cn(INPUT_CLS, 'w-full')}
                />
                {fieldErrors[errKey] && <p id={errId} className="text-[11px] text-danger">{fieldErrors[errKey]}</p>}
              </div>
            ))}
          </div>
          <p className="text-[11px] leading-4 text-ink-3">
            指向本机 Ollama（默认 11434 端口，亦支持自定义本机端口）时，保存配置将自动同步并发（<code>OLLAMA_NUM_PARALLEL</code>）并启用 Flash Attention、<code>q8_0</code> KV Cache 与 <code>2048</code> 上下文后重启受管 Ollama 进程使其立即生效。
          </p>

          <fieldset className="space-y-1 pt-1">
            <legend className="text-xs font-medium text-ink-2">交接与升舱策略</legend>
            <SettingsCheckboxRow
              name="escalateFailedRows"
              checked={escalateFailedRows}
              disabled={formDisabled}
              onChange={setEscalateFailedRows}
              label="QA 失败行自动升舱至云端主模型精准修复"
            />
            <SettingsCheckboxRow
              name="useTmCache"
              checked={useTmCache}
              disabled={formDisabled}
              onChange={setUseTmCache}
              label="启用翻译记忆去重（重复 UI / 短句零请求复用）"
            />
            <SettingsCheckboxRow
              name="disableThinking"
              checked={disableThinking}
              disabled={formDisabled}
              onChange={setDisableThinking}
              label="请求时主动关闭思考链（自动兼容不支持的本地服务端）"
            />
          </fieldset>
        </div>
      )}

      <SettingsFeedbackBanner error={submitError} message={statusMessage} />

      <div className="flex justify-end">
        <SettingsSaveButton
          saving={savingTranslator}
          disabled={anyOllamaControlBusy}
          label="保存翻译配置"
          savingLabel={mode === 'local_mt' && isLocalOllamaTarget ? '正在重启 Ollama…' : '保存中…'}
        />
      </div>
    </form>
  );
}

/**
 * Unified global configuration store for Paper Cup's 5 persisted settings domains:
 * - `translator` (`translator.json` + `[vn.translator]`)
 * - `smoke` (`smoke.json` + `[vn.smoke]`)
 * - `qa-enhance` (`qa-enhance.json` + `[vn.qa_enhance]`)
 * - `ui-localize` (`ui-localize.json` + `[vn.ui_localize]`)
 * - `subagents` (`subagents.json` + `[vn.subagents]`)
 *
 * Also coordinates managed local Ollama lifecycle sync and native binary pickers.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolvePapercupConfigDir } from '../config.js';
import { readJsonSafe } from '../vn/fs-safe.js';
import { loadWorkspaceTranslatorOverride, type TranslatorOverrideConfig } from '../vn/profile.js';
import {
  DEFAULT_QA_ENHANCE_CONFIG,
  loadGlobalQaEnhanceConfig,
  loadWorkspaceQaEnhanceOverride,
  mergeQaEnhanceConfig,
  normalizeQaEnhanceConfig,
  saveGlobalQaEnhanceConfig,
  type QaEnhanceConfig,
  type QaEnhanceConfigState,
} from '../vn/qa-enhance-config.js';
import {
  DEFAULT_SMOKE_CONFIG,
  inspectSmokeTools,
  loadGlobalSmokeConfig,
  loadWorkspaceSmokeOverride,
  mergeSmokeConfig,
  normalizeSmokeConfig,
  readSmokeReport,
  saveGlobalSmokeConfig,
  type SmokeConfigState,
  type SmokeReport,
  type SmokeTestConfig,
} from '../vn/smoke-config.js';
import {
  cloneSubagentModelsConfig,
  cloneSubagentRoleDefaults,
  DEFAULT_SUBAGENT_MODELS_CONFIG,
  loadGlobalSubagentModelsConfig,
  loadWorkspaceSubagentModelsOverride,
  mergeSubagentModelsConfig,
  normalizeSubagentModelsConfig,
  saveGlobalSubagentModelsConfig,
  type SubagentModelsConfig,
  type SubagentModelsConfigPatch,
  type SubagentModelsConfigState,
} from '../vn/subagent-config.js';
import {
  DEFAULT_UI_LOCALIZE_CONFIG,
  loadGlobalUiLocalizeConfig,
  loadWorkspaceUiLocalizeOverride,
  mergeUiLocalizeConfig,
  normalizeUiLocalizeConfig,
  saveGlobalUiLocalizeConfig,
  type UiLocalizeConfig,
  type UiLocalizeConfigState,
} from '../vn/ui-localize-config.js';
import type { FilePickerFn, FolderPickResult } from './folder-picker.js';
import {
  DEFAULT_LOCAL_TRANSLATOR_CONFIG,
  LOCAL_ENDPOINT_PRESETS,
  LocalTranslatorEndpointError,
  mergeTranslatorConfig,
  normalizeTranslatorConfig,
  pickPreferredLocalModel,
  probeLocalTranslatorEndpoint,
  toPublicTranslatorConfig,
  type LocalEndpointPresetInfo,
  type LocalProbeModel,
  type LocalProbeResult,
  type LocalTranslatorConfig,
  type PublicLocalTranslatorConfig,
} from './local-translator.js';
import {
  detectLocalOllamaOrigin,
  getLocalOllamaStatus,
  isLocalOllamaCandidate,
  isLoopbackHostname,
  syncLocalOllamaConcurrency,
  type OllamaStatusResult,
  type OllamaSyncFn,
  type OllamaSyncResult,
} from './ollama-sync.js';

export class AppError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
  }
}

export type SessionMode = 'persist' | 'memory';

export interface TranslatorConfigState {
  global: PublicLocalTranslatorConfig;
  workspaceOverride: TranslatorOverrideConfig | null;
  effective: PublicLocalTranslatorConfig;
  endpointPresets: readonly LocalEndpointPresetInfo[];
}

export interface TranslatorConfigUpdateResult extends TranslatorConfigState {
  ollamaSync?: OllamaSyncResult;
}

export interface TranslatorProbeResult extends LocalProbeResult {
  suggestedModel: string | null;
  ollamaAutoStarted?: boolean;
  ollamaVersion?: string;
  ollamaManaged?: boolean;
  ollamaSyncSeq?: number;
}

export interface TranslatorConfigUpdateInput {
  mode?: 'cloud_subagent' | 'local_mt';
  baseUrl?: string;
  model?: string;
  ollamaPath?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  preset?: 'sakura' | 'hy-mt' | 'plain-lines';
  packetLines?: number;
  concurrency?: number;
  contextWindow?: number;
  timeoutMs?: number;
  escalateFailedRows?: boolean;
  useTmCache?: boolean;
  disableThinking?: boolean;
}

export interface LastOllamaRuntimeInfo {
  origin: string;
  running: boolean;
  version?: string;
  managedByPaperCup: boolean;
  concurrency?: number;
  checkedAt: number;
}

export interface ConfigEmitContext {
  workspace: string;
  isBusy: () => boolean;
  emitLocal: (type: string, data: any) => void;
  invalidateCaches: (workspace?: string, clearAll?: boolean) => void;
  onTranslatorUpdatedTokenUsage?: () => void;
}

export interface GlobalConfigStoreOptions {
  sessionMode: SessionMode;
  filePicker: FilePickerFn;
  localTranslatorFetch?: typeof fetch;
  ollamaSyncer?: OllamaSyncFn;
  emitGlobal: (type: string, data: any) => void;
  resolveConfigDir?: () => string;
}

const clampConcurrencyOpt = (raw: number | undefined, fallback: number): number =>
  typeof raw === 'number' && Number.isFinite(raw) ? Math.max(1, Math.min(16, Math.round(raw))) : fallback;

const skippedOllamaSync = (concurrency: number, reason: string, origin?: string): OllamaSyncResult => ({
  attempted: false,
  synced: false,
  status: 'skipped',
  concurrency,
  ...(origin ? { origin } : {}),
  reason,
  message: '',
});

export class GlobalConfigStore {
  readonly sessionMode: SessionMode;
  private readonly filePicker: FilePickerFn;
  private readonly localTranslatorFetch?: typeof fetch;
  private readonly ollamaSyncer?: OllamaSyncFn;
  private readonly emitGlobal: (type: string, data: any) => void;
  private readonly resolveConfigDirFn: () => string;

  translatorConfig: LocalTranslatorConfig;
  smokeConfig: SmokeTestConfig;
  qaEnhanceConfig: QaEnhanceConfig;
  uiLocalizeConfig: UiLocalizeConfig;
  subagentModelsConfig: SubagentModelsConfig;

  pickOllamaInFlight: Promise<FolderPickResult> | null = null;
  pickSmokeToolInFlight: Promise<FolderPickResult> | null = null;
  ollamaEnsureInFlight: Promise<OllamaSyncResult> | null = null;
  syncSeq = 0;
  lastOllamaRuntime: LastOllamaRuntimeInfo | null = null;

  constructor(options: GlobalConfigStoreOptions) {
    this.sessionMode = options.sessionMode;
    this.filePicker = options.filePicker;
    this.localTranslatorFetch = options.localTranslatorFetch;
    this.ollamaSyncer = options.ollamaSyncer;
    this.emitGlobal = options.emitGlobal;
    this.resolveConfigDirFn = options.resolveConfigDir ?? resolvePapercupConfigDir;

    const configDir = this.resolveConfigDir();
    const persist = this.sessionMode === 'persist';
    this.translatorConfig = this.loadInitialTranslatorConfig(configDir);
    this.smokeConfig = persist ? loadGlobalSmokeConfig(configDir) : { ...DEFAULT_SMOKE_CONFIG };
    this.qaEnhanceConfig = persist ? loadGlobalQaEnhanceConfig(configDir) : { ...DEFAULT_QA_ENHANCE_CONFIG };
    this.uiLocalizeConfig = persist ? loadGlobalUiLocalizeConfig(configDir) : { ...DEFAULT_UI_LOCALIZE_CONFIG };
    this.subagentModelsConfig = persist
      ? loadGlobalSubagentModelsConfig(configDir)
      : cloneSubagentModelsConfig(DEFAULT_SUBAGENT_MODELS_CONFIG);
  }

  resolveConfigDir(): string {
    return this.resolveConfigDirFn();
  }

  getLocalTranslatorFetch(): typeof fetch | undefined {
    return this.localTranslatorFetch;
  }

  getOllamaSyncer(): OllamaSyncFn | undefined {
    return this.ollamaSyncer;
  }

  private loadInitialTranslatorConfig(configDir: string): LocalTranslatorConfig {
    if (this.sessionMode !== 'persist') return { ...DEFAULT_LOCAL_TRANSLATOR_CONFIG };
    const parsed = readJsonSafe<Record<string, unknown>>(path.join(configDir, 'translator.json'));
    return parsed ? normalizeTranslatorConfig(parsed, DEFAULT_LOCAL_TRANSLATOR_CONFIG) : { ...DEFAULT_LOCAL_TRANSLATOR_CONFIG };
  }

  private savePersistedTranslatorConfig(cfg: LocalTranslatorConfig): void {
    if (this.sessionMode !== 'persist') return;
    const filePath = path.join(this.resolveConfigDir(), 'translator.json');
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(dir, `${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`);
    fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  }

  private applySimpleConfigUpdate<
    K extends 'smokeConfig' | 'qaEnhanceConfig' | 'uiLocalizeConfig' | 'subagentModelsConfig',
    TState,
  >(
    key: K,
    ctx: ConfigEmitContext,
    nextConfig: this[K],
    persistToDisk: (next: this[K], configDir: string) => void,
    readState: (cwd: string) => TState,
    eventBase: string
  ): TState {
    this[key] = nextConfig;
    if (this.sessionMode === 'persist') persistToDisk(nextConfig, this.resolveConfigDir());
    ctx.invalidateCaches(undefined, true);
    const state = readState(ctx.workspace);
    ctx.emitLocal(`${eventBase}_updated`, state);
    this.emitGlobal(`global_${eventBase}_updated`, { sourceWorkspace: ctx.workspace });
    return state;
  }

  private runSingleFlightPicker(
    slot: 'pickOllamaInFlight' | 'pickSmokeToolInFlight',
    ctx: ConfigEmitContext,
    busyMessage: string,
    pickerOpts: Parameters<FilePickerFn>[0]
  ): Promise<FolderPickResult> {
    if (ctx.isBusy()) throw new AppError(busyMessage, 409);
    if (this[slot]) return this[slot]!;
    const pending = this.filePicker(pickerOpts).finally(() => {
      if (this[slot] === pending) this[slot] = null;
    });
    this[slot] = pending;
    return pending;
  }

  // ---- Translator ----

  getEffectiveTranslatorConfig(cwd: string): LocalTranslatorConfig {
    return mergeTranslatorConfig(this.translatorConfig, loadWorkspaceTranslatorOverride(cwd));
  }

  getTranslatorConfigState(cwd: string): TranslatorConfigState {
    const wsOverride = loadWorkspaceTranslatorOverride(cwd);
    const effective = mergeTranslatorConfig(this.translatorConfig, wsOverride);
    return {
      global: toPublicTranslatorConfig(this.translatorConfig),
      workspaceOverride: wsOverride,
      effective: toPublicTranslatorConfig(effective),
      endpointPresets: LOCAL_ENDPOINT_PRESETS,
    };
  }

  async pickOllamaBinary(ctx: ConfigEmitContext, initialPath?: string): Promise<FolderPickResult> {
    return this.runSingleFlightPicker(
      'pickOllamaInFlight',
      ctx,
      'Cannot pick Ollama executable while a turn is in progress.',
      {
        initialPath: initialPath?.trim() || this.getEffectiveTranslatorConfig(ctx.workspace).ollamaPath || undefined,
        title: '选择本机 Ollama 可执行文件（ollama.exe）',
      }
    );
  }

  // ---- Smoke ----

  getSmokeConfigState(cwd: string): SmokeConfigState {
    const wsOverride = loadWorkspaceSmokeOverride(cwd);
    const effective = mergeSmokeConfig(this.smokeConfig, wsOverride);
    return { global: { ...this.smokeConfig }, workspaceOverride: wsOverride, effective, tools: inspectSmokeTools(effective) };
  }

  updateSmokeConfig(ctx: ConfigEmitContext, patch: Partial<SmokeTestConfig>): SmokeConfigState {
    return this.applySimpleConfigUpdate(
      'smokeConfig',
      ctx,
      normalizeSmokeConfig({ ...this.smokeConfig, ...patch }, this.smokeConfig),
      saveGlobalSmokeConfig,
      (cwd) => this.getSmokeConfigState(cwd),
      'smoke_config'
    );
  }

  async pickSmokeToolBinary(
    ctx: ConfigEmitContext,
    tool: 'textractor' | 'locale_emulator',
    initialPath?: string
  ): Promise<FolderPickResult> {
    const effective = this.getSmokeConfigState(ctx.workspace).effective;
    const isTr = tool === 'textractor';
    return this.runSingleFlightPicker(
      'pickSmokeToolInFlight',
      ctx,
      'Cannot pick smoke test executable while a turn is in progress.',
      {
        initialPath: initialPath?.trim() || (isTr ? effective.textractorPath : effective.localeEmulatorPath) || undefined,
        title: isTr ? '选择 TextractorCLI.exe（或所在目录内可执行文件）' : '选择 Locale Emulator（LEProc.exe）',
        filter: isTr
          ? 'TextractorCLI (TextractorCLI.exe)|TextractorCLI.exe|可执行文件 (*.exe)|*.exe|所有文件 (*.*)|*.*'
          : 'Locale Emulator (LEProc.exe)|LEProc.exe|可执行文件 (*.exe)|*.exe|所有文件 (*.*)|*.*',
      }
    );
  }

  getLatestSmokeReport(cwd: string): SmokeReport | null {
    return readSmokeReport(cwd);
  }

  // ---- QA Enhance ----

  getQaEnhanceConfigState(cwd: string): QaEnhanceConfigState {
    const wsOverride = loadWorkspaceQaEnhanceOverride(cwd);
    return {
      global: { ...this.qaEnhanceConfig },
      workspaceOverride: wsOverride,
      effective: mergeQaEnhanceConfig(this.qaEnhanceConfig, wsOverride),
    };
  }

  updateQaEnhanceConfig(ctx: ConfigEmitContext, patch: Partial<QaEnhanceConfig>): QaEnhanceConfigState {
    return this.applySimpleConfigUpdate(
      'qaEnhanceConfig',
      ctx,
      normalizeQaEnhanceConfig({ ...this.qaEnhanceConfig, ...patch }, this.qaEnhanceConfig),
      saveGlobalQaEnhanceConfig,
      (cwd) => this.getQaEnhanceConfigState(cwd),
      'qa_enhance_config'
    );
  }

  // ---- UI Localize ----

  getUiLocalizeConfigState(cwd: string): UiLocalizeConfigState {
    const wsOverride = loadWorkspaceUiLocalizeOverride(cwd);
    return {
      global: { ...this.uiLocalizeConfig },
      workspaceOverride: wsOverride,
      effective: mergeUiLocalizeConfig(this.uiLocalizeConfig, wsOverride),
    };
  }

  updateUiLocalizeConfig(ctx: ConfigEmitContext, patch: Partial<UiLocalizeConfig>): UiLocalizeConfigState {
    return this.applySimpleConfigUpdate(
      'uiLocalizeConfig',
      ctx,
      normalizeUiLocalizeConfig({ ...this.uiLocalizeConfig, ...patch }, this.uiLocalizeConfig),
      saveGlobalUiLocalizeConfig,
      (cwd) => this.getUiLocalizeConfigState(cwd),
      'ui_localize_config'
    );
  }

  // ---- Subagent Models ----

  getSubagentModelsConfigState(cwd: string): SubagentModelsConfigState {
    const wsOverride = loadWorkspaceSubagentModelsOverride(cwd);
    return {
      global: cloneSubagentModelsConfig(this.subagentModelsConfig),
      workspaceOverride: wsOverride,
      effective: mergeSubagentModelsConfig(this.subagentModelsConfig, wsOverride),
      roleDefaults: cloneSubagentRoleDefaults(),
    };
  }

  updateSubagentModelsConfig(
    ctx: ConfigEmitContext,
    patch: SubagentModelsConfigPatch
  ): SubagentModelsConfigState {
    return this.applySimpleConfigUpdate(
      'subagentModelsConfig',
      ctx,
      normalizeSubagentModelsConfig(patch as Record<string, unknown>, this.subagentModelsConfig),
      saveGlobalSubagentModelsConfig,
      (cwd) => this.getSubagentModelsConfigState(cwd),
      'subagent_models_config'
    );
  }

  // ---- Ollama Managed Sync & Local Translator Probe ----

  private emitTranslatorSyncStatus(
    ctx: ConfigEmitContext,
    payload: {
      phase: 'starting' | 'restarting' | 'ready' | 'error';
      concurrency: number;
      message: string;
      status?: OllamaSyncResult['status'];
      version?: string;
      managedByPaperCup?: boolean;
      origin?: string;
    }
  ): number {
    const seq = ++this.syncSeq;
    const body = { seq, target: 'ollama', ...payload };
    ctx.emitLocal('translator_sync_status', body);
    this.emitGlobal('global_translator_sync_status', { sourceWorkspace: ctx.workspace, payload: body });
    return seq;
  }

  private recordOllamaRuntime(info: Omit<LastOllamaRuntimeInfo, 'checkedAt'>): void {
    this.lastOllamaRuntime = { ...info, checkedAt: Date.now() };
  }

  async runOllamaSyncManaged(
    ctx: ConfigEmitContext,
    input: { baseUrl: string; concurrency: number; ollamaPath?: string; forceRestart: boolean }
  ): Promise<OllamaSyncResult> {
    if (!this.ollamaSyncer && this.sessionMode !== 'persist') {
      return skippedOllamaSync(input.concurrency, 'memory_mode');
    }
    if (!input.forceRestart && this.ollamaEnsureInFlight) return this.ollamaEnsureInFlight;

    const execute = async (): Promise<OllamaSyncResult> => {
      if (input.forceRestart && this.ollamaEnsureInFlight) {
        await this.ollamaEnsureInFlight.catch(() => undefined);
      }

      const candidate = isLocalOllamaCandidate(input.baseUrl);
      let shouldEmitRestart = false;
      if (input.forceRestart) {
        let loopback = candidate;
        if (!loopback) {
          try {
            loopback = isLoopbackHostname(new URL(input.baseUrl).hostname);
          } catch {
            loopback = false;
          }
        }
        if (candidate || (loopback && this.ollamaSyncer)) {
          shouldEmitRestart = true;
        } else if (loopback) {
          const preCheck = await detectLocalOllamaOrigin(input.baseUrl, this.localTranslatorFetch, input.ollamaPath);
          if (!preCheck.isOllama) {
            return skippedOllamaSync(input.concurrency, preCheck.reason || 'not_ollama', preCheck.origin);
          }
          shouldEmitRestart = true;
        }
      }

      let emittedStarting = false;
      if (shouldEmitRestart) {
        emittedStarting = true;
        this.emitTranslatorSyncStatus(ctx, {
          phase: 'restarting',
          concurrency: input.concurrency,
          message: `正在后台重启本机 Ollama 并切换接管（并发=${input.concurrency}，FA=1 / KV=q8_0 / CTX=2048）…`,
        });
      } else if (!input.forceRestart && candidate) {
        emittedStarting = true;
        this.emitTranslatorSyncStatus(ctx, {
          phase: 'starting',
          concurrency: input.concurrency,
          message: `正在后台自动启动本机 Ollama（并发=${input.concurrency}，FA=1 / KV=q8_0 / CTX=2048）…`,
        });
      }

      const syncRes = await (this.ollamaSyncer ?? syncLocalOllamaConcurrency)({
        baseUrl: input.baseUrl,
        concurrency: input.concurrency,
        ...(input.ollamaPath !== undefined ? { ollamaPath: input.ollamaPath } : {}),
        forceRestart: input.forceRestart,
        fetchImpl: this.localTranslatorFetch,
      });

      if (syncRes.origin && syncRes.status !== 'skipped') {
        this.recordOllamaRuntime({
          origin: syncRes.origin,
          running: syncRes.synced,
          ...(syncRes.version ? { version: syncRes.version } : {}),
          managedByPaperCup: Boolean(syncRes.managedByPaperCup),
          concurrency: syncRes.concurrency,
        });
        ctx.invalidateCaches();
      }

      let terminalSeq: number | undefined;
      if (syncRes.attempted || (emittedStarting && (syncRes.status === 'already_running' || syncRes.status === 'skipped'))) {
        const isSkipped = !syncRes.attempted && syncRes.status === 'skipped';
        terminalSeq = this.emitTranslatorSyncStatus(ctx, {
          phase: syncRes.attempted && !syncRes.synced ? 'error' : 'ready',
          status: syncRes.status,
          concurrency: syncRes.concurrency,
          message: isSkipped ? '' : syncRes.message || (syncRes.status === 'already_running' ? '本机 Ollama 已在运行。' : ''),
          ...(!isSkipped && syncRes.version ? { version: syncRes.version } : {}),
          ...(!isSkipped && syncRes.managedByPaperCup !== undefined ? { managedByPaperCup: syncRes.managedByPaperCup } : {}),
          ...(syncRes.origin ? { origin: syncRes.origin } : {}),
        });
      }

      return terminalSeq !== undefined ? { ...syncRes, syncSeq: terminalSeq } : syncRes;
    };

    if (!input.forceRestart) {
      const pending = execute().finally(() => {
        if (this.ollamaEnsureInFlight === pending) this.ollamaEnsureInFlight = null;
      });
      this.ollamaEnsureInFlight = pending;
      return pending;
    }
    return execute();
  }

  async getLocalOllamaStatus(
    cwd: string,
    options?: { baseUrl?: string; ollamaPath?: string }
  ): Promise<OllamaStatusResult> {
    const effective = this.getEffectiveTranslatorConfig(cwd);
    const status = await getLocalOllamaStatus({
      baseUrl: options?.baseUrl?.trim() || effective.baseUrl,
      ollamaPath: options?.ollamaPath !== undefined ? options.ollamaPath : effective.ollamaPath,
      fetchImpl: this.localTranslatorFetch,
    });
    if (status.origin) {
      this.recordOllamaRuntime({
        origin: status.origin,
        running: status.running,
        ...(status.version ? { version: status.version } : {}),
        managedByPaperCup: status.managedByPaperCup,
        ...(status.lastSyncedConcurrency !== undefined ? { concurrency: status.lastSyncedConcurrency } : {}),
      });
    }
    return status;
  }

  async startLocalOllama(
    ctx: ConfigEmitContext,
    options?: { baseUrl?: string; ollamaPath?: string; concurrency?: number; forceRestart?: boolean }
  ): Promise<{
    ok: boolean;
    ollamaSync: OllamaSyncResult;
    status: OllamaStatusResult;
    models: LocalProbeModel[];
    suggestedModel: string | null;
  }> {
    if (ctx.isBusy()) throw new AppError('Cannot start or restart Ollama while a turn is in progress.', 409);
    const effective = this.getEffectiveTranslatorConfig(ctx.workspace);
    const baseUrl = options?.baseUrl?.trim() || effective.baseUrl;
    const ollamaPath = options?.ollamaPath !== undefined ? options.ollamaPath : effective.ollamaPath;

    const ollamaSync = await this.runOllamaSyncManaged(ctx, {
      baseUrl,
      concurrency: clampConcurrencyOpt(options?.concurrency, effective.concurrency),
      ollamaPath,
      forceRestart: Boolean(options?.forceRestart),
    });

    const status = await this.getLocalOllamaStatus(ctx.workspace, { baseUrl, ollamaPath });
    let models: LocalProbeModel[] = status.models;
    if (models.length === 0 && (ollamaSync.synced || status.running)) {
      try {
        const probed = await probeLocalTranslatorEndpoint(baseUrl, {
          apiKey: effective.apiKey,
          fetchImpl: this.localTranslatorFetch,
        });
        if (probed.models.length > 0) models = probed.models;
      } catch {
        // Ignore if /v1/models fails while tags already succeeded or empty
      }
    }
    const suggestedModel = pickPreferredLocalModel(models) ?? status.suggestedModel;
    return {
      ok: ollamaSync.synced || status.running,
      ollamaSync,
      status: { ...status, models, suggestedModel },
      models,
      suggestedModel,
    };
  }

  async updateTranslatorConfig(
    ctx: ConfigEmitContext,
    patch: TranslatorConfigUpdateInput
  ): Promise<TranslatorConfigUpdateResult> {
    if (ctx.isBusy()) throw new AppError('Cannot update translator configuration while a turn is in progress.', 409);
    const nextPatch: Record<string, unknown> = { ...patch };
    if (patch.clearApiKey === true) nextPatch.apiKey = '';
    else if (patch.apiKey === undefined) delete nextPatch.apiKey;
    delete nextPatch.clearApiKey;

    const next = normalizeTranslatorConfig(nextPatch, this.translatorConfig);
    if (next.mode === 'local_mt' && !next.baseUrl) {
      throw new Error('本地翻译模式需要填写本地模型端点 URL（如 http://127.0.0.1:11434/v1）。');
    }

    this.translatorConfig = next;
    this.savePersistedTranslatorConfig(next);
    ctx.invalidateCaches(undefined, true);
    const state = this.getTranslatorConfigState(ctx.workspace);

    const ollamaSync =
      state.effective.mode === 'local_mt' && (this.ollamaSyncer || this.sessionMode === 'persist')
        ? await this.runOllamaSyncManaged(ctx, {
            baseUrl: state.effective.baseUrl,
            concurrency: state.effective.concurrency,
            ollamaPath: state.effective.ollamaPath,
            forceRestart: true,
          })
        : skippedOllamaSync(
            state.effective.concurrency,
            state.effective.mode !== 'local_mt' ? 'cloud_mode' : 'memory_mode'
          );

    ctx.emitLocal('translator_config_updated', state);
    this.emitGlobal('global_translator_config_updated', { sourceWorkspace: ctx.workspace });
    ctx.onTranslatorUpdatedTokenUsage?.();
    return { ...state, ollamaSync };
  }

  async probeLocalTranslator(
    ctx: ConfigEmitContext,
    baseUrl: string,
    apiKey?: string,
    options?: { ollamaPath?: string; autoStartOllama?: boolean; concurrency?: number }
  ): Promise<TranslatorProbeResult> {
    const effective = this.getEffectiveTranslatorConfig(ctx.workspace);
    const effectiveKey =
      typeof apiKey === 'string' ? apiKey.trim() || this.translatorConfig.apiKey : this.translatorConfig.apiKey;
    try {
      const probeRes = await probeLocalTranslatorEndpoint(baseUrl, {
        apiKey: effectiveKey,
        fetchImpl: this.localTranslatorFetch,
      });
      let matchesLastOrigin = false;
      if (this.lastOllamaRuntime?.origin) {
        try {
          matchesLastOrigin = new URL(baseUrl).origin === this.lastOllamaRuntime.origin;
        } catch {
          matchesLastOrigin = false;
        }
      }
      return {
        ...probeRes,
        suggestedModel: pickPreferredLocalModel(probeRes.models),
        ollamaAutoStarted: false,
        ...(matchesLastOrigin && this.lastOllamaRuntime
          ? {
              ...(this.lastOllamaRuntime.version ? { ollamaVersion: this.lastOllamaRuntime.version } : {}),
              ollamaManaged: this.lastOllamaRuntime.managedByPaperCup,
            }
          : {}),
      };
    } catch (err) {
      if (
        err instanceof LocalTranslatorEndpointError &&
        options?.autoStartOllama !== false &&
        isLocalOllamaCandidate(baseUrl) &&
        (this.ollamaSyncer || this.sessionMode === 'persist')
      ) {
        const syncRes = await this.runOllamaSyncManaged(ctx, {
          baseUrl,
          concurrency: clampConcurrencyOpt(options?.concurrency, effective.concurrency),
          ollamaPath: options?.ollamaPath !== undefined ? options.ollamaPath : effective.ollamaPath,
          forceRestart: false,
        });
        if (!syncRes.synced) {
          throw new LocalTranslatorEndpointError(syncRes.message || '自动启动本机 Ollama 失败。');
        }
        const retryRes = await probeLocalTranslatorEndpoint(baseUrl, {
          apiKey: effectiveKey,
          fetchImpl: this.localTranslatorFetch,
        });
        return {
          ...retryRes,
          suggestedModel: pickPreferredLocalModel(retryRes.models),
          ollamaAutoStarted: syncRes.status === 'started',
          ...(syncRes.version ? { ollamaVersion: syncRes.version } : {}),
          ollamaManaged: Boolean(syncRes.managedByPaperCup),
          ...(syncRes.syncSeq !== undefined ? { ollamaSyncSeq: syncRes.syncSeq } : {}),
        };
      }
      throw err;
    }
  }

  async ensureLocalTranslatorEndpointReady(ctx: ConfigEmitContext, cfg: LocalTranslatorConfig): Promise<void> {
    if (cfg.mode !== 'local_mt') return;
    if (!this.ollamaSyncer && this.sessionMode !== 'persist') return;
    if (!isLocalOllamaCandidate(cfg.baseUrl)) return;
    const syncRes = await this.runOllamaSyncManaged(ctx, {
      baseUrl: cfg.baseUrl,
      concurrency: cfg.concurrency,
      ollamaPath: cfg.ollamaPath,
      forceRestart: false,
    });
    if (syncRes.status === 'failed') {
      throw new LocalTranslatorEndpointError(syncRes.message || '自动启动本机 Ollama 失败。');
    }
  }
}

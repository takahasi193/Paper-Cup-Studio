/**
 * Unified workspace projection cache (`WorkbenchState` + `EngineeringStatus`)
 * and per-workspace workbench action facade (extract, plan, batch translate, QA,
 * smoke & live-smoke controllers, folder pickers).
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Usage } from '@earendil-works/pi-ai';
import {
  detectVnEngineSummary,
  getVnStatus,
  mergeVnBatches,
  planVnTranslation,
  runVnSmokeTest,
  verifyVnQa,
} from '../vn/core.js';
import {
  buildPackAndSmokePrompt,
  buildReleasePackagePrompt,
  detectWorkbenchPipeline,
  ensureDefaultWorkbenchProfile,
  extractWorkbenchSummaryCounts,
  listWorkbenchToolProviders,
  prepareWorkbenchRosterForm,
  queryWorkbenchCorpus,
  readWorkbenchReleaseSummary,
  runWorkbenchStructuredOrBuiltinExtract,
  type WorkbenchDetectionReport,
  type WorkbenchReleaseSummary,
  type WorkbenchToolProvider,
} from '../vn/workbench.js';
import {
  LiveSmokeController,
  type LiveSmokeAdvanceOptions,
  type LiveSmokeAdvanceResult,
  type LiveSmokeBatchResult,
  type LiveSmokeBatchStep,
  type LiveSmokeCommitReportOptions,
  type LiveSmokeCommitReportResult,
  type LiveSmokeDriverFactory,
  type LiveSmokeFrame,
  type LiveSmokeInputAction,
  type LiveSmokeLedgerSummaryEntry,
  type LiveSmokeStartOptions,
  type LiveSmokeState,
  type LiveSmokeWaitOptions,
} from '../vn/smoke-live.js';
import {
  WORKSPACE_BATCHES_MANIFEST_REL,
  WORKSPACE_CHECKPOINTS_REL,
  WORKSPACE_PLAN_REL,
  WORKSPACE_POST_QA_REPORT_REL,
  WORKSPACE_PROGRESS_REL,
  WORKSPACE_STORY_TREE_REL,
  resolveWorkspacePaths,
} from '../vn/workspace-paths.js';
import {
  loadWorkspaceTranslatorOverride,
  type CharacterRosterStore,
} from '../vn/profile.js';
import { readSmokeReport, type SmokeReport } from '../vn/smoke-config.js';
import type { SmokeExecutionDriver } from '../vn/smoke.js';
import type { ChatFormRecord } from '../vn/roster.js';
import { hasPopulatedUiLocalizeManifest } from '../vn/ui-localize-config.js';
import type { SubagentManager } from '../subagents/subagent-manager.js';
import { redactSecrets } from '../security/secrets.js';
import {
  runTranslateBatches,
  type TranslateBatchesParams,
  type TranslateBatchesSummary,
} from './batch-orchestrator.js';
import { createSmokeVisionBridge } from './smoke-vision.js';
import type { FolderPickerFn, FolderPickResult } from './folder-picker.js';
import {
  mergeTranslatorConfig,
  type LocalTranslatorConfig,
  type LocalUsageDelta,
} from './local-translator.js';
import { isLocalOllamaCandidate, isLoopbackHostname } from './ollama-sync.js';
import { AppError, type GlobalConfigStore, type SessionMode } from './global-config-store.js';
import { readWorkspaceJsonSafe, workspaceKey } from './session-repository.js';

export const ENGINEERING_STATUS_CACHE_TTL_MS = 15_000;
export const WORKBENCH_STATE_CACHE_TTL_MS = 30_000;

export interface WorkbenchTranslateJobState {
  status: 'idle' | 'running' | 'completed' | 'error' | 'aborted';
  startedAt: string | null;
  endedAt: string | null;
  workspace: string | null;
  summary: TranslateBatchesSummary | null;
  error: string | null;
}

export interface WorkbenchStateResult {
  workspace: string;
  detection: WorkbenchDetectionReport;
  toolProviders: WorkbenchToolProvider[];
  engineeringStatus: any;
  formsState: { forms: ChatFormRecord[]; roster: CharacterRosterStore | null };
  corpusStats: { total: number; translated: number; untranslated: number; qaIssues: number } | null;
  summaryCounts: { scenarioTotal: number; uiTotal: number; batchesTotal: number };
  smokeReport:
    | (SmokeReport & {
        screenshotUrls: Array<{
          label: string;
          step: number;
          filename: string;
          kind: 'frames' | 'failures';
          url: string;
          width: number;
          height: number;
        }>;
      })
    | null;
  releaseSummary: WorkbenchReleaseSummary;
  translateJob: WorkbenchTranslateJobState;
  prompts: {
    packAndSmoke: string;
    releasePackage: string;
  };
}

export interface WorkspaceProjectionEntry {
  engineeringStatus: any;
  engineeringStatusCachedAt: number;
  workbenchState?: WorkbenchStateResult;
  workbenchStateCachedAt?: number;
}

export interface WorkbenchStateCacheView {
  has: (key: string) => boolean;
  get: (key: string) => { value: WorkbenchStateResult; cachedAt: number } | undefined;
  delete: (key: string) => boolean;
  clear: () => void;
  readonly size: number;
}

/**
 * Single shared workspace projection cache unifying `EngineeringStatus` (15s TTL)
 * and full `WorkbenchState` (30s TTL) under one store and one invalidation path.
 */
export class WorkspaceProjectionCache {
  private readonly entries = new Map<string, WorkspaceProjectionEntry>();

  getEngineeringStatus(key: string, now = Date.now()): any | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now - entry.engineeringStatusCachedAt < ENGINEERING_STATUS_CACHE_TTL_MS) {
      return entry.engineeringStatus;
    }
    return undefined;
  }

  setEngineeringStatus(key: string, status: any, now = Date.now()): void {
    const existing = this.entries.get(key);
    if (existing) {
      existing.engineeringStatus = status;
      existing.engineeringStatusCachedAt = now;
      if (existing.workbenchState) {
        existing.workbenchState = {
          ...existing.workbenchState,
          engineeringStatus: status,
        };
      }
      return;
    }
    this.entries.set(key, {
      engineeringStatus: status,
      engineeringStatusCachedAt: now,
    });
  }

  getWorkbenchState(key: string, now = Date.now()): WorkbenchStateResult | undefined {
    const entry = this.entries.get(key);
    if (!entry || !entry.workbenchState || entry.workbenchStateCachedAt === undefined) {
      return undefined;
    }
    if (now - entry.workbenchStateCachedAt < WORKBENCH_STATE_CACHE_TTL_MS) {
      return entry.workbenchState;
    }
    return undefined;
  }

  setWorkbenchState(key: string, state: WorkbenchStateResult, now = Date.now()): void {
    const existing = this.entries.get(key);
    this.entries.set(key, {
      engineeringStatus: state.engineeringStatus,
      engineeringStatusCachedAt:
        existing && existing.engineeringStatus === state.engineeringStatus
          ? existing.engineeringStatusCachedAt
          : now,
      workbenchState: state,
      workbenchStateCachedAt: now,
    });
  }

  invalidate(workspace?: string, clearAll = false): void {
    if (clearAll) {
      this.entries.clear();
      return;
    }
    if (workspace) {
      this.entries.delete(workspaceKey(workspace));
    }
  }

  /**
   * Projection-backed compatibility view exposing cached `WorkbenchState` presence/lookup
   * without maintaining a second divergent cache map.
   */
  createWorkbenchStateView(): WorkbenchStateCacheView {
    const entries = this.entries;
    return {
      has(key: string): boolean {
        return Boolean(entries.get(key)?.workbenchState);
      },
      get(key: string) {
        const ent = entries.get(key);
        if (!ent?.workbenchState || ent.workbenchStateCachedAt === undefined) return undefined;
        return { value: ent.workbenchState, cachedAt: ent.workbenchStateCachedAt };
      },
      delete(key: string): boolean {
        return entries.delete(key);
      },
      clear(): void {
        entries.clear();
      },
      get size(): number {
        let count = 0;
        for (const ent of entries.values()) {
          if (ent.workbenchState) count += 1;
        }
        return count;
      },
    };
  }
}

export interface WorkbenchFacadeHost {
  readonly sessionMode: SessionMode;
  readonly configStore: GlobalConfigStore;
  readonly projectionCache: WorkspaceProjectionCache;
  readonly subagentManager: SubagentManager;
  readonly folderPicker: FolderPickerFn;
  getPickFolderInFlight: () => Promise<FolderPickResult> | null;
  setPickFolderInFlight: (pending: Promise<FolderPickResult> | null) => void;
  getWorkspace: () => string;
  getGlobalConfigDir: () => string;
  getCurrentSession: () => any;
  getSessionId: () => string | null;
  getSmokeDriver: () => SmokeExecutionDriver | undefined;
  getLiveSmokeDriverFactory: () => LiveSmokeDriverFactory | undefined;
  isBusy: () => boolean;
  listEngineSkills: () => string[];
  getChatFormsState: () => { forms: ChatFormRecord[]; roster: CharacterRosterStore | null };
  resolveConfiguredModelById: (spec: string) => any;
  resolveSmokeVisionFallbackModel: () => any;
  getAllKnownSecrets: () => Iterable<string>;
  recordSessionUsage: (
    kind: string,
    provider: string,
    model: string,
    usage: Usage,
    options?: { sessionId?: string | null; note?: string }
  ) => void;
  recordLocalTranslatorUsage: (delta: LocalUsageDelta, sessionId?: string | null) => void;
  ensureLocalTranslatorEndpointReady: (cfg: LocalTranslatorConfig) => Promise<void>;
  emitEvent: (type: string, data: any) => void;
}

export class WorkbenchFacade {
  private readonly host: WorkbenchFacadeHost;
  private liveSmokeController: LiveSmokeController | null = null;
  private workbenchTranslateAbortController: AbortController | null = null;
  workbenchTranslateJob: WorkbenchTranslateJobState = {
    status: 'idle',
    startedAt: null,
    endedAt: null,
    workspace: null,
    summary: null,
    error: null,
  };

  constructor(host: WorkbenchFacadeHost) {
    this.host = host;
  }

  isTranslating(): boolean {
    return this.workbenchTranslateJob.status === 'running';
  }

  hasActiveTranslateAbortController(): boolean {
    return Boolean(this.workbenchTranslateAbortController);
  }

  invalidateCache(workspace?: string, clearAll = false): void {
    this.host.projectionCache.invalidate(workspace ?? this.host.getWorkspace(), clearAll);
  }

  private readWorkspaceJson(relPath: string): any | null {
    return readWorkspaceJsonSafe(this.host.getWorkspace(), relPath);
  }

  async pickFolder(initialDir: string | undefined, title?: string): Promise<FolderPickResult> {
    const existing = this.host.getPickFolderInFlight();
    if (existing) {
      return existing;
    }
    const pending = this.host
      .folderPicker({
        initialDir: initialDir?.trim() || this.host.getWorkspace(),
        ...(title ? { title } : {}),
      })
      .finally(() => {
        if (this.host.getPickFolderInFlight() === pending) {
          this.host.setPickFolderInFlight(null);
        }
      });
    this.host.setPickFolderInFlight(pending);
    return pending;
  }

  async pickWorkbenchImportFolder(initialDir?: string): Promise<FolderPickResult> {
    return this.pickFolder(initialDir?.trim() || this.host.getWorkspace(), '选择外部已解包目录');
  }

  async pickWorkbenchToolFolder(initialDir?: string): Promise<FolderPickResult> {
    return this.pickFolder(
      initialDir?.trim() || this.host.getGlobalConfigDir() || this.host.getWorkspace(),
      '选择本机工具目录（如 GARbro 文件夹）'
    );
  }

  getWorkbenchTranslateJobState(): WorkbenchTranslateJobState {
    return {
      ...this.workbenchTranslateJob,
      ...(this.workbenchTranslateJob.summary ? { summary: { ...this.workbenchTranslateJob.summary } } : {}),
    };
  }

  async getEngineeringStatus(options?: { forceRefresh?: boolean }): Promise<any> {
    const activeWorkspace = this.host.getWorkspace();
    const cacheKey = workspaceKey(activeWorkspace);
    if (!options?.forceRefresh) {
      const cached = this.host.projectionCache.getEngineeringStatus(cacheKey);
      if (cached !== undefined) {
        return cached;
      }
    }

    let rawStatus = '';
    try {
      rawStatus = getVnStatus(activeWorkspace);
    } catch (err: any) {
      rawStatus = String(err?.message || err);
    }

    let detectedEngine = 'unknown';
    let engineId: string | null = null;
    let engineName: string | null = null;
    let engineKnown = false;
    try {
      const summary = detectVnEngineSummary(activeWorkspace);
      const detected = summary.text.trim();
      if (detected) {
        detectedEngine = detected;
      }
      engineId = summary.engineId;
      engineName = summary.engineName;
      engineKnown = summary.engineKnown;
    } catch {
      // Keep fallback 'unknown' when engine detection fails
    }

    const wsPaths = resolveWorkspacePaths(activeWorkspace);
    const hasUnpacked = fs.existsSync(wsPaths.unpackedDir);
    const hasBuild = fs.existsSync(wsPaths.buildDir);

    const planDoc = this.readWorkspaceJson(WORKSPACE_PLAN_REL);
    const planCfg = planDoc && typeof planDoc.config === 'object' ? planDoc.config : null;
    const planAnalysis = planDoc && typeof planDoc.analysis === 'object' ? planDoc.analysis : null;
    const plan = planCfg
      ? {
          model: String(planCfg.model || ''),
          modelFamily: String(planCfg.model_family || 'generic'),
          batchMaxLines: Number(planCfg.batch_max_lines || 0),
          batchMaxSourceTokens: Number(planCfg.batch_max_source_tokens || 0),
          sessionMaxSourceTokens: Number(planCfg.session_max_source_tokens || 0),
          concurrency: Number(planCfg.concurrency || 1),
          ...(planAnalysis
            ? {
                totalRows: Number(planAnalysis.total_rows || 0),
                estimatedSourceTokens: Number(planAnalysis.estimated_source_tokens || 0),
              }
            : {}),
        }
      : null;

    const batchManifest = this.readWorkspaceJson(WORKSPACE_BATCHES_MANIFEST_REL);
    const progressDoc = this.readWorkspaceJson(WORKSPACE_PROGRESS_REL);
    const progressSummary = progressDoc && typeof progressDoc.summary === 'object' ? progressDoc.summary : null;
    const manifestBatches: any[] = Array.isArray(batchManifest?.batches) ? batchManifest.batches : [];
    const totalBatches = progressSummary
      ? Number(progressSummary.total_batches ?? manifestBatches.length)
      : manifestBatches.length;
    const totalRows = progressSummary
      ? Number(progressSummary.total_rows ?? batchManifest?.total_rows ?? 0)
      : Number(batchManifest?.total_rows ?? 0);
    const savedPendingQa = progressSummary ? Number(progressSummary.saved_pending_qa || 0) : 0;
    const qaPassed = progressSummary ? Number(progressSummary.qa_passed || 0) : 0;
    const qaFailed = progressSummary ? Number(progressSummary.qa_failed || 0) : 0;
    const pendingBatches = progressSummary
      ? Number(progressSummary.pending_batches ?? Math.max(0, totalBatches - savedPendingQa - qaPassed - qaFailed))
      : totalBatches;
    const checkedInRows = progressSummary ? Number(progressSummary.checked_in_rows || 0) : 0;
    const rawRouteStats =
      progressSummary && typeof progressSummary.route_stats === 'object'
        ? (progressSummary.route_stats as Record<string, unknown>)
        : null;
    const routeStats = rawRouteStats
      ? {
          tmCache: Number(rawRouteStats.tm_cache || 0),
          localMt: Number(rawRouteStats.local_mt || 0),
          cloudEscalated: Number(rawRouteStats.cloud_escalated || 0),
          cloudSubagent: Number(rawRouteStats.cloud_subagent || 0),
        }
      : undefined;
    const batchProgress =
      totalBatches > 0
        ? {
            totalBatches,
            pendingBatches,
            savedPendingQa,
            qaPassed,
            qaFailed,
            totalRows,
            checkedInRows,
            ...(routeStats ? { routeStats } : {}),
          }
        : null;

    const cpDoc = this.readWorkspaceJson(WORKSPACE_CHECKPOINTS_REL);
    const cpList: any[] = Array.isArray(cpDoc?.checkpoints) ? cpDoc.checkpoints : [];
    const latestCp = cpList.length > 0 ? cpList[cpList.length - 1] : null;
    const checkpoints =
      cpList.length > 0
        ? {
            count: cpList.length,
            latest: latestCp
              ? {
                  commit: String(latestCp.commit || ''),
                  stage: String(latestCp.stage || ''),
                  qaVerified: Boolean(latestCp.qa_verified),
                  summary: String(latestCp.summary || ''),
                  timestamp: String(latestCp.timestamp || ''),
                }
              : null,
          }
        : null;

    const postQaDoc = this.readWorkspaceJson(WORKSPACE_POST_QA_REPORT_REL);
    const postQa = postQaDoc
      ? {
          ok: Boolean(postQaDoc.ok),
          deterministicPassed: Number(postQaDoc.deterministicPassed || 0),
          deterministicFailed: Number(postQaDoc.deterministicFailed || 0),
          affectedBatchIds: Array.isArray(postQaDoc.affectedBatchIds) ? postQaDoc.affectedBatchIds.map(String) : [],
          roleCheckerChunksReviewed: Number(postQaDoc.roleCheckerChunksReviewed || 0),
          ...(postQaDoc.roleCheckerChunksTotal !== undefined
            ? { roleCheckerChunksTotal: Number(postQaDoc.roleCheckerChunksTotal || 0) }
            : {}),
          ...(postQaDoc.roleCheckerPendingChunks !== undefined
            ? { roleCheckerPendingChunks: Number(postQaDoc.roleCheckerPendingChunks || 0) }
            : {}),
          ...(postQaDoc.roleCheckerErrors !== undefined
            ? { roleCheckerErrors: Number(postQaDoc.roleCheckerErrors || 0) }
            : {}),
          ...(postQaDoc.interrupted ? { interrupted: true } : {}),
          ...(typeof postQaDoc.interruptKind === 'string' && postQaDoc.interruptKind
            ? { interruptKind: postQaDoc.interruptKind }
            : {}),
        }
      : null;

    const wsTranslatorOverride = loadWorkspaceTranslatorOverride(activeWorkspace);
    const effectiveTranslator = mergeTranslatorConfig(this.host.configStore.translatorConfig, wsTranslatorOverride);
    const localTranslatorFetch = this.host.configStore.getLocalTranslatorFetch();
    let ollamaRuntime: { running: boolean; version?: string; managedByPaperCup?: boolean } | null = null;
    if (effectiveTranslator.mode === 'local_mt') {
      let origin = '';
      let isLoopback = false;
      try {
        const parsed = new URL(effectiveTranslator.baseUrl);
        origin = parsed.origin;
        isLoopback = isLoopbackHostname(parsed.hostname);
      } catch {
        origin = '';
      }
      const isDefaultOllama = isLocalOllamaCandidate(effectiveTranslator.baseUrl);
      const lastOllama = this.host.configStore.lastOllamaRuntime;
      const isKnownCustomOllama = Boolean(
        origin && isLoopback && lastOllama?.origin === origin && lastOllama.running
      );
      if (isDefaultOllama || isKnownCustomOllama) {
        const now = Date.now();
        if (
          origin &&
          lastOllama &&
          lastOllama.origin === origin &&
          now - lastOllama.checkedAt < ENGINEERING_STATUS_CACHE_TTL_MS
        ) {
          ollamaRuntime = {
            running: lastOllama.running,
            ...(lastOllama.version ? { version: lastOllama.version } : {}),
            managedByPaperCup: lastOllama.managedByPaperCup,
          };
        } else if (origin && (this.host.sessionMode === 'persist' || Boolean(localTranslatorFetch))) {
          try {
            const fetchFn = localTranslatorFetch ?? globalThis.fetch;
            const res = await fetchFn(`${origin}/api/version`, {
              method: 'GET',
              headers: { Accept: 'application/json' },
              signal: AbortSignal.timeout(400),
            });
            if (res.ok) {
              const payload: any = await res.json().catch(() => null);
              const ver =
                typeof payload?.version === 'string' && payload.version.trim()
                  ? payload.version.trim()
                  : undefined;
              const managed = Boolean(lastOllama?.origin === origin && lastOllama.managedByPaperCup);
              this.host.configStore.lastOllamaRuntime = {
                origin,
                running: true,
                ...(ver ? { version: ver } : {}),
                managedByPaperCup: managed,
                checkedAt: now,
              };
              ollamaRuntime = {
                running: true,
                ...(ver ? { version: ver } : {}),
                managedByPaperCup: managed,
              };
            } else {
              ollamaRuntime = { running: false, managedByPaperCup: false };
            }
          } catch {
            ollamaRuntime = { running: false, managedByPaperCup: false };
          }
        }
      }
    }

    const translator = {
      mode: effectiveTranslator.mode,
      model: effectiveTranslator.model,
      preset: effectiveTranslator.preset,
      baseUrl: effectiveTranslator.baseUrl,
      concurrency: effectiveTranslator.concurrency,
      escalateFailedRows: effectiveTranslator.escalateFailedRows,
      hasWorkspaceOverride: Boolean(wsTranslatorOverride),
      ...(ollamaRuntime
        ? {
            ollamaRunning: ollamaRuntime.running,
            ...(ollamaRuntime.version ? { ollamaVersion: ollamaRuntime.version } : {}),
            ollamaManaged: ollamaRuntime.managedByPaperCup,
          }
        : {}),
    };

    const qaEnhanceState = this.host.configStore.getQaEnhanceConfigState(activeWorkspace);
    const storyTreeDoc = this.readWorkspaceJson(WORKSPACE_STORY_TREE_REL);
    const qaEnhance = {
      enabled: qaEnhanceState.effective.enabled,
      model: qaEnhanceState.effective.model,
      autoApplyFixes: qaEnhanceState.effective.autoApplyFixes,
      maxMapChunkLines: qaEnhanceState.effective.maxMapChunkLines,
      hasWorkspaceOverride: Boolean(qaEnhanceState.workspaceOverride),
      hasStoryTree: Boolean(storyTreeDoc?.tree),
      storyTreeChunks:
        storyTreeDoc?.chunks && typeof storyTreeDoc.chunks === 'object'
          ? Object.keys(storyTreeDoc.chunks).length
          : 0,
      hasPersona: fs.existsSync(wsPaths.personaFile),
    };

    const uiLocalizeState = this.host.configStore.getUiLocalizeConfigState(activeWorkspace);
    const uiLocalizeReady = hasPopulatedUiLocalizeManifest(activeWorkspace);
    const uiLocalize = {
      enabled: uiLocalizeState.effective.enabled,
      include: uiLocalizeState.effective.include,
      fontStyle: uiLocalizeState.effective.fontStyle,
      verifyInSmoke: uiLocalizeState.effective.verifyInSmoke,
      hasWorkspaceOverride: Boolean(uiLocalizeState.workspaceOverride),
      ready: uiLocalizeReady.ready,
      stagedCount: uiLocalizeReady.entryCount,
    };

    const statusDoc = {
      workspace: activeWorkspace,
      engine: detectedEngine,
      engineId,
      engineName,
      engineKnown,
      rawStatus,
      hasUnpacked,
      hasBuild,
      skills: this.host.listEngineSkills(),
      plan,
      batchProgress,
      checkpoints,
      postQa,
      qaEnhance,
      uiLocalize,
      translator,
    };
    this.host.projectionCache.setEngineeringStatus(cacheKey, statusDoc);
    return statusDoc;
  }

  async getWorkbenchState(options?: { forceRefresh?: boolean }): Promise<WorkbenchStateResult> {
    const activeWorkspace = this.host.getWorkspace();
    const cacheKey = workspaceKey(activeWorkspace);
    if (!options?.forceRefresh) {
      const cached = this.host.projectionCache.getWorkbenchState(cacheKey);
      if (cached) {
        return {
          ...cached,
          translateJob: this.getWorkbenchTranslateJobState(),
        };
      }
    }

    const homeDir = this.host.getGlobalConfigDir();
    const detection = detectWorkbenchPipeline(activeWorkspace, { homeDir });
    const toolProviders = listWorkbenchToolProviders(activeWorkspace, { homeDir, detection });
    const engineeringStatus = await this.getEngineeringStatus({ forceRefresh: options?.forceRefresh });
    const formsState = this.host.getChatFormsState();
    const summaryCounts = extractWorkbenchSummaryCounts(activeWorkspace);

    let corpusStats: { total: number; translated: number; untranslated: number; qaIssues: number } | null = null;
    if (summaryCounts.scenarioTotal > 0 || summaryCounts.uiTotal > 0) {
      const corpus = queryWorkbenchCorpus(activeWorkspace, {
        track: 'all',
        filter: 'all',
        page: 1,
        pageSize: 1,
        homeDir,
      });
      corpusStats = corpus.stats;
    }

    const rawSmoke = readSmokeReport(activeWorkspace);
    const smokeReport = rawSmoke
      ? {
          ...rawSmoke,
          screenshotUrls: (rawSmoke.screenshots || []).map((s) => {
            const rawRel = String(s.relPath || s.path || '').replace(/\\/g, '/');
            const kind: 'frames' | 'failures' = rawRel.includes('/failures/') ? 'failures' : 'frames';
            const filename = path.basename(s.path || s.relPath || '');
            return {
              label: s.label,
              step: s.step,
              filename,
              kind,
              url: `/api/workbench/smoke/frame/${kind}/${encodeURIComponent(filename)}?workspace=${encodeURIComponent(activeWorkspace)}`,
              width: s.width,
              height: s.height,
            };
          }),
        }
      : null;

    const releaseSummary = readWorkbenchReleaseSummary(activeWorkspace);
    const translateJob = this.getWorkbenchTranslateJobState();

    const result: WorkbenchStateResult = {
      workspace: activeWorkspace,
      detection,
      toolProviders,
      engineeringStatus,
      formsState,
      corpusStats,
      summaryCounts,
      smokeReport,
      releaseSummary,
      translateJob,
      prompts: {
        packAndSmoke: buildPackAndSmokePrompt({
          workspace: activeWorkspace,
          detection,
          corpusStats,
        }),
        releasePackage: buildReleasePackagePrompt({
          workspace: activeWorkspace,
          detection,
          releaseSummary,
        }),
      },
    };
    this.host.projectionCache.setWorkbenchState(cacheKey, result);
    return result;
  }

  prepareWorkbenchRoster() {
    const res = prepareWorkbenchRosterForm(this.host.getWorkspace());
    this.invalidateCache();
    if (res.form) {
      this.host.emitEvent('chat_form_updated', res.form);
    }
    return res;
  }

  async runWorkbenchExtract(options?: { engine?: string }) {
    const activeWorkspace = this.host.getWorkspace();
    const text = await runWorkbenchStructuredOrBuiltinExtract(activeWorkspace, {
      homeDir: this.host.getGlobalConfigDir(),
      engine: options?.engine,
    });
    this.invalidateCache();
    return { ok: true, text, counts: extractWorkbenchSummaryCounts(activeWorkspace) };
  }

  runWorkbenchPlan(options?: { force?: boolean; generateBatches?: boolean }) {
    const activeWorkspace = this.host.getWorkspace();
    ensureDefaultWorkbenchProfile(activeWorkspace);
    const translatorConfig = this.host.configStore.getEffectiveTranslatorConfig(activeWorkspace);
    const model = this.host.getCurrentSession()?.model;
    const modelId = model ? `${model.provider}/${model.id}` : undefined;
    const result = planVnTranslation(activeWorkspace, {
      model: modelId,
      generateBatches: options?.generateBatches ?? true,
      force: options?.force ?? false,
      translatorConfig,
    });
    this.invalidateCache();
    return result;
  }

  startWorkbenchBatchTranslation(params: TranslateBatchesParams = {}): {
    ok: boolean;
    started: boolean;
    job: WorkbenchTranslateJobState;
  } {
    if (this.host.isBusy()) {
      throw new AppError('当前正在执行 AI 对话、子代理或批译任务，请等待完成或先中止。', 409, 'CONFLICT');
    }
    const workspace = this.host.getWorkspace();
    const originSessionId = this.host.getSessionId();
    ensureDefaultWorkbenchProfile(workspace);
    const controller = new AbortController();
    this.workbenchTranslateAbortController = controller;
    const startedAt = new Date().toISOString();
    this.workbenchTranslateJob = {
      status: 'running',
      startedAt,
      endedAt: null,
      workspace,
      summary: null,
      error: null,
    };
    this.host.emitEvent('workbench_translate_state', this.getWorkbenchTranslateJobState());

    void (async () => {
      try {
        const currentSession = this.host.getCurrentSession();
        const summary = await runTranslateBatches(
          {
            cwd: workspace,
            subagentManager: this.host.subagentManager,
            model: currentSession?.model,
            modelRuntime: currentSession?.modelRuntime,
            resolveModelById: (spec) => this.host.resolveConfiguredModelById(spec),
            subagentModelsConfig: this.host.configStore.getSubagentModelsConfigState(workspace).effective,
            homeDir: this.host.getGlobalConfigDir(),
            signal: controller.signal,
            sessionId: originSessionId,
            recordDiagnostics: this.host.sessionMode === 'persist',
            getKnownSecrets: () => this.host.getAllKnownSecrets(),
            onBatchProgress: (progress) => {
              this.invalidateCache(workspace);
              this.host.emitEvent('batch_progress', progress);
            },
            translatorConfig: this.host.configStore.getEffectiveTranslatorConfig(workspace),
            localFetch: this.host.configStore.getLocalTranslatorFetch(),
            onLocalUsage: (delta) => this.host.recordLocalTranslatorUsage(delta, originSessionId),
            ensureLocalEndpointReady: (cfg) => this.host.ensureLocalTranslatorEndpointReady(cfg),
          },
          params
        );
        const endedAt = new Date().toISOString();
        const finalStatus: WorkbenchTranslateJobState['status'] = controller.signal.aborted
          ? 'aborted'
          : summary.ok
            ? 'completed'
            : 'error';
        this.workbenchTranslateJob = {
          status: finalStatus,
          startedAt,
          endedAt,
          workspace,
          summary,
          error: summary.ok ? null : summary.interruptReason || summary.failedBatches?.[0]?.error || '部分批次翻译未完成',
        };
      } catch (err: any) {
        const endedAt = new Date().toISOString();
        const safeMsg = redactSecrets(String(err?.message || err), this.host.getAllKnownSecrets());
        this.workbenchTranslateJob = {
          status: controller.signal.aborted ? 'aborted' : 'error',
          startedAt,
          endedAt,
          workspace,
          summary: null,
          error: safeMsg,
        };
      } finally {
        if (this.workbenchTranslateAbortController === controller) {
          this.workbenchTranslateAbortController = null;
        }
        this.invalidateCache(workspace);
        this.host.emitEvent('workbench_translate_state', this.getWorkbenchTranslateJobState());
      }
    })();

    return {
      ok: true,
      started: true,
      job: this.getWorkbenchTranslateJobState(),
    };
  }

  abortWorkbenchBatchTranslation(): {
    ok: boolean;
    aborted: boolean;
    job: WorkbenchTranslateJobState;
  } {
    const controller = this.workbenchTranslateAbortController;
    if (!controller || this.workbenchTranslateJob.status !== 'running') {
      return { ok: true, aborted: false, job: this.getWorkbenchTranslateJobState() };
    }
    controller.abort();
    this.host.subagentManager.abortActiveTasks('批量翻译已被用户手动中止。');
    return { ok: true, aborted: true, job: this.getWorkbenchTranslateJobState() };
  }

  runWorkbenchQa(options?: { track?: string }) {
    const activeWorkspace = this.host.getWorkspace();
    ensureDefaultWorkbenchProfile(activeWorkspace);
    const homeDir = this.host.getGlobalConfigDir();
    let mergeSummary: ReturnType<typeof mergeVnBatches> | null = null;
    let mergeNotice: string | null = null;
    try {
      mergeSummary = mergeVnBatches(activeWorkspace, {
        track: options?.track,
        allowPartial: true,
      });
    } catch (err: any) {
      mergeNotice = String(err?.message || err);
    }
    const corpus = queryWorkbenchCorpus(activeWorkspace, {
      track: options?.track === 'scenario' || options?.track === 'ui' ? options.track : 'all',
      filter: 'all',
      page: 1,
      pageSize: 1,
      homeDir,
    });
    let verifyReport: { text: string; blocked: boolean } | null = null;
    if (mergeSummary?.tracks?.length) {
      const firstResults = mergeSummary.tracks[0].results_path;
      try {
        verifyReport = verifyVnQa(activeWorkspace, { pairs: firstResults, json: true });
      } catch {
        verifyReport = null;
      }
    }
    this.invalidateCache();
    return {
      ok: corpus.stats.qaIssues === 0 && !(verifyReport?.blocked ?? false),
      mergeSummary,
      mergeNotice,
      stats: corpus.stats,
      verifyReport,
    };
  }

  async runWorkbenchSmoke(options?: {
    smokeMode?: 'boot' | 'direct_scene' | 'auto';
    skipVision?: boolean;
  }) {
    const activeWorkspace = this.host.getWorkspace();
    ensureDefaultWorkbenchProfile(activeWorkspace);
    const originSessionId = this.host.getSessionId();
    const currentSession = this.host.getCurrentSession();
    const hasVisionModel = Boolean(currentSession?.model && currentSession?.modelRuntime);
    const skipVision = options?.skipVision ?? !hasVisionModel;
    const vision =
      !skipVision && currentSession?.model && currentSession?.modelRuntime
        ? createSmokeVisionBridge({
            getModel: () => this.host.getCurrentSession()?.model,
            getModelRuntime: () => this.host.getCurrentSession()?.modelRuntime,
            getVisionFallbackModel: () => this.host.resolveSmokeVisionFallbackModel(),
            onUsage: (provider, modelId, usage) => {
              this.host.recordSessionUsage('cloud:smoke-vision', provider, modelId, usage, {
                sessionId: originSessionId,
              });
            },
          })
        : undefined;

    const report = await runVnSmokeTest(activeWorkspace, {
      smokeMode: options?.smokeMode,
      skipVision,
      driver: this.host.getSmokeDriver(),
      vision,
    });
    this.invalidateCache();
    return report;
  }

  // ---- Live Smoke Controller ----

  private getOrCreateLiveSmokeController(): LiveSmokeController {
    if (!this.liveSmokeController) {
      this.liveSmokeController = new LiveSmokeController({
        workspace: this.host.getWorkspace(),
        homeDir: this.host.getGlobalConfigDir(),
        driverFactory: this.host.getLiveSmokeDriverFactory(),
        onStateChange: (state) => {
          this.host.emitEvent('smoke_live_state', state);
        },
      });
    }
    return this.liveSmokeController;
  }

  getLiveSmokeState(): LiveSmokeState {
    if (!this.liveSmokeController) {
      let defaultMuted = true;
      try {
        defaultMuted = this.host.configStore.getSmokeConfigState(this.host.getWorkspace()).effective.muteAudio;
      } catch {
        defaultMuted = true;
      }
      return {
        sessionId: null,
        status: 'idle',
        mode: null,
        smokeMode: null,
        exeRel: null,
        windowTitle: null,
        pid: null,
        width: 0,
        height: 0,
        captureMethod: null,
        frameSeq: 0,
        lastFrameAt: null,
        startedAt: null,
        error: null,
        viewerCount: 0,
        pausedStream: true,
        muted: defaultMuted,
      };
    }
    return this.liveSmokeController.getState();
  }

  stopLiveSmoke(): Promise<LiveSmokeState> {
    if (!this.liveSmokeController) {
      return Promise.resolve(this.getLiveSmokeState());
    }
    return this.liveSmokeController.stop();
  }

  getLiveSmokeCapturedLedger(): LiveSmokeLedgerSummaryEntry[] {
    return this.liveSmokeController?.getCapturedLedger() ?? [];
  }

  getLatestLiveSmokeFrame(): LiveSmokeFrame | null {
    return this.liveSmokeController?.getLatestFrame() ?? null;
  }

  disposeLiveSmoke(): void {
    this.liveSmokeController?.dispose();
  }
}

export interface WorkbenchFacade {
  startLiveSmoke(options?: LiveSmokeStartOptions): Promise<LiveSmokeState>;
  setLiveSmokeMuted(muted: boolean): Promise<LiveSmokeState>;
  captureLiveSmokeFrame(options?: Parameters<LiveSmokeController['captureFrame']>[0]): Promise<LiveSmokeFrame>;
  waitLiveSmokeFrame(options?: LiveSmokeWaitOptions): Promise<LiveSmokeFrame>;
  advanceLiveSmokeDialogue(options?: LiveSmokeAdvanceOptions): Promise<LiveSmokeAdvanceResult>;
  runLiveSmokeBatch(
    steps: ReadonlyArray<LiveSmokeBatchStep>,
    options?: { annotateGrid?: boolean }
  ): Promise<LiveSmokeBatchResult>;
  commitLiveSmokeReport(options: LiveSmokeCommitReportOptions): Promise<LiveSmokeCommitReportResult>;
  sendLiveSmokeInput(action: LiveSmokeInputAction): Promise<LiveSmokeState>;
  subscribeLiveSmokeStream(listener: (frame: LiveSmokeFrame) => void): () => void;
}

const LIVE_SMOKE_DELEGATES: ReadonlyArray<readonly [keyof WorkbenchFacade, keyof LiveSmokeController]> = [
  ['startLiveSmoke', 'start'],
  ['setLiveSmokeMuted', 'setMuted'],
  ['captureLiveSmokeFrame', 'captureFrame'],
  ['waitLiveSmokeFrame', 'waitForFrame'],
  ['advanceLiveSmokeDialogue', 'advanceDialogue'],
  ['runLiveSmokeBatch', 'runBatch'],
  ['commitLiveSmokeReport', 'commitReport'],
  ['sendLiveSmokeInput', 'sendInput'],
  ['subscribeLiveSmokeStream', 'addViewer'],
];

for (const [facadeMethod, controllerMethod] of LIVE_SMOKE_DELEGATES) {
  (WorkbenchFacade.prototype as any)[facadeMethod] = function (this: WorkbenchFacade, ...args: unknown[]) {
    const controller = (this as unknown as { getOrCreateLiveSmokeController(): LiveSmokeController })
      .getOrCreateLiveSmokeController();
    return (controller[controllerMethod] as (...a: unknown[]) => unknown)(...args);
  };
}

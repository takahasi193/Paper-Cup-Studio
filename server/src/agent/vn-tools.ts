import fs from 'node:fs';
import { Type } from '@sinclair/typebox';
import type { Usage } from '@earendil-works/pi-ai';
import { defineTool } from '@earendil-works/pi-coding-agent';
import {
  DEFAULT_CLOUD_CONCURRENCY,
  DEFAULT_POST_QA_CHUNK_LINES,
  MAX_CLOUD_CONCURRENCY,
} from '../vn/classify.js';
import {
  acceptVnRelease,
  applyVnTranslations,
  classifyVnScripts,
  detectVnEngines,
  extractVnRoster,
  getVnStatus,
  learnVnSkill,
  mergeVnBatches,
  planVnTranslation,
  promoteVnSkill,
  releaseVnPatch,
  repackVnArchives,
  requestVnCharacterConfirmation,
  runVnCheckpoint,
  runVnSmokeTest,
  unpackVnArchives,
  verifyVnQa,
  writebackVnCopy,
  type VnGateResult,
} from '../vn/core.js';
import {
  getGameAdapterContractSpec,
  inspectGameAdapters,
  promoteGameAdapter,
  resolveWorkspaceGameAdapter,
  runAdapterBuildPatchForWorkspace,
  runAdapterExtractToWorkspace,
} from '../vn/adapter.js';
import {
  auditExtractedWorkspaceReadiness,
  runRuntimeSmokeOracle,
  verifyAdapterStatic,
  type ExtractReadinessAuditResult,
} from '../vn/oracles.js';
import {
  detectWorkbenchPipeline,
  importExternalUnpackedDir,
  installWorkbenchCuratedTool,
  listCandidateArchivesForGarbro,
  listWorkbenchToolProviders,
  runRvpackerTxtInsert,
  runVnTextPatchInsert,
  runWorkbenchHeadlessTool,
} from '../vn/workbench.js';
import type { ChatFormRecord } from '../vn/roster.js';
import type { SmokeExecutionDriver } from '../vn/smoke.js';
import { getUiLocalizeConfigState, hasPopulatedUiLocalizeManifest } from '../vn/ui-localize-config.js';
import { getSmokeConfigState } from '../vn/smoke-config.js';
import {
  QA_ENHANCE_MAX_MAP_CHUNK_LINES,
  QA_ENHANCE_MIN_MAP_CHUNK_LINES,
  getQaEnhanceConfigState,
} from '../vn/qa-enhance-config.js';
import type { SubagentModelsConfig } from '../vn/subagent-config.js';
import { hasPopulatedWorkspacePersonaFile } from '../vn/persona-builder.js';
import { isSymlinkPath, loadProfile } from '../vn/profile.js';
import {
  WORKSPACE_PERSONA_REL,
  WORKSPACE_STORY_TREE_REL,
  resolveWorkspacePaths,
} from '../vn/workspace-paths.js';
import {
  type BatchProgressEvent,
  runBuildPersona,
  runPostQaParallel,
  runTranslateBatches,
} from './batch-orchestrator.js';
import {
  type LiveSmokeAdvanceOptions,
  type LiveSmokeAdvanceResult,
  type LiveSmokeBatchResult,
  type LiveSmokeBatchStep,
  type LiveSmokeCommitFrameInput,
  type LiveSmokeCommitReportOptions,
  type LiveSmokeCommitReportResult,
  type LiveSmokeFrame,
  type LiveSmokeInputAction,
  type LiveSmokeLedgerSummaryEntry,
  type LiveSmokeProbeRowInput,
  type LiveSmokeSourceMode,
  type LiveSmokeStartOptions,
  type LiveSmokeState,
  type LiveSmokeWaitCondition,
  type LiveSmokeWaitOptions,
  clampNormCoord,
  normalizeLiveSmokeKey,
} from '../vn/smoke-live.js';
import { createSmokeVisionBridge } from './smoke-vision.js';
import type {
  LocalTranslatorConfig,
  LocalUsageDelta,
  PublicLocalTranslatorConfig,
} from './local-translator.js';
import { redactSecrets } from '../security/secrets.js';
import type {
  SubagentManager,
  SubagentTaskUpdatedListener,
} from '../subagents/subagent-manager.js';

function mergeAbortSignals(a?: AbortSignal, b?: AbortSignal): { signal?: AbortSignal; cleanup: () => void } {
  if (!a && !b) return { signal: undefined, cleanup: () => {} };
  if (a && !b) return { signal: a, cleanup: () => {} };
  if (!a && b) return { signal: b, cleanup: () => {} };
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (a!.aborted || b!.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  a!.addEventListener('abort', onAbort, { once: true });
  b!.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      a!.removeEventListener('abort', onAbort);
      b!.removeEventListener('abort', onAbort);
    },
  };
}

interface FormattedVnResult {
  text: string;
  isError?: boolean;
}

async function executeVnTool<T>(
  cwd: string,
  fallbackText: string,
  action: (workspace: string, signal?: AbortSignal) => T | Promise<T>,
  format: (result: T) => FormattedVnResult,
  signal?: AbortSignal,
  extraSignal?: AbortSignal,
  getKnownSecrets?: () => Iterable<string>
) {
  const merged = mergeAbortSignals(signal, extraSignal);
  try {
    const result = await action(cwd, merged.signal);
    const formatted = format(result);
    const output = redactSecrets(formatted.text.trim() || fallbackText, getKnownSecrets?.());
    const isError = Boolean(formatted.isError);
    return {
      content: [{ type: 'text' as const, text: output }],
      details: { exitCode: isError ? 1 : 0 },
      ...(isError ? { isError: true } : {}),
    };
  } catch (err: any) {
    const output = redactSecrets(String(err?.message || err).trim() || fallbackText, getKnownSecrets?.());
    return {
      content: [{ type: 'text' as const, text: output }],
      details: { exitCode: 1 },
      isError: true,
    };
  } finally {
    merged.cleanup();
  }
}

function validationError(message: string) {
  return {
    content: [{ type: 'text' as const, text: message }],
    details: { exitCode: 1 },
    isError: true,
  };
}

const HEURISTIC_REFERENCE_DISCLAIMER =
  '[Reference Shortcut] Built-in vn_detect/vn_unpack/vn_classify are heuristic reference shortcuts covering only limited standard formats (NOT sole truth); if results are incomplete, zero-row, or mismatch a vendor variant, switch freely to vn_oss_tool (GARbro/FreeMote/VNTextPatch/unrpyc), search via web_search / vn_re_lookup / tool_cache, or author custom scripts + a schema: 2 adapter.';

function appendHeuristicReferenceDisclaimer(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return HEURISTIC_REFERENCE_DISCLAIMER;
  if (trimmed.includes(HEURISTIC_REFERENCE_DISCLAIMER)) return trimmed;
  return `${trimmed}\n${HEURISTIC_REFERENCE_DISCLAIMER}`;
}

export interface VnToolOptions {
  includeLegacyTools?: boolean;
  onSkillChanged?: () => void | Promise<void>;
  getTurnSignal?: () => AbortSignal | undefined;
  getKnownSecrets?: () => Iterable<string>;
  getHomeDir?: () => string | null;
  subagentManager?: SubagentManager;
  getModel?: () => any;
  getModelRuntime?: () => any;
  resolveModelById?: (spec: string) => any;
  getSubagentModelsConfig?: (cwd?: string) => SubagentModelsConfig;
  getVisionFallbackModel?: () => any;
  getQaEnhanceModel?: (requireEnabled?: boolean) => any;
  getSessionId?: () => string | null;
  shouldRecordDiagnostics?: () => boolean;
  onSubagentActivity?: (role: string, delta: string, callId?: string) => void;
  onBatchProgress?: (event: BatchProgressEvent) => void;
  onTaskUpdated?: SubagentTaskUpdatedListener;
  getTranslatorConfig?: () => LocalTranslatorConfig;
  getPublicTranslatorConfig?: () => PublicLocalTranslatorConfig;
  localTranslatorFetch?: typeof fetch;
  onLocalUsage?: (delta: LocalUsageDelta) => void;
  ensureLocalEndpointReady?: (cfg: LocalTranslatorConfig) => Promise<void>;
  smokeDriver?: SmokeExecutionDriver;
  liveSmoke?: {
    getState: () => LiveSmokeState;
    getLatestFrame?: () => LiveSmokeFrame | null;
    getCapturedLedger?: () => LiveSmokeLedgerSummaryEntry[];
    start: (opts?: LiveSmokeStartOptions) => Promise<LiveSmokeState>;
    stop: () => Promise<LiveSmokeState>;
    captureFrame: (opts?: {
      format?: 'png' | 'jpeg';
      saveToDisk?: boolean;
      alsoJpeg?: boolean;
      annotateGrid?: boolean;
      markerX?: number | null;
      markerY?: number | null;
    }) => Promise<LiveSmokeFrame>;
    waitForFrame?: (opts?: LiveSmokeWaitOptions) => Promise<LiveSmokeFrame>;
    sendInput: (action: LiveSmokeInputAction) => Promise<LiveSmokeState>;
    advanceDialogue?: (opts?: LiveSmokeAdvanceOptions) => Promise<LiveSmokeAdvanceResult>;
    runBatch?: (
      steps: ReadonlyArray<LiveSmokeBatchStep>,
      opts?: { annotateGrid?: boolean }
    ) => Promise<LiveSmokeBatchResult>;
    commitReport?: (opts: LiveSmokeCommitReportOptions) => Promise<LiveSmokeCommitReportResult>;
  };
  onVisionUsage?: (provider: string, modelId: string, usage: Usage) => void;
  onChatFormUpdated?: (form: ChatFormRecord) => void;
}

export type CreateVnToolsOptions = VnToolOptions;

export function createVnTools(cwdProvider: () => string, options?: VnToolOptions) {
  const observedCorpusStructureFailures = new Set<string>();
  const runAction = <T>(
    fallbackText: string,
    action: (workspace: string, signal?: AbortSignal) => T | Promise<T>,
    format: (result: T) => FormattedVnResult,
    signal?: AbortSignal
  ) =>
    executeVnTool(
      cwdProvider(),
      fallbackText,
      action,
      format,
      signal,
      options?.getTurnSignal?.(),
      options?.getKnownSecrets
    );

  const runText = (
    fallbackText: string,
    action: (workspace: string, signal?: AbortSignal) => string | Promise<string>,
    signal?: AbortSignal
  ) => runAction(fallbackText, action, (text) => ({ text }), signal);

  const runReferenceText = async (
    fallbackText: string,
    action: (workspace: string, signal?: AbortSignal) => string | Promise<string>,
    signal?: AbortSignal
  ) => {
    const res = await runAction(
      fallbackText,
      action,
      (text) => ({ text: appendHeuristicReferenceDisclaimer(text.trim() || fallbackText) }),
      signal
    );
    if (res.isError && res.content?.[0]?.type === 'text') {
      res.content[0].text = appendHeuristicReferenceDisclaimer(res.content[0].text);
    }
    return res;
  };

  const runGate = (
    fallbackText: string,
    action: (workspace: string, signal?: AbortSignal) => VnGateResult | Promise<VnGateResult>,
    signal?: AbortSignal
  ) => runAction(fallbackText, action, (res) => ({ text: res.text, isError: res.blocked }), signal);

  const resolveVisionFallbackModel = () => {
    if (options?.getVisionFallbackModel) {
      return options.getVisionFallbackModel();
    }
    const runtime = options?.getModelRuntime?.();
    if (!runtime) return undefined;
    const configured = getSmokeConfigState(cwdProvider(), options?.getHomeDir?.() ?? null).effective.visionModel.trim();
    if (!configured) return undefined;
    const lower = configured.toLowerCase();
    const available: readonly any[] = runtime.getAvailableSnapshot?.() ?? [];
    const exact = available.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower);
    if (exact) return exact;
    const bare = available.filter((m) => String(m.id).toLowerCase() === lower);
    if (bare.length === 1) return bare[0];
    const slash = configured.indexOf('/');
    if (slash > 0 && slash < configured.length - 1 && typeof runtime.getModel === 'function') {
      return runtime.getModel(configured.slice(0, slash), configured.slice(slash + 1));
    }
    return undefined;
  };

  const resolveQaEnhanceModel = (requireEnabled: boolean) => {
    if (options?.getQaEnhanceModel) {
      return options.getQaEnhanceModel(requireEnabled);
    }
    const runtime = options?.getModelRuntime?.();
    if (!runtime) return undefined;
    const cfg = getQaEnhanceConfigState(cwdProvider(), options?.getHomeDir?.() ?? null).effective;
    if (requireEnabled && !cfg.enabled) return undefined;
    const configured = cfg.model.trim();
    if (!configured) return undefined;
    const lower = configured.toLowerCase();
    const available: readonly any[] = runtime.getAvailableSnapshot?.() ?? [];
    const exact = available.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower);
    if (exact) return exact;
    const bare = available.filter((m) => String(m.id).toLowerCase() === lower);
    if (bare.length === 1) return bare[0];
    const slash = configured.indexOf('/');
    if (slash > 0 && slash < configured.length - 1 && typeof runtime.getModel === 'function') {
      return runtime.getModel(configured.slice(0, slash), configured.slice(slash + 1));
    }
    return undefined;
  };

  const buildVisionBridge = (skipVision?: boolean) =>
    !skipVision && options?.getModel && options?.getModelRuntime
      ? createSmokeVisionBridge({
          getModel: options.getModel,
          getModelRuntime: options.getModelRuntime,
          getVisionFallbackModel: resolveVisionFallbackModel,
          onUsage: options.onVisionUsage,
        })
      : undefined;

  const vnDetectTool = defineTool({
    name: 'vn_detect',
    label: 'Detect VN Engine',
    description: 'Detect VN engine, archives, and coverage summary in workspace.',
    parameters: Type.Object({}),
    execute: async (_toolCallId, _params, signal) =>
      runReferenceText('No engine detected.', (ws) => detectVnEngines(ws), signal),
  });

  const checkQaEnhancePersonaPending = (ws: string) => {
    const homeDir = options?.getHomeDir?.() ?? null;
    const cfg = getQaEnhanceConfigState(ws, homeDir).effective;
    const wsPaths = resolveWorkspacePaths(ws);
    const scenarioPath = wsPaths.buildTrackFile('scenario');
    const hasScenarioBuild =
      !isSymlinkPath(scenarioPath) &&
      fs.existsSync(scenarioPath) &&
      fs.statSync(scenarioPath).isFile() &&
      fs.statSync(scenarioPath).size > 0;
    const hasWorkspacePersona = hasPopulatedWorkspacePersonaFile(ws);
    const loadedProfile = loadProfile(ws).profile;
    const hasExplicitPersonaFile = Boolean(loadedProfile?.personaFile?.trim());
    return {
      enabled: cfg.enabled,
      hasScenarioBuild,
      personaMissing: cfg.enabled && hasScenarioBuild && !hasWorkspacePersona && !hasExplicitPersonaFile,
    };
  };

  const formatLiveSmokeRunningReminder = (): string | null => {
    const st = options?.liveSmoke?.getState?.();
    if (!st || st.status !== 'running') return null;
    const sid = st.sessionId ?? 'active';
    if (!st.reportCommitted) {
      return `[Live Smoke 提醒] 实时冒烟沙箱仍在运行（sessionId=${sid}，已抓帧=${st.frameSeq}，reportCommitted=false）。若画面核验已完成，请调用 vn_smoke_live(action="commit_report", frames=[...], autoStop=true) 落盘正式 smoke/report.json 并自动释放沙箱，或调用 vn_smoke_live(action="stop") 关闭沙箱。`;
    }
    return `[Live Smoke 提醒] 实时冒烟沙箱仍在运行（sessionId=${sid}，reportCommitted=true）。不再需要观察画面时请调用 vn_smoke_live(action="stop") 释放沙箱。`;
  };

  const vnStatusTool = defineTool({
    name: 'vn_status',
    label: 'VN Status',
    description: 'Check profile readiness, QA enhancement, acceptance state, and translation progress.',
    parameters: Type.Object({}),
    execute: async (_toolCallId, _params, signal) =>
      runText(
        'Status check completed.',
        (ws) => {
          const base = getVnStatus(ws, { homeDir: options?.getHomeDir?.() });
          const reminder = formatLiveSmokeRunningReminder();
          return reminder ? `${base}\n\n${reminder}` : base;
        },
        signal
      ),
  });

  const vnUnpackTool = defineTool({
    name: 'vn_unpack',
    label: 'VN Unpack',
    description: 'Unpack game archives into .papercup/tmp/unpacked/<archive> (builtin, skill, or provider="garbro").',
    parameters: Type.Object({
      archive: Type.Optional(Type.String({ description: 'Specific archive filename' })),
      dest: Type.Optional(Type.String({ description: 'Destination dir inside workspace' })),
      engine: Type.Optional(Type.String({ description: 'Explicit engine id (e.g. kirikiri, renpy, nscripter, or skill name)' })),
      provider: Type.Optional(
        Type.Union(
          [
            Type.Literal('auto'),
            Type.Literal('builtin'),
            Type.Literal('garbro'),
            Type.Literal('skill'),
          ],
          {
            description: 'Unpack provider: auto | builtin | garbro | skill',
          }
        )
      ),
    }),
    execute: async (_toolCallId, params, signal) =>
      runReferenceText(
        'Unpack completed.',
        async (ws, abortSig) => {
          const homeDir = options?.getHomeDir?.();
          if (params.provider === 'garbro') {
            const res = await runWorkbenchHeadlessTool({
              workspace: ws,
              toolId: 'garbro-cli',
              archives: params.archive?.trim() ? [params.archive.trim()] : undefined,
              homeDir,
              signal: abortSig,
            });
            const skippedHint =
              res.skippedMediaCount && res.skippedMediaCount > 0
                ? `\n已跳过媒体封包：${res.skippedMediaCount} 个`
                : '';
            return `${res.summary}${skippedHint}`;
          }
          try {
            return await unpackVnArchives(
              ws,
              {
                engine: params.engine,
                dest: params.dest,
                archive: params.archive,
                ...(homeDir !== undefined ? { homeDir } : {}),
              },
              abortSig
            );
          } catch (err: any) {
            const msg = String(err?.message || err);
            if (/没有可解包的|no supported archive|内置解包器不支持/i.test(msg)) {
              const candidates = listCandidateArchivesForGarbro(ws, { homeDir, includeMedia: true });
              if (candidates.length > 0) {
                const preview = candidates
                  .slice(0, 5)
                  .map((c) => c.rel)
                  .join('、');
                throw new Error(
                  `${msg}\n提示：检测到 ${candidates.length} 个候选封包（${preview}${candidates.length > 5 ? ' 等' : ''}），可改用 vn_oss_tool(action="unpack", tool="garbro-cli") 或 vn_unpack(provider="garbro")。`
                );
              }
            }
            throw err;
          }
        },
        signal
      ),
  });

  const vnOssTool = defineTool({
    name: 'vn_oss_tool',
    label: 'VN OSS Unpack & Script Toolbox',
    description:
      'Headless OSS unpack/codec toolbox (list|install|unpack|decode|insert|import_dir) for GARbro CLI, FreeMote PSB, VNTextPatch, unrpyc, and rvpacker-txt-rs.',
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal('list'),
        Type.Literal('install'),
        Type.Literal('unpack'),
        Type.Literal('decode'),
        Type.Literal('insert'),
        Type.Literal('import_dir'),
      ]),
      tool: Type.Optional(
        Type.Union(
          [
            Type.Literal('garbro-cli'),
            Type.Literal('garbro-mod'),
            Type.Literal('freemote-psb'),
            Type.Literal('freemote'),
            Type.Literal('vntextpatch'),
            Type.Literal('unrpyc'),
            Type.Literal('rvpacker-txt-rs'),
            Type.Literal('rvpacker'),
          ],
          {
            description: 'Target OSS tool id',
          }
        )
      ),
      archives: Type.Optional(
        Type.Array(Type.String(), {
          description: 'Archive rel paths/basenames for unpack',
        })
      ),
      includeMedia: Type.Optional(
        Type.Boolean({
          description: 'Include media archives in unpack (default false)',
        })
      ),
      includeScripts: Type.Optional(
        Type.Boolean({
          description: 'Include Ruby Scripts.* in rvpacker-txt-rs (default false)',
        })
      ),
      sourceDir: Type.Optional(
        Type.String({
          description: 'Source scripts dir (insert) or external unpacked dir (import_dir)',
        })
      ),
      jsonDir: Type.Optional(
        Type.String({
          description: 'Workspace-relative VNTextPatch JSON or rvpacker_txt dir (insert)',
        })
      ),
      outDir: Type.Optional(
        Type.String({
          description: 'Output dir inside .papercup/tmp/ (insert)',
        })
      ),
    }),
    execute: async (_toolCallId, params, signal) => {
      const rawTool = String((params as { tool?: unknown }).tool ?? '').trim().toLowerCase();
      if (rawTool === 'garbro-gui') {
        return validationError(
          'garbro-gui is excluded from Agent execution (GUI windows are never launched). Use tool="garbro-cli" or ask the user to extract/bind a folder in Settings.'
        );
      }

      if (params.action === 'list') {
        return runAction(
          'OSS toolbox status listed.',
          (ws) => {
            const homeDir = options?.getHomeDir?.();
            const detection = detectWorkbenchPipeline(ws, { homeDir });
            const candidates = listCandidateArchivesForGarbro(ws, {
              homeDir,
              detection,
              includeMedia: true,
            });
            const headlessIds = new Set(['garbro-cli', 'freemote-psb', 'vntextpatch', 'unrpyc']);
            const providers = listWorkbenchToolProviders(ws, { homeDir, detection })
              .filter((p) => headlessIds.has(p.id))
              .map((p) => ({
                id: p.id,
                name: p.name,
                stage: p.stage,
                installed: p.installed,
                ...(p.source ? { source: p.source } : {}),
                ...(p.customBoundDir ? { customBoundDir: p.customBoundDir } : {}),
                ...(p.installWarning ? { installWarning: p.installWarning } : {}),
                recommended: p.recommended,
                ...(p.recommendedReason ? { recommendedReason: p.recommendedReason } : {}),
                ...(p.curatedToolId ? { curatedToolId: p.curatedToolId } : {}),
              }));
            return {
              ok: true,
              container: {
                engineId: detection.container.engineId,
                engineName: detection.container.engineName,
                engineKnown: detection.container.engineKnown,
                confidence: detection.container.confidence,
                primaryExe: detection.container.primaryExe,
                unpackedSummary: detection.container.unpackedSummary,
              },
              payload: detection.payload,
              candidateArchives: candidates.map((c) => ({
                rel: c.rel,
                size: c.size,
                category: c.category,
              })),
              providers,
            };
          },
          (payload) => ({ text: JSON.stringify(payload, null, 2) }),
          signal
        );
      }

      if (params.action === 'install') {
        const installAliasMap: Record<string, string> = {
          'garbro-cli': 'garbro-mod',
          'garbro-mod': 'garbro-mod',
          'freemote-psb': 'freemote',
          freemote: 'freemote',
          vntextpatch: 'vntextpatch',
          unrpyc: 'unrpyc',
          'rvpacker-txt-rs': 'rvpacker-txt-rs',
          rvpacker: 'rvpacker-txt-rs',
        };
        const curatedId = installAliasMap[rawTool];
        if (!curatedId) {
          return validationError(
            'vn_oss_tool(action="install") requires `tool` to be one of: garbro-mod (or garbro-cli), freemote (or freemote-psb), vntextpatch, unrpyc, rvpacker-txt-rs.'
          );
        }
        return runAction(
          'OSS tool installed.',
          async (_ws, abortSig) => {
            try {
              const res = await installWorkbenchCuratedTool(curatedId, {
                homeDir: options?.getHomeDir?.(),
                signal: abortSig,
              });
              return {
                ok: true,
                toolId: res.toolId,
                toolDir: res.installed.toolDir,
                entryAbs: res.installed.entryAbs,
                sha256: res.installed.entry.sha256,
              };
            } catch (err: any) {
              const msg = String(err?.message || err);
              if (err?.statusCode === 422) {
                return {
                  ok: false,
                  statusCode: 422,
                  toolId: curatedId,
                  error: msg,
                  guidance:
                    'Upstream release is an interactive setup/installer executable (422) and cannot be auto-installed as a portable binary. Ask the user to install/extract it locally and bind the folder in Settings -> OSS Toolbox (or use vn_oss_tool(action="import_dir", sourceDir=...) if already unpacked).',
                };
              }
              throw err;
            }
          },
          (payload) => ({ text: JSON.stringify(payload, null, 2), isError: !payload.ok }),
          signal
        );
      }

      if (params.action === 'unpack') {
        const normalizedTool = !rawTool || rawTool === 'garbro-mod' ? 'garbro-cli' : rawTool;
        if (normalizedTool !== 'garbro-cli') {
          return validationError(
            `vn_oss_tool(action="unpack") only supports garbro-cli (or alias garbro-mod), got "${rawTool}". Use action="decode" for secondary script tools.`
          );
        }
        return runAction(
          'OSS archive unpack completed.',
          async (ws, abortSig) => {
            const homeDir = options?.getHomeDir?.();
            const provider = listWorkbenchToolProviders(ws, { homeDir }).find((p) => p.id === 'garbro-cli');
            if (!provider?.installed || !provider.executablePath) {
              return {
                ok: false,
                toolId: 'garbro-cli',
                installed: false,
                ...(provider?.installWarning ? { installWarning: provider.installWarning } : {}),
                error:
                  'garbro-cli is not installed. Call vn_oss_tool(action="install", tool="garbro-mod") or ask the user to bind a local GARbro directory in Settings.',
              };
            }
            const archives = params.archives?.map((a) => a.trim()).filter(Boolean);
            const res = await runWorkbenchHeadlessTool({
              workspace: ws,
              toolId: 'garbro-cli',
              ...(archives && archives.length > 0 ? { archives } : {}),
              ...(params.includeMedia !== undefined ? { includeMedia: params.includeMedia } : {}),
              homeDir,
              signal: abortSig,
            });
            return {
              ok: res.ok,
              toolId: res.toolId,
              outputDir: res.outputDir,
              summary: res.summary,
              ...(res.extractedArchives ? { extractedArchives: res.extractedArchives } : {}),
              ...(res.skippedMediaCount !== undefined ? { skippedMediaCount: res.skippedMediaCount } : {}),
              payload: res.payload,
            };
          },
          (payload) => ({ text: JSON.stringify(payload, null, 2), isError: !payload.ok }),
          signal
        );
      }

      if (params.action === 'decode') {
        const decodeAliasMap: Record<string, 'freemote-psb' | 'vntextpatch' | 'unrpyc' | 'rvpacker-txt-rs'> = {
          'freemote-psb': 'freemote-psb',
          freemote: 'freemote-psb',
          vntextpatch: 'vntextpatch',
          unrpyc: 'unrpyc',
          'rvpacker-txt-rs': 'rvpacker-txt-rs',
          rvpacker: 'rvpacker-txt-rs',
        };
        if (rawTool && !decodeAliasMap[rawTool]) {
          return validationError(
            `vn_oss_tool(action="decode") supports freemote-psb (or freemote), vntextpatch, unrpyc, or rvpacker-txt-rs; got "${rawTool}".`
          );
        }
        return runAction(
          'OSS secondary script decode completed.',
          async (ws, abortSig) => {
            const homeDir = options?.getHomeDir?.();
            let targetTool: 'freemote-psb' | 'vntextpatch' | 'unrpyc' | 'rvpacker-txt-rs' | null = rawTool
              ? decodeAliasMap[rawTool]
              : null;
            if (!targetTool) {
              const detection = detectWorkbenchPipeline(ws, { homeDir });
              targetTool = detection.payload.needsSecondaryDecode;
              if (!targetTool) {
                return {
                  ok: false,
                  error:
                    'Could not auto-detect an unambiguous secondary decode tool from .papercup/tmp/unpacked/. Specify `tool` ("freemote-psb" | "vntextpatch" | "unrpyc" | "rvpacker-txt-rs") or inspect vn_oss_tool(action="list").',
                  payload: detection.payload,
                };
              }
            }
            const provider = listWorkbenchToolProviders(ws, { homeDir }).find((p) => p.id === targetTool);
            if (!provider?.installed || !provider.executablePath) {
              return {
                ok: false,
                toolId: targetTool,
                installed: false,
                ...(provider?.installWarning ? { installWarning: provider.installWarning } : {}),
                error: `${targetTool} is not installed. Call vn_oss_tool(action="install", tool="${provider?.curatedToolId || targetTool}") or ask the user to bind a local tool directory in Settings.`,
              };
            }
            const res = await runWorkbenchHeadlessTool({
              workspace: ws,
              toolId: targetTool,
              includeScripts: Boolean(params.includeScripts),
              homeDir,
              signal: abortSig,
            });
            const canClassifyDirectly =
              res.payload.readyForBuiltinClassify ||
              res.payload.counts.json_scripts > 0 ||
              res.payload.counts.rvpacker_txt > 0 ||
              res.payload.counts.renpy_rpy > 0 ||
              res.payload.counts.artemis_ast > 0 ||
              res.payload.counts.kag_ks > 0 ||
              res.payload.counts.plain_txt > 0;
            return {
              ok: res.ok,
              toolId: res.toolId,
              outputDir: res.outputDir,
              summary: res.summary,
              canClassifyDirectly,
              ...(canClassifyDirectly
                ? {
                    nextStepHint:
                      'Decoded JSON/AST/RPY scripts are ready; vn_classify can now ingest them directly into .papercup/data/build/{scenario,ui}.jsonl (or wrap with a schema: 2 GameAdapter for writeback + probe smoke test).',
                  }
                : {}),
              payload: res.payload,
            };
          },
          (payload) => ({ text: JSON.stringify(payload, null, 2), isError: !payload.ok }),
          signal
        );
      }

      if (params.action === 'insert') {
        const insertTarget =
          rawTool === 'rvpacker-txt-rs' || rawTool === 'rvpacker'
            ? 'rvpacker-txt-rs'
            : !rawTool || rawTool === 'vntextpatch'
              ? 'vntextpatch'
              : null;
        if (!insertTarget) {
          return validationError(
            `vn_oss_tool(action="insert") supports tool="vntextpatch" or tool="rvpacker-txt-rs", got "${rawTool}".`
          );
        }
        const sourceDir = params.sourceDir?.trim() || '';
        const jsonDir = params.jsonDir?.trim() || '';
        const outDir =
          params.outDir?.trim() ||
          (insertTarget === 'rvpacker-txt-rs' ? '.papercup/tmp/rvpacker_rebuilt' : '.papercup/tmp/vntextpatch_rebuilt');
        if (!sourceDir || !jsonDir) {
          return validationError('vn_oss_tool(action="insert") requires both `sourceDir` and `jsonDir`.');
        }
        return runAction(
          insertTarget === 'rvpacker-txt-rs' ? 'rvpacker-txt-rs write completed.' : 'VNTextPatch insertlocal completed.',
          async (ws, abortSig) => {
            const homeDir = options?.getHomeDir?.();
            const provider = listWorkbenchToolProviders(ws, { homeDir }).find((p) => p.id === insertTarget);
            if (!provider?.installed || !provider.executablePath) {
              return {
                ok: false,
                toolId: insertTarget,
                installed: false,
                ...(provider?.installWarning ? { installWarning: provider.installWarning } : {}),
                error: `${insertTarget} is not installed. Call vn_oss_tool(action="install", tool="${insertTarget}") or ask the user to bind a local tool directory in Settings.`,
              };
            }
            const res =
              insertTarget === 'rvpacker-txt-rs'
                ? await runRvpackerTxtInsert({
                    workspace: ws,
                    sourceDir,
                    txtDir: jsonDir,
                    outDir,
                    includeScripts: Boolean(params.includeScripts),
                    homeDir,
                    signal: abortSig,
                  })
                : await runVnTextPatchInsert({
                    workspace: ws,
                    sourceDir,
                    jsonDir,
                    outDir,
                    homeDir,
                    signal: abortSig,
                  });
            return {
              toolId: insertTarget,
              ...res,
            };
          },
          (payload) => ({ text: JSON.stringify(payload, null, 2), isError: !payload.ok }),
          signal
        );
      }

      // import_dir
      const sourceDir = params.sourceDir?.trim() || '';
      if (!sourceDir) {
        return validationError('vn_oss_tool(action="import_dir") requires `sourceDir`.');
      }
      return runAction(
        'External unpacked directory imported.',
        (ws) => importExternalUnpackedDir(ws, sourceDir),
        (payload) => ({ text: JSON.stringify(payload, null, 2), isError: !payload.ok }),
        signal
      );
    },
  });

  const vnClassifyTool = defineTool({
    name: 'vn_classify',
    label: 'VN Classify Scripts',
    description: 'Classify unpacked scripts into .papercup/data/build/{scenario,ui}.jsonl and .papercup/data/vn/text.json.',
    parameters: Type.Object({
      unpacked: Type.Optional(Type.String({ description: 'Unpacked dir (default .papercup/tmp/unpacked)' })),
      out: Type.Optional(Type.String({ description: 'Output dir (default .papercup/data/build)' })),
      engine: Type.Optional(Type.String({ description: 'Explicit engine name' })),
    }),
    execute: async (_toolCallId, params, signal) =>
      runReferenceText(
        'Classification completed.',
        (ws) => classifyVnScripts(ws, { unpacked: params.unpacked, out: params.out, engine: params.engine }),
        signal
      ),
  });

  const vnQaTool = defineTool({
    name: 'vn_qa',
    label: 'VN QA Verification',
    description: 'Run deterministic QA on translations via JSONL `pairs` path OR inline `source` + `target`.',
    parameters: Type.Object({
      pairs: Type.Optional(Type.String({ description: 'Path to {source, target} JSONL' })),
      source: Type.Optional(Type.String({ description: 'Inline source line (with target)' })),
      target: Type.Optional(Type.String({ description: 'Inline target line (with source)' })),
      json: Type.Optional(Type.Boolean({ description: 'JSON output' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const hasPairs = typeof params.pairs === 'string' && params.pairs.trim() !== '';
      const hasInline = params.source !== undefined || params.target !== undefined;

      if (hasPairs && hasInline) {
        return validationError('vn_qa accepts either `pairs` OR `source`+`target`, not both.');
      }
      if (!hasPairs && (params.source === undefined || params.target === undefined)) {
        return validationError('vn_qa requires either `pairs` (JSONL path) OR both `source` and `target` strings.');
      }

      return runGate(
        'QA completed.',
        (ws) =>
          verifyVnQa(ws, {
            pairs: hasPairs ? params.pairs!.trim() : undefined,
            source: hasPairs ? undefined : params.source,
            target: hasPairs ? undefined : params.target,
            json: params.json,
          }),
        signal
      );
    },
  });

  const vnApplyTool = defineTool({
    name: 'vn_apply',
    label: 'VN Apply Translation',
    description: 'Legacy: apply translated JSONL into unpacked scripts with QA/coverage gates and .bak backups.',
    parameters: Type.Object({
      track: Type.String({ description: 'Track: scenario or ui' }),
      input: Type.String({ description: 'Merged results JSONL path' }),
      root: Type.String({ description: 'Unpacked game dir' }),
      scene: Type.Optional(Type.String({ description: 'Scene filter' })),
      allowPartial: Type.Optional(Type.Boolean({ description: 'Allow partial writeback' })),
      encoding: Type.Optional(Type.String({ description: 'Output encoding' })),
      json: Type.Optional(Type.Boolean({ description: 'JSON summary' })),
    }),
    execute: async (_toolCallId, params, signal) =>
      runText(
        'Apply completed.',
        (ws) =>
          applyVnTranslations(ws, {
            track: params.track,
            input: params.input,
            root: params.root,
            scene: params.scene,
            allowPartial: params.allowPartial,
            encoding: params.encoding,
            json: params.json,
          }),
        signal
      ),
  });

  const vnRepackTool = defineTool({
    name: 'vn_repack',
    label: 'VN Repack Archive',
    description: 'Legacy: repack unpacked scripts into an exported archive without overwriting originals.',
    parameters: Type.Object({
      source: Type.Optional(Type.String({ description: 'Unpacked source dir' })),
      dest: Type.Optional(Type.String({ description: 'Export dir outside workspace' })),
      dryRun: Type.Optional(Type.Boolean({ description: 'Preview only' })),
      force: Type.Optional(Type.Boolean({ description: 'Overwrite export target' })),
    }),
    execute: async (_toolCallId, params, signal) =>
      runText(
        'Repack completed.',
        (ws, abortSig) =>
          repackVnArchives(
            ws,
            { source: params.source, dest: params.dest, dryRun: params.dryRun, force: params.force },
            abortSig
          ),
        signal
      ),
  });

  const vnAcceptTool = defineTool({
    name: 'vn_accept',
    label: 'VN Accept Release Gate',
    description: 'Run deterministic acceptance gate on patch_manifest.json (or archive) with track+input/report, or archive-only when scope="partial".',
    parameters: Type.Object({
      archive: Type.String({ description: 'Path to patch_manifest.json or repacked archive' }),
      track: Type.Optional(Type.String({ description: 'Track (scenario|ui), paired with input' })),
      input: Type.Optional(Type.String({ description: 'Merged results JSONL, paired with track' })),
      report: Type.Optional(Type.String({ description: 'Report JSON path (alternative to track+input)' })),
      scope: Type.Optional(
        Type.Union([Type.Literal('full'), Type.Literal('partial')], {
          description: 'Acceptance scope: full (default) | partial (archive-only partial/opening patch)',
        })
      ),
      allowNoResidueCheck: Type.Optional(Type.Boolean({ description: 'Override residue_check=false rejection' })),
      allowSkipSmoke: Type.Optional(Type.Boolean({ description: 'Skip runtime smoke gate if user approved' })),
      json: Type.Optional(Type.Boolean({ description: 'JSON output' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const scope = params.scope;
      const isPartial = scope === 'partial';
      const hasReport = typeof params.report === 'string' && params.report.trim() !== '';
      const hasTrackInput =
        typeof params.track === 'string' &&
        params.track.trim() !== '' &&
        typeof params.input === 'string' &&
        params.input.trim() !== '';

      if (!isPartial && !hasReport && !hasTrackInput) {
        return validationError('vn_accept requires `archive` together with either `report` or both `track` and `input`.');
      }

      return runGate(
        'Acceptance check completed.',
        (ws) =>
          acceptVnRelease(ws, {
            archive: params.archive,
            scope,
            report: hasReport ? params.report!.trim() : undefined,
            track: !hasReport && hasTrackInput ? params.track!.trim() : undefined,
            input: !hasReport && hasTrackInput ? params.input!.trim() : undefined,
            allowNoResidueCheck: params.allowNoResidueCheck,
            allowSkipSmoke: params.allowSkipSmoke,
            json: params.json,
          }),
        signal
      );
    },
  });

  const vnReleaseTool = defineTool({
    name: 'vn_release',
    label: 'VN Release Notes & Gate',
    description: 'Verify accepted tracks and generate final release notes.',
    parameters: Type.Object({
      track: Type.Optional(Type.String({ description: 'Single track filter (scenario|ui)' })),
      note: Type.Optional(Type.String({ description: 'Extra release note text' })),
      claimHumanReviewed: Type.Optional(Type.String({ description: 'Workspace-relative human review disclosure file (<=32 KiB)' })),
      out: Type.Optional(Type.String({ description: 'Output file path inside workspace' })),
      overwrite: Type.Optional(Type.Boolean({ description: 'Overwrite existing output file' })),
      dryRun: Type.Optional(Type.Boolean({ description: 'Preview without writing' })),
      json: Type.Optional(Type.Boolean({ description: 'JSON output' })),
    }),
    execute: async (_toolCallId, params, signal) =>
      runText(
        'Release completed.',
        (ws) =>
          releaseVnPatch(ws, {
            track: params.track,
            note: params.note,
            claimHumanReviewed: params.claimHumanReviewed,
            out: params.out,
            overwrite: params.overwrite,
            dryRun: params.dryRun,
            json: params.json,
          }),
        signal
      ),
  });

  const vnLearnSkillTool = defineTool({
    name: 'vn_learn_skill',
    label: 'Learn Engine Unpack & System-Text Skill',
    description:
      'Legacy 4-script skill packager (prefer v2 GameAdapter). Verify unpack/repack or extract/apply scripts and package into .papercup/skills/engine-<engine>/.',
    parameters: Type.Object({
      engine: Type.String({ description: 'Lowercase engine id' }),
      pipeline: Type.Optional(
        Type.Union([Type.Literal('skill'), Type.Literal('builtin'), Type.Literal('direct')], {
          description: 'Pipeline mode: skill | builtin | direct',
        })
      ),
      unpackScript: Type.Optional(Type.String({ description: 'Candidate unpack.py rel path' })),
      repackScript: Type.Optional(Type.String({ description: 'Candidate repack.py rel path' })),
      unpackedDir: Type.Optional(Type.String({ description: 'Unpacked or direct script dir rel path' })),
      extractScript: Type.Optional(Type.String({ description: 'Candidate extract.py rel path' })),
      applyScript: Type.Optional(Type.String({ description: 'Candidate apply.py rel path' })),
      encoding: Type.Optional(Type.String({ description: 'Declared script encoding' })),
      customEncodings: Type.Optional(Type.Array(Type.String(), { description: 'Custom codec names handled by apply.py' })),
      controlPattern: Type.Optional(Type.String({ description: 'Regex for engine control tags' })),
      requireWriteback: Type.Optional(Type.Boolean({ description: 'Require writeback roundtrip (default true)' })),
      confirmLowScenarioCoverage: Type.Optional(Type.Boolean({ description: 'Confirm genuinely low say coverage (default false)' })),
      archive: Type.Optional(Type.String({ description: 'Original game archive rel path' })),
      sampleArchive: Type.Optional(Type.String({ description: 'Subset archive (<=64 MiB) rel path when archive >64 MiB' })),
      suffix: Type.Optional(Type.String({ description: 'Archive extension matcher' })),
      magicHex: Type.Optional(Type.String({ description: 'Container magic hex bytes' })),
      magicOffset: Type.Optional(Type.Integer({ minimum: 0, maximum: 4096, description: 'Magic byte offset (default 0)' })),
      classifyProfile: Type.Optional(
        Type.Union([Type.Literal('kag'), Type.Literal('renpy'), Type.Literal('plain')], {
          description: 'Built-in classifier preset',
        })
      ),
      classifyExtensions: Type.Optional(Type.Array(Type.String(), { description: 'Plain-text script extensions' })),
      classifyTags: Type.Optional(Type.Record(Type.String(), Type.String(), { description: 'Tag -> kind map' })),
      classifyTextAttrs: Type.Optional(Type.Array(Type.String(), { description: 'Ordered text attribute names' })),
      systemTextFiles: Type.Optional(Type.Array(Type.String(), { description: 'System/UI text sources' })),
      rasterUiAssets: Type.Optional(Type.Array(Type.String(), { description: 'Image-baked UI assets' })),
      note: Type.Optional(Type.String({ description: 'Short format note for SKILL.md' })),
      overwrite: Type.Optional(Type.Boolean({ description: 'Overwrite existing skill' })),
      dryRun: Type.Optional(Type.Boolean({ description: 'Verify without writing' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const engine = params.engine.trim();
      const unpackScript = params.unpackScript?.trim() || '';
      const repackScript = params.repackScript?.trim() || '';
      const unpackedDir = params.unpackedDir?.trim() || '';
      const hasPackers = Boolean(unpackScript || repackScript);
      if (!engine || (hasPackers && (!unpackScript || !repackScript)) || (!hasPackers && !unpackedDir)) {
        return validationError(
          'vn_learn_skill requires non-empty `engine` plus either both `unpackScript`+`repackScript` OR `unpackedDir`.'
        );
      }

      let outcomeStatus = '';
      const res = await runAction(
        'Skill learning completed.',
        async (ws, abortSig) => {
          const outcome = await learnVnSkill(
            ws,
            {
              engine,
              pipeline: params.pipeline,
              unpackScript: unpackScript || undefined,
              repackScript: repackScript || undefined,
              unpackedDir: unpackedDir || undefined,
              extractScript: params.extractScript?.trim() || undefined,
              applyScript: params.applyScript?.trim() || undefined,
              encoding: params.encoding?.trim() || undefined,
              customEncodings: params.customEncodings?.map((e) => e.trim()).filter(Boolean),
              controlPattern: params.controlPattern?.trim() || undefined,
              requireWriteback: params.requireWriteback !== false,
              confirmLowScenarioCoverage: Boolean(params.confirmLowScenarioCoverage),
              archive: params.archive?.trim() || undefined,
              sampleArchive: params.sampleArchive?.trim() || undefined,
              suffix: params.suffix?.trim() || undefined,
              magicHex: params.magicHex?.trim() || undefined,
              magicOffset: params.magicOffset,
              classifyProfile: params.classifyProfile,
              classifyExtensions: params.classifyExtensions?.map((ext) => ext.trim()).filter(Boolean),
              classifyTags: params.classifyTags,
              classifyTextAttrs: params.classifyTextAttrs?.map((a) => a.trim()).filter(Boolean),
              systemTextFiles: params.systemTextFiles?.map((s) => s.trim()).filter(Boolean),
              rasterUiAssets: params.rasterUiAssets?.map((s) => s.trim()).filter(Boolean),
              note: params.note?.trim() || undefined,
              overwrite: params.overwrite,
              dryRun: params.dryRun,
            },
            abortSig
          );
          outcomeStatus = outcome.status;
          return outcome;
        },
        (outcome) => ({ text: outcome.summary, isError: outcome.status === 'diagnosed' }),
        signal
      );
      const rejected = !params.dryRun && (Boolean(res.isError) || outcomeStatus !== 'adopted');
      const isError = Boolean(res.isError) || rejected;
      if (!isError && !params.dryRun) {
        await options?.onSkillChanged?.();
      }
      return {
        content: res.content,
        details: { ...(res.details ?? {}), engine, status: outcomeStatus || (isError ? 'diagnosed' : 'adopted'), rejected },
        ...(isError ? { isError: true } : {}),
      };
    },
  });

  const vnPromoteSkillTool = defineTool({
    name: 'vn_promote_skill',
    label: 'Promote or Export Sanitized Engine Skill',
    description: 'Legacy: sanitize and promote a workspace skill to ~/.papercup/skills/ or exportDir.',
    parameters: Type.Object({
      skill: Type.String({ description: 'Workspace skill name (e.g. engine-yuris)' }),
      overwrite: Type.Optional(Type.Boolean({ description: 'Overwrite destination skill' })),
      dryRun: Type.Optional(Type.Boolean({ description: 'Preview without writing' })),
      exportDir: Type.Optional(Type.String({ description: 'Optional PR export dir' })),
      includeTestFixture: Type.Optional(Type.Boolean({ description: 'Include test_fixture.py (default true)' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const skill = params.skill.trim();
      if (!skill) {
        return validationError('vn_promote_skill requires non-empty `skill` name (e.g. engine-nexas-pacf).');
      }
      const result = await runText(
        'Skill promotion completed.',
        (ws) =>
          promoteVnSkill(ws, skill, {
            overwrite: params.overwrite,
            dryRun: params.dryRun,
            exportDir: params.exportDir?.trim() || undefined,
            includeTestFixture: params.includeTestFixture,
          }),
        signal
      );
      if (!result.isError && !params.dryRun && !params.exportDir?.trim()) {
        await options?.onSkillChanged?.();
      }
      return result;
    },
  });

  const vnPlanTool = defineTool({
    name: 'vn_plan',
    label: 'VN Text Plan & Batch Split',
    description: 'Analyze .papercup/data/build/*.jsonl, save .papercup/data/vn/plan.json, and optionally split batches.',
    parameters: Type.Object({
      model: Type.Optional(Type.String({ description: 'Target translation model name' })),
      family: Type.Optional(Type.String({ description: 'Model family (qwen/deepseek/gemini/claude/openai/generic)' })),
      batchMaxLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: 'Max rows/batch (1..500)' })),
      batchMaxSourceTokens: Type.Optional(Type.Integer({ minimum: 100, description: 'Max source tokens/batch (>=100)' })),
      sessionMaxSourceTokens: Type.Optional(Type.Integer({ minimum: 100, description: 'Max source tokens/session (>=batchMaxSourceTokens)' })),
      concurrency: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_CLOUD_CONCURRENCY,
          description: `Worker lanes (1..${MAX_CLOUD_CONCURRENCY}, default ${DEFAULT_CLOUD_CONCURRENCY})`,
        })
      ),
      marginRatio: Type.Optional(Type.Number({ minimum: 0, maximum: 0.5, description: 'Safety margin (default 0.10)' })),
      generateBatches: Type.Optional(Type.Boolean({ description: 'Write .papercup/tmp/work/batches/batch_xxx.jsonl + manifest.json' })),
      force: Type.Optional(Type.Boolean({ description: 'Regenerate batches even if work/out exists' })),
      note: Type.Optional(Type.String({ description: 'Config history note' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      if (
        params.batchMaxSourceTokens !== undefined &&
        params.sessionMaxSourceTokens !== undefined &&
        params.sessionMaxSourceTokens < params.batchMaxSourceTokens
      ) {
        return validationError('vn_plan requires sessionMaxSourceTokens >= batchMaxSourceTokens.');
      }
      const res = await runAction(
        'Plan analysis completed.',
        (ws) => {
          const pubCfg = options?.getPublicTranslatorConfig?.();
          return planVnTranslation(ws, {
            model: params.model,
            family: params.family,
            batchMaxLines: params.batchMaxLines,
            batchMaxSourceTokens: params.batchMaxSourceTokens,
            sessionMaxSourceTokens: params.sessionMaxSourceTokens,
            concurrency: params.concurrency,
            marginRatio: params.marginRatio,
            generateBatches: params.generateBatches,
            force: params.force,
            note: params.note,
            ...(pubCfg
              ? {
                  translatorConfig: {
                    mode: pubCfg.mode,
                    model: pubCfg.model,
                    preset: pubCfg.preset,
                    packetLines: pubCfg.packetLines,
                    concurrency: pubCfg.concurrency,
                  },
                }
              : {}),
          });
        },
        (payload) => {
          const reminder = formatLiveSmokeRunningReminder();
          const out = reminder ? { ...payload, liveSmokeNotice: reminder } : payload;
          return { text: JSON.stringify(out, null, 2) };
        },
        signal
      );
      if (!res.isError && params.generateBatches) {
        options?.onBatchProgress?.({
          type: 'plan',
          summary: 'Generated batch manifest',
          timestamp: new Date().toISOString(),
        });
      }
      return res;
    },
  });

  const vnCheckpointTool = defineTool({
    name: 'vn_checkpoint',
    label: 'VN Local Git Checkpoint',
    description: 'Manage local Git checkpoints in the workspace (init|save|list|rollback).',
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal('init'),
        Type.Literal('save'),
        Type.Literal('list'),
        Type.Literal('rollback'),
      ]),
      stage: Type.Optional(Type.String({ description: 'Stage name for save' })),
      summary: Type.Optional(Type.String({ description: 'Checkpoint note' })),
      qaVerified: Type.Optional(Type.Boolean({ description: 'True only after full QA passed' })),
      commit: Type.Optional(Type.String({ description: 'Commit ref for rollback' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      let checkpointPayload: Record<string, unknown> | null = null;
      const res = await runAction(
        'Checkpoint operation completed.',
        async (ws) => {
          checkpointPayload = await runVnCheckpoint(ws, {
            action: params.action,
            stage: params.stage,
            summary: params.summary,
            qaVerified: params.qaVerified,
            commit: params.commit,
          });
          return checkpointPayload;
        },
        (payload) => ({ text: JSON.stringify(payload, null, 2) }),
        signal
      );
      if (!res.isError && params.action === 'save' && checkpointPayload) {
        const parsed = checkpointPayload as Record<string, any>;
        options?.onBatchProgress?.({
          type: 'checkpoint',
          commit: parsed.commit ? String(parsed.commit) : undefined,
          summary: parsed.summary ? String(parsed.summary) : params.summary,
          status: parsed.qa_verified ? 'qa_verified' : 'saved_pending_qa',
          timestamp: new Date().toISOString(),
        });
      }
      return res;
    },
  });

  const vnMergeTool = defineTool({
    name: 'vn_merge',
    label: 'VN Merge Batches & Run Deterministic QA',
    description: 'Merge .papercup/tmp/work/out/batch_*.jsonl into .papercup/data/results/*.jsonl with deterministic QA.',
    parameters: Type.Object({
      track: Type.Optional(Type.String({ description: 'Track filter (scenario|ui)' })),
      allowPartial: Type.Optional(Type.Boolean({ description: 'Allow partial merge before all batches finish' })),
    }),
    execute: async (_toolCallId, params, signal) =>
      runAction(
        'Merge completed.',
        (ws) => mergeVnBatches(ws, { track: params.track, allowPartial: params.allowPartial }),
        (payload) => ({ text: JSON.stringify(payload, null, 2), isError: !payload.ok }),
        signal
      ),
  });

  const vnWritebackTool = defineTool({
    name: 'vn_writeback',
    label: 'VN Build Delta Patch Bundle',
    description:
      'Assemble delta patch bundle into <workspace>/patch/ (or dest) from verified results without modifying original game files.',
    parameters: Type.Object({
      dest: Type.Optional(Type.String({ description: 'External output dir (defaults to <workspace>/patch/)' })),
      unpacked: Type.Optional(Type.String({ description: 'Unpacked dir (defaults to .papercup/tmp/unpacked)' })),
      encoding: Type.Optional(Type.String({ description: 'Encoding override (gbk, utf-8, utf-16le, cp932, custom:<name>)' })),
      force: Type.Optional(Type.Boolean({ description: 'Allow non-empty external dest' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const res = await runAction(
        'Delta patch bundle built.',
        (ws, abortSig) =>
          writebackVnCopy(
            ws,
            {
              dest: params.dest?.trim(),
              unpacked: params.unpacked?.trim(),
              encoding: params.encoding?.trim(),
              force: params.force,
            },
            abortSig
          ),
        (payload) => ({ text: JSON.stringify(payload, null, 2) }),
        signal
      );
      if (!res.isError) {
        options?.onBatchProgress?.({
          type: 'writeback',
          summary: 'Built delta localization patch bundle',
          timestamp: new Date().toISOString(),
        });
      }
      return res;
    },
  });

  const vnSmokeTestTool = defineTool({
    name: 'vn_smoke_test',
    label: 'VN Runtime Patch Smoke Test',
    description:
      'Run automated runtime smoke test in an isolated hardlink sandbox (patchManifest, overlayPath, or preTranslateProbe) and write .papercup/data/vn/smoke/report.json.',
    parameters: Type.Object({
      patchManifest: Type.Optional(Type.String({ description: 'Path to patch_manifest.json' })),
      overlayPath: Type.Optional(Type.String({ description: 'Overlay dir/file path (exclusive with patchManifest)' })),
      overlayTarget: Type.Optional(Type.String({ description: 'Relative target path inside game dir for overlayPath' })),
      sceneJumpOverlay: Type.Optional(
        Type.String({
          description: 'Sandbox-only scene jump dir for direct_scene (选立即可见背景+带说话人的已翻译对话节点；禁打入正式补丁)',
        })
      ),
      smokeMode: Type.Optional(
        Type.Union([Type.Literal('boot'), Type.Literal('direct_scene'), Type.Literal('auto')], {
          description: 'Smoke mode: boot | direct_scene | auto',
        })
      ),
      preTranslateProbe: Type.Optional(Type.Boolean({ description: 'Pre-translation probe mode' })),
      exe: Type.Optional(Type.String({ description: 'Relative game .exe path' })),
      advanceSteps: Type.Optional(Type.Number({ description: 'Dialogue advance steps (3..100)' })),
      timeoutSec: Type.Optional(Type.Number({ description: 'Timeout seconds (15..300)' })),
      maxScreenshots: Type.Optional(Type.Integer({ minimum: 1, maximum: 12, description: 'Max screenshots (1..12, default 4)' })),
      useLocaleEmulator: Type.Optional(Type.Boolean({ description: 'Launch via LEProc.exe' })),
      skipVision: Type.Optional(Type.Boolean({ description: 'Skip vision review (do not set when vision model exists)' })),
      verifyUiLocalization: Type.Optional(Type.Boolean({ description: 'Verify Title & Config UI localization' })),
      strictSilent: Type.Optional(Type.Boolean({ description: 'Strict background-only input (default false)' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const visionBridge = buildVisionBridge(params.skipVision);
      const res = await runAction(
        'Runtime smoke test finished.',
        (ws, abortSig) =>
          runVnSmokeTest(
            ws,
            {
              patchManifest: params.patchManifest?.trim(),
              overlayPath: params.overlayPath?.trim(),
              overlayTarget: params.overlayTarget?.trim(),
              sceneJumpOverlay: params.sceneJumpOverlay?.trim(),
              smokeMode: params.smokeMode,
              preTranslateProbe: params.preTranslateProbe,
              exe: params.exe?.trim(),
              advanceSteps: params.advanceSteps,
              timeoutSec: params.timeoutSec,
              maxScreenshots: params.maxScreenshots,
              useLocaleEmulator: params.useLocaleEmulator,
              skipVision: params.skipVision,
              verifyUiLocalization: params.verifyUiLocalization,
              strictSilent: params.strictSilent,
              driver: options?.smokeDriver,
              vision: visionBridge,
            },
            abortSig
          ),
        (payload) => ({ text: JSON.stringify(payload, null, 2), isError: false }),
        signal
      );
      if (!res.isError) {
        options?.onBatchProgress?.({
          type: 'writeback',
          summary: 'Completed runtime smoke test',
          timestamp: new Date().toISOString(),
        });
      }
      return res;
    },
  });

  const vnSmokeLiveTool = defineTool({
    name: 'vn_smoke_live',
    label: 'VN Built-in Live Smoke Viewport',
    description:
      'Interactive sandboxed game viewport (status|start|screenshot|click|key|move|wheel|wait|advance|batch|commit_report|stop). Supports v2/builtin preTranslateProbe + sceneJumpOverlay direct-scene jumps, auto-settled grid-annotated observation frames, sticky foreground input, multi-step batch & contact-sheet dialogue advance, and formal commit_report.',
    parameters: Type.Object({
      action: Type.Union(
        [
          Type.Literal('status'),
          Type.Literal('start'),
          Type.Literal('screenshot'),
          Type.Literal('click'),
          Type.Literal('key'),
          Type.Literal('move'),
          Type.Literal('wheel'),
          Type.Literal('wait'),
          Type.Literal('advance'),
          Type.Literal('batch'),
          Type.Literal('commit_report'),
          Type.Literal('stop'),
        ],
        { description: 'Viewport action' }
      ),
      mode: Type.Optional(
        Type.Union([Type.Literal('auto'), Type.Literal('patched'), Type.Literal('raw')], {
          description: 'start mode: auto | patched | raw',
        })
      ),
      patchManifest: Type.Optional(Type.String({ description: 'start: patch_manifest.json path' })),
      sceneJumpOverlay: Type.Optional(
        Type.String({ description: 'start: sandbox-only scene jump dir for direct-scene verification' })
      ),
      preTranslateProbe: Type.Optional(
        Type.Boolean({ description: 'start: auto-build/reuse pre-translation probe patch (builtin or v2 adapter)' })
      ),
      adapterName: Type.Optional(Type.String({ description: 'start: v2 adapter name for preTranslateProbe' })),
      gameDir: Type.Optional(
        Type.String({ description: 'start: relative game subdirectory for dual-root/nested workspaces in preTranslateProbe' })
      ),
      probeFile: Type.Optional(Type.String({ description: 'start: script file filter for v2 preTranslateProbe' })),
      probeCount: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 20, description: 'start: auto probe row count (default 6)' })
      ),
      probeRows: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.String({ description: 'Corpus row id' }),
            target: Type.String({ description: 'Chinese probe translation (controls auto-aligned)' }),
          }),
          { description: 'start: explicit probe translations [{ id, target }] for v2 preTranslateProbe' }
        )
      ),
      exe: Type.Optional(Type.String({ description: 'start: relative .exe path' })),
      annotateGrid: Type.Optional(
        Type.Boolean({ description: 'Overlay 0.1 normalized coordinate grid & click reticle on observe JPEG (default true; PNG stays clean)' })
      ),
      useLocaleEmulator: Type.Optional(
        Type.Boolean({ description: 'start: explicitly enable/disable Locale Emulator for x86 Shift-JIS games (default auto)' })
      ),
      xNorm: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: 'click/move/wheel/advance: X [0..1]' })),
      yNorm: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: 'click/move/wheel/advance: Y [0..1]' })),
      button: Type.Optional(
        Type.Union([Type.Literal('left'), Type.Literal('right')], {
          description: 'click: mouse button (default left)',
        })
      ),
      key: Type.Optional(
        Type.String({ description: 'key: enter|space|escape|ctrl|up|down|left|right|tab|backspace|f1..f11' })
      ),
      delta: Type.Optional(Type.Integer({ description: 'wheel: scroll ticks (<0 down/next, >0 up/backlog)' })),
      foreground: Type.Optional(Type.Boolean({ description: 'Override foreground SendInput (auto-sticky after fallback)' })),
      strictSilent: Type.Optional(Type.Boolean({ description: 'click/key: disable foreground fallback' })),
      settleTimeoutMs: Type.Optional(Type.Number({ minimum: 200, maximum: 30000, description: 'Max settle wait ms' })),
      waitUntil: Type.Optional(
        Type.Union([Type.Literal('settled'), Type.Literal('changed'), Type.Literal('non_uniform')], {
          description: 'wait condition (default settled)',
        })
      ),
      waitMs: Type.Optional(Type.Number({ minimum: 200, maximum: 30000, description: 'wait timeout ms' })),
      steps: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 10, description: 'advance: dialogue beats to sample (default 3)' })
      ),
      advanceInput: Type.Optional(
        Type.Union(
          [Type.Literal('enter'), Type.Literal('space'), Type.Literal('click'), Type.Literal('wheel_down')],
          { description: 'advance: primary advance input (default enter; auto-falls back on stall)' }
        )
      ),
      includeInitialFrame: Type.Optional(Type.Boolean({ description: 'advance: include current frame as step 0 (default true)' })),
      batchSteps: Type.Optional(
        Type.Array(
          Type.Object({
            type: Type.Union([
              Type.Literal('click'),
              Type.Literal('key'),
              Type.Literal('move'),
              Type.Literal('wheel'),
              Type.Literal('wait'),
              Type.Literal('screenshot'),
            ]),
            xNorm: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
            yNorm: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
            button: Type.Optional(Type.Union([Type.Literal('left'), Type.Literal('right')])),
            key: Type.Optional(Type.String()),
            delta: Type.Optional(Type.Integer()),
            foreground: Type.Optional(Type.Boolean()),
            strictSilent: Type.Optional(Type.Boolean()),
            waitUntil: Type.Optional(
              Type.Union([Type.Literal('settled'), Type.Literal('changed'), Type.Literal('non_uniform')])
            ),
            waitMs: Type.Optional(Type.Number({ minimum: 100, maximum: 30000 })),
            capture: Type.Optional(Type.Boolean()),
            note: Type.Optional(Type.String()),
          }),
          { description: 'batch: 1..12 sequential actions with per-step auto-settle' }
        )
      ),
      includeScreenshot: Type.Optional(Type.Boolean({ description: 'Return settled frame (default true)' })),
      frames: Type.Optional(
        Type.Array(
          Type.Object({
            seq: Type.Number({ minimum: 1, description: 'Captured frame seq' }),
            label: Type.Union([
              Type.Literal('title'),
              Type.Literal('config'),
              Type.Literal('dialogue_start'),
              Type.Literal('dialogue_mid'),
              Type.Literal('dialogue_end'),
              Type.Literal('error'),
            ]),
          }),
          { description: 'commit_report: frames [{ seq, label }] to verify & persist' }
        )
      ),
      smokeMode: Type.Optional(
        Type.Union([Type.Literal('boot'), Type.Literal('direct_scene'), Type.Literal('auto')], {
          description: 'commit_report: smokeMode override',
        })
      ),
      verifyUiLocalization: Type.Optional(Type.Boolean({ description: 'commit_report: check Title/Config UI' })),
      skipVision: Type.Optional(Type.Boolean({ description: 'commit_report: skip cloud vision review' })),
      autoStop: Type.Optional(Type.Boolean({ description: 'commit_report: stop sandbox automatically when ok (default false)' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const bridge = options?.liveSmoke;
      if (!bridge) {
        return validationError('Live Smoke Viewport bridge is unavailable in this runtime.');
      }
      const model = options?.getModel?.();
      const supportsImage = Array.isArray(model?.input) && model.input.includes('image');

      const getLedgerTail = () => {
        const all = bridge.getCapturedLedger?.();
        return all && all.length > 0 ? all.slice(-12) : undefined;
      };

      const formatFrameResult = (frame: LiveSmokeFrame, state: LiveSmokeState, extra: Record<string, unknown> = {}) => {
        const inlineBuf = frame.jpegBuffer ?? frame.buffer;
        const inlineMime = frame.jpegBuffer ? 'image/jpeg' : frame.mimeType;
        const capturedLedger = getLedgerTail();
        const summary = {
          ok: true,
          ...extra,
          state,
          observation: {
            seq: frame.seq,
            width: frame.width,
            height: frame.height,
            captureMethod: frame.captureMethod,
            uniform: frame.uniform,
            screenHint: frame.screenHint ?? (frame.uniform ? 'uniform_solid' : 'active_scene'),
            meanLuma: frame.meanLuma ?? null,
            diffRatio: frame.diffRatio ?? null,
            bottomDiffRatio: frame.bottomDiffRatio ?? null,
            changed: frame.changed ?? null,
            settled: frame.settled ?? null,
            settleWaitMs: frame.settleWaitMs ?? null,
            inputMode: frame.inputMode ?? state.lastInputMode ?? null,
            stickyForeground: Boolean(state.stickyForeground),
            inputIgnoredBackground: Boolean(frame.inputIgnoredBackground ?? state.inputIgnoredBackground),
            gridAnnotated: Boolean(frame.gridAnnotated),
            lastClickNorm: frame.lastClickNorm ?? null,
            processAlive: state.status === 'running',
            reportCommitted: Boolean(state.reportCommitted),
            exitCode: state.exitCode ?? null,
            errorDialog: state.errorDialog ?? null,
            capturedAt: frame.capturedAt,
            windowTitle: frame.windowTitle ?? state.windowTitle,
            savedPath: frame.savedPath,
            inlineImageAttached: supportsImage,
            inlineMimeType: supportsImage ? inlineMime : null,
            ...(capturedLedger ? { capturedLedger } : {}),
          },
          frame: {
            seq: frame.seq,
            width: frame.width,
            height: frame.height,
            captureMethod: frame.captureMethod,
            uniform: frame.uniform,
            screenHint: frame.screenHint ?? (frame.uniform ? 'uniform_solid' : 'active_scene'),
            diffRatio: frame.diffRatio ?? null,
            bottomDiffRatio: frame.bottomDiffRatio ?? null,
            changed: frame.changed ?? null,
            settled: frame.settled ?? null,
            capturedAt: frame.capturedAt,
            windowTitle: frame.windowTitle ?? state.windowTitle,
            savedPath: frame.savedPath,
            inlineImageAttached: supportsImage,
          },
        };
        const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
          {
            type: 'text',
            text: redactSecrets(JSON.stringify(summary, null, 2), options?.getKnownSecrets?.()),
          },
        ];
        if (supportsImage) {
          content.push({
            type: 'image',
            data: inlineBuf.toString('base64'),
            mimeType: inlineMime,
          });
        }
        return {
          content,
          details: { exitCode: 0, frameSeq: frame.seq, savedPath: frame.savedPath },
        };
      };

      const buildScreenshotResponse = async (
        state: LiveSmokeState,
        extra: Record<string, unknown> = {},
        captureExtras: { markerX?: number | null; markerY?: number | null } = {}
      ) => {
        const frame = await bridge.captureFrame({
          format: 'png',
          saveToDisk: true,
          alsoJpeg: supportsImage,
          ...(typeof params.annotateGrid === 'boolean' ? { annotateGrid: params.annotateGrid } : {}),
          ...(typeof captureExtras.markerX === 'number' ? { markerX: captureExtras.markerX } : {}),
          ...(typeof captureExtras.markerY === 'number' ? { markerY: captureExtras.markerY } : {}),
        });
        return formatFrameResult(frame, bridge.getState(), extra);
      };

      try {
        if (params.action === 'status') {
          const capturedLedger = getLedgerTail();
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  {
                    ok: true,
                    state: bridge.getState(),
                    ...(capturedLedger ? { capturedLedger } : {}),
                  },
                  null,
                  2
                ),
              },
            ],
            details: { exitCode: 0 },
          };
        }
        if (params.action === 'stop') {
          const state = await bridge.stop();
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, state }, null, 2) }],
            details: { exitCode: 0 },
          };
        }
        if (params.action === 'start') {
          const loadedProf = loadProfile(cwdProvider());
          const shouldSettle = params.includeScreenshot !== false;
          const state = await bridge.start({
            mode: params.mode,
            exe: params.exe?.trim() || undefined,
            patchManifest: params.patchManifest?.trim() || undefined,
            sceneJumpOverlay: params.sceneJumpOverlay?.trim() || undefined,
            preTranslateProbe: Boolean(params.preTranslateProbe),
            adapterName: params.adapterName?.trim() || undefined,
            gameDir: params.gameDir?.trim() || undefined,
            probeFile: params.probeFile?.trim() || undefined,
            ...(typeof params.probeCount === 'number' ? { probeCount: params.probeCount } : {}),
            ...(Array.isArray(params.probeRows) && params.probeRows.length > 0
              ? { probeRows: params.probeRows as LiveSmokeProbeRowInput[] }
              : {}),
            ...(typeof params.annotateGrid === 'boolean' ? { annotateGrid: params.annotateGrid } : {}),
            ...(typeof params.useLocaleEmulator === 'boolean' ? { useLocaleEmulator: params.useLocaleEmulator } : {}),
            ...(loadedProf.profile ? { profile: loadedProf.profile } : {}),
            waitForSettle: shouldSettle,
            ...(typeof params.settleTimeoutMs === 'number' ? { settleTimeoutMs: params.settleTimeoutMs } : {}),
            signal,
          });
          if (shouldSettle && state.status === 'running') {
            const latest = bridge.getLatestFrame?.();
            if (latest && latest.savedPath) {
              return formatFrameResult(latest, bridge.getState(), { action: 'start' });
            }
            return await buildScreenshotResponse(state, { action: 'start' });
          }
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, action: 'start', state }, null, 2) }],
            details: { exitCode: 0 },
          };
        }
        if (params.action === 'screenshot') {
          const cur = bridge.getState();
          if (cur.status !== 'running') {
            return validationError('实时冒烟窗口当前未运行，请先让用户在右侧视口启动或调用 vn_smoke_live(action="start")。');
          }
          return await buildScreenshotResponse(cur, { action: 'screenshot' });
        }
        if (params.action === 'wait') {
          const cur = bridge.getState();
          if (cur.status !== 'running') {
            return validationError('实时冒烟窗口当前未运行，请先调用 vn_smoke_live(action="start")。');
          }
          const baselineHash = bridge.getLatestFrame?.()?.hash ?? '';
          const waitUntil: LiveSmokeWaitCondition = params.waitUntil ?? 'settled';
          const timeoutMs = params.waitMs ?? params.settleTimeoutMs ?? 10_000;
          if (bridge.waitForFrame) {
            const frame = await bridge.waitForFrame({
              waitUntil,
              timeoutMs,
              baselineHash,
              saveToDisk: true,
              alsoJpeg: supportsImage,
              ...(typeof params.annotateGrid === 'boolean' ? { annotateGrid: params.annotateGrid } : {}),
            });
            return formatFrameResult(frame, bridge.getState(), { action: 'wait', waitUntil });
          }
          return await buildScreenshotResponse(cur, { action: 'wait', waitUntil });
        }
        if (params.action === 'click') {
          const xNorm = clampNormCoord(params.xNorm);
          const yNorm = clampNormCoord(params.yNorm);
          if (xNorm === null || yNorm === null) {
            return validationError('vn_smoke_live(action="click") requires numeric xNorm and yNorm in [0..1].');
          }
          const baselineHash = bridge.getLatestFrame?.()?.hash ?? '';
          const shouldSettle = params.includeScreenshot !== false;
          const state = await bridge.sendInput({
            type: 'click',
            xNorm,
            yNorm,
            button: params.button === 'right' ? 'right' : 'left',
            ...(typeof params.foreground === 'boolean' ? { foreground: params.foreground } : {}),
            ...(typeof params.strictSilent === 'boolean' ? { strictSilent: params.strictSilent } : {}),
            skipPostCapture: shouldSettle && Boolean(bridge.waitForFrame),
          });
          if (shouldSettle && state.status === 'running') {
            if (bridge.waitForFrame) {
              const frame = await bridge.waitForFrame({
                waitUntil: 'settled',
                timeoutMs: params.settleTimeoutMs ?? 4_000,
                baselineHash,
                saveToDisk: true,
                alsoJpeg: supportsImage,
                ...(typeof params.annotateGrid === 'boolean' ? { annotateGrid: params.annotateGrid } : {}),
                markerX: xNorm,
                markerY: yNorm,
                inputMode: state.lastInputMode ?? null,
                inputIgnoredBackground: Boolean(state.inputIgnoredBackground),
              });
              return formatFrameResult(frame, bridge.getState(), {
                action: 'click',
                xNorm,
                yNorm,
                button: params.button ?? 'left',
              });
            }
            return await buildScreenshotResponse(
              state,
              { action: 'click', xNorm, yNorm, button: params.button ?? 'left' },
              { markerX: xNorm, markerY: yNorm }
            );
          }
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, action: 'click', state }, null, 2) }],
            details: { exitCode: 0 },
          };
        }
        if (params.action === 'move') {
          const xNorm = clampNormCoord(params.xNorm);
          const yNorm = clampNormCoord(params.yNorm);
          if (xNorm === null || yNorm === null) {
            return validationError('vn_smoke_live(action="move") requires numeric xNorm and yNorm in [0..1].');
          }
          const shouldCapture = params.includeScreenshot !== false;
          const state = await bridge.sendInput({
            type: 'move',
            xNorm,
            yNorm,
            skipPostCapture: shouldCapture,
          });
          if (shouldCapture && state.status === 'running') {
            return await buildScreenshotResponse(state, { action: 'move', xNorm, yNorm }, { markerX: xNorm, markerY: yNorm });
          }
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, action: 'move', state }, null, 2) }],
            details: { exitCode: 0 },
          };
        }
        if (params.action === 'wheel') {
          const delta = typeof params.delta === 'number' && Number.isFinite(params.delta) ? Math.trunc(params.delta) : -1;
          const xNorm = params.xNorm !== undefined ? clampNormCoord(params.xNorm) : null;
          const yNorm = params.yNorm !== undefined ? clampNormCoord(params.yNorm) : null;
          const baselineHash = bridge.getLatestFrame?.()?.hash ?? '';
          const shouldSettle = params.includeScreenshot !== false;
          const state = await bridge.sendInput({
            type: 'wheel',
            delta: delta === 0 ? -1 : delta,
            ...(xNorm !== null ? { xNorm } : {}),
            ...(yNorm !== null ? { yNorm } : {}),
            skipPostCapture: shouldSettle && Boolean(bridge.waitForFrame),
          });
          if (shouldSettle && state.status === 'running') {
            if (bridge.waitForFrame) {
              const frame = await bridge.waitForFrame({
                waitUntil: 'settled',
                timeoutMs: params.settleTimeoutMs ?? 4_000,
                baselineHash,
                saveToDisk: true,
                alsoJpeg: supportsImage,
                ...(typeof params.annotateGrid === 'boolean' ? { annotateGrid: params.annotateGrid } : {}),
              });
              return formatFrameResult(frame, bridge.getState(), { action: 'wheel', delta });
            }
            return await buildScreenshotResponse(state, { action: 'wheel', delta });
          }
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, action: 'wheel', state }, null, 2) }],
            details: { exitCode: 0 },
          };
        }
        if (params.action === 'key') {
          const key = normalizeLiveSmokeKey(params.key);
          if (!key) {
            return validationError('vn_smoke_live(action="key") requires a valid key (enter|space|escape|ctrl|up|down|left|right|tab|backspace|f1..f11).');
          }
          const baselineHash = bridge.getLatestFrame?.()?.hash ?? '';
          const shouldSettle = params.includeScreenshot !== false;
          const state = await bridge.sendInput({
            type: 'key',
            key,
            ...(typeof params.foreground === 'boolean' ? { foreground: params.foreground } : {}),
            ...(typeof params.strictSilent === 'boolean' ? { strictSilent: params.strictSilent } : {}),
            skipPostCapture: shouldSettle && Boolean(bridge.waitForFrame),
          });
          if (shouldSettle && state.status === 'running') {
            if (bridge.waitForFrame) {
              const frame = await bridge.waitForFrame({
                waitUntil: 'settled',
                timeoutMs: params.settleTimeoutMs ?? 4_000,
                baselineHash,
                saveToDisk: true,
                alsoJpeg: supportsImage,
                ...(typeof params.annotateGrid === 'boolean' ? { annotateGrid: params.annotateGrid } : {}),
                inputMode: state.lastInputMode ?? null,
                inputIgnoredBackground: Boolean(state.inputIgnoredBackground),
              });
              return formatFrameResult(frame, bridge.getState(), { action: 'key', key });
            }
            return await buildScreenshotResponse(state, { action: 'key', key });
          }
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, action: 'key', state }, null, 2) }],
            details: { exitCode: 0 },
          };
        }
        if (params.action === 'advance') {
          if (!bridge.advanceDialogue) {
            return validationError('Live Smoke Viewport bridge does not support advance in this runtime.');
          }
          const res = await bridge.advanceDialogue({
            steps: params.steps,
            input: params.advanceInput,
            xNorm: params.xNorm,
            yNorm: params.yNorm,
            foreground: params.foreground,
            strictSilent: params.strictSilent,
            stepTimeoutMs: params.settleTimeoutMs,
            includeInitialFrame: params.includeInitialFrame,
            annotateGrid: params.annotateGrid,
          });
          const capturedLedger = getLedgerTail();
          const summary = {
            ok: res.ok,
            action: 'advance',
            requestedSteps: res.requestedSteps,
            advancedSteps: res.advancedSteps,
            distinctFrames: res.distinctFrames,
            frames: res.frames,
            contactSheetAttached: Boolean(supportsImage && res.contactSheetJpeg),
            ...(res.stalled ? { stalled: true, stallHint: res.stallHint } : {}),
            reportCommitted: Boolean(res.state.reportCommitted),
            ...(res.state.status === 'running' && !res.state.reportCommitted
              ? {
                  nextStepHint:
                    '核验完截图后请调用 vn_smoke_live(action="commit_report", frames=[...], autoStop=true) 落盘正式 smoke/report.json 并自动释放沙箱。',
                }
              : {}),
            ...(res.error ? { error: res.error } : {}),
            state: res.state,
            ...(capturedLedger ? { capturedLedger } : {}),
          };
          const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
            {
              type: 'text',
              text: redactSecrets(JSON.stringify(summary, null, 2), options?.getKnownSecrets?.()),
            },
          ];
          if (supportsImage) {
            if (res.contactSheetJpeg) {
              content.push({
                type: 'image',
                data: res.contactSheetJpeg.toString('base64'),
                mimeType: 'image/jpeg',
              });
            } else if (res.lastFrame) {
              const buf = res.lastFrame.jpegBuffer ?? res.lastFrame.buffer;
              content.push({
                type: 'image',
                data: buf.toString('base64'),
                mimeType: res.lastFrame.jpegBuffer ? 'image/jpeg' : res.lastFrame.mimeType,
              });
            }
          }
          return {
            content,
            details: { exitCode: res.ok ? 0 : 1, frameSeq: res.lastFrame?.seq },
            ...(res.ok ? {} : { isError: true }),
          };
        }
        if (params.action === 'batch') {
          if (!bridge.runBatch) {
            return validationError('Live Smoke Viewport bridge does not support batch in this runtime.');
          }
          if (!Array.isArray(params.batchSteps) || params.batchSteps.length === 0) {
            return validationError('vn_smoke_live(action="batch") requires non-empty batchSteps array.');
          }
          const normalizedSteps: LiveSmokeBatchStep[] = [];
          for (const raw of params.batchSteps) {
            if (raw.type === 'click') {
              const xNorm = clampNormCoord(raw.xNorm);
              const yNorm = clampNormCoord(raw.yNorm);
              if (xNorm === null || yNorm === null) {
                return validationError('batch click step requires numeric xNorm and yNorm in [0..1].');
              }
              normalizedSteps.push({
                type: 'click',
                xNorm,
                yNorm,
                button: raw.button,
                foreground: raw.foreground,
                strictSilent: raw.strictSilent,
                waitUntil: raw.waitUntil,
                waitMs: raw.waitMs,
                capture: raw.capture,
                note: raw.note,
              });
            } else if (raw.type === 'key') {
              const k = normalizeLiveSmokeKey(raw.key);
              if (!k) {
                return validationError(`batch key step has unsupported key: ${String(raw.key)}`);
              }
              normalizedSteps.push({
                type: 'key',
                key: k,
                foreground: raw.foreground,
                strictSilent: raw.strictSilent,
                waitUntil: raw.waitUntil,
                waitMs: raw.waitMs,
                capture: raw.capture,
                note: raw.note,
              });
            } else if (raw.type === 'move') {
              const xNorm = clampNormCoord(raw.xNorm);
              const yNorm = clampNormCoord(raw.yNorm);
              if (xNorm === null || yNorm === null) {
                return validationError('batch move step requires numeric xNorm and yNorm in [0..1].');
              }
              normalizedSteps.push({
                type: 'move',
                xNorm,
                yNorm,
                waitMs: raw.waitMs,
                capture: raw.capture,
                note: raw.note,
              });
            } else if (raw.type === 'wheel') {
              normalizedSteps.push({
                type: 'wheel',
                delta: typeof raw.delta === 'number' && Number.isFinite(raw.delta) ? Math.trunc(raw.delta) : -1,
                xNorm: raw.xNorm,
                yNorm: raw.yNorm,
                waitUntil: raw.waitUntil,
                waitMs: raw.waitMs,
                capture: raw.capture,
                note: raw.note,
              });
            } else if (raw.type === 'wait') {
              normalizedSteps.push({
                type: 'wait',
                waitUntil: raw.waitUntil,
                waitMs: raw.waitMs,
                capture: raw.capture,
                note: raw.note,
              });
            } else {
              normalizedSteps.push({ type: 'screenshot', note: raw.note });
            }
          }
          const res = await bridge.runBatch(normalizedSteps, {
            ...(typeof params.annotateGrid === 'boolean' ? { annotateGrid: params.annotateGrid } : {}),
          });
          const capturedLedger = getLedgerTail();
          const summary = {
            ok: res.ok,
            action: 'batch',
            stepsCompleted: res.stepsCompleted,
            totalSteps: res.totalSteps,
            stoppedAtStep: res.stoppedAtStep,
            results: res.results,
            contactSheetAttached: Boolean(supportsImage && res.contactSheetJpeg),
            reportCommitted: Boolean(res.state.reportCommitted),
            ...(res.state.status === 'running' && !res.state.reportCommitted
              ? {
                  nextStepHint:
                    '核验完截图后请调用 vn_smoke_live(action="commit_report", frames=[...], autoStop=true) 落盘正式 smoke/report.json 并自动释放沙箱。',
                }
              : {}),
            ...(res.error ? { error: res.error } : {}),
            state: res.state,
            ...(capturedLedger ? { capturedLedger } : {}),
          };
          const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
            {
              type: 'text',
              text: redactSecrets(JSON.stringify(summary, null, 2), options?.getKnownSecrets?.()),
            },
          ];
          if (supportsImage) {
            if (res.contactSheetJpeg) {
              content.push({
                type: 'image',
                data: res.contactSheetJpeg.toString('base64'),
                mimeType: 'image/jpeg',
              });
            } else if (res.lastFrame) {
              const buf = res.lastFrame.jpegBuffer ?? res.lastFrame.buffer;
              content.push({
                type: 'image',
                data: buf.toString('base64'),
                mimeType: res.lastFrame.jpegBuffer ? 'image/jpeg' : res.lastFrame.mimeType,
              });
            }
          }
          return {
            content,
            details: { exitCode: res.ok ? 0 : 1, frameSeq: res.lastFrame?.seq },
            ...(res.ok ? {} : { isError: true }),
          };
        }
        if (params.action === 'commit_report') {
          if (!bridge.commitReport) {
            return validationError('Live Smoke Viewport bridge does not support commit_report in this runtime.');
          }
          if (!Array.isArray(params.frames) || params.frames.length === 0) {
            return validationError('vn_smoke_live(action="commit_report") requires non-empty frames: [{ seq, label }].');
          }
          const loadedProf = loadProfile(cwdProvider());
          const profile = loadedProf.profile ?? {
            sourceLang: 'ja',
            targetLang: 'zh-CN',
            narrativePov: 'first',
            playerAddress: '',
            mixedRules: '',
            glossaryFile: '',
            personaFile: '',
            maxLenRatio: 2.0,
            maxLenAbs: 0,
            requireGlossary: false,
            residueCheck: true,
          };
          const visionBridge =
            options?.getModelRuntime && options?.getModel
              ? createSmokeVisionBridge({
                  getModelRuntime: options.getModelRuntime,
                  getModel: options.getModel,
                  getVisionFallbackModel: options.getVisionFallbackModel,
                  onUsage: options.onVisionUsage,
                })
              : undefined;
          const committed = await bridge.commitReport({
            frames: params.frames as LiveSmokeCommitFrameInput[],
            profile,
            vision: visionBridge,
            verifyUiLocalization: params.verifyUiLocalization,
            skipVision: params.skipVision,
            smokeMode: params.smokeMode,
            signal,
          });
          let stopped = false;
          if (params.autoStop && committed.report.ok) {
            try {
              await bridge.stop();
              stopped = true;
            } catch {
              // ignore autoStop error
            }
          }
          return {
            content: [
              {
                type: 'text' as const,
                text: redactSecrets(
                  JSON.stringify(
                    {
                      ok: committed.report.ok,
                      action: 'commit_report',
                      reportPath: committed.reportPath,
                      autoStopped: stopped,
                      summary: committed.report.summary,
                      errorCount: committed.report.errorCount,
                      warningCount: committed.report.warningCount,
                      vision: committed.report.vision,
                      findings: committed.report.findings,
                      screenshots: committed.report.screenshots.map((s) => ({
                        label: s.label,
                        relPath: s.relPath,
                        width: s.width,
                        height: s.height,
                      })),
                    },
                    null,
                    2
                  ),
                  options?.getKnownSecrets?.()
                ),
              },
            ],
            details: { exitCode: committed.report.ok ? 0 : 1, reportPath: committed.reportPath },
            ...(committed.report.ok ? {} : { isError: true }),
          };
        }
        return validationError(`Unsupported vn_smoke_live action: ${String(params.action)}`);
      } catch (err: any) {
        const msg = redactSecrets(String(err?.message || err), options?.getKnownSecrets?.());
        return {
          content: [{ type: 'text' as const, text: msg }],
          details: { exitCode: 1 },
          isError: true,
        };
      }
    },
  });

  const vnTranslateBatchesTool = defineTool({
    name: 'vn_translate_batches',
    label: 'VN Programmatic Batch Translation Orchestrator',
    description:
      'Translate pending manifest batches via isolated translator workers into .papercup/tmp/work/out/ and return concise metrics.',
    parameters: Type.Object({
      batchIds: Type.Optional(Type.Array(Type.String(), { description: 'Explicit batch IDs (omit for all pending)' })),
      startBatch: Type.Optional(Type.String({ description: 'Inclusive start batch ID' })),
      endBatch: Type.Optional(Type.String({ description: 'Inclusive end batch ID' })),
      track: Type.Optional(Type.String({ description: 'Track filter (scenario|ui)' })),
      includeFailed: Type.Optional(Type.Boolean({ description: 'Re-run qa_failed batches' })),
      force: Type.Optional(Type.Boolean({ description: 'Re-translate already checked-in batches' })),
      concurrency: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_CLOUD_CONCURRENCY,
          description: `Worker lanes (1..${MAX_CLOUD_CONCURRENCY}, default ${DEFAULT_CLOUD_CONCURRENCY})`,
        })
      ),
      sessionMaxSourceTokens: Type.Optional(Type.Integer({ minimum: 100, description: 'Session rotation token cap' })),
      glossary: Type.Optional(Type.String({ description: 'Concise glossary override' })),
      personaSummary: Type.Optional(Type.String({ description: 'Concise persona override' })),
      contextSummary: Type.Optional(Type.String({ description: 'Short story/style cue' })),
      checkpointInterval: Type.Optional(Type.Integer({ minimum: 0, description: 'Git checkpoint interval (default 10, 0 disables)' })),
      mode: Type.Optional(
        Type.Union([Type.Literal('cloud_subagent'), Type.Literal('local_mt')], {
          description: 'Translator mode override',
        })
      ),
      preset: Type.Optional(
        Type.Union([Type.Literal('sakura'), Type.Literal('hy-mt'), Type.Literal('plain-lines')], {
          description: 'Local MT preset override',
        })
      ),
      packetLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: 'Local MT packet lines (1..50)' })),
      escalateFailedRows: Type.Optional(Type.Boolean({ description: 'Cloud-repair QA-failed local MT rows' })),
      allowUnconfirmedCharacters: Type.Optional(Type.Boolean({ description: 'Bypass character confirmation gate (user-requested only)' })),
      allowSkipPreTranslateSmoke: Type.Optional(Type.Boolean({ description: 'Bypass pre-translate smoke gate (user-requested only)' })),
    }),
    execute: async (toolCallId, params, signal) => {
      if (!options?.subagentManager) {
        return validationError('vn_translate_batches requires subagentManager runtime context.');
      }
      const merged = mergeAbortSignals(signal, options.getTurnSignal?.());
      try {
        const summary = await runTranslateBatches(
          {
            cwd: cwdProvider(),
            subagentManager: options.subagentManager,
            model: options.getModel?.(),
            modelRuntime: options.getModelRuntime?.(),
            resolveModelById: options.resolveModelById,
            subagentModelsConfig: options.getSubagentModelsConfig?.(cwdProvider()),
            homeDir: options.getHomeDir?.() ?? null,
            signal: merged.signal,
            sessionId: options.getSessionId?.() ?? null,
            parentCallId: toolCallId,
            recordDiagnostics: options.shouldRecordDiagnostics?.() ?? false,
            getKnownSecrets: options.getKnownSecrets,
            onDelta: (role, delta) => options.onSubagentActivity?.(role, delta, toolCallId),
            onBatchProgress: options.onBatchProgress,
            onTaskUpdated: options.onTaskUpdated,
            translatorConfig: options.getTranslatorConfig?.(),
            localFetch: options.localTranslatorFetch,
            onLocalUsage: options.onLocalUsage,
            ensureLocalEndpointReady: options.ensureLocalEndpointReady,
          },
          params
        );
        const qaEnhancePending = summary.ok ? checkQaEnhancePersonaPending(cwdProvider()) : null;
        const nextStepHint = qaEnhancePending?.personaMissing
          ? `检测到用户已开启 QA 增强（qa_enhance.enabled=true），且工作区尚未生成 ${WORKSPACE_STORY_TREE_REL} 与 ${WORKSPACE_PERSONA_REL}；调用 vn_post_qa_parallel 前请先调用 vn_build_persona 构建剧情树与人物语言画像。`
          : undefined;
        const payload = nextStepHint ? { ...summary, nextStepHint } : summary;
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
          details: { exitCode: summary.ok ? 0 : 1, ...payload },
          ...(summary.ok ? {} : { isError: true }),
        };
      } catch (err: any) {
        const safeErr = redactSecrets(String(err?.message || err), options.getKnownSecrets?.());
        return {
          content: [{ type: 'text' as const, text: safeErr }],
          details: { exitCode: 1, error: safeErr },
          isError: true,
        };
      } finally {
        merged.cleanup();
      }
    },
  });

  const vnBuildPersonaTool = defineTool({
    name: 'vn_build_persona',
    label: 'VN Build Story Tree & Character Personas (Source-Only)',
    description:
      'Build .papercup/data/vn/story_tree.json and persona.json from source scenario.jsonl before vn_post_qa_parallel when QA enhancement is enabled.',
    parameters: Type.Object({
      concurrency: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_CLOUD_CONCURRENCY,
          description: `Worker lanes (1..${MAX_CLOUD_CONCURRENCY}, default ${DEFAULT_CLOUD_CONCURRENCY})`,
        })
      ),
      maxChunkLines: Type.Optional(
        Type.Integer({
          minimum: QA_ENHANCE_MIN_MAP_CHUNK_LINES,
          maximum: QA_ENHANCE_MAX_MAP_CHUNK_LINES,
          description: `Max source lines/chunk (${QA_ENHANCE_MIN_MAP_CHUNK_LINES}..${QA_ENHANCE_MAX_MAP_CHUNK_LINES})`,
        })
      ),
      force: Type.Optional(Type.Boolean({ description: 'Rebuild from scratch (default false)' })),
    }),
    execute: async (toolCallId, params, signal) => {
      if (!options?.subagentManager) {
        return validationError('vn_build_persona requires subagentManager runtime context.');
      }
      const merged = mergeAbortSignals(signal, options.getTurnSignal?.());
      try {
        const summary = await runBuildPersona(
          {
            cwd: cwdProvider(),
            subagentManager: options.subagentManager,
            model: options.getModel?.(),
            modelOverride: resolveQaEnhanceModel(false),
            modelRuntime: options.getModelRuntime?.(),
            resolveModelById: options.resolveModelById,
            subagentModelsConfig: options.getSubagentModelsConfig?.(cwdProvider()),
            homeDir: options.getHomeDir?.() ?? null,
            signal: merged.signal,
            sessionId: options.getSessionId?.() ?? null,
            parentCallId: toolCallId,
            recordDiagnostics: options.shouldRecordDiagnostics?.() ?? false,
            getKnownSecrets: options.getKnownSecrets,
            onDelta: (role, delta) => options.onSubagentActivity?.(role, delta, toolCallId),
            onBatchProgress: options.onBatchProgress,
            onTaskUpdated: options.onTaskUpdated,
          },
          params
        );
        const resumeHint =
          !summary.ok && (summary.interrupted || summary.resumable)
            ? 'vn_build_persona interrupted/incomplete; completed chunks and worldPrimer are persisted in .papercup/data/vn/story_tree.json. Report progress upward and re-run vn_build_persona (without force=true) to resume remaining chunks cleanly.'
            : undefined;
        const payload = resumeHint ? { ...summary, resumeHint } : summary;
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
          details: { exitCode: summary.ok ? 0 : 1, ...payload },
          ...(summary.ok ? {} : { isError: true }),
        };
      } catch (err: any) {
        const safeErr = redactSecrets(String(err?.message || err), options.getKnownSecrets?.());
        return {
          content: [{ type: 'text' as const, text: safeErr }],
          details: { exitCode: 1, error: safeErr, interrupted: Boolean(merged.signal?.aborted) },
          isError: true,
        };
      } finally {
        merged.cleanup();
      }
    },
  });

  const vnPostQaParallelTool = defineTool({
    name: 'vn_post_qa_parallel',
    label: 'VN Post-Translation Merge, Deterministic QA & Parallel Role Check',
    description:
      'Merge batches into .papercup/data/results/*.jsonl with deterministic QA, then run resumable parallel role-checker semantic review.',
    parameters: Type.Object({
      track: Type.Optional(Type.String({ description: 'Track filter (scenario|ui)' })),
      concurrency: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_CLOUD_CONCURRENCY,
          description: `Worker lanes (1..${MAX_CLOUD_CONCURRENCY}, default ${DEFAULT_CLOUD_CONCURRENCY})`,
        })
      ),
      batchMaxLines: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 200,
          description: `Max lines/chunk (1..200, default ${DEFAULT_POST_QA_CHUNK_LINES})`,
        })
      ),
      skipRoleChecker: Type.Optional(Type.Boolean({ description: 'Deterministic merge+QA only (user-requested only)' })),
      autoApplyFixes: Type.Optional(Type.Boolean({ description: 'Auto-apply validated high-severity fixes and re-merge' })),
      allowSkipBuildPersona: Type.Optional(Type.Boolean({ description: 'Skip vn_build_persona requirement (user-requested only)' })),
    }),
    execute: async (toolCallId, params, signal) => {
      if (!options?.subagentManager) {
        return validationError('vn_post_qa_parallel requires subagentManager runtime context.');
      }
      if (!params.skipRoleChecker && !params.allowSkipBuildPersona) {
        const qaEnhanceCheck = checkQaEnhancePersonaPending(cwdProvider());
        if (qaEnhanceCheck.personaMissing) {
          return validationError(
            `QA 增强已启用（qa_enhance.enabled=true），但工作区尚未生成 ${WORKSPACE_STORY_TREE_REL} 与 ${WORKSPACE_PERSONA_REL}；请先调用 vn_build_persona 构建剧情树与人物语言画像，再运行 vn_post_qa_parallel（若用户明确要求跳过，可传 allowSkipBuildPersona=true）。`
          );
        }
      }
      const merged = mergeAbortSignals(signal, options.getTurnSignal?.());
      try {
        const summary = await runPostQaParallel(
          {
            cwd: cwdProvider(),
            subagentManager: options.subagentManager,
            model: options.getModel?.(),
            modelOverride: resolveQaEnhanceModel(true),
            modelRuntime: options.getModelRuntime?.(),
            resolveModelById: options.resolveModelById,
            subagentModelsConfig: options.getSubagentModelsConfig?.(cwdProvider()),
            homeDir: options.getHomeDir?.() ?? null,
            signal: merged.signal,
            sessionId: options.getSessionId?.() ?? null,
            parentCallId: toolCallId,
            recordDiagnostics: options.shouldRecordDiagnostics?.() ?? false,
            getKnownSecrets: options.getKnownSecrets,
            onDelta: (role, delta) => options.onSubagentActivity?.(role, delta, toolCallId),
            onBatchProgress: options.onBatchProgress,
            onTaskUpdated: options.onTaskUpdated,
          },
          params
        );
        const hasSubagentFailure = Boolean(summary.interrupted || summary.roleCheckerErrors > 0);
        const resumeHint = hasSubagentFailure
          ? 'role-checker interrupted/errored; completed chunks are persisted in .papercup/data/vn/post_qa_state.json. Report interruption & progress upward first, then re-run vn_post_qa_parallel (without skipRoleChecker=true) to resume remaining chunks — do NOT manually replace role-checker.'
          : params.skipRoleChecker && (summary.roleCheckerPendingChunks ?? 0) > 0
            ? `Semantic QA still has ${summary.roleCheckerPendingChunks} pending chunks; run vn_post_qa_parallel without skipRoleChecker=true before writeback/release.`
            : undefined;
        const payload = resumeHint ? { ...summary, resumeHint } : summary;
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
          details: { exitCode: summary.ok ? 0 : 1, ...payload },
          ...(hasSubagentFailure ? { isError: true } : summary.ok ? {} : { isError: false }),
        };
      } catch (err: any) {
        const safeErr = redactSecrets(String(err?.message || err), options.getKnownSecrets?.());
        return {
          content: [{ type: 'text' as const, text: safeErr }],
          details: { exitCode: 1, error: safeErr, interrupted: Boolean(merged.signal?.aborted) },
          isError: true,
        };
      } finally {
        merged.cleanup();
      }
    },
  });

  const vnExtractRosterTool = defineTool({
    name: 'vn_extract_roster',
    label: 'VN Extract Character Roster',
    description: 'Scan .papercup/data/build/{scenario,ui}.jsonl for character names, speaker IDs, counts, and sample lines.',
    parameters: Type.Object({}),
    execute: async (_toolCallId, _params, signal) =>
      runAction(
        'Character roster extracted.',
        (ws) => extractVnRoster(ws),
        (payload) => ({ text: JSON.stringify(payload, null, 2) }),
        signal
      ),
  });

  const vnRequestCharacterConfirmationTool = defineTool({
    name: 'vn_request_character_confirmation',
    label: 'VN Send Character Confirmation Form',
    description:
      'Send editable character translation confirmation form to chat (.papercup/data/vn/forms/). Put non-character false positives in excludedNames; stop turn and wait for user submission.',
    parameters: Type.Object({
      title: Type.Optional(Type.String({ description: 'Form title' })),
      description: Type.Optional(Type.String({ description: 'Short form helper text' })),
      characters: Type.Array(
        Type.Object({
          id: Type.Optional(Type.String({ description: 'Roster character id' })),
          sourceName: Type.String({ description: 'Exact source character name' }),
          defaultTarget: Type.String({ description: 'Proposed Chinese translation' }),
          speakerIds: Type.Optional(Type.Array(Type.String(), { description: 'Mapped script speaker IDs' })),
          aliases: Type.Optional(
            Type.Array(
              Type.Object({
                source: Type.String({ description: 'Source alias/surname/given name' }),
                target: Type.String({ description: 'Fixed target translation' }),
              }),
              { description: 'Locked alias pairs' }
            )
          ),
          gender: Type.Optional(
            Type.Union([
              Type.Literal('female'),
              Type.Literal('male'),
              Type.Literal('unknown'),
              Type.Literal('other'),
            ])
          ),
          note: Type.Optional(Type.String({ description: 'Short role/tone note' })),
        }),
        { minItems: 0, description: 'Genuine characters with proposed translations' }
      ),
      excludedNames: Type.Optional(
        Type.Array(
          Type.Object({
            sourceName: Type.String({ description: 'Non-character false positive sourceName' }),
            reason: Type.Optional(Type.String({ description: 'Exclusion reason' })),
          }),
          { description: 'Non-character false positives to dismiss' }
        )
      ),
      skipOracle1Reason: Type.Optional(Type.String({ description: 'Reason to bypass Oracle 1 gate (dynamic/Hook DLL workflows only)' })),
      skipSmokeReason: Type.Optional(Type.String({ description: 'Reason to bypass pre-roster smoke gate (only when target cannot launch)' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const merged = mergeAbortSignals(signal, options?.getTurnSignal?.());
      try {
        const skipOracle1Reason = params.skipOracle1Reason?.trim() || undefined;
        const skipSmokeReason = params.skipSmokeReason?.trim() || undefined;
        const form = requestVnCharacterConfirmation(
          cwdProvider(),
          {
            title: params.title,
            description: params.description,
            characters: params.characters,
            excludedNames: params.excludedNames,
            skipOracle1Reason,
            skipSmokeReason,
          },
          {
            sessionId: options?.getSessionId?.() ?? null,
            homeDir: options?.getHomeDir?.() ?? null,
          }
        );
        options?.onChatFormUpdated?.(form);
        const excludedCount = form.excludedItems?.length ?? 0;
        const excludedHint = excludedCount > 0 ? `，另预排除 ${excludedCount} 项非角色候选` : '';
        const skipNotes: string[] = [];
        if (skipOracle1Reason) skipNotes.push(`跳过 Oracle 1：${skipOracle1Reason}`);
        if (skipSmokeReason) skipNotes.push(`跳过前置冒烟：${skipSmokeReason}`);
        const skipNote = skipNotes.length > 0 ? `（已按声明原因${skipNotes.join('；')}）` : '';
        const liveSmokeReminder = formatLiveSmokeRunningReminder();
        const text = [
          `已向对话界面发送角色译名确认表单（formId=${form.formId}，共 ${form.items.length} 位角色${excludedHint}，状态=awaiting_user_confirmation）${skipNote}。`,
          '表单已持久化到 .papercup/data/vn/forms/，等待用户在对话中编辑并点击提交。',
          ...(liveSmokeReminder ? [liveSmokeReminder] : []),
          '【指令】请简短提醒用户在下方表单核对/修改待译名并点击提交，然后立即结束当前回复并等待用户提交；在用户提交锁定前严禁调用 vn_translate_batches。',
        ].join('\n');
        return {
          content: [{ type: 'text' as const, text }],
          details: {
            exitCode: 0,
            status: 'awaiting_user_confirmation',
            chatFormId: form.formId,
            chatFormKind: form.kind,
            chatForm: form,
          } as Record<string, unknown>,
        };
      } catch (err: any) {
        const safeErr = redactSecrets(String(err?.message || err), options?.getKnownSecrets?.());
        return {
          content: [{ type: 'text' as const, text: safeErr }],
          details: { exitCode: 1, error: safeErr } as Record<string, unknown>,
          isError: true,
        };
      } finally {
        merged.cleanup();
      }
    },
  });

  const vnAdapterVerifyTool = defineTool({
    name: 'vn_adapter_verify',
    label: 'Verify Game Adapter (Oracle 1 & Optional Oracle 2)',
    description:
      'Run Oracle 1 static roundtrip verification on a v2 GameAdapter and optionally Oracle 2 runtime smoke test.',
    parameters: Type.Object({
      adapterName: Type.Optional(Type.String({ description: 'Adapter name or engine id (auto-matched if omitted)' })),
      gameDir: Type.Optional(Type.String({ description: 'Workspace-relative game dir (default root)' })),
      confirmLowScenarioCoverage: Type.Optional(
        Type.Boolean({
          description: 'Confirm genuinely low say coverage after initial failure; MUST NOT set true on the first run',
        })
      ),
      confirmEncodingAnomaly: Type.Optional(
        Type.Boolean({
          description: 'Confirm intentional source chars after initial encoding audit failure; MUST NOT set true on the first run',
        })
      ),
      confirmCorpusStructure: Type.Optional(
        Type.Boolean({
          description: 'Confirm genuine structure after initial corpus structure failure; MUST NOT set true on the first run',
        })
      ),
      runSmoke: Type.Optional(Type.Boolean({ description: 'Also run Oracle 2 runtime smoke (default false)' })),
      smokeMode: Type.Optional(
        Type.Union([Type.Literal('boot'), Type.Literal('direct_scene'), Type.Literal('auto')], {
          description: 'Oracle 2 smoke mode (default boot)',
        })
      ),
      exeOverride: Type.Optional(Type.String({ description: 'Relative .exe path override' })),
      skipVision: Type.Optional(Type.Boolean({ description: 'Skip vision review (do not set when vision model exists)' })),
      verifyUiLocalization: Type.Optional(Type.Boolean({ description: 'Override Title & Config UI check' })),
      strictSilent: Type.Optional(Type.Boolean({ description: 'Strict background-only smoke mode (default false)' })),
    }),
    execute: async (_toolCallId, params, signal) =>
      runAction(
        'Adapter verification completed.',
        async (ws, abortSig) => {
          const homeDir = options?.getHomeDir?.();
          const adapter = resolveWorkspaceGameAdapter(ws, {
            adapterName: params.adapterName?.trim() || undefined,
            homeDir,
          });
          if (!adapter) {
            const { invalidAdapters } = inspectGameAdapters(ws, { homeDir });
            if (invalidAdapters.length > 0) {
              const details = invalidAdapters
                .map((inv) => `- ${inv.manifestPath}: ${inv.errors.join('；')}`)
                .join('\n');
              throw new Error(
                `未找到有效的游戏适配器${params.adapterName?.trim() ? ` (${params.adapterName.trim()})` : ''}，检测到无效的 adapter.json：\n${details}\n请调用 vn_adapter_run(action="schema") 或查阅 references/adapter-contract.md 修复后重试。`
              );
            }
            throw new Error(
              `未找到可用的游戏适配器${params.adapterName?.trim() ? ` (${params.adapterName.trim()})` : ''}，请先调用 vn_adapter_run(action="schema") 或查阅 references/adapter-contract.md，并在 .papercup/adapters/<name>/ 创建 adapter.json。`
            );
          }
          const structureGuardKey = `${ws}::${adapter.name}`;
          if (params.confirmCorpusStructure === true && !observedCorpusStructureFailures.has(structureGuardKey)) {
            throw new Error(
              '拒绝在首次验证前预填 confirmCorpusStructure=true：请先不带 confirmCorpusStructure 运行一次 vn_adapter_verify；仅当首次运行触发语料结构质量拦截并核查样本确属游戏固有结构后，才允许传 confirmCorpusStructure=true 放行。'
            );
          }
          let staticRes: Awaited<ReturnType<typeof verifyAdapterStatic>>;
          try {
            staticRes = await verifyAdapterStatic(ws, adapter, {
              gameDir: params.gameDir?.trim() || undefined,
              confirmLowScenarioCoverage: Boolean(params.confirmLowScenarioCoverage),
              confirmEncodingAnomaly: Boolean(params.confirmEncodingAnomaly),
              confirmCorpusStructure: Boolean(params.confirmCorpusStructure),
              saveProbePatch: Boolean(params.runSmoke),
              homeDir,
              signal: abortSig,
            });
          } catch (err) {
            const msg = String((err as Error)?.message ?? err);
            if (msg.includes('抽取语料结构质量体检未通过')) {
              observedCorpusStructureFailures.add(structureGuardKey);
            }
            throw err;
          }
          if (!staticRes.structureWarnings || staticRes.structureWarnings.length === 0) {
            observedCorpusStructureFailures.delete(structureGuardKey);
          }
          let smokeRes: Awaited<ReturnType<typeof runRuntimeSmokeOracle>> | undefined;
          if (params.runSmoke) {
            const visionBridge = buildVisionBridge(params.skipVision);
            smokeRes = await runRuntimeSmokeOracle(ws, {
              patchDir: staticRes.savedProbePatchDir,
              smokeMode: params.smokeMode,
              exeOverride: params.exeOverride?.trim() || undefined,
              homeDir,
              skipVision: params.skipVision,
              verifyUiLocalization: params.verifyUiLocalization,
              strictSilent: params.strictSilent,
              driver: options?.smokeDriver,
              vision: visionBridge,
              signal: abortSig,
            });
          }
          const ok = staticRes.ok && (!smokeRes || smokeRes.ok);
          const hints: string[] = [];
          if (staticRes.ok && staticRes.fontWarnings && staticRes.fontWarnings.length > 0) {
            hints.push(
              '检测到 fontWarnings（静态字体文件扫描提示）：请结合游戏实际字体加载链评估中文缺字风险，可按需采用 CSS/插件字体回退、子集替换或调用 vn_patch_font 补字；若选用 vn_patch_font，请确认 build_patch 按 .papercup/data/vn/fonts/manifest.json 中 data["entries"][].install_rel 与 patched_rel（相对 .papercup/data/vn/fonts/）打包后复验。'
            );
          }
          const uiLocalizeCfg = getUiLocalizeConfigState(ws, homeDir).effective;
          const uiLocalizeReady = hasPopulatedUiLocalizeManifest(ws);
          if (staticRes.ok && uiLocalizeCfg.enabled && !uiLocalizeReady.ready) {
            hints.push(
              'UI 美术汉化（ui_localize）已启用但尚未生成 .papercup/data/vn/ui-localize/manifest.json：请在执行冒烟测试（runSmoke / vn_smoke_test）前先使用内置技能 vn-ui-localize 汉化标题与设置界面 UI 资源并 stage 写入清单，构包与冒烟将自动合并并核验 Title 与 Config 界面。'
            );
          }
          if (staticRes.ok && !params.runSmoke && process.platform === 'win32') {
            hints.push(
              '尚未执行前置真机冒烟：建议在暂停等待用户确认角色表前调用 vn_adapter_verify(runSmoke=true)（或 vn_smoke_test(preTranslateProbe=true)）完成开场启动与渲染验证。'
            );
          }
          return {
            ok,
            adapter: {
              name: adapter.name,
              engine: adapter.engine,
              tier: adapter.tier,
              kind: adapter.kind,
            },
            static: staticRes,
            ...(smokeRes ? { smoke: smokeRes } : {}),
            ...(hints.length > 0 ? { nextStepHint: hints.join(' ') } : {}),
          };
        },
        (payload) => ({ text: JSON.stringify(payload, null, 2), isError: !payload.ok }),
        signal
      ),
  });

  const vnAdapterRunTool = defineTool({
    name: 'vn_adapter_run',
    label: 'Run, List, or Inspect Schema for v2 Game Adapters',
    description: 'Inspect v2 GameAdapter contract (`schema`, incl. `extends`), list adapters (`list`), run `extract`, or run `build_patch`.',
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal('extract'),
        Type.Literal('build_patch'),
        Type.Literal('list'),
        Type.Literal('schema'),
      ]),
      adapterName: Type.Optional(Type.String({ description: 'Adapter name or engine id (auto-matched if omitted)' })),
      gameDir: Type.Optional(Type.String({ description: 'Workspace-relative game dir (default root)' })),
      outPatchDir: Type.Optional(Type.String({ description: 'Output dir for build_patch (default <workspace>/patch/)' })),
      partial: Type.Optional(Type.Boolean({ description: 'build_patch: allow partial patch without full coverage (default false)' })),
      translatedJsonl: Type.Optional(Type.String({ description: 'build_patch (partial=true): workspace-relative translated JSONL path' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      if (params.action === 'schema') {
        return runAction(
          'GameAdapter v2 contract schema loaded.',
          () => getGameAdapterContractSpec(),
          (payload) => ({ text: JSON.stringify(payload, null, 2) }),
          signal
        );
      }

      if (params.action === 'list') {
        return runAction(
          'Adapter discovery completed.',
          (ws) => {
            const homeDir = options?.getHomeDir?.();
            const { adapters, invalidAdapters } = inspectGameAdapters(ws, { homeDir });
            let active: ReturnType<typeof resolveWorkspaceGameAdapter> = null;
            let resolveError: string | undefined;
            try {
              active = resolveWorkspaceGameAdapter(ws, {
                adapterName: params.adapterName?.trim() || undefined,
                homeDir,
              });
            } catch (err: any) {
              resolveError = String(err?.message || err);
            }
            return {
              ok: true,
              activeAdapter: active
                ? {
                    name: active.name,
                    engine: active.engine,
                    tier: active.tier,
                    kind: active.kind,
                    verified: active.verified,
                  }
                : null,
              ...(resolveError ? { resolveError } : {}),
              adapters: adapters.map((a) => ({
                name: a.name,
                engine: a.engine,
                tier: a.tier,
                kind: a.kind,
                verified: a.verified,
                ...(a.verificationErrors?.length ? { verificationErrors: a.verificationErrors } : {}),
                directory: a.directory,
                description: a.manifest?.description,
                match: a.manifest?.match,
              })),
              invalidAdapters,
              ...(invalidAdapters.length > 0
                ? {
                    hint: '发现配置无效的 adapter.json，请根据 invalidAdapters 中的 errors 修复字段，或调用 vn_adapter_run(action="schema") 获取 schema: 2 完整契约。',
                  }
                : {}),
            };
          },
          (payload) => ({ text: JSON.stringify(payload, null, 2) }),
          signal
        );
      }

      if (params.action === 'extract') {
        return runAction(
          'Adapter extraction completed.',
          async (ws, abortSig) => {
            const homeDir = options?.getHomeDir?.();
            const adapter = resolveWorkspaceGameAdapter(ws, {
              adapterName: params.adapterName?.trim() || undefined,
              homeDir,
            });
            if (!adapter) {
              throw new Error(
                `未找到可用的游戏适配器${params.adapterName?.trim() ? ` (${params.adapterName.trim()})` : ''}。`
              );
            }
            const res = await runAdapterExtractToWorkspace(ws, adapter, {
              gameDir: params.gameDir?.trim() || undefined,
              homeDir,
              signal: abortSig,
            });
            let readinessAudit: ExtractReadinessAuditResult | undefined;
            try {
              readinessAudit = auditExtractedWorkspaceReadiness(ws, {
                gameDir: params.gameDir?.trim() || undefined,
                adapterName: adapter.name,
                homeDir,
              });
            } catch {
              // Best-effort non-blocking readiness audit
            }
            return { ok: true, ...res, ...(readinessAudit ? { readinessAudit } : {}) };
          },
          (payload) => ({ text: JSON.stringify(payload, null, 2) }),
          signal
        );
      }

      const res = await runAction(
        'Adapter build_patch completed.',
        async (ws, abortSig) => {
          const homeDir = options?.getHomeDir?.();
          const adapter = resolveWorkspaceGameAdapter(ws, {
            adapterName: params.adapterName?.trim() || undefined,
            homeDir,
          });
          if (!adapter) {
            throw new Error(
              `未找到可用的游戏适配器${params.adapterName?.trim() ? ` (${params.adapterName.trim()})` : ''}。`
            );
          }
          const built = await runAdapterBuildPatchForWorkspace(ws, adapter, {
            gameDir: params.gameDir?.trim() || undefined,
            outPatchDir: params.outPatchDir?.trim() || undefined,
            partial: params.partial,
            translatedJsonl: params.translatedJsonl?.trim() || undefined,
            homeDir,
            signal: abortSig,
          });
          return { ok: true, ...built };
        },
        (payload) => ({ text: JSON.stringify(payload, null, 2) }),
        signal
      );
      if (!res.isError) {
        options?.onBatchProgress?.({
          type: 'writeback',
          summary: 'Built delta localization patch bundle via adapter',
          timestamp: new Date().toISOString(),
        });
      }
      return res;
    },
  });

  const vnAdapterPromoteTool = defineTool({
    name: 'vn_adapter_promote',
    label: 'Promote or Export Sanitized Game Adapter',
    description: 'Sanitize and promote a verified workspace adapter to ~/.papercup/adapters/ or outDir.',
    parameters: Type.Object({
      adapterName: Type.String({ description: 'Workspace adapter name under .papercup/adapters/<name>/' }),
      outDir: Type.Optional(Type.String({ description: 'Optional PR export dir' })),
      overwrite: Type.Optional(Type.Boolean({ description: 'Overwrite existing destination' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const adapterName = params.adapterName.trim();
      if (!adapterName) {
        return validationError('vn_adapter_promote requires non-empty `adapterName`.');
      }
      return runAction(
        'Adapter promotion completed.',
        (ws) => {
          const res = promoteGameAdapter(ws, adapterName, {
            homeDir: options?.getHomeDir?.(),
            outDir: params.outDir?.trim() || undefined,
            overwrite: params.overwrite,
          });
          return { ok: true, ...res };
        },
        (payload) => ({ text: JSON.stringify(payload, null, 2) }),
        signal
      );
    },
  });

  const includeLegacyTools = options?.includeLegacyTools !== false;
  const tools = [
    vnDetectTool,
    vnStatusTool,
    vnUnpackTool,
    vnOssTool,
    vnClassifyTool,
    vnAdapterVerifyTool,
    vnAdapterRunTool,
    vnAdapterPromoteTool,
    vnExtractRosterTool,
    vnRequestCharacterConfirmationTool,
    vnPlanTool,
    vnTranslateBatchesTool,
    vnBuildPersonaTool,
    vnPostQaParallelTool,
    vnMergeTool,
    vnCheckpointTool,
    vnWritebackTool,
    vnSmokeTestTool,
    vnSmokeLiveTool,
    vnQaTool,
    ...(includeLegacyTools ? [vnApplyTool, vnRepackTool] : []),
    vnAcceptTool,
    vnReleaseTool,
    ...(includeLegacyTools ? [vnLearnSkillTool, vnPromoteSkillTool] : []),
  ];
  return tools;
}

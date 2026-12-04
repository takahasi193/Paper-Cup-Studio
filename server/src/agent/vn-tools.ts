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
  type LiveSmokeCommitFrameInput,
  type LiveSmokeCommitReportOptions,
  type LiveSmokeCommitReportResult,
  type LiveSmokeFrame,
  type LiveSmokeInputAction,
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
  onSkillChanged?: () => void | Promise<void>;
  getTurnSignal?: () => AbortSignal | undefined;
  getKnownSecrets?: () => Iterable<string>;
  getHomeDir?: () => string | null;
  subagentManager?: SubagentManager;
  getModel?: () => any;
  getModelRuntime?: () => any;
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
    start: (opts?: LiveSmokeStartOptions) => Promise<LiveSmokeState>;
    stop: () => Promise<LiveSmokeState>;
    captureFrame: (opts?: { format?: 'png' | 'jpeg'; saveToDisk?: boolean; alsoJpeg?: boolean }) => Promise<LiveSmokeFrame>;
    waitForFrame?: (opts?: LiveSmokeWaitOptions) => Promise<LiveSmokeFrame>;
    sendInput: (action: LiveSmokeInputAction) => Promise<LiveSmokeState>;
    commitReport?: (opts: LiveSmokeCommitReportOptions) => Promise<LiveSmokeCommitReportResult>;
  };
  onVisionUsage?: (provider: string, modelId: string, usage: Usage) => void;
  onChatFormUpdated?: (form: ChatFormRecord) => void;
}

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
    description: 'Detect the visual novel engine and available archive unpack paths in the workspace.',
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

  const vnStatusTool = defineTool({
    name: 'vn_status',
    label: 'VN Status',
    description:
      'Call directly as a tool (never via bash): check localization profile readiness (source_lang, target_lang, narrative_pov), QA enhancement state, acceptance state, translated/expected segment progress, and remaining batch counts.',
    parameters: Type.Object({}),
    execute: async (_toolCallId, _params, signal) =>
      runText('Status check completed.', (ws) => getVnStatus(ws, { homeDir: options?.getHomeDir?.() }), signal),
  });

  const vnUnpackTool = defineTool({
    name: 'vn_unpack',
    label: 'VN Unpack',
    description:
      'Unpack the visual novel game archive (.rpa, .xp3, .nsa, etc.) into .papercup/tmp/unpacked/<archive>. Optionally set provider="garbro" to dispatch commercial archives to GARbro CLI.',
    parameters: Type.Object({
      archive: Type.Optional(Type.String({ description: 'Optional specific archive filename to unpack' })),
      dest: Type.Optional(Type.String({ description: 'Optional destination directory inside workspace' })),
      engine: Type.Optional(
        Type.String({
          description:
            'Optional explicit engine identifier (e.g. kirikiri, renpy, nscripter, or custom skill name — NOT archive kind like xp3/rpa)',
        })
      ),
      provider: Type.Optional(
        Type.Union(
          [
            Type.Literal('auto'),
            Type.Literal('builtin'),
            Type.Literal('garbro'),
            Type.Literal('skill'),
          ],
          {
            description:
              'Optional unpack provider: auto (default builtin/skill), builtin, garbro (GARbro CLI), or skill (project engine skill)',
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
      'Unified headless OSS unpack and script-codec toolbox (`list`, `install`, `unpack` via GARbro CLI, `decode` via FreeMote PSB / VNTextPatch / unrpyc / rvpacker-txt-rs, `insert` via VNTextPatch insertlocal or rvpacker-txt-rs write, and `import_dir`). Never launches GUI windows.',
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
            description:
              'Target OSS tool: garbro-cli / garbro-mod, freemote-psb / freemote, vntextpatch, unrpyc, or rvpacker-txt-rs (RPG Maker XP/VX/VX Ace).',
          }
        )
      ),
      archives: Type.Optional(
        Type.Array(Type.String(), {
          description:
            'Optional archive relative paths or basenames for action="unpack" (prefer script_priority archives first).',
        })
      ),
      includeMedia: Type.Optional(
        Type.Boolean({
          description: 'Include media-named archives (voice/bgm/cg/movie) during action="unpack" (default false).',
        })
      ),
      includeScripts: Type.Optional(
        Type.Boolean({
          description:
            'Include Ruby Scripts.* during rvpacker-txt-rs decode/insert (default false to prevent mutating Ruby code).',
        })
      ),
      sourceDir: Type.Optional(
        Type.String({
          description:
            'Source directory path: workspace-relative original scripts/game dir for action="insert", or external unpacked dir for action="import_dir".',
        })
      ),
      jsonDir: Type.Optional(
        Type.String({
          description: 'Workspace-relative VNTextPatch JSON directory or rvpacker_txt directory for action="insert".',
        })
      ),
      outDir: Type.Optional(
        Type.String({
          description:
            'Optional workspace-relative output directory inside .papercup/tmp/ for action="insert" (default ".papercup/tmp/vntextpatch_rebuilt" or ".papercup/tmp/rvpacker_rebuilt").',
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
    description:
      'Call directly as a tool (never via bash): classify unpacked script files into .papercup/data/build/scenario.jsonl (dialogue) and .papercup/data/build/ui.jsonl (system UI) and record totals in .papercup/data/vn/text.json.',
    parameters: Type.Object({
      unpacked: Type.Optional(Type.String({ description: 'Unpacked scripts directory path, default .papercup/tmp/unpacked' })),
      out: Type.Optional(Type.String({ description: 'Output directory for classified files, default .papercup/data/build' })),
      engine: Type.Optional(Type.String({ description: 'Optional explicit engine name for classify override lookup' })),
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
    description:
      'Call directly as a tool (never via bash): run deterministic QA checks on visual novel translations. Provide either `pairs` (path to JSONL with {source, target} lines; full track files of any segment count are supported and return summary + up to 200 findings when >200 rows) OR both inline text strings `source` and `target`.',
    parameters: Type.Object({
      pairs: Type.Optional(Type.String({ description: 'Path to JSONL file containing {source, target} objects' })),
      source: Type.Optional(Type.String({ description: 'Inline Japanese/source text line (use with target, not pairs)' })),
      target: Type.Optional(Type.String({ description: 'Inline Chinese/target text line (use with source, not pairs)' })),
      json: Type.Optional(Type.Boolean({ description: 'Output machine-readable JSON report' })),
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
    description:
      'Safely apply full-track translated JSONL results back into unpacked scripts with QA pre-checks, full-coverage gate against .papercup/data/vn/text.json, and .bak backups.',
    parameters: Type.Object({
      track: Type.String({ description: 'Track name: scenario or ui' }),
      input: Type.String({ description: 'Path to merged translation results JSONL file' }),
      root: Type.String({ description: 'Path to unpacked game directory (e.g. .papercup/tmp/unpacked/<archive>)' }),
      scene: Type.Optional(Type.String({ description: 'Optional scene filter' })),
      allowPartial: Type.Optional(
        Type.Boolean({ description: 'Explicitly allow partial track writeback (blocked at final release)' })
      ),
      encoding: Type.Optional(Type.String({ description: 'Optional explicit output encoding' })),
      json: Type.Optional(Type.Boolean({ description: 'Output machine-readable JSON summary' })),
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
    description: 'Repack modified unpacked scripts into a new archive outside the workspace without overwriting original files.',
    parameters: Type.Object({
      source: Type.Optional(Type.String({ description: 'Unpacked source directory (e.g. .papercup/tmp/unpacked/<archive>)' })),
      dest: Type.Optional(Type.String({ description: 'Optional export directory outside workspace' })),
      dryRun: Type.Optional(Type.Boolean({ description: 'Preview target output path without writing files' })),
      force: Type.Optional(Type.Boolean({ description: 'Allow overwriting existing files in export destination' })),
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
    description:
      'Run final deterministic acceptance validation (including full-track coverage vs .papercup/data/vn/text.json) for a translated track and patch bundle (`patch_manifest.json` from vn_writeback, verifying all artifact SHA-256 & byte lengths) or single repacked archive before release. Supply `archive` plus either `track` + `input` (translator results JSONL) or `report`.',
    parameters: Type.Object({
      archive: Type.String({
        description:
          'Path to `patch_manifest.json` (recommended, returned as manifest_path by vn_writeback) or a single repacked archive file',
      }),
      track: Type.Optional(Type.String({ description: 'Track name (scenario or ui), paired with input' })),
      input: Type.Optional(Type.String({ description: 'Path to merged results JSONL file, paired with track' })),
      report: Type.Optional(Type.String({ description: 'Optional report JSON path from vn report (alternative to track + input)' })),
      allowNoResidueCheck: Type.Optional(Type.Boolean({ description: 'Explicitly override residue_check=false rejection if user confirmed' })),
      allowSkipSmoke: Type.Optional(
        Type.Boolean({
          description:
            'Explicitly skip runtime smoke-test gate when enabled (only use if user approved skipping for DRM/special titles)',
        })
      ),
      json: Type.Optional(Type.Boolean({ description: 'Output machine-readable JSON result' })),
    }),
    execute: async (_toolCallId, params, signal) => {
      const hasReport = typeof params.report === 'string' && params.report.trim() !== '';
      const hasTrackInput =
        typeof params.track === 'string' &&
        params.track.trim() !== '' &&
        typeof params.input === 'string' &&
        params.input.trim() !== '';

      if (!hasReport && !hasTrackInput) {
        return validationError('vn_accept requires `archive` together with either `report` or both `track` and `input`.');
      }

      return runGate(
        'Acceptance check completed.',
        (ws) =>
          acceptVnRelease(ws, {
            archive: params.archive,
            report: hasReport ? params.report!.trim() : undefined,
            track: hasReport ? undefined : params.track!.trim(),
            input: hasReport ? undefined : params.input!.trim(),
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
    description: 'Verify all accepted tracks and generate final release notes for the localized visual novel patch.',
    parameters: Type.Object({
      track: Type.Optional(Type.String({ description: 'Optional single track degradation filter (scenario or ui)' })),
      note: Type.Optional(Type.String({ description: 'Optional release note text' })),
      claimHumanReviewed: Type.Optional(
        Type.String({
          description: 'Optional relative path inside workspace to a human proofreading/review disclosure file (<= 32 KiB)',
        })
      ),
      out: Type.Optional(Type.String({ description: 'Optional release note file path inside workspace' })),
      overwrite: Type.Optional(Type.Boolean({ description: 'Allow overwriting an existing release note file' })),
      dryRun: Type.Optional(Type.Boolean({ description: 'Preview release note without writing file' })),
      json: Type.Optional(Type.Boolean({ description: 'Output machine-readable JSON result' })),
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
      '遗留 4 脚本技能接口（主要用于维护已有旧技能）；新逆向引擎请优先编写 .papercup/adapters/<name>/adapter.json（先调 vn_adapter_run(action="schema") 查看契约）。 Verify candidate unpack.py/repack.py (for unknown archives or failed/protected builtin variants, setting override_builtin=true) OR unpackedDir analysis/direct scripts (extract.py/apply.py for unpacked containers or direct single-file scripts like .ain), run identity + per-format variable-length target-mutation & extract.py readback roundtrip checks, enforce scenario-coverage completeness (rejecting full-extraction skills with >=30 rows and near-zero `say` dialogue unless confirmLowScenarioCoverage=true), and package into .papercup/skills/engine-<engine>/ plus harness engine.json. For >64 MiB real `archive` files, also pass `sampleArchive` (<=64 MiB workspace subset with identical extension & magic bytes at magicOffset). Note: extract.py JSONL rows must contain id, file, positive integer line (not offset), kind (say/system/choice/name/button/menu; scenario/ui accepted as aliases), and non-empty single-line source; apply.py MUST write row["target"] (falling back to source only if target is absent).',
    parameters: Type.Object({
      engine: Type.String({ description: 'Lowercase engine identifier (e.g. yuris, tyrano, sys42)' }),
      pipeline: Type.Optional(
        Type.Union([Type.Literal('skill'), Type.Literal('builtin'), Type.Literal('direct')], {
          description: 'Optional skill pipeline mode: skill (unpack/repack), builtin (post-unpack analysis), or direct (single-file extract/apply without outer archive)',
        })
      ),
      unpackScript: Type.Optional(Type.String({ description: 'Relative path inside workspace to candidate unpack.py (<archive> <dest>) for unknown archives' })),
      repackScript: Type.Optional(Type.String({ description: 'Relative path inside workspace to candidate repack.py (<src_dir> <dest_archive>) for unknown archives' })),
      unpackedDir: Type.Optional(Type.String({ description: 'Relative path inside workspace to already-unpacked directory (e.g. ".papercup/tmp/unpacked") or game script directory (for pipeline="direct")' })),
      extractScript: Type.Optional(Type.String({ description: 'Relative path inside workspace to extractor extract.py (<dir> <out_jsonl>); each JSONL line requires id, file, line>=1, kind, non-empty single-line source' })),
      applyScript: Type.Optional(Type.String({ description: 'Relative path inside workspace to custom apply.py (<results_jsonl> <dir>)' })),
      encoding: Type.Optional(Type.String({ description: 'Script encoding declared for this engine (e.g. cp932, utf-8, utf-16le)' })),
      customEncodings: Type.Optional(
        Type.Array(Type.String(), {
          description:
            'Optional custom codec names handled by this skill apply.py (e.g. ["pal-charset"]); written into engine.json custom_encodings so vn_writeback passes PAPERCUP_TARGET_ENCODING/PAPERCUP_WORKSPACE/PAPERCUP_PATCH_OPTIONS_JSON cleanly',
        })
      ),
      controlPattern: Type.Optional(Type.String({ description: 'Optional regex matching custom engine control tags' })),
      requireWriteback: Type.Optional(Type.Boolean({ description: 'Require identity + randomized target-mutation & readback writeback verification before saving ready skill (default true)' })),
      confirmLowScenarioCoverage: Type.Optional(
        Type.Boolean({
          description:
            'Explicitly confirm that the target game/sample genuinely contains very few or zero scenario dialogue (`say`) rows after auditing binary sections/runtime loaders (default false; required only when total>=30 and `say` is 0 or <10 & <5%)',
        })
      ),
      archive: Type.Optional(Type.String({ description: 'Relative path inside workspace to the real original game archive (never inside .papercup/tmp/ or backup dirs)' })),
      sampleArchive: Type.Optional(
        Type.String({
          description:
            'Optional relative path inside workspace to a <= 64 MiB subset archive with identical extension and magic bytes at magicOffset, used for roundtrip verification when real `archive` exceeds 64 MiB',
        })
      ),
      suffix: Type.Optional(Type.String({ description: 'Optional archive extension matcher (e.g. .ypf)' })),
      magicHex: Type.Optional(Type.String({ description: 'Optional container magic header hex bytes (e.g. 59504600)' })),
      magicOffset: Type.Optional(Type.Integer({ minimum: 0, maximum: 4096, description: 'Optional byte offset for magicHex, default 0' })),
      classifyProfile: Type.Optional(
        Type.Union([Type.Literal('kag'), Type.Literal('renpy'), Type.Literal('plain')], {
          description: 'Optional built-in script classifier preset to bind in engine.json',
        })
      ),
      classifyExtensions: Type.Optional(
        Type.Array(Type.String(), {
          description:
            'Optional plain-text script extensions for built-in classifier (e.g. [".ks", ".txt"]); omit binary extensions like .bin/.ain/.dat when extractScript handles extraction',
        })
      ),
      classifyTags: Type.Optional(
        Type.Record(Type.String(), Type.String(), {
          description: 'Optional tag -> kind mapping merged into engine.json classify.tags (e.g. {"ptext":"system","tb_ptext_show":"system"})',
        })
      ),
      classifyTextAttrs: Type.Optional(
        Type.Array(Type.String(), {
          description: 'Optional ordered text attribute names stored in engine.json classify.text_attrs',
        })
      ),
      systemTextFiles: Type.Optional(
        Type.Array(Type.String(), {
          description: 'Discovered engine-level system/UI text sources recorded in SKILL.md and engine.json',
        })
      ),
      rasterUiAssets: Type.Optional(
        Type.Array(Type.String(), {
          description: 'Discovered image-baked UI/menu assets (not text-translatable) recorded as non-blocking notice in SKILL.md',
        })
      ),
      note: Type.Optional(Type.String({ description: 'Concise format/system-text/evidence note saved in SKILL.md' })),
      overwrite: Type.Optional(Type.Boolean({ description: 'Overwrite existing project skill/profile for this engine' })),
      dryRun: Type.Optional(Type.Boolean({ description: 'Verify and preview diff without writing files' })),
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
    description:
      'Sanitize (strip direct_root/source-sample/local paths & recompute SHA-256 digests) and promote a verified project-level skill into ~/.papercup/skills/ as a self-contained package, or export a clean PR-ready skill package to `exportDir`.',
    parameters: Type.Object({
      skill: Type.String({ description: 'Project skill name to promote or export (e.g. engine-nexas-pacf)' }),
      overwrite: Type.Optional(Type.Boolean({ description: 'Allow overwriting an existing destination skill with the same name' })),
      dryRun: Type.Optional(Type.Boolean({ description: 'Preview sanitized export without writing files' })),
      exportDir: Type.Optional(
        Type.String({
          description: 'Optional destination directory to export a clean PR-ready self-contained skill package instead of writing to ~/.papercup/skills/',
        })
      ),
      includeTestFixture: Type.Optional(
        Type.Boolean({ description: 'Include test_fixture.py when present in the source skill directory (default true)' })
      ),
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
    description:
      'Analyze classified .papercup/data/build/*.jsonl rows (counts, distributions, scene boundaries, per-model-family token estimates), save rational batch/session/concurrency limits in .papercup/data/vn/plan.json, and optionally split .papercup/tmp/work/batches/batch_xxx.jsonl.',
    parameters: Type.Object({
      model: Type.Optional(Type.String({ description: 'Target translation model name for tokenizer family calibration' })),
      family: Type.Optional(Type.String({ description: 'Optional explicit model family (qwen/deepseek/gemini/claude/openai/generic)' })),
      batchMaxLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: 'Max rows per batch (1..500)' })),
      batchMaxSourceTokens: Type.Optional(Type.Integer({ minimum: 100, description: 'Max estimated source tokens per batch (>=100)' })),
      sessionMaxSourceTokens: Type.Optional(Type.Integer({ minimum: 100, description: 'Max cumulative source tokens per translator session before automatic rotation (>= batchMaxSourceTokens)' })),
      concurrency: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_CLOUD_CONCURRENCY,
          description: `Concurrent translator worker lanes (1..${MAX_CLOUD_CONCURRENCY}, cloud default ${DEFAULT_CLOUD_CONCURRENCY})`,
        })
      ),
      marginRatio: Type.Optional(Type.Number({ minimum: 0, maximum: 0.5, description: 'Safety margin ratio, default 0.10' })),
      generateBatches: Type.Optional(Type.Boolean({ description: 'Save plan config and generate boundary-aware .papercup/tmp/work/batches/batch_xxx.jsonl + manifest.json' })),
      force: Type.Optional(Type.Boolean({ description: 'Allow overwriting/regenerating batches when .papercup/tmp/work/out already contains outputs' })),
      note: Type.Optional(Type.String({ description: 'Adjustment note recorded in .papercup/data/vn/plan.json config_history' })),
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
        (payload) => ({ text: JSON.stringify(payload, null, 2) }),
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
    description:
      'Manage isolated local Git checkpoints inside the game workspace (never adds remotes/pushes, ignores archives & secrets). Commits mark [saved/pending-qa] vs [qa-verified].',
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal('init'),
        Type.Literal('save'),
        Type.Literal('list'),
        Type.Literal('rollback'),
      ]),
      stage: Type.Optional(Type.String({ description: 'Stage name for save (e.g. classify, batch, qa, pre-writeback)' })),
      summary: Type.Optional(Type.String({ description: 'Short summary note for checkpoint commit' })),
      qaVerified: Type.Optional(Type.Boolean({ description: 'Set true ONLY after full deterministic + semantic QA passed' })),
      commit: Type.Optional(Type.String({ description: 'Target commit ref for rollback' })),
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
    description:
      'Merge .papercup/tmp/work/out/batch_*.jsonl in deterministic order into .papercup/data/results/scenario.jsonl and .papercup/data/results/ui.jsonl, computing genuine qa_report ok/findings per row and updating .papercup/data/vn/progress.json.',
    parameters: Type.Object({
      track: Type.Optional(Type.String({ description: 'Optional track filter (scenario or ui)' })),
      allowPartial: Type.Optional(Type.Boolean({ description: 'Allow merging before all batches are present (blocked at final writeback/release)' })),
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
      'Write full QA-verified .papercup/data/results/<track>.jsonl into an isolated staging copy and assemble a lightweight, re-assemblable delta patch bundle inside <workspace>/patch/ by default (safe in-place overwrite after validation passes, or external export via explicit dest) containing only changed artifacts under files/, patch_manifest.json, sources/<track>.jsonl, one-click install_patch.bat/uninstall_patch.bat (defaulting to parent game dir ..), README.md, and optional papercup_patch.ini, while syncing <workspace>/补丁说明.md. Original game files and .papercup/tmp/unpacked/ remain untouched.',
    parameters: Type.Object({
      dest: Type.Optional(
        Type.String({ description: 'Optional patch output directory outside workspace (defaults to built-in <workspace>/patch/ with safe in-place update)' })
      ),
      unpacked: Type.Optional(Type.String({ description: 'Optional unpacked dir path inside workspace (defaults to .papercup/tmp/unpacked)' })),
      encoding: Type.Optional(
        Type.String({
          description:
            'Optional patch encoding override (builtin: gbk, utf-8, utf-8-bom, utf-16le, utf-16le-bom, cp932; skill apply.py also supports custom:<name> or codecs declared in engine.json custom_encodings); defaults to engine-tiered auto strategy or [vn.patch]',
        })
      ),
      force: Type.Optional(Type.Boolean({ description: 'Allow writing into non-empty external destination directory (built-in patch/ always updates safely in place after validation)' })),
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
      'Run a controlled, ESLint-style runtime smoke test of a delta patch bundle (patchManifest), an external overlay directory / single replacement file (overlayPath + optional overlayTarget), OR a one-click pre-translation 1-line custom-skill probe (preTranslateProbe=true, which deterministically modifies 1 row in an isolated temp staging copy, runs apply/repack without touching data/results or tmp/unpacked, tests the real game in an NTFS hardlink sandbox, and unlocks vn_translate_batches). Writes .papercup/data/vn/smoke/report.json (and pre-translate.json when preTranslateProbe=true). Never use bash to launch game executables directly.',
    parameters: Type.Object({
      patchManifest: Type.Optional(
        Type.String({
          description:
            'Path to patch_manifest.json returned by vn_writeback (defaults to the latest vn_writeback bundle when overlayPath and preTranslateProbe are omitted)',
        })
      ),
      overlayPath: Type.Optional(
        Type.String({
          description:
            'Optional external overlay directory (mirrored relative to game root) or single replacement archive/file to smoke test without patch_manifest.json; mutually exclusive with patchManifest (can be paired with preTranslateProbe=true for pre-translation localized probe runs). Repeated failed overlayPath runs count toward maxRepairRounds and hard-block once reached, unlocking only when vn_re_trace(mode="io_trace", overlayPath=...) confirms opened > 0 (or when switching to formal vn_adapter_verify / patchManifest).',
        })
      ),
      overlayTarget: Type.Optional(
        Type.String({
          description:
            'Relative path inside game directory when overlayPath is a single file (e.g. "game/data.pac"; auto-inferred when unique in vn_detect) or optional subdir prefix when overlayPath is a directory',
        })
      ),
      sceneJumpOverlay: Type.Optional(
        Type.String({
          description:
            '可选的场景跳转触发覆盖目录（如 ".papercup/tmp/scene-jump"），仅在隔离沙箱中叠加于 patchManifest 正式补丁之上，用于 direct_scene 直达剧情渲染验证；优先跳转到立即显示可见背景与带说话人的中段对话节点（避开黑屏淡入/视频/纯独白序章），且确保该目标句已在探针补丁中翻译；严禁打入 build_patch 产物，且不可与 overlayPath 同时传入',
        })
      ),
      smokeMode: Type.Optional(
        Type.Union([Type.Literal('boot'), Type.Literal('direct_scene'), Type.Literal('auto')], {
          description:
            '双轨冒烟模式："boot" 仅验证启动与主标题界面渲染；"direct_scene" 跳过标题直接验证剧情场景渲染（常与 sceneJumpOverlay 搭配，优先选立即呈现背景+带说话人对话的中段场景并确保目标行已翻译）；"auto" 为全流程模式（传入 sceneJumpOverlay 时默认 "direct_scene"）',
        })
      ),
      preTranslateProbe: Type.Optional(
        Type.Boolean({
          description:
            'One-click pre-translation 1-line micro-edit smoke probe for custom reverse-engineered skills (mutually exclusive with patchManifest). Can also be paired with overlayPath or sceneJumpOverlay for pre-translation localized probe runs (exempting untranslated_dialogue while still enforcing mojibake/tofu/overflow/crash checks). Must pass before vn_translate_batches when smoke gating is enabled.',
        })
      ),
      exe: Type.Optional(Type.String({ description: 'Optional relative path to game executable inside workspace' })),
      advanceSteps: Type.Optional(
        Type.Number({
          description:
            'Optional dialogue advance steps (3..100, default from settings; direct_scene mode executes up to 12 steps per run)',
        })
      ),
      timeoutSec: Type.Optional(Type.Number({ description: 'Optional hard timeout in seconds (15..300, default from settings)' })),
      maxScreenshots: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 12,
          description:
            'Optional maximum screenshots saved per smoke run (1..12, default 4; vision inspection evenly samples up to 6 frames while all captured PNGs stay on disk)',
        })
      ),
      useLocaleEmulator: Type.Optional(Type.Boolean({ description: 'Override whether to launch via configured LEProc.exe' })),
      skipVision: Type.Optional(
        Type.Boolean({
          description:
            'Skip cloud multimodal vision inspection for this run. MUST NOT pass skipVision=true when a vision-capable model is available; only omit or leave false unless explicitly requested by the user or no vision model exists.',
        })
      ),
      verifyUiLocalization: Type.Optional(
        Type.Boolean({
          description:
            'Optional override for Title & Config UI art localization verification during boot/auto smoke tests (defaults to ui_localize.enabled && ui_localize.verifyInSmoke). When true, boot smoke automatically locates & clicks the Config button to capture both Title and Config screens and checks for untranslated Japanese UI.',
        })
      ),
      strictSilent: Type.Optional(
        Type.Boolean({
          description:
            'Optional override for strict background-only mode (defaults to smoke.json strictSilent=false). When true, disables brief foreground SendInput fallback completely and reports input.ignored_background if the engine ignores background messages.',
        })
      ),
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
      'Interactive Antigravity/Codex-style observation-frame controller for Paper Cup\'s persistent sandboxed game window. Works identically whether the UI panel is expanded or collapsed: `start` launches a patched/probe/raw sandbox and auto-settles past cold-boot black screens without blind key presses; `click`/`key` send input and auto-settle transitions returning diffRatio/changed/settled/inputMode + inline JPEG frame (lossless PNG saved to disk ledger); `wait` waits for non_uniform/changed/settled; `screenshot` grabs a fresh frame; `commit_report` verifies selected real session frame seqs through cloud smoke-vision and writes formal .papercup/data/vn/smoke/report.json for vn_accept.',
    parameters: Type.Object({
      action: Type.Union(
        [
          Type.Literal('status'),
          Type.Literal('start'),
          Type.Literal('screenshot'),
          Type.Literal('click'),
          Type.Literal('key'),
          Type.Literal('wait'),
          Type.Literal('commit_report'),
          Type.Literal('stop'),
        ],
        { description: 'Live viewport action: status | start | screenshot | click | key | wait | commit_report | stop' }
      ),
      mode: Type.Optional(
        Type.Union([Type.Literal('auto'), Type.Literal('patched'), Type.Literal('raw')], {
          description: 'For action="start": patched (default when patch manifest exists), raw (unpatched sandbox), or auto',
        })
      ),
      patchManifest: Type.Optional(
        Type.String({ description: 'For action="start": optional explicit path to patch_manifest.json to mount in the sandbox' })
      ),
      preTranslateProbe: Type.Optional(
        Type.Boolean({ description: 'For action="start": auto-build an isolated pre-translation probe patch for supported built-in engines (e.g. RPG Maker MV/MZ)' })
      ),
      exe: Type.Optional(
        Type.String({ description: 'For action="start": optional relative .exe path inside the workspace' })
      ),
      xNorm: Type.Optional(
        Type.Number({ minimum: 0, maximum: 1, description: 'For action="click": normalized X coordinate [0..1]' })
      ),
      yNorm: Type.Optional(
        Type.Number({ minimum: 0, maximum: 1, description: 'For action="click": normalized Y coordinate [0..1]' })
      ),
      button: Type.Optional(
        Type.Union([Type.Literal('left'), Type.Literal('right')], {
          description: 'For action="click": mouse button (default left)',
        })
      ),
      key: Type.Optional(
        Type.String({
          description: 'For action="key": enter | space | escape | ctrl | up | down | left | right | tab | backspace',
        })
      ),
      foreground: Type.Optional(
        Type.Boolean({ description: 'Force brief foreground SendInput directly instead of background-first auto-fallback (default false)' })
      ),
      strictSilent: Type.Optional(
        Type.Boolean({ description: 'For action="click"|"key": disable brief foreground fallback completely (defaults to smoke.json strictSilent)' })
      ),
      settleTimeoutMs: Type.Optional(
        Type.Number({ minimum: 200, maximum: 30000, description: 'For action="start"|"click"|"key"|"wait": max ms to wait for visual settle (defaults: start=30000, click/key=4000, wait=10000)' })
      ),
      waitUntil: Type.Optional(
        Type.Union([Type.Literal('settled'), Type.Literal('changed'), Type.Literal('non_uniform')], {
          description: 'For action="wait": condition to wait for (default "settled")',
        })
      ),
      waitMs: Type.Optional(
        Type.Number({ minimum: 200, maximum: 30000, description: 'Alias of settleTimeoutMs for action="wait"' })
      ),
      includeScreenshot: Type.Optional(
        Type.Boolean({ description: 'For action="click"|"key"|"start": also capture and return a settled observation frame (default true)' })
      ),
      frames: Type.Optional(
        Type.Array(
          Type.Object({
            seq: Type.Number({ minimum: 1, description: 'Real frame seq returned by an earlier vn_smoke_live action in this session' }),
            label: Type.Union([
              Type.Literal('title'),
              Type.Literal('config'),
              Type.Literal('dialogue_start'),
              Type.Literal('dialogue_mid'),
              Type.Literal('dialogue_end'),
              Type.Literal('error'),
            ]),
          }),
          { description: 'For action="commit_report": list of captured session frame seqs and semantic labels to verify and persist as formal smoke/report.json' }
        )
      ),
      smokeMode: Type.Optional(
        Type.Union([Type.Literal('boot'), Type.Literal('direct_scene'), Type.Literal('auto')], {
          description: 'For action="commit_report": optional smokeMode override (auto-inferred from labels when omitted)',
        })
      ),
      verifyUiLocalization: Type.Optional(
        Type.Boolean({ description: 'For action="commit_report": override whether cloud vision checks Title/Config UI localization' })
      ),
      skipVision: Type.Optional(
        Type.Boolean({ description: 'For action="commit_report": explicitly skip cloud vision review (never pass when a vision model is available)' })
      ),
    }),
    execute: async (_toolCallId, params, signal) => {
      const bridge = options?.liveSmoke;
      if (!bridge) {
        return validationError('Live Smoke Viewport bridge is unavailable in this runtime.');
      }
      const model = options?.getModel?.();
      const supportsImage = Array.isArray(model?.input) && model.input.includes('image');

      const formatFrameResult = (frame: LiveSmokeFrame, state: LiveSmokeState, extra: Record<string, unknown> = {}) => {
        const inlineBuf = frame.jpegBuffer ?? frame.buffer;
        const inlineMime = frame.jpegBuffer ? 'image/jpeg' : frame.mimeType;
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
            diffRatio: frame.diffRatio ?? null,
            changed: frame.changed ?? null,
            settled: frame.settled ?? null,
            settleWaitMs: frame.settleWaitMs ?? null,
            inputMode: frame.inputMode ?? state.lastInputMode ?? null,
            inputIgnoredBackground: Boolean(frame.inputIgnoredBackground ?? state.inputIgnoredBackground),
            processAlive: state.status === 'running',
            exitCode: state.exitCode ?? null,
            errorDialog: state.errorDialog ?? null,
            capturedAt: frame.capturedAt,
            windowTitle: frame.windowTitle ?? state.windowTitle,
            savedPath: frame.savedPath,
            inlineImageAttached: supportsImage,
            inlineMimeType: supportsImage ? inlineMime : null,
          },
          frame: {
            seq: frame.seq,
            width: frame.width,
            height: frame.height,
            captureMethod: frame.captureMethod,
            uniform: frame.uniform,
            diffRatio: frame.diffRatio ?? null,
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

      const buildScreenshotResponse = async (state: LiveSmokeState, extra: Record<string, unknown> = {}) => {
        const frame = await bridge.captureFrame({ format: 'png', saveToDisk: true, alsoJpeg: supportsImage });
        return formatFrameResult(frame, bridge.getState(), extra);
      };

      try {
        if (params.action === 'status') {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, state: bridge.getState() }, null, 2) }],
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
            preTranslateProbe: Boolean(params.preTranslateProbe),
            ...(loadedProf.profile ? { profile: loadedProf.profile } : {}),
            waitForSettle: shouldSettle,
            ...(typeof params.settleTimeoutMs === 'number' ? { settleTimeoutMs: params.settleTimeoutMs } : {}),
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
            foreground: Boolean(params.foreground),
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
            return await buildScreenshotResponse(state, { action: 'click', xNorm, yNorm, button: params.button ?? 'left' });
          }
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, action: 'click', state }, null, 2) }],
            details: { exitCode: 0 },
          };
        }
        if (params.action === 'key') {
          const key = normalizeLiveSmokeKey(params.key);
          if (!key) {
            return validationError('vn_smoke_live(action="key") requires a valid key (enter|space|escape|ctrl|up|down|left|right|tab|backspace).');
          }
          const baselineHash = bridge.getLatestFrame?.()?.hash ?? '';
          const shouldSettle = params.includeScreenshot !== false;
          const state = await bridge.sendInput({
            type: 'key',
            key,
            foreground: Boolean(params.foreground),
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
      'Programmatically translate pending batches from .papercup/tmp/work/batches/manifest.json via isolated translator subagent sessions, enforcing per-session token caps with auto session rotation, strict lightweight validation + direct persistence into .papercup/tmp/work/out/batch_xxx.jsonl, and periodic local Git checkpoints. Returns ONLY concise status metrics — never prints raw JSONL lines to main agent.',
    parameters: Type.Object({
      batchIds: Type.Optional(Type.Array(Type.String(), { description: 'Optional explicit batch IDs (e.g. ["batch_000"]); omit to translate all pending batches' })),
      startBatch: Type.Optional(Type.String({ description: 'Optional inclusive start batch ID' })),
      endBatch: Type.Optional(Type.String({ description: 'Optional inclusive end batch ID' })),
      track: Type.Optional(Type.String({ description: 'Optional track filter: scenario or ui' })),
      includeFailed: Type.Optional(Type.Boolean({ description: 'Re-run batches marked qa_failed' })),
      force: Type.Optional(Type.Boolean({ description: 'Re-translate even if already checked in to .papercup/tmp/work/out' })),
      concurrency: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_CLOUD_CONCURRENCY,
          description: `Concurrent translator worker lanes (1..${MAX_CLOUD_CONCURRENCY}; defaults to plan.json concurrency or ${DEFAULT_CLOUD_CONCURRENCY} in cloud mode)`,
        })
      ),
      sessionMaxSourceTokens: Type.Optional(Type.Integer({ minimum: 100, description: 'Override per-session cumulative source token cap before rotating to a fresh session' })),
      glossary: Type.Optional(Type.String({ description: 'Optional concise glossary override' })),
      personaSummary: Type.Optional(Type.String({ description: 'Optional concise persona override' })),
      contextSummary: Type.Optional(Type.String({ description: 'Short story/style cue injected into translator sessions' })),
      checkpointInterval: Type.Optional(Type.Integer({ minimum: 0, description: 'Save local Git [saved/pending-qa] checkpoint every N batches (default 10, 0 disables)' })),
      mode: Type.Optional(
        Type.Union([Type.Literal('cloud_subagent'), Type.Literal('local_mt')], {
          description: 'Optional override translator mode for this run (cloud_subagent or local_mt)',
        })
      ),
      preset: Type.Optional(
        Type.Union([Type.Literal('sakura'), Type.Literal('hy-mt'), Type.Literal('plain-lines')], {
          description: 'Optional local MT prompt preset override (sakura, hy-mt, or plain-lines)',
        })
      ),
      packetLines: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 50,
          description: 'Optional local MT packet line count override (1..50)',
        })
      ),
      escalateFailedRows: Type.Optional(
        Type.Boolean({
          description: 'Optional toggle for row-level cloud repair on QA-failed local MT rows',
        })
      ),
      allowUnconfirmedCharacters: Type.Optional(
        Type.Boolean({
          description:
            'Explicitly bypass the pre-translation character roster confirmation gate (ONLY when the user explicitly asks to skip character confirmation)',
        })
      ),
      allowSkipPreTranslateSmoke: Type.Optional(
        Type.Boolean({
          description:
            'Explicitly bypass the pre-translation custom-skill smoke-probe gate (ONLY when the user explicitly asks to skip pre-translation smoke testing)',
        })
      ),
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
      'Analyze read-only source script track (.papercup/data/build/scenario.jsonl — never translated outputs) via Stage 0 world primer -> Stage 1 concurrent scene-summarizer map (with incremental resume in .papercup/data/vn/story_tree.json) -> Stage 2 Story Tree (common trunk + parallel branches, with automatic hierarchical Arc Merge folding for long scripts) -> Stage 3 holistic joint character Persona Card synthesis (.papercup/data/vn/persona.json). Run only when QA enhancement is enabled or explicitly requested before vn_post_qa_parallel.',
    parameters: Type.Object({
      concurrency: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_CLOUD_CONCURRENCY,
          description: `Concurrent scene-summarizer / fold workers (1..${MAX_CLOUD_CONCURRENCY}; defaults to plan.json concurrency or ${DEFAULT_CLOUD_CONCURRENCY})`,
        })
      ),
      maxChunkLines: Type.Optional(
        Type.Integer({
          minimum: QA_ENHANCE_MIN_MAP_CHUNK_LINES,
          maximum: QA_ENHANCE_MAX_MAP_CHUNK_LINES,
          description: `Max source lines per Stage 1 map chunk (${QA_ENHANCE_MIN_MAP_CHUNK_LINES}..${QA_ENHANCE_MAX_MAP_CHUNK_LINES}; defaults to qa_enhance maxMapChunkLines)`,
        })
      ),
      force: Type.Optional(
        Type.Boolean({
          description: 'Ignore cached Stage 0/Stage 1 results in story_tree.json and rebuild from scratch (default false)',
        })
      ),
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
      'Merge all checked-in batches into .papercup/data/results/<track>.jsonl with genuine deterministic qa_report results, then run parallel role-checker semantic reviews (with file/scene boundary-aware slicing, optional story_tree.json branch context & branch-scoped persona injection, structured JSON parsing, incremental chunk persistence in .papercup/data/vn/post_qa_state.json, fatal quota circuit-breaking, and optional anti-degradation autoApplyFixes that atomically patch affected work/out batches and re-run mergeVnBatches). Re-running resumes ONLY unfinished/changed chunks cleanly.',
    parameters: Type.Object({
      track: Type.Optional(Type.String({ description: 'Optional track filter: scenario or ui' })),
      concurrency: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_CLOUD_CONCURRENCY,
          description: `Concurrent role-checker workers (1..${MAX_CLOUD_CONCURRENCY}; defaults to plan.json concurrency or ${DEFAULT_CLOUD_CONCURRENCY})`,
        })
      ),
      batchMaxLines: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 200,
          description: `Max lines per file/scene boundary-aware role-checker review chunk (1..200, default ${DEFAULT_POST_QA_CHUNK_LINES})`,
        })
      ),
      skipRoleChecker: Type.Optional(
        Type.Boolean({
          description:
            'Run deterministic merge + qa_report only without launching new LLM role-checker calls (reuses cached chunk reviews). Never use this to bypass pending/interrupted semantic QA unless explicitly instructed by user.',
        })
      ),
      autoApplyFixes: Type.Optional(
        Type.Boolean({
          description:
            'Auto-apply high-severity structured role-checker fixes that pass deterministic qaReport + cross-row name checks by atomically updating affected .papercup/tmp/work/out/batch_*.jsonl files and re-running mergeVnBatches (defaults to qa_enhance effective config).',
        })
      ),
      allowSkipBuildPersona: Type.Optional(
        Type.Boolean({
          description:
            'Explicitly allow running vn_post_qa_parallel when qa_enhance.enabled=true without first running vn_build_persona (ONLY when user explicitly asks to skip story-tree/persona synthesis).',
        })
      ),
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
    description:
      'Deterministically scan classified .papercup/data/build/scenario.jsonl and .papercup/data/build/ui.jsonl to extract all appearing character names, speaker IDs, occurrence counts, short sample dialogue lines, and existing locked/glossary translations. Call this after vn_classify and BEFORE vn_translate_batches so you can propose consistent default Chinese translations via vn_request_character_confirmation.',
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
      'Send an interactive editable character name confirmation form directly into the user chat conversation (persisted in .papercup/data/vn/forms/<formId>.json). Provide EVERY real appearing character in `characters` with a proposed defaultTarget Chinese translation (plus optional gender, aliases such as surname/given-name splits, and brief note). Put any false-positive non-character candidates from vn_extract_roster (UI buttons, SFX labels, system terms, etc.) into `excludedNames` with a short reason instead of forcing them into the character list; once submitted, excluded entries are persisted in characters.json as dismissedNames and never pollute the glossary. After calling this tool, briefly notify the user to review/edit and submit the form, then STOP your turn and wait — NEVER start vn_translate_batches before the user submits the form.',
    parameters: Type.Object({
      title: Type.Optional(Type.String({ description: 'Optional form heading (default: 角色译名确认表)' })),
      description: Type.Optional(Type.String({ description: 'Optional concise helper description shown above the form' })),
      characters: Type.Array(
        Type.Object({
          id: Type.Optional(Type.String({ description: 'Optional character id from vn_extract_roster' })),
          sourceName: Type.String({ description: 'Exact source character name from the game' }),
          defaultTarget: Type.String({ description: 'Agent-proposed default Chinese translation (non-empty)' }),
          speakerIds: Type.Optional(
            Type.Array(Type.String(), { description: 'Optional script speaker identifiers mapped to this character' })
          ),
          aliases: Type.Optional(
            Type.Array(
              Type.Object({
                source: Type.String({ description: 'Source surname, given name, or nickname variant' }),
                target: Type.String({ description: 'Corresponding fixed target translation' }),
              }),
              { description: 'Optional surname/given-name/nickname translation pairs to lock alongside the full name' }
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
          note: Type.Optional(Type.String({ description: 'Optional short role/pronoun/tone note for user reference' })),
        }),
        { minItems: 0, description: 'All genuine appearing characters with default proposed translations (may be empty only when excludedNames covers all extracted false positives)' }
      ),
      excludedNames: Type.Optional(
        Type.Array(
          Type.Object({
            sourceName: Type.String({ description: 'Exact extracted candidate sourceName that is NOT a character (e.g. button, SFX, system label)' }),
            reason: Type.Optional(Type.String({ description: 'Short explanation of why this candidate is not a character' })),
          }),
          { description: 'Optional non-character false positives to dismiss from the confirmation gate without polluting glossary/roster' }
        )
      ),
      skipOracle1Reason: Type.Optional(
        Type.String({
          description:
            'Optional explicit reason to bypass the Pre-Roster Oracle 1 verification gate ONLY for Hook DLL / dynamic runtime patch workflows where static roundtrip verification does not apply',
        })
      ),
    }),
    execute: async (_toolCallId, params, signal) => {
      const merged = mergeAbortSignals(signal, options?.getTurnSignal?.());
      try {
        const skipOracle1Reason = params.skipOracle1Reason?.trim() || undefined;
        const form = requestVnCharacterConfirmation(
          cwdProvider(),
          {
            title: params.title,
            description: params.description,
            characters: params.characters,
            excludedNames: params.excludedNames,
            skipOracle1Reason,
          },
          {
            sessionId: options?.getSessionId?.() ?? null,
            homeDir: options?.getHomeDir?.() ?? null,
          }
        );
        options?.onChatFormUpdated?.(form);
        const excludedCount = form.excludedItems?.length ?? 0;
        const excludedHint = excludedCount > 0 ? `，另预排除 ${excludedCount} 项非角色候选` : '';
        const skipNote = skipOracle1Reason ? `（已按声明原因跳过 Oracle 1 前置门禁：${skipOracle1Reason}）` : '';
        const text = [
          `已向对话界面发送角色译名确认表单（formId=${form.formId}，共 ${form.items.length} 位角色${excludedHint}，状态=awaiting_user_confirmation）${skipNote}。`,
          '表单已持久化到 .papercup/data/vn/forms/，等待用户在对话中编辑并点击提交。',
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
      'Run Oracle 1 static roundtrip verification (`verifyAdapterStatic`: clean original view overlaying .papercup_backup/, corpus sanity + dialogue coverage gate, variable-length Chinese probe writeback & readback, untouched neighbor checks) and optionally Oracle 2 runtime smoke test (`runRuntimeSmokeOracle`).',
    parameters: Type.Object({
      adapterName: Type.Optional(
        Type.String({ description: 'Optional adapter name or engine identifier (defaults to auto-matched workspace/global/repo adapter)' })
      ),
      gameDir: Type.Optional(
        Type.String({ description: 'Optional workspace-relative game directory path (defaults to workspace root)' })
      ),
      confirmLowScenarioCoverage: Type.Optional(
        Type.Boolean({
          description:
            'ONLY pass true AFTER an initial verification failed on low scenario coverage and you confirmed the game genuinely has very few or zero scenario dialogue (say) rows; MUST NOT set true on the first run',
        })
      ),
      confirmEncodingAnomaly: Type.Optional(
        Type.Boolean({
          description:
            'ONLY pass true AFTER an initial verification failed on encoding audit and you verified the characters are intentional source text; MUST NOT set true on the first run',
        })
      ),
      confirmCorpusStructure: Type.Optional(
        Type.Boolean({
          description:
            'ONLY pass true AFTER an initial vn_adapter_verify run failed on corpus structure quality and you verified the reported samples are genuinely part of the game; MUST NOT set true on the first run (runtime guard rejects preemptive true)',
        })
      ),
      runSmoke: Type.Optional(
        Type.Boolean({ description: 'Also run Oracle 2 controlled runtime smoke test on the verified probe patch (default false)' })
      ),
      smokeMode: Type.Optional(
        Type.Union([Type.Literal('boot'), Type.Literal('direct_scene'), Type.Literal('auto')], {
          description:
            'Oracle 2 运行时冒烟模式（默认 "boot"，仅验证干净补丁启动与主标题界面渲染；可选 "direct_scene" 或 "auto"）',
        })
      ),
      exeOverride: Type.Optional(
        Type.String({ description: 'Optional workspace-relative game .exe path override for Oracle 2 smoke test' })
      ),
      skipVision: Type.Optional(
        Type.Boolean({
          description:
            'Skip cloud multimodal vision inspection during Oracle 2 smoke test. MUST NOT pass skipVision=true when a vision-capable model is available.',
        })
      ),
      verifyUiLocalization: Type.Optional(
        Type.Boolean({
          description:
            'Optional override for Title & Config UI art localization verification during Oracle 2 boot/auto smoke test (defaults to ui_localize.enabled && ui_localize.verifyInSmoke).',
        })
      ),
      strictSilent: Type.Optional(
        Type.Boolean({
          description:
            'Optional override for strict background-only smoke mode (defaults to smoke.json strictSilent=false).',
        })
      ),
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
              '检测到 fontWarnings：请在发送角色确认表单（vn_request_character_confirmation）或批译前先调用 vn_patch_font 补字，确保 build_patch 按 data["entries"][].install_rel 与 patched_rel（相对 .papercup/data/vn/fonts/）打包字体并重跑 vn_adapter_verify。'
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
    description:
      'Inspect the v2 GameAdapter contract (`action="schema"`), list discovered & invalid adapters (`action="list"`), run `extract` (`action="extract"` -> writes .papercup/data/build/{scenario,ui}.jsonl & text.json), or run `build_patch` (`action="build_patch"` -> consumes .papercup/data/results/ and outputs patch/ + patch_manifest.json + install_patch.bat). Note: adapter.json must declare `schema: 2`, `extract.command`, and `build_patch.command`; call `action="schema"` for the full contract.',
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal('extract'),
        Type.Literal('build_patch'),
        Type.Literal('list'),
        Type.Literal('schema'),
      ]),
      adapterName: Type.Optional(
        Type.String({ description: 'Optional adapter name or engine identifier (defaults to auto-matched adapter)' })
      ),
      gameDir: Type.Optional(
        Type.String({ description: 'Optional workspace-relative game directory path (defaults to workspace root)' })
      ),
      outPatchDir: Type.Optional(
        Type.String({ description: 'Optional output directory for build_patch (defaults to <workspace>/patch/)' })
      ),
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
    description:
      'Sanitize (strip workspace-specific keys & compute sha256_files digests) and promote a verified workspace adapter (.papercup/adapters/<name>/) to global ~/.papercup/adapters/ or export a clean PR-ready bundle to `outDir`.',
    parameters: Type.Object({
      adapterName: Type.String({ description: 'Workspace adapter name under .papercup/adapters/<name>/' }),
      outDir: Type.Optional(
        Type.String({ description: 'Optional destination directory for exporting a clean PR-ready adapter bundle instead of ~/.papercup/adapters/' })
      ),
      overwrite: Type.Optional(
        Type.Boolean({ description: 'Allow overwriting an existing destination adapter directory' })
      ),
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

  return [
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
    vnApplyTool,
    vnRepackTool,
    vnAcceptTool,
    vnReleaseTool,
    vnLearnSkillTool,
    vnPromoteSkillTool,
  ];
}

/**
 * Top-level automated smoke-test runner (`runSmokeTest`) and vanilla baseline check.
 */

import fs from 'node:fs';
import path from 'node:path';
import { readResultsJsonl } from '../classify.js';
import { displayRel, realpathSafe, safeIsDir, safeIsFile, sha256Hex } from '../fs-safe.js';
import { readLastPatchMeta } from '../patch.js';
import type { LocalizationProfile } from '../profile.js';
import {
  getSmokeConfigState,
  resolveLocaleEmulatorLaunch,
  selectTextractorCliForArch,
  type SmokeCapturedFrame,
  type SmokeFinding,
  type SmokeMode,
  type SmokeReport,
  type SmokeTestConfig,
} from '../smoke-config.js';
import { getUiLocalizeConfigState } from '../ui-localize-config.js';
import { resolveWorkspacePaths } from '../workspace-paths.js';
import {
  prepareBuiltinRpgMakerPreTranslateProbe,
  preparePreTranslateProbeOverlay,
  resolveActiveCustomSkillForPreTranslateSmoke,
  type ActiveCustomSkillInfo,
  type BuiltinRpgMakerPreTranslateProbe,
} from './probe-builder.js';
import {
  MAX_RETAINED_SMOKE_FAILURES,
  SMOKE_FRAMES_REL,
  SmokeError,
  appendStaticFontCoverageWarning,
  buildDirectEnvBlackAttribution,
  buildVisionReportSection,
  computeProbeFuseKey,
  computeResultsDigest,
  countDialogueRegionTransitions,
  createSmokeRunId,
  evaluateSmokeRules,
  extractProbeSampleTargets,
  isAllLiveFramesUniformBlack,
  isHarnessOnlyErrors,
  isPreTranslateProbeManifestPath,
  isoNowSeconds,
  isUniformBlackCheck,
  isUniformColorPng,
  mergeSmokeStages,
  preserveSmokeFailureDiagnostics,
  pruneSmokeFailureDirs,
  readAdapterVerifyDigest,
  readSmokeRepairState,
  readSmokeReport,
  runSmokeVisionInspection,
  safeRmDir,
  updateOverlaySmokeRepairState,
  updateProbeSmokeRepairState,
  updateSmokeRepairState,
  writePreTranslateSmokeRecord,
  writeSmokeReport,
  type SmokeDriverRunResult,
  type SmokeExecutionDriver,
  type SmokeVisionBridge,
} from './rules.js';
import {
  hardlinkWorkspaceToSandbox,
  prepareSmokeSandbox,
  prepareSmokeSandboxFromOverlay,
  resolveSandboxExeAndSave,
} from './sandbox.js';
import { windowsSmokeDriver } from './win32-host.js';

/* ========================= Top-level Smoke Test Runner ========================= */

async function runVanillaBaselineCheck(params: {
  workspace: string;
  exeRel: string;
  exeArch: 'x86' | 'x64' | 'unknown';
  framesDir: string;
  effectiveCfg: SmokeTestConfig;
  useLocaleEmulator: boolean;
  leProcPath: string | null;
  leProfileGuid: string | null;
  driver: SmokeExecutionDriver;
  signal?: AbortSignal;
}): Promise<{
  isEnvBlack: boolean;
  reason?: string;
  evidence?: Record<string, unknown>;
}> {
  const { workspace, exeRel, exeArch, framesDir, effectiveCfg, useLocaleEmulator, leProcPath, leProfileGuid, driver, signal } =
    params;
  const wsPaths = resolveWorkspacePaths(workspace);
  const runId = createSmokeRunId('vanilla');
  const sandboxDir = wsPaths.smokeSandboxDir(runId);
  const vanillaFramesDir = path.join(framesDir, '_vanilla_baseline');
  try {
    fs.mkdirSync(sandboxDir, { recursive: true });
    fs.mkdirSync(vanillaFramesDir, { recursive: true });
    hardlinkWorkspaceToSandbox(workspace, sandboxDir, exeRel);
    const exePath = resolveSandboxExeAndSave(sandboxDir, exeRel);
    const baselineRes = await driver.run({
      sandboxDir,
      exePath,
      exeArch,
      framesDir: vanillaFramesDir,
      config: {
        ...effectiveCfg,
        visionEnabled: false,
        timeoutSec: Math.min(effectiveCfg.timeoutSec, 8),
        advanceSteps: 1,
        maxScreenshots: 1,
      },
      useLocaleEmulator,
      leProcPath,
      leProfileGuid,
      textractorCliPath: null,
      vision: undefined,
      signal,
    });
    const vFrames = baselineRes.frames.filter((f) => Boolean(f.path && fs.existsSync(f.path)));
    const vUniformChecks = vFrames.map((f) => isUniformColorPng(f.path));
    const vAllUniformBlack = vFrames.length > 0 && vUniformChecks.every((u) => isUniformBlackCheck(u));
    const vHasNonUniform = vFrames.length > 0 && vUniformChecks.some((u) => !u.uniform);
    const directBaselineBlack = buildDirectEnvBlackAttribution(baselineRes, vFrames.length);
    if (directBaselineBlack) {
      return {
        isEnvBlack: true,
        reason:
          baselineRes.inactiveDesktop === true
            ? `补丁与原版基线检测期间运行进程所在 Win32 桌面非交互输入桌面（inactiveDesktop=true${
                baselineRes.threadDesktop ? `, thread=${baselineRes.threadDesktop}` : ''
              }${baselineRes.inputDesktop ? `, input=${baselineRes.inputDesktop}` : ''}），DWM 无法在隐藏桌面合成窗口导致 WGC 无法捕获真实画面（非补丁问题）。`
            : baselineRes.desktopLocked === true
              ? '补丁与原版基线检测期间 Windows 桌面处于锁屏/无交互状态（desktopLocked=true），无法截取有效游戏画面（非补丁问题）。'
              : '原版基线截图同样回退为空白黑帧（captureMethod=black_fallback），当前运行环境无法采集游戏画面（非补丁问题）。',
        evidence: {
          vanillaBaselineChecked: true,
          vanillaCaptureMethod: baselineRes.captureMethod ?? 'unknown',
          desktopLocked: Boolean(baselineRes.desktopLocked),
          inactiveDesktop: Boolean(baselineRes.inactiveDesktop),
          ...(baselineRes.threadDesktop ? { threadDesktop: baselineRes.threadDesktop } : {}),
          ...(baselineRes.inputDesktop ? { inputDesktop: baselineRes.inputDesktop } : {}),
          ...(baselineRes.wgcDiag ? { vanillaWgcDiag: baselineRes.wgcDiag } : {}),
        },
      };
    }
    if (
      !baselineRes.harnessFailed &&
      baselineRes.launched &&
      baselineRes.windowFound &&
      !baselineRes.processExitedEarly &&
      !baselineRes.errorDialog &&
      vAllUniformBlack
    ) {
      return {
        isEnvBlack: true,
        reason: `补丁版与无补丁原版基线（vanilla baseline）在当前环境均只采集到纯黑画面（captureMethod=${
          baselineRes.captureMethod ?? 'unknown'
        }），属于图形采集/运行环境受限而非补丁损坏（不计入自动修复轮数）。`,
        evidence: {
          vanillaBaselineChecked: true,
          vanillaBaselineUniformBlack: true,
          vanillaCaptureMethod: baselineRes.captureMethod ?? 'unknown',
          vanillaFramesChecked: vFrames.length,
          ...(baselineRes.wgcDiag ? { vanillaWgcDiag: baselineRes.wgcDiag } : {}),
        },
      };
    }
    if (
      !baselineRes.harnessFailed &&
      baselineRes.launched &&
      baselineRes.windowFound &&
      vHasNonUniform
    ) {
      return {
        isEnvBlack: false,
        evidence: {
          vanillaBaselineChecked: true,
          vanillaBaselineNonUniform: true,
          vanillaCaptureMethod: baselineRes.captureMethod ?? 'unknown',
        },
      };
    }
    return {
      isEnvBlack: false,
      evidence: {
        vanillaBaselineChecked: true,
        vanillaBaselineInconclusive: true,
        vanillaWindowFound: baselineRes.windowFound,
        vanillaProcessExitedEarly: baselineRes.processExitedEarly,
      },
    };
  } catch (err) {
    return {
      isEnvBlack: false,
      evidence: {
        vanillaBaselineChecked: true,
        vanillaBaselineError: (err as Error)?.message || String(err),
      },
    };
  } finally {
    safeRmDir(sandboxDir);
    safeRmDir(vanillaFramesDir);
  }
}

function resetDirClean(dirPath: string): void {
  safeRmDir(dirPath);
  fs.mkdirSync(dirPath, { recursive: true });
}

export async function runSmokeTest(
  workspace: string,
  profile: LocalizationProfile,
  options: {
    homeDir?: string | null;
    patchManifestPath?: string | null;
    overlayPath?: string | null;
    overlayTarget?: string | null;
    sceneJumpOverlay?: string | null;
    smokeMode?: SmokeMode;
    preTranslateProbe?: boolean;
    probeModeOverride?: 'pre_translate';
    exeOverride?: string;
    advanceSteps?: number;
    timeoutSec?: number;
    maxScreenshots?: number;
    useLocaleEmulator?: boolean;
    skipVision?: boolean;
    verifyUiLocalization?: boolean;
    strictSilent?: boolean;
    muteAudio?: boolean;
    proxyBinDir?: string | null;
    driver?: SmokeExecutionDriver;
    vision?: SmokeVisionBridge;
    signal?: AbortSignal;
  } = {}
): Promise<{ report: SmokeReport; reportPath: string }> {
  const ws = realpathSafe(workspace);
  const cfgState = getSmokeConfigState(ws, options.homeDir);
  const visionSkippedByParam = Boolean(options.skipVision && cfgState.effective.visionEnabled);
  const effectiveCfg: SmokeTestConfig = {
    ...cfgState.effective,
    ...(typeof options.advanceSteps === 'number'
      ? { advanceSteps: Math.max(3, Math.min(100, Math.round(options.advanceSteps))) }
      : {}),
    ...(typeof options.timeoutSec === 'number'
      ? { timeoutSec: Math.max(15, Math.min(300, Math.round(options.timeoutSec))) }
      : {}),
    ...(typeof options.maxScreenshots === 'number'
      ? { maxScreenshots: Math.max(1, Math.min(12, Math.round(options.maxScreenshots))) }
      : {}),
    ...(options.skipVision ? { visionEnabled: false } : {}),
    ...(typeof options.strictSilent === 'boolean' ? { strictSilent: options.strictSilent } : {}),
    ...(typeof options.muteAudio === 'boolean' ? { muteAudio: options.muteAudio } : {}),
  };

  const explicitManifest = options.patchManifestPath?.trim() || '';
  const explicitOverlay = options.overlayPath?.trim() || '';
  const explicitSceneJump = options.sceneJumpOverlay?.trim() || '';
  if (explicitOverlay && explicitSceneJump) {
    throw new SmokeError('sceneJumpOverlay 不能与 overlayPath 同时指定，请配合 patchManifest 使用。');
  }
  const effectiveSmokeMode: SmokeMode = options.smokeMode ?? (explicitSceneJump ? 'direct_scene' : 'auto');
  const isLegacySkillProbe = Boolean(options.preTranslateProbe && !explicitOverlay && !explicitSceneJump);
  const isPreTranslateProbe = Boolean(
    options.preTranslateProbe || options.probeModeOverride === 'pre_translate'
  );
  if (isLegacySkillProbe && explicitManifest) {
    throw new SmokeError('preTranslateProbe 不能与 patchManifest 同时指定。');
  }
  if (explicitManifest && explicitOverlay) {
    throw new SmokeError('patchManifest 与 overlayPath 不能同时指定，请二选一。');
  }

  let activeSkill: ActiveCustomSkillInfo | null = null;
  let probePrep: Awaited<ReturnType<typeof preparePreTranslateProbeOverlay>> | null = null;
  let builtinRpgMakerProbe: BuiltinRpgMakerPreTranslateProbe | null = null;
  if (isLegacySkillProbe) {
    activeSkill = resolveActiveCustomSkillForPreTranslateSmoke(ws, options.homeDir ?? null);
    if (activeSkill) {
      probePrep = await preparePreTranslateProbeOverlay(ws, profile, activeSkill, {
        homeDir: options.homeDir,
        proxyBinDir: options.proxyBinDir,
        signal: options.signal,
      });
    } else {
      builtinRpgMakerProbe = prepareBuiltinRpgMakerPreTranslateProbe(ws, profile);
      if (!builtinRpgMakerProbe) {
        throw new SmokeError(
          '当前工作区未使用自定义逆向技能，也未检测到支持批译前探针的内置直写引擎（如 RPG Maker MV/MZ）；可于译后直接执行 vn_smoke_test。'
        );
      }
    }
  }

  try {
    // If overlayPath points to a patch bundle directory that already contains patch_manifest.json, route cleanly to manifest mode.
    let manifestPath = explicitManifest || builtinRpgMakerProbe?.manifestPath || '';
    let overlayPath = probePrep ? probePrep.overlayDir : explicitOverlay;
    if (!manifestPath && overlayPath && !probePrep) {
      const absOv = path.isAbsolute(overlayPath) ? path.resolve(overlayPath) : path.resolve(ws, overlayPath);
      const autoManifest = path.join(absOv, 'patch_manifest.json');
      if (safeIsDir(absOv) && safeIsFile(autoManifest)) {
        manifestPath = autoManifest;
        overlayPath = '';
      }
    }
    const wsPaths = resolveWorkspacePaths(ws);
    if (!manifestPath && !overlayPath) {
      manifestPath = readLastPatchMeta(ws)?.manifest_path || '';
      if (!manifestPath && safeIsFile(wsPaths.patchManifestFile)) {
        manifestPath = wsPaths.patchManifestFile;
      }
    }
    const absManifestForReport = manifestPath
      ? (path.isAbsolute(manifestPath) ? path.resolve(manifestPath) : path.resolve(ws, manifestPath))
      : '';
    if (!manifestPath && !overlayPath) {
      throw new SmokeError(
        '未指定 patchManifest / overlayPath 且工作区没有最近一次 vn_writeback 记录；请先运行 vn_writeback 生成补丁包，或通过 overlayPath 指定要测试的替换文件/目录。'
      );
    }

    const maybeWritePreTranslateRecord = (
      report: SmokeReport,
      reportPath: string,
      errorRules: string[],
      overlayFiles: SmokeReport['overlayFiles']
    ) => {
      if (!isPreTranslateProbe || !activeSkill || !probePrep) return;
      writePreTranslateSmokeRecord(ws, {
        schema: 1,
        phase: 'pre_translate',
        createdAt: report.createdAt,
        engine: activeSkill.engine,
        skillName: activeSkill.skillName,
        skillPipeline: activeSkill.pipeline,
        skillDigest: activeSkill.skillDigest,
        ok: report.ok,
        ...(!report.ok && report.failureKind ? { failureKind: report.failureKind } : {}),
        targetExe: report.targetExe,
        stepsAdvanced: report.stepsAdvanced,
        durationMs: report.durationMs,
        errorCount: report.errorCount,
        warningCount: report.warningCount,
        errorRules,
        probe: probePrep.probeInfo,
        overlayFiles: overlayFiles ?? [],
        reportPath: displayRel(reportPath, ws),
      });
    };

    const isManifestUnderTmp = Boolean(manifestPath && isPreTranslateProbeManifestPath(ws, manifestPath));
    const isFormalManifestAttempt = !overlayPath && !isPreTranslateProbe && !isManifestUnderTmp;
    const adapterVerifyDigest = readAdapterVerifyDigest(ws);

    let sandbox:
      | ReturnType<typeof prepareSmokeSandbox>
      | ReturnType<typeof prepareSmokeSandboxFromOverlay>;
    try {
      sandbox = overlayPath
        ? prepareSmokeSandboxFromOverlay(ws, overlayPath, {
            overlayTarget: probePrep ? undefined : options.overlayTarget,
            exeOverride: options.exeOverride,
            homeDir: options.homeDir,
          })
        : prepareSmokeSandbox(ws, manifestPath, {
            exeOverride: options.exeOverride,
            proxyBinDir: options.proxyBinDir,
            homeDir: options.homeDir,
            sceneJumpOverlay: explicitSceneJump || undefined,
          });
    } catch (err) {
      if (err instanceof SmokeError) {
        throw err;
      }
      // Unexpected OS/FS failure during sandbox preparation -> classify as harness.driver_failed (not patch failure)
      const fallbackRunId = createSmokeRunId('run');
      const errMsg = (err as Error)?.message || String(err);
      const findings: SmokeFinding[] = [
        {
          ruleId: 'harness.driver_failed',
          severity: 'error',
          message: `冒烟测试沙箱准备失败（工具故障，非补丁问题）：${errMsg}`,
        },
      ];
      const repairState = isFormalManifestAttempt
        ? updateSmokeRepairState(ws, false, ['harness.driver_failed'], effectiveCfg.maxRepairRounds, {
            isInfraFailure: true,
          })
        : {
            failedRounds: 0,
            maxRepairRounds: effectiveCfg.maxRepairRounds,
          };
      const diag = preserveSmokeFailureDiagnostics({
        workspace: ws,
        runId: fallbackRunId,
        failureKind: 'harness',
        errorRules: ['harness.driver_failed'],
        driverLog: { stderr: `sandbox preparation error: ${errMsg}\n` },
      });
      let manifestSha = '';
      if (absManifestForReport) {
        try {
          manifestSha = sha256Hex(fs.readFileSync(absManifestForReport));
        } catch {
          // ignore
        }
      }
      const report: SmokeReport = {
        schema: 1,
        createdAt: isoNowSeconds(),
        ...(isPreTranslateProbe ? { phase: 'pre_translate' as const } : {}),
        mode: overlayPath ? 'overlay' : 'manifest',
        ...(activeSkill ? { skillEngine: activeSkill.engine, skillDigest: activeSkill.skillDigest } : {}),
        ...(probePrep ? { preTranslateProbe: probePrep.probeInfo } : {}),
        patchManifestPath: absManifestForReport ? absManifestForReport.replace(/\\/g, '/') : '',
        patchManifestSha256: manifestSha,
        ...(overlayPath && !isPreTranslateProbe ? { overlayPath: path.resolve(overlayPath).replace(/\\/g, '/') } : {}),
        targetExe: options.exeOverride?.trim() || '',
        targetArch: 'unknown',
        usedLocaleEmulator: false,
        usedTextractor: false,
        inputMode: 'none',
        durationMs: 0,
        stepsAdvanced: 0,
        repairRound: repairState.failedRounds,
        maxRepairRounds: effectiveCfg.maxRepairRounds,
        repairLimitReached: false,
        ok: false,
        failureKind: 'harness',
        errorCount: 1,
        warningCount: 0,
        findings,
        screenshots: [],
        diagnosticsDir: diag.diagnosticsDir,
        diagnosticsFiles: diag.diagnosticsFiles,
        vision: { status: 'skipped', reason: '冒烟测试在游戏启动前发生工具故障，跳过视觉检查', defects: [] },
        summary: `冒烟测试因工具故障未能完成（harness.driver_failed，非补丁问题，不计入自动修复轮数；当前已用 ${repairState.failedRounds}/${effectiveCfg.maxRepairRounds} 轮；诊断现场：${diag.diagnosticsDir}）。`,
      };
      const reportPath = writeSmokeReport(ws, report);
      maybeWritePreTranslateRecord(report, reportPath, ['harness.driver_failed'], []);
      return { report, reportPath };
    }

    const isFormalManifestRun = sandbox.mode === 'manifest' && !isPreTranslateProbe && !isManifestUnderTmp;
    const isProbeManifestRun = sandbox.mode === 'manifest' && (isPreTranslateProbe || isManifestUnderTmp);
    const isExternalOverlayRun = sandbox.mode === 'overlay' && !probePrep;
    const probeFuseKey =
      isProbeManifestRun && sandbox.mode === 'manifest'
        ? computeProbeFuseKey(sandbox.manifestSha256, sandbox.sceneJumpFiles)
        : undefined;

    // Hard-block formal manifest runs (keyed by resultsDigest), pre-translate probe manifests (keyed by patchManifest + sceneJumpOverlay),
    // OR external overlay runs (workspace-scoped consecutive failure fuse) BEFORE launching the game driver when repair rounds are exhausted.
    const buildBlockedReport = (params: {
      rounds: number;
      rules: string[];
      phasePreTranslate: boolean;
      messageForRule: (ruleId: string) => string;
      extraEvidence: Record<string, unknown>;
      visionReason: string;
      summary: string;
    }): { report: SmokeReport; reportPath: string } => {
      sandbox.cleanup();
      const blockedFindings: SmokeFinding[] = params.rules.map((ruleId) => ({
        ruleId,
        severity: 'error',
        message: params.messageForRule(ruleId),
        evidence: {
          repairLimitReached: true,
          maxRepairRounds: effectiveCfg.maxRepairRounds,
          ...params.extraEvidence,
        },
      }));
      const blockedReport: SmokeReport = {
        schema: 1,
        createdAt: isoNowSeconds(),
        ...(params.phasePreTranslate ? { phase: 'pre_translate' as const } : {}),
        mode: sandbox.mode,
        smokeMode: effectiveSmokeMode,
        ...(adapterVerifyDigest ? { adapterVerifyDigest } : {}),
        patchManifestPath: sandbox.mode === 'manifest' ? absManifestForReport.replace(/\\/g, '/') : '',
        patchManifestSha256: sandbox.mode === 'manifest' ? sandbox.manifestSha256 : '',
        ...(sandbox.mode === 'manifest' && sandbox.sceneJumpOverlay
          ? {
              sceneJumpOverlay: sandbox.sceneJumpOverlay,
              ...(sandbox.sceneJumpFiles ? { sceneJumpFiles: sandbox.sceneJumpFiles } : {}),
            }
          : {}),
        ...(sandbox.mode === 'overlay'
          ? {
              overlayPath: sandbox.overlayPath,
              ...(sandbox.overlayTarget ? { overlayTarget: sandbox.overlayTarget } : {}),
              overlayDigest: sandbox.overlayDigest,
              overlayFiles: sandbox.overlayFiles,
            }
          : {}),
        targetExe: sandbox.exeRel,
        targetArch: sandbox.exeArch,
        usedLocaleEmulator: false,
        usedTextractor: false,
        ...(sandbox.mode === 'manifest' && sandbox.usedProxyDll ? { usedProxyDll: sandbox.usedProxyDll } : {}),
        inputMode: 'none',
        durationMs: 0,
        stepsAdvanced: 0,
        repairRound: params.rounds,
        maxRepairRounds: effectiveCfg.maxRepairRounds,
        repairLimitReached: true,
        ok: false,
        failureKind: 'patch',
        errorCount: blockedFindings.length,
        warningCount: 0,
        findings: blockedFindings,
        screenshots: [],
        vision: { status: 'skipped', reason: params.visionReason, defects: [] },
        summary: params.summary,
      };
      const reportPath = writeSmokeReport(ws, blockedReport);
      return { report: blockedReport, reportPath };
    };

    if (effectiveCfg.maxRepairRounds > 0) {
      const prevRepair = readSmokeRepairState(ws);
      if (sandbox.mode === 'manifest' && isFormalManifestRun) {
        const currentResultsDigest = computeResultsDigest(ws);
        if (
          prevRepair &&
          prevRepair.resultsDigest === currentResultsDigest &&
          prevRepair.failedRounds >= effectiveCfg.maxRepairRounds
        ) {
          const rules = prevRepair.lastErrorRules.length ? prevRepair.lastErrorRules : ['runtime.launch_failed'];
          return buildBlockedReport({
            rounds: prevRepair.failedRounds,
            rules,
            phasePreTranslate: false,
            messageForRule: (ruleId) =>
              `已达正式补丁自动修复轮数上限（${prevRepair.failedRounds}/${effectiveCfg.maxRepairRounds} 轮），本次冒烟测试已被硬性阻断（未启动游戏；上次失败规则：${ruleId}）。请立即停止自动修复并向用户呈报完整诊断报告。`,
            extraEvidence: { failedRounds: prevRepair.failedRounds, resultsDigest: currentResultsDigest },
            visionReason: '已达正式补丁自动修复轮数上限，硬性阻断执行并跳过视觉检查',
            summary: `冒烟测试已被硬性阻断（第 ${prevRepair.failedRounds}/${effectiveCfg.maxRepairRounds} 轮）：已达自动修复轮数上限，未再次启动游戏（上次失败规则：${rules.join(', ')}）。请立即停止自动修复并向用户呈报完整诊断报告与截图。`,
          });
        }
      } else if (
        sandbox.mode === 'manifest' &&
        isProbeManifestRun &&
        probeFuseKey &&
        prevRepair &&
        prevRepair.probeKey === probeFuseKey &&
        (prevRepair.probeFailedRounds ?? 0) >= effectiveCfg.maxRepairRounds
      ) {
        const probeRounds = prevRepair.probeFailedRounds ?? 0;
        const rules = prevRepair.probeLastErrorRules?.length ? prevRepair.probeLastErrorRules : ['runtime.launch_failed'];
        return buildBlockedReport({
          rounds: probeRounds,
          rules,
          phasePreTranslate: isPreTranslateProbe,
          messageForRule: (ruleId) =>
            `已达前置探针自动修复轮数上限（${probeRounds}/${effectiveCfg.maxRepairRounds} 轮），未修改补丁或场景跳转叠加前已被硬性阻断（未启动游戏；上次失败规则：${ruleId}）。请修改探针补丁或 sceneJumpOverlay 后再试，或停止自修并呈报诊断。`,
          extraEvidence: { probeFailedRounds: probeRounds, probeKey: probeFuseKey },
          visionReason: '已达前置探针自动修复轮数上限，硬性阻断执行并跳过视觉检查',
          summary: `前置探针冒烟测试已被硬性阻断（第 ${probeRounds}/${effectiveCfg.maxRepairRounds} 轮）：相同补丁与场景叠加已达修复轮数上限，未再次启动游戏（上次失败规则：${rules.join(', ')}）。请调整适配器/场景跳转后重试，或向用户呈报诊断。`,
        });
      } else if (isExternalOverlayRun && sandbox.mode === 'overlay') {
        const overlayRounds = prevRepair?.overlayFailedRounds ?? 0;
        if (overlayRounds >= effectiveCfg.maxRepairRounds) {
          const rules = prevRepair?.overlayLastErrorRules?.length
            ? prevRepair.overlayLastErrorRules
            : ['runtime.launch_failed'];
          return buildBlockedReport({
            rounds: overlayRounds,
            rules,
            phasePreTranslate: isPreTranslateProbe,
            messageForRule: (ruleId) =>
              `已达临时 overlayPath 冒烟连续失败上限（${overlayRounds}/${effectiveCfg.maxRepairRounds} 轮），本次冒烟已被硬性阻断（未启动游戏；上次失败规则：${ruleId}）。严禁继续换目录/文件名盲猜覆盖；请先调用 vn_re_trace(mode="io_trace", overlayPath=...) 证实目标进程确实打开/加载了覆盖文件（opened > 0 将自动解锁），或改写 schema: 2 适配器走 vn_adapter_verify / patchManifest。`,
            extraEvidence: { overlayFailedRounds: overlayRounds, overlayDigest: sandbox.overlayDigest },
            visionReason: '已达临时 overlay 冒烟连续失败上限，硬性阻断执行并跳过视觉检查',
            summary: `临时 overlay 冒烟测试已被硬性阻断（第 ${overlayRounds}/${effectiveCfg.maxRepairRounds} 轮）：连续多次失败且未证明覆盖文件被进程加载，未再次启动游戏（上次失败规则：${rules.join(', ')}）。请先调用 vn_re_trace(mode="io_trace", overlayPath=...) 验证进程打开/加载（opened > 0 自动解锁），或改走正式适配器/patchManifest。`,
          });
        }
      }
    }

    const framesDir = path.join(ws, SMOKE_FRAMES_REL);
    // Clean previous frames directory so only current run's screenshots remain
    resetDirClean(framesDir);

    const trCliPath = selectTextractorCliForArch(cfgState.tools, sandbox.exeArch);
    const textractorArchMismatch =
      !trCliPath && cfgState.tools.textractor.available && (sandbox.exeArch === 'x86' || sandbox.exeArch === 'x64')
        ? { exeArch: sandbox.exeArch }
        : undefined;
    const usedProxyDll = sandbox.mode === 'manifest' ? sandbox.usedProxyDll : probePrep?.usedProxyDll;
    const leProcPath = cfgState.tools.localeEmulator.leProcPath;
    const manifestHook = sandbox.mode === 'manifest' ? sandbox.manifest.hook : probePrep?.hook;
    const { shouldUseLe, leProfileGuid, leProfileWarning } = resolveLocaleEmulatorLaunch({
      leProcPath,
      exeArch: sandbox.exeArch,
      allowUnknownArch: true,
      usedProxyDll,
      manifestHook,
      explicitUseLe: options.useLocaleEmulator,
    });

    const driver = options.driver ?? windowsSmokeDriver;
    let driverResult: SmokeDriverRunResult;
    let effectiveUseLe = shouldUseLe;
    let leFallbackWarning: string | undefined;
    let driverScriptBytes: Buffer | null = null;
    const driverScriptPath = path.join(sandbox.sandboxDir, '_papercup_smoke_driver.ps1');
    const uiLocalizeCfg = getUiLocalizeConfigState(ws, options.homeDir);
    const verifyUiLocalization =
      effectiveSmokeMode === 'direct_scene'
        ? false
        : typeof options.verifyUiLocalization === 'boolean'
          ? options.verifyUiLocalization
          : Boolean(uiLocalizeCfg.effective.enabled && uiLocalizeCfg.effective.verifyInSmoke);

    const executeDriver = async (useLeFlag: boolean, profileGuid: string | null): Promise<SmokeDriverRunResult> => {
      try {
        return await driver.run({
          sandboxDir: sandbox.sandboxDir,
          exePath: sandbox.exePath,
          exeArch: sandbox.exeArch,
          framesDir,
          config: effectiveCfg,
          smokeMode: effectiveSmokeMode,
          verifyUiLocalization,
          useLocaleEmulator: useLeFlag,
          leProcPath,
          leProfileGuid: profileGuid,
          textractorCliPath: trCliPath,
          vision: effectiveCfg.visionEnabled ? options.vision : undefined,
          signal: options.signal,
        });
      } catch (err) {
        const msg = (err as Error)?.message || String(err);
        return {
          launched: false,
          harnessFailed: true,
          harnessError: msg,
          launchError: msg,
          driverLog: { stderr: `${msg}\n` },
          windowFound: false,
          inputMode: 'none',
          stepsAdvanced: 0,
          durationMs: 0,
          processExitedEarly: true,
          hungDetected: false,
          frozenScreen: true,
          frames: [],
          textractorLines: [],
        };
      }
    };
    try {
      driverResult = await executeDriver(effectiveUseLe, leProfileGuid);
      if (
        effectiveUseLe &&
        !driverResult.harnessFailed &&
        driverResult.crashEvent?.exceptionCode?.toLowerCase() === '0xc0000005' &&
        !driverResult.windowFound &&
        driverResult.stepsAdvanced === 0
      ) {
        effectiveUseLe = false;
        leFallbackWarning =
          '使用 Locale Emulator (LEProc) 启动游戏时在出现窗口前即触发 0xc0000005 访问冲突崩溃，已自动回退为直连启动（useLocaleEmulator=false）重试。';
        try {
          resetDirClean(framesDir);
        } catch {
          // ignore frame dir reset error
        }
        driverResult = await executeDriver(false, null);
      }
      try {
        if (safeIsFile(driverScriptPath)) driverScriptBytes = fs.readFileSync(driverScriptPath);
      } catch {
        // ignore unreadable driver script
      }
    } finally {
      // Always delete the hardlinked game sandbox so original game inodes/copies never linger
      sandbox.cleanup();
    }

    // Collect sample translations for vision reference
    const sampleTranslations: string[] = extractProbeSampleTargets(probePrep?.probeInfo);
    if (!sampleTranslations.length && !probePrep) {
      const scenFile = wsPaths.resultsTrackFile('scenario');
      if (safeIsFile(scenFile)) {
        try {
          for (const row of readResultsJsonl(scenFile).slice(0, 8)) {
            const t = String(row.target || '').trim();
            if (t) sampleTranslations.push(t);
          }
        } catch {
          // ignore
        }
      }
    }

    const existingPatchedFrames = driverResult.frames.filter((f) => Boolean(f.path && fs.existsSync(f.path)));
    const validFrames: SmokeCapturedFrame[] = existingPatchedFrames
      .slice(0, effectiveCfg.maxScreenshots)
      .map((f) => ({ ...f, relPath: displayRel(f.path, ws) }));
    const patchedUniformChecks = existingPatchedFrames.map((f) => isUniformColorPng(f.path));
    const allPatchedUniformBlack = isAllLiveFramesUniformBlack(
      driverResult,
      existingPatchedFrames,
      patchedUniformChecks
    );

    let envBlackAttribution:
      | {
          isEnvBlack: boolean;
          reason?: string;
          evidence?: Record<string, unknown>;
        }
      | undefined;

    if (allPatchedUniformBlack) {
      const directEnvBlack = buildDirectEnvBlackAttribution(driverResult, existingPatchedFrames.length);
      if (directEnvBlack) {
        envBlackAttribution = directEnvBlack;
      } else {
        const baseline = await runVanillaBaselineCheck({
          workspace: ws,
          exeRel: sandbox.exeRel,
          exeArch: sandbox.exeArch,
          framesDir,
          effectiveCfg,
          useLocaleEmulator: effectiveUseLe,
          leProcPath,
          leProfileGuid,
          driver,
          signal: options.signal,
        });
        envBlackAttribution = {
          ...baseline,
          evidence: {
            patchedCaptureMethod: driverResult.captureMethod ?? 'unknown',
            desktopLocked: Boolean(driverResult.desktopLocked),
            inactiveDesktop: Boolean(driverResult.inactiveDesktop),
            ...(driverResult.threadDesktop ? { threadDesktop: driverResult.threadDesktop } : {}),
            ...(driverResult.inputDesktop ? { inputDesktop: driverResult.inputDesktop } : {}),
            ...(driverResult.wgcDiag ? { patchedWgcDiag: driverResult.wgcDiag } : {}),
            ...(baseline.evidence || {}),
          },
        };
      }
    }

    const visionInspection = await runSmokeVisionInspection({
      visionEnabled: effectiveCfg.visionEnabled,
      vision: options.vision,
      frames: validFrames.map((f) => ({ label: f.label, path: f.path })),
      targetLang: profile.targetLang,
      sampleTranslations,
      smokeMode: effectiveSmokeMode,
      verifyUiLocalization,
      isPreTranslateProbe,
      envBlackScreen: envBlackAttribution?.isEnvBlack,
      signal: options.signal,
    });

    const activeProbeInfo = probePrep?.probeInfo ?? builtinRpgMakerProbe?.probeInfo;
    const evaluated = evaluateSmokeRules({
      driverResult,
      workspace: ws,
      targetLang: profile.targetLang,
      textractorConfigured: Boolean(trCliPath),
      textractorArchMismatch,
      leProfileWarning,
      leFallbackWarning,
      visionEnabled: effectiveCfg.visionEnabled,
      visionSkippedByParam,
      smokeMode: effectiveSmokeMode,
      verifyUiLocalization,
      ...(envBlackAttribution ? { envBlackScreen: envBlackAttribution } : {}),
      ...(isPreTranslateProbe
        ? { probeMode: 'pre_translate' as const, extraSampleTargets: extractProbeSampleTargets(activeProbeInfo) }
        : {}),
      visionInspection,
    });

    appendStaticFontCoverageWarning(ws, profile.targetLang, evaluated.findings, true);

    const errorFindings = evaluated.findings.filter((f) => f.severity === 'error');
    const warningFindings = evaluated.findings.filter((f) => f.severity === 'warning');
    const errorRules = errorFindings.map((f) => f.ruleId);
    const ok = errorFindings.length === 0;
    const isInfraFailure = !ok && isHarnessOnlyErrors(errorRules);
    let currentRepairRound = 0;
    let trackedRepairLimit = false;
    if (isFormalManifestRun) {
      currentRepairRound = updateSmokeRepairState(ws, ok, errorRules, effectiveCfg.maxRepairRounds, {
        isInfraFailure,
      }).failedRounds;
      trackedRepairLimit = true;
    } else if (isProbeManifestRun && probeFuseKey) {
      currentRepairRound =
        updateProbeSmokeRepairState(ws, probeFuseKey, ok, errorRules, effectiveCfg.maxRepairRounds, {
          isInfraFailure,
        }).probeFailedRounds ?? 0;
      trackedRepairLimit = true;
    } else if (isExternalOverlayRun && sandbox.mode === 'overlay') {
      currentRepairRound =
        updateOverlaySmokeRepairState(ws, sandbox.overlayDigest, ok, errorRules, effectiveCfg.maxRepairRounds, {
          isInfraFailure,
        }).overlayFailedRounds ?? 0;
      trackedRepairLimit = true;
    }
    const repairLimitReached =
      trackedRepairLimit &&
      !ok &&
      !isInfraFailure &&
      effectiveCfg.maxRepairRounds > 0 &&
      currentRepairRound >= effectiveCfg.maxRepairRounds;

    let diagnosticsDir: string | undefined;
    let diagnosticsFiles: string[] | undefined;
    if (!ok) {
      const preserved = preserveSmokeFailureDiagnostics({
        workspace: ws,
        runId: sandbox.runId,
        failureKind: isInfraFailure ? 'harness' : 'patch',
        errorRules,
        driverScriptBytes,
        driverLog: driverResult.driverLog,
        frames: validFrames,
        extraMeta: {
          ...(isPreTranslateProbe ? { phase: 'pre_translate' } : {}),
          targetExe: sandbox.exeRel,
          durationMs: driverResult.durationMs,
          stepsAdvanced: driverResult.stepsAdvanced,
          exitCode: driverResult.exitCode ?? null,
        },
      });
      diagnosticsDir = preserved.diagnosticsDir;
      diagnosticsFiles = preserved.diagnosticsFiles;
    } else {
      pruneSmokeFailureDirs(ws, MAX_RETAINED_SMOKE_FAILURES);
    }

    const leFallbackSummaryNote = leFallbackWarning ? '（LEProc 0xc0000005 已自动回退直连重试）' : '';
    const unverifiedSummaryNote = evaluated.unverifiedRender
      ? '（渲染未验证：Textractor 未命中有效文本且视觉检查未启用或已跳过）'
      : '';
    const dialogueNotAdvancedNote = evaluated.findings.some((f) => f.ruleId === 'dialogue.not_advanced')
      ? '（底部对话区域未检测到推进变化）'
      : '';
    const diagNote = diagnosticsDir ? `；诊断现场已保留于 ${diagnosticsDir}` : '';
    const notesTail = `${leFallbackSummaryNote}${unverifiedSummaryNote}${dialogueNotAdvancedNote}`;
    const failMetrics = `${errorFindings.length} error（${errorRules.join(', ')}），${warningFindings.length} warning${notesTail}${diagNote}`;
    const probeEngineLabel =
      activeSkill?.engine ?? (sandbox.mode === 'manifest' ? sandbox.manifest.engine || 'v2' : 'custom');
    const summary = ok
      ? isPreTranslateProbe || isProbeManifestRun
        ? `批译前探针冒烟通过（引擎 ${probeEngineLabel}）：0 error，${warningFindings.length} warning，推进 ${driverResult.stepsAdvanced} 步（耗时 ${(driverResult.durationMs / 1000).toFixed(1)}s）${notesTail}，可开始全量批译。`
        : `冒烟测试通过：0 error，${warningFindings.length} warning，推进 ${driverResult.stepsAdvanced} 步（耗时 ${(driverResult.durationMs / 1000).toFixed(1)}s）${notesTail}。`
      : isInfraFailure
        ? isFormalManifestRun || isProbeManifestRun || isExternalOverlayRun
          ? `冒烟测试因工具故障未能完成（${errorRules.join(', ')}，非补丁问题，不计入自动修复轮数；当前已用 ${currentRepairRound}/${effectiveCfg.maxRepairRounds} 轮${diagNote}）。请排查冒烟驱动或运行环境后重试。`
          : `冒烟测试因工具故障未能完成（${errorRules.join(', ')}，非补丁问题，不计入正式补丁自动修复轮数${diagNote}）。请排查冒烟驱动或运行环境后重试。`
        : isProbeManifestRun
          ? `前置探针冒烟测试失败（第 ${currentRepairRound}/${effectiveCfg.maxRepairRounds} 轮，引擎 ${probeEngineLabel}）：${failMetrics}${repairLimitReached ? '；已达前置探针自动修复轮数上限，请修改补丁/场景叠加或向用户呈报诊断' : ''}。`
          : isExternalOverlayRun
            ? `覆盖直测冒烟失败（第 ${currentRepairRound}/${effectiveCfg.maxRepairRounds} 轮，不计入正式补丁自动修复轮数）：${failMetrics}${repairLimitReached ? '；已达临时 overlay 连续失败上限，后续将硬性阻断，请先调用 vn_re_trace(mode="io_trace", overlayPath=...) 验证进程打开/加载（opened > 0 自动解锁）或改走正式适配器/patchManifest' : ''}。`
            : isPreTranslateProbe
              ? `批译前探针冒烟失败（引擎 ${probeEngineLabel}）：${failMetrics}；请先修复自定义技能写回/重封包或编码配置后再投入全量批译。`
              : !isFormalManifestRun
                ? `覆盖直测冒烟失败（不计入正式补丁自动修复轮数）：${failMetrics}。`
                : `冒烟测试失败（第 ${currentRepairRound}/${effectiveCfg.maxRepairRounds} 轮）：${failMetrics}${repairLimitReached ? '；已达自动修复轮数上限，请立即停止自修并向用户呈报完整诊断报告' : ''}。`;

    const createdAt = isoNowSeconds();
    const resolvedVisionStatus = effectiveCfg.visionEnabled ? (visionInspection?.status ?? 'skipped') : 'skipped';
    const stages =
      sandbox.mode === 'manifest'
        ? mergeSmokeStages({
            workspace: ws,
            prevReport: readSmokeReport(ws),
            currentManifestSha256: sandbox.manifestSha256,
            currentIsProbeManifest: isProbeManifestRun,
            currentAdapterVerifyDigest: adapterVerifyDigest,
            currentProbeEngine: sandbox.manifest.engine || undefined,
            smokeMode: effectiveSmokeMode,
            stageEntry: {
              ok,
              errorCount: errorFindings.length,
              warningCount: warningFindings.length,
              stepsAdvanced: driverResult.stepsAdvanced,
              durationMs: driverResult.durationMs,
              visionStatus: resolvedVisionStatus,
              createdAt,
              ...(sandbox.sceneJumpOverlay ? { sceneJumpOverlay: sandbox.sceneJumpOverlay } : {}),
            },
          })
        : undefined;
    const reportDialogueTransitions =
      typeof driverResult.dialogueTransitions === 'number'
        ? driverResult.dialogueTransitions
        : driverResult.frames.some((f) => Boolean(f.dialogueRegionHash))
          ? countDialogueRegionTransitions(driverResult.frames)
          : undefined;

    const report: SmokeReport = {
      schema: 1,
      createdAt,
      ...(isPreTranslateProbe ? { phase: 'pre_translate' as const } : {}),
      mode: sandbox.mode,
      smokeMode: effectiveSmokeMode,
      ...(adapterVerifyDigest ? { adapterVerifyDigest } : {}),
      ...(activeSkill ? { skillEngine: activeSkill.engine, skillDigest: activeSkill.skillDigest } : {}),
      ...(activeProbeInfo ? { preTranslateProbe: activeProbeInfo } : {}),
      patchManifestPath: sandbox.mode === 'manifest' ? absManifestForReport.replace(/\\/g, '/') : '',
      patchManifestSha256: sandbox.mode === 'manifest' ? sandbox.manifestSha256 : '',
      ...(sandbox.mode === 'manifest' && sandbox.sceneJumpOverlay
        ? {
            sceneJumpOverlay: sandbox.sceneJumpOverlay,
            ...(sandbox.sceneJumpFiles ? { sceneJumpFiles: sandbox.sceneJumpFiles } : {}),
          }
        : {}),
      ...(typeof reportDialogueTransitions === 'number' ? { dialogueTransitions: reportDialogueTransitions } : {}),
      ...(stages ? { stages } : {}),
      ...(sandbox.mode === 'overlay'
        ? {
            ...(!isPreTranslateProbe ? { overlayPath: sandbox.overlayPath } : {}),
            ...(sandbox.overlayTarget ? { overlayTarget: sandbox.overlayTarget } : {}),
            overlayDigest: sandbox.overlayDigest,
            overlayFiles: sandbox.overlayFiles,
          }
        : {}),
      targetExe: sandbox.exeRel,
      targetArch: sandbox.exeArch,
      usedLocaleEmulator: effectiveUseLe,
      usedTextractor: evaluated.textractorSummary.available,
      ...(usedProxyDll ? { usedProxyDll } : {}),
      inputMode: driverResult.inputMode,
      durationMs: driverResult.durationMs,
      stepsAdvanced: driverResult.stepsAdvanced,
      ...(verifyUiLocalization
        ? {
            verifyUiLocalization: true,
            configFrameCaptured: validFrames.some((f) => f.label === 'config'),
          }
        : {}),
      repairRound: currentRepairRound,
      maxRepairRounds: effectiveCfg.maxRepairRounds,
      repairLimitReached,
      ok,
      ...(!ok ? { failureKind: isInfraFailure ? ('harness' as const) : ('patch' as const) } : {}),
      errorCount: errorFindings.length,
      warningCount: warningFindings.length,
      findings: evaluated.findings,
      ...(evaluated.crash ? { crash: evaluated.crash } : {}),
      textractor: evaluated.textractorSummary,
      screenshots: validFrames,
      ...(diagnosticsDir ? { diagnosticsDir, diagnosticsFiles } : {}),
      ...(evaluated.unverifiedRender ? { unverifiedRender: true } : {}),
      vision: buildVisionReportSection({
        visionEnabled: effectiveCfg.visionEnabled,
        visionSkippedByParam,
        visionInspection,
        clickAttempted: driverResult.visionClickAttempted,
      }),
      summary,
    };

    const reportPath = writeSmokeReport(ws, report);
    maybeWritePreTranslateRecord(report, reportPath, errorRules, sandbox.mode === 'overlay' ? sandbox.overlayFiles : []);
    return { report, reportPath };
  } finally {
    probePrep?.cleanup();
    builtinRpgMakerProbe?.cleanup();
  }
}

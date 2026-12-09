import fs from 'node:fs';
import path from 'node:path';
import { readVnResearchConfig } from '../security/guarded-tools.js';
import { readWorkspaceTomlSection } from '../vn/profile.js';
import { WORKSPACE_TMP_RESERVED_SUBDIRS, resolveWorkspacePaths } from '../vn/workspace-paths.js';
import {
  resolveRelativeArtifact,
  type ActiveSubagentRunContext,
  type SubagentPolicyHook,
  type SubagentPolicyToolContext,
  type SubagentPolicyToolNotices,
} from './types.js';

const GUARDED_EXECUTION_TOOLS = new Set(['bash', 'vn_run_script', 'write', 'edit', 'vn_learn_skill', 'vn_patch_font']);

export const REVERSER_SOFT_STALL_REMIND_INTERVAL = 18;
export const REVERSER_NO_DELIVERABLE_REMIND_INTERVAL = 30;
export const REVERSER_TMP_READ_REMIND_FIRST = 3;
export const REVERSER_TMP_READ_REMIND_STEP = 6;
export const REVERSER_SCRATCH_SCRIPT_SPRAWL_FIRST = 4;
export const REVERSER_SCRATCH_SCRIPT_SPRAWL_STEP = 4;

const REVERSER_DELIVERABLE_SCRIPT_BASENAMES = new Set(['unpack.py', 'repack.py', 'extract.py', 'apply.py']);
const TMP_SCRATCH_SCRIPT_EXTS = new Set(['.py', '.js', '.mjs', '.ts', '.sh']);
const TMP_SCRATCH_TEXT_EXTS = new Set([
  '.txt', '.log', '.out', '.md', '.tsv', '.csv', '.hex', '.asm', '.disasm', '.json', '.jsonl',
]);
const DELIVERABLE_DIR_PREFIXES = ['.papercup/adapters/', '.papercup/skills/', '.papercup/data/vn/fonts/'];

const TRIVIAL_SHELL_CMD_RE =
  /^(?:ls|dir|pwd|cat|head|tail|sed|awk|grep|rg|find|wc|du|stat|file|md5sum|sha256sum|xxd|hexdump|echo|mkdir|cp|mv|rm|touch|which|where|type)\b/i;
const SCRIPT_EXEC_RE = /\b(?:python3?|py|node|npx|tsx|perl|ruby|bash|sh|pwsh|powershell)\b/i;

export function requiresResearchGuardrails(_roleName: string, allowedTools?: readonly string[]): boolean {
  return Boolean(allowedTools?.some((tool) => GUARDED_EXECUTION_TOOLS.has(tool)));
}

export function normalizeWorkspaceRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').trim();
}

function inspectRelPath(relPath: string) {
  const norm = normalizeWorkspaceRelPath(relPath);
  if (!norm) return null;
  const lower = norm.toLowerCase();
  const inTmpDir = lower.startsWith('.papercup/tmp/');
  const isTmpRootOrChild = lower === '.papercup/tmp' || inTmpDir;
  const firstTmpSeg = inTmpDir ? lower.slice('.papercup/tmp/'.length).split('/')[0] : '';
  const isReservedTmp = Boolean(firstTmpSeg && WORKSPACE_TMP_RESERVED_SUBDIRS.has(firstTmpSeg));
  return {
    lower,
    inTmpDir,
    isTmpRootOrChild,
    isReservedTmp,
    base: path.posix.basename(lower),
    ext: path.posix.extname(lower),
  };
}

function matchesSteppedThreshold(count: number, first: number, step: number): boolean {
  return count >= first && (count === first || (count - first) % step === 0);
}

/**
 * Distinguishes real reverser milestones (research docs, packaged skills, or deliverable
 * unpack/repack/extract/apply scripts) from repeated overwrites of scratch probe scripts
 * under `.papercup/tmp/`, preventing scratch rewrites from resetting stall counters.
 */
export function isMeaningfulReverserArtifactPath(relPath: string): boolean {
  const info = inspectRelPath(relPath);
  if (!info) return false;
  if (info.isTmpRootOrChild) {
    return !info.isReservedTmp && REVERSER_DELIVERABLE_SCRIPT_BASENAMES.has(info.base);
  }
  return true;
}

/**
 * Detects reads of temporary probe text/dump outputs under `.papercup/tmp/`
 * (excluding `.py` source files and reserved Paper Cup cache subdirs such as
 * `.papercup/tmp/unpacked/`, `.papercup/tmp/diagnostics/`, `.papercup/tmp/smoke/`, `.papercup/tmp/work/`).
 */
export function isTmpScratchTextReadPath(relPath: string): boolean {
  const info = inspectRelPath(relPath);
  return Boolean(info && info.inTmpDir && !info.isReservedTmp && TMP_SCRATCH_TEXT_EXTS.has(info.ext));
}

export function shouldEmitTmpReadStdoutNotice(tmpTextReadCount: number): boolean {
  return matchesSteppedThreshold(tmpTextReadCount, REVERSER_TMP_READ_REMIND_FIRST, REVERSER_TMP_READ_REMIND_STEP);
}

export function shouldEmitSoftStallNotice(callsSinceProgress: number, lastSoftStallRemindAt: number): boolean {
  return (
    callsSinceProgress >= REVERSER_SOFT_STALL_REMIND_INTERVAL &&
    callsSinceProgress % REVERSER_SOFT_STALL_REMIND_INTERVAL === 0 &&
    lastSoftStallRemindAt !== callsSinceProgress
  );
}

export function isTmpScratchScriptPath(relPath: string): boolean {
  const info = inspectRelPath(relPath);
  return Boolean(
    info &&
      info.inTmpDir &&
      !info.isReservedTmp &&
      TMP_SCRATCH_SCRIPT_EXTS.has(info.ext) &&
      !REVERSER_DELIVERABLE_SCRIPT_BASENAMES.has(info.base)
  );
}

export function shouldEmitScratchScriptSprawlNotice(distinctScratchScriptCount: number): boolean {
  return matchesSteppedThreshold(
    distinctScratchScriptCount,
    REVERSER_SCRATCH_SCRIPT_SPRAWL_FIRST,
    REVERSER_SCRATCH_SCRIPT_SPRAWL_STEP
  );
}

export function isReverserDeliverableProgressArtifact(relPath: string): boolean {
  const info = inspectRelPath(relPath);
  if (!info) return false;
  if (DELIVERABLE_DIR_PREFIXES.some((prefix) => info.lower.startsWith(prefix))) return true;
  return info.isTmpRootOrChild && !info.isReservedTmp && REVERSER_DELIVERABLE_SCRIPT_BASENAMES.has(info.base);
}

export function shouldEmitNoDeliverableNotice(callsSinceDeliverable: number, lastRemindAt: number): boolean {
  return (
    callsSinceDeliverable >= REVERSER_NO_DELIVERABLE_REMIND_INTERVAL &&
    callsSinceDeliverable % REVERSER_NO_DELIVERABLE_REMIND_INTERVAL === 0 &&
    callsSinceDeliverable > lastRemindAt
  );
}

export function detectKnownEngineHintInText(text: string): boolean {
  return Boolean(text && typeof text === 'string' && /(?:^|\n)hint\s+[a-z0-9_-]+/i.test(text));
}

export function hasResearchRecallHypotheses(cwd: string): boolean {
  try {
    const researchDir = resolveWorkspacePaths(cwd).researchDir;
    if (!fs.existsSync(researchDir) || !fs.statSync(researchDir).isDirectory()) return false;
    for (const ent of fs.readdirSync(researchDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const hypPath = path.join(researchDir, ent.name, '02-hypotheses.md');
      if (fs.existsSync(hypPath) && fs.statSync(hypPath).isFile() && fs.readFileSync(hypPath, 'utf8').trim()) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function isResearchHypothesesPath(relPath: string): boolean {
  const norm = normalizeWorkspaceRelPath(relPath).toLowerCase();
  return norm.startsWith('.papercup/research/') && norm.endsWith('/02-hypotheses.md');
}

function extractBashScriptTargetPaths(command: string): string[] {
  const matches = command.match(/(?:^|[\s"'=])((?:\.\/)?\.papercup\/tmp\/[^\s"'`|;&>]+)/gi);
  return matches ? matches.map((m) => m.replace(/^[\s"'=]+/, '')) : [];
}

export function isTrivialShellInspectionCommand(cmd: string): boolean {
  const trimmed = String(cmd || '').trim();
  if (!trimmed) return true;
  if (SCRIPT_EXEC_RE.test(trimmed)) return false;
  const segments = trimmed
    .split(/(?:\r?\n|;|&&|\|\||\|)+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return !segments.length || segments.every((seg) => /^(?:cd|pushd|popd)\b/i.test(seg) || TRIVIAL_SHELL_CMD_RE.test(seg));
}

const positiveOrUndefined = (n: number): number | undefined => (n > 0 ? n : undefined);
const appendNotice = (existing: string | null, addition: string): string =>
  existing ? `${existing}\n\n${addition}` : addition;

function checkTokenBudgetStop(run: ActiveSubagentRunContext, totalTokens: number): { stopMessage: string } | null {
  if (run.budgetMaxTokens && run.budgetMaxTokens > 0 && totalTokens >= run.budgetMaxTokens) {
    return {
      stopMessage: `子代理 ${run.snapshot.role} 本轮累计 Token 已达上限（${totalTokens} / ${run.budgetMaxTokens}），已强制收尾并交回主 Agent 决断。`,
    };
  }
  return null;
}

/**
 * Pluggable policy hook encapsulating legacy reverse-engineering / research execution
 * guardrails (tool budgets, stall detection, recall-first / stdout-first / single-script
 * nudges, compaction & token hard stops), cleanly decoupled from the core execution loop.
 */
export function createResearchGuardrailsPolicyHook(): SubagentPolicyHook {
  return {
    id: 'research-guardrails',

    appliesTo(roleName: string, allowedTools?: readonly string[]): boolean {
      return requiresResearchGuardrails(roleName, allowedTools);
    },

    initializeRun(run: ActiveSubagentRunContext, cwd: string, roleName: string): void {
      const cfg = readVnResearchConfig(cwd);
      run.researchGuardrailsEnabled = true;

      let initialKnownEngine = false;
      try {
        const locTbl = readWorkspaceTomlSection(cwd, 'vn.localization');
        initialKnownEngine = typeof locTbl?.engine === 'string' && Boolean(locTbl.engine.trim());
      } catch {
        // Ignore missing/invalid toml
      }
      run.knownEngineHintDetected = initialKnownEngine;
      run.recallLoggedInRun = hasResearchRecallHypotheses(cwd);

      run.budgetMaxToolCalls = positiveOrUndefined(cfg.maxReverserToolCalls);
      run.budgetHardStopFailures = positiveOrUndefined(cfg.hardStopConsecutiveFailures);
      run.budgetMaxStallCalls = positiveOrUndefined(cfg.maxReverserStallCalls);
      run.budgetMaxNoDeliverableCompactions = positiveOrUndefined(cfg.maxReverserNoDeliverableCompactions);
      run.budgetMaxTokens = positiveOrUndefined(cfg.maxReverserTokens);

      if (run.budgetMaxToolCalls !== undefined) run.snapshot.maxToolCalls = run.budgetMaxToolCalls;
      if (run.budgetMaxStallCalls !== undefined) {
        run.snapshot.maxStallCalls = run.budgetMaxStallCalls;
        run.snapshot.callsSinceProgress = 0;
      }
      if (cfg.maxReverserDurationMs > 0) {
        const timeoutMinutes = +(cfg.maxReverserDurationMs / 60000).toFixed(1);
        run.budgetTimer = setTimeout(() => {
          if (run.finalized) return;
          const timeoutMsg = `子代理 ${roleName} 单轮执行超时（超过 ${timeoutMinutes} 分钟 / ${Math.round(cfg.maxReverserDurationMs / 1000)} 秒），已强制停止并交回主 Agent 汇报进展与阻碍。`;
          run.budgetAbortReason = timeoutMsg;
          run.budgetResumable = true;
          run.snapshot.interruptKind = 'timeout';
          run.finalize('aborted', 'aborted', timeoutMsg);
          try {
            void run.session?.abort?.();
          } catch {
            // Ignore abort error
          }
        }, cfg.maxReverserDurationMs);
        run.budgetTimer.unref?.();
      }
    },

    beforeToolExecute(run: ActiveSubagentRunContext, toolCallId: string): { stopMessage: string } | null {
      if (run.finalized || !run.budgetMaxToolCalls || run.budgetMaxToolCalls <= 0) return null;
      const priorCalls = run.snapshot.toolCalls.filter((t) => t.callId !== toolCallId).length;
      if (priorCalls >= run.budgetMaxToolCalls) {
        return {
          stopMessage: `子代理 ${run.snapshot.role} 达到单轮工具调用上限（${run.budgetMaxToolCalls} 次），已强制停止并交回主 Agent 汇报进展与阻碍。`,
        };
      }
      return null;
    },

    afterToolExecute(ctx: SubagentPolicyToolContext): SubagentPolicyToolNotices {
      const { run, toolCallId, toolName, params, textOut, isFailure, rawRes, producedArtifact, progressSummary, cwd } =
        ctx;
      const snap = run.snapshot;
      const isWriteOrEdit = toolName === 'write' || toolName === 'edit';
      const isDeliverableTool =
        (toolName === 'vn_learn_skill' && !rawRes?.details?.rejected) ||
        toolName === 'vn_adapter_verify' ||
        toolName === 'vn_patch_font';

      let pivotNotice: string | null = null;
      let budgetNotice: string | null = null;
      let efficiencyNotice: string | null = null;
      let deliverableProgress = false;

      if (!isFailure) {
        if (toolName === 'vn_detect' && detectKnownEngineHintInText(textOut)) {
          run.knownEngineHintDetected = true;
        }
        if (
          toolName === 'vn_re_lookup' ||
          toolName === 'web_search' ||
          toolName === 'web_fetch' ||
          (isWriteOrEdit && producedArtifact && isResearchHypothesesPath(producedArtifact))
        ) {
          run.recallLoggedInRun = true;
        }
        if (isDeliverableTool || (isWriteOrEdit && producedArtifact && isReverserDeliverableProgressArtifact(producedArtifact))) {
          run.deliveredSkillOrScript = true;
          deliverableProgress = true;
        }
      }

      const snapshotMsgs = snap.messages;
      const currentTurnKey =
        (snapshotMsgs && snapshotMsgs.length > 0 ? snapshotMsgs[snapshotMsgs.length - 1]?.id : undefined) || toolCallId;
      const recordStallTurn = () => {
        if (run.lastStallTurnKey !== currentTurnKey) {
          run.callsSinceProgress += 1;
          run.lastStallTurnKey = currentTurnKey;
        }
      };

      if (deliverableProgress) {
        run.callsSinceDeliverable = 0;
        run.lastNoDeliverableRemindAt = 0;
        run.compactionsSinceDeliverable = 0;
        run.pendingCompactionWarning = undefined;
        run.lastDeliverableTurnKey = undefined;
      } else if (run.lastDeliverableTurnKey !== currentTurnKey) {
        run.callsSinceDeliverable += 1;
        run.lastDeliverableTurnKey = currentTurnKey;
      }

      if (isFailure) {
        recordStallTurn();
        snap.consecutiveHypothesisFailures += 1;
        if (run.budgetHardStopFailures && run.budgetHardStopFailures > 0 && snap.consecutiveHypothesisFailures >= run.budgetHardStopFailures) {
          const hardMsg = `子代理 ${snap.role} 连续无效探索已达硬熔断阈值（${snap.consecutiveHypothesisFailures} 次，最近工具: ${toolName}），已强制停止并交回主 Agent 汇报进展与阻碍。`;
          pivotNotice = `[硬熔断 / HARD STOP] ${hardMsg}`;
          ctx.triggerHardStop(hardMsg);
        } else if (snap.consecutiveHypothesisFailures >= snap.maxConsecutiveFailures) {
          snap.pivotWarnings.push(`连续失败 ${snap.consecutiveHypothesisFailures} 次（工具 ${toolName}），已触发强制换路提醒。`);
          pivotNotice = `[换路提醒 / PIVOT REQUIRED] 已连续 ${snap.consecutiveHypothesisFailures} 次出现失败（工具: ${toolName}）。请停止重复当前无效假设：立即将失败原因与错误证据记录到 .papercup/research/<engine>/02-hypotheses.md，然后切换解析策略或如实汇报阻碍。`;
        }
      } else {
        if (progressSummary) {
          run.callsSinceProgress = 0;
          run.lastSoftStallRemindAt = 0;
          run.lastStallTurnKey = undefined;
        } else {
          recordStallTurn();
        }
        if (
          isDeliverableTool ||
          toolName === 'vn_run_script' ||
          (toolName === 'bash' && !isTrivialShellInspectionCommand(String(params.command ?? ''))) ||
          (isWriteOrEdit && producedArtifact && /hypothes/i.test(producedArtifact) && snap.pivotWarnings.length > 0)
        ) {
          snap.consecutiveHypothesisFailures = 0;
        }
      }

      if (!run.finalized && run.budgetMaxStallCalls && run.budgetMaxStallCalls > 0 && run.callsSinceProgress >= run.budgetMaxStallCalls) {
        const stallMsg = `子代理 ${snap.role} 连续 ${run.callsSinceProgress} 次工具调用未产生新的研究记录或交付脚本（停滞熔断阈值 ${run.budgetMaxStallCalls} 次），已强制停止并交回主 Agent 汇报进展与阻碍。`;
        pivotNotice = appendNotice(pivotNotice, `[停滞熔断 / STALL STOP] ${stallMsg}`);
        ctx.triggerHardStop(stallMsg);
      }

      if (!run.finalized) {
        if (!isFailure && run.budgetMaxToolCalls && run.budgetMaxToolCalls > 0) {
          const usedCalls = snap.toolCalls.filter((t) => t.callId !== toolCallId).length + 1;
          const remaining = run.budgetMaxToolCalls - usedCalls;
          if (remaining >= 1 && remaining <= 3) {
            budgetNotice = `[预算提醒] 本轮已用 ${usedCalls}/${run.budgetMaxToolCalls} 次（仅剩 ${remaining} 次工具调用），请立刻停止探索，将已验证结论落盘并收敛总结。`;
          } else if (run.budgetMaxToolCalls >= 10 && usedCalls === Math.floor(run.budgetMaxToolCalls * 0.75)) {
            budgetNotice = `[预算提醒] 本轮已用 ${usedCalls}/${run.budgetMaxToolCalls} 次（剩余 ${remaining} 次工具调用）。请立即停止零散探测，直接用 write/edit 落地 .papercup/adapters/<name>/ 适配器（或 legacy 脚本）、用 vn_run_script 跑一次整合验证并调用 vn_adapter_verify。`;
          } else if (run.budgetMaxToolCalls >= 10 && usedCalls === Math.floor(run.budgetMaxToolCalls * 0.5)) {
            budgetNotice = `[预算提醒] 本轮已用过半（${usedCalls}/${run.budgetMaxToolCalls} 次，剩余 ${remaining} 次）。如已完成格式确认，请立刻进入适配器编写（用 write/edit，探针脚本优先用 vn_run_script，勿用 bash heredoc）与验证阶段。`;
          }
        }
        if (!budgetNotice && !isFailure) {
          if (run.budgetMaxStallCalls && run.budgetMaxStallCalls >= 6 && run.callsSinceProgress === run.budgetMaxStallCalls - 3) {
            budgetNotice = `[停滞提醒] 已连续 ${run.callsSinceProgress} 次工具调用未产出新的研究记录或交付产物（满 ${run.budgetMaxStallCalls} 次将自动停机；重复覆写 .papercup/tmp/ 临时探针不计入里程碑进展）。请立刻将当前结论写入 .papercup/research/ 或落地 .papercup/adapters/<name>/ 适配器。`;
          } else if (run.researchGuardrailsEnabled && shouldEmitSoftStallNotice(run.callsSinceProgress, run.lastSoftStallRemindAt)) {
            run.lastSoftStallRemindAt = run.callsSinceProgress;
            budgetNotice = `[进展纠偏 / PROGRESS CHECK] 已连续 ${run.callsSinceProgress} 轮工具调用未产出新的研究记录（.papercup/research/）或交付产物（.papercup/adapters/<name>/），期间仅在修改临时探针或读取输出。请立刻自查：1) 探针结果是否已证实某字段/假说不存在（如 find 返回 -1 或空集合）？若已证伪请直接记入 02-hypotheses.md 并停止继续微调窗口重试；2) 已验证的结构/编解码逻辑请立刻写入 .papercup/research/<engine>/01-layout.md，并推进 v2 适配器编写与 vn_adapter_verify 闭环；3) 若已识别引擎名称却仍在进行盲统计，请先回忆该引擎公开格式并用 vn_run_script 做单次决定性字节验证（如解压长度匹配/明文表校验），而非继续盲扫。`;
          }
        }
        if (!isFailure && run.researchGuardrailsEnabled && shouldEmitNoDeliverableNotice(run.callsSinceDeliverable, run.lastNoDeliverableRemindAt)) {
          run.lastNoDeliverableRemindAt = run.callsSinceDeliverable;
          budgetNotice = appendNotice(
            budgetNotice,
            `[进展纠偏 / NO-DELIVERABLE] 本轮已连续 ${run.callsSinceDeliverable} 次工具调用未产出交付适配器（.papercup/adapters/<name>/）或通过 vn_adapter_verify（仅修改研究文档不计为交付推进）。请立刻聚焦最简闭环：1) 若尚未查开源规格，先用 vn_re_lookup 检索；2) Windows PE 目标优先用 vn_re_trace(read_watch) 下 DR0 硬件断点直接定位解密/解压指令 VA，不要继续猜；3) 若已剥离新外层，请丢弃旧层上的头长/压缩证伪结论并从固定头末尾重测；4) 回封优先考虑散文件覆盖或假压缩构造。`
          );
        }
        if (run.pendingCompactionWarning) {
          budgetNotice = appendNotice(budgetNotice, run.pendingCompactionWarning);
          run.pendingCompactionWarning = undefined;
        }
        if (!isFailure && run.researchGuardrailsEnabled) {
          const isScratchWrite = isWriteOrEdit && Boolean(producedArtifact && isTmpScratchScriptPath(producedArtifact));
          if (run.knownEngineHintDetected && !run.recallLoggedInRun && !run.recallFirstNoticed) {
            const isProbeExec =
              toolName === 'vn_run_script' ||
              (toolName === 'bash' &&
                extractBashScriptTargetPaths(String(params.command ?? '')).some((p) => isTmpScratchScriptPath(p)));
            if (isScratchWrite || isProbeExec) {
              run.recallFirstNoticed = true;
              efficiencyNotice = appendNotice(
                efficiencyNotice,
                `[阶段提醒 / RECALL-FIRST] 检测到已识别引擎线索但尚未记录公开规格假设。请优先使用 vn_re_lookup 检索开源实现（或整理已有记忆）并将结构/XOR/压缩/字符串编码假说以 \`recalled-unverified\` 写入 .papercup/research/<engine>/02-hypotheses.md，再跑单次决定性字节 oracle；如需定位文件加载或解密函数，优先用 vn_re_inspect / vn_re_trace 而非盲扫。`
              );
            }
          }
          if (toolName === 'read') {
            const readRel = resolveRelativeArtifact(cwd, params.path);
            if (readRel && isTmpScratchTextReadPath(readRel)) {
              run.tmpTextReadCount += 1;
              if (shouldEmitTmpReadStdoutNotice(run.tmpTextReadCount)) {
                efficiencyNotice = `[效率提醒 / STDOUT-FIRST] 本轮已 ${run.tmpTextReadCount} 次读取 .papercup/tmp/ 下的临时文本输出（${readRel}）。把探针结果写入临时文件再额外调用 read 会多耗 1 轮完整上下文往返；请改由脚本直接 print() 精简摘要到 stdout（超 16 KB 服务端会自动截断并落盘），仅在保存大型反汇编或映射档时才写文件。`;
              }
            }
          }
          if (isScratchWrite && producedArtifact) {
            const scriptKey = normalizeWorkspaceRelPath(producedArtifact).toLowerCase();
            const scratchPaths = run.scratchScriptPaths ?? (run.scratchScriptPaths = new Set());
            if (!scratchPaths.has(scriptKey)) {
              scratchPaths.add(scriptKey);
              if (shouldEmitScratchScriptSprawlNotice(scratchPaths.size)) {
                efficiencyNotice = appendNotice(
                  efficiencyNotice,
                  `[效率提醒 / SINGLE-SCRIPT] 本轮已在 .papercup/tmp/ 下新建 ${scratchPaths.size} 个不同临时探针脚本（最近：${producedArtifact}）。请严格遵守单脚本聚合纪律：原地 edit 复用同一个分析脚本，不要继续新建 probeN.py；同时优先核对是否已先用已知引擎公开格式做字节级验证。`
                );
              }
            }
          }
        }
      }

      return { pivotNotice, budgetNotice, efficiencyNotice };
    },

    onUsageRecorded(run: ActiveSubagentRunContext, totalTokens: number): { stopMessage?: string } | null {
      return run.researchGuardrailsEnabled && !run.finalized ? checkTokenBudgetStop(run, totalTokens) : null;
    },

    onCompactionEnded(
      run: ActiveSubagentRunContext,
      totalTokens: number
    ): { stopMessage?: string; warning?: string } | null {
      if (!run.researchGuardrailsEnabled || run.finalized) return null;
      run.compactionsSinceDeliverable += 1;
      const maxCompactions = run.budgetMaxNoDeliverableCompactions;
      if (maxCompactions && maxCompactions > 0) {
        if (run.compactionsSinceDeliverable >= maxCompactions) {
          return {
            stopMessage: `子代理 ${run.snapshot.role} 单轮已历经 ${run.compactionsSinceDeliverable} 次上下文压缩仍未产出交付适配器或通过 vn_adapter_verify（阈值 ${maxCompactions} 次），已强制收尾并交回主 Agent 决断。`,
          };
        }
        if (maxCompactions >= 2 && run.compactionsSinceDeliverable === maxCompactions - 1) {
          return {
            warning: `[压缩熔断预警] 本轮已发生 ${run.compactionsSinceDeliverable}/${maxCompactions} 次上下文压缩仍未产出交付适配器（.papercup/adapters/<name>/）或通过 vn_adapter_verify；再发生 1 次无交付压缩将强制交回主 Agent。请立即停止重复试错，直接验证核心消费端并收敛交付！`,
          };
        }
      }
      return !run.budgetAbortReason ? checkTokenBudgetStop(run, totalTokens) : null;
    },

    onUserSteered(run: ActiveSubagentRunContext): void {
      run.snapshot.consecutiveHypothesisFailures = 0;
      run.callsSinceProgress = 0;
      run.lastSoftStallRemindAt = 0;
      run.callsSinceDeliverable = 0;
      run.lastNoDeliverableRemindAt = 0;
      run.compactionsSinceDeliverable = 0;
      run.pendingCompactionWarning = undefined;
      run.tmpTextReadCount = 0;
      run.scratchScriptPaths?.clear();
      run.lastStallTurnKey = undefined;
      if (run.budgetMaxStallCalls !== undefined && run.budgetMaxStallCalls > 0) {
        run.snapshot.callsSinceProgress = 0;
      }
    },

    disposeRun(run: ActiveSubagentRunContext): void {
      if (run.budgetTimer) {
        clearTimeout(run.budgetTimer);
        run.budgetTimer = undefined;
      }
    },
  };
}

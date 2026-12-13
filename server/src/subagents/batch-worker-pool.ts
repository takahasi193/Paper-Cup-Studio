import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Context, ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { SubagentProfile } from './roles.js';
import { toPiImageContents } from '../runtime/image-attachments.js';
import { wrapModelRuntimeWithReasoningOffFallback } from '../runtime/reasoning-effort-fallback.js';
import { redactSecrets } from '../security/secrets.js';
import {
  MAX_RESPONSE_PREVIEW_CHARS,
  STATELESS_TOOLLESS_BUILTIN_ROLES,
  clipTailText,
  combineAbortSignals,
  detectInvalidToollessOutput,
  formatModelKey,
  resolveAbortReason,
  type SubagentRunOptions,
  type SubagentRunResult,
} from './types.js';
import { SubagentRunController, SubagentTaskTracker } from './task-tracker.js';

const BATCH_ERROR_PROPS = {
  budgetResumable: false,
  resumable: false,
  resumed: false,
  resumeFallback: false,
  deliveredSkillOrScript: false,
} as const;

export interface BatchThinkingBudgets {
  minimal: number;
  low: number;
  medium: number;
  high: number;
}

/**
 * Compact per-role thinking token budgets forwarded to providers/gateways that honor
 * `thinkingBudgets` (Anthropic, Gemini, Bedrock, and OpenAI-compatible gateways with
 * `thinkingTokenBudgetField`), preventing reasoning from starving the JSON answer ceiling.
 */
export const BATCH_WORKER_THINKING_BUDGETS: Readonly<Record<string, BatchThinkingBudgets>> = {
  translator: { minimal: 512, low: 1024, medium: 2048, high: 4096 },
  'scene-summarizer': { minimal: 512, low: 1024, medium: 2048, high: 4096 },
  'role-checker': { minimal: 512, low: 1536, medium: 3072, high: 6144 },
  'story-analyst': { minimal: 1024, low: 2048, medium: 4096, high: 8192 },
};

/**
 * Real-time runaway thinking circuit-breaker thresholds (in raw thinking characters received
 * while response text is still empty). Protects batch pools against mandatory-thinking models
 * or gateways that ignore thinking budgets/off switches and stall lanes for minutes.
 */
export const DEFAULT_BATCH_THINKING_CHAR_CAPS: Readonly<Record<string, number>> = {
  translator: 10_000,
  'scene-summarizer': 12_000,
  'role-checker': 14_000,
  'story-analyst': 20_000,
};

export function resolveBatchMaxThinkingChars(roleName: string, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override)) {
    return override <= 0 ? 0 : Math.floor(override);
  }
  return DEFAULT_BATCH_THINKING_CHAR_CAPS[roleName] ?? 14_000;
}

/**
 * Lightweight stateless LLM Worker Pool for tool-less builtin roles
 * (`translator`, `role-checker`, `scene-summarizer`, `story-analyst`).
 *
 * Calls `@earendil-works/pi-ai` / `ModelRuntime.streamSimple()` directly without
 * constructing a heavy Pi Coding Agent `AgentSession`, `DefaultResourceLoader`,
 * `SessionManager`, `SettingsManager`, or tool-execution loop, while reporting
 * identical snapshots, stream deltas, usage events, and abort handling via
 * `SubagentTaskTracker`.
 */
export class BatchWorkerPool {
  constructor(private readonly tracker: SubagentTaskTracker) {}

  canHandle(
    roleName: string,
    profile: SubagentProfile,
    resolvedModel: any,
    options: SubagentRunOptions,
    hasSessionOverride: boolean
  ): boolean {
    if (hasSessionOverride) return false;
    if (!STATELESS_TOOLLESS_BUILTIN_ROLES.has(roleName)) return false;
    if ((profile.allowedTools ?? []).length > 0) return false;
    if (options.resumeTaskId && options.resumeTaskId.trim()) return false;
    if (!resolvedModel || typeof resolvedModel !== 'object') return false;
    return Boolean(options.modelRuntime && typeof options.modelRuntime.streamSimple === 'function');
  }

  async run(
    profile: SubagentProfile,
    roleName: string,
    task: string,
    resolvedModel: any,
    options: SubagentRunOptions,
    effectiveSignal?: AbortSignal
  ): Promise<SubagentRunResult> {
    const thinkingLevel: ThinkingLevel = options.thinkingLevel ?? profile.defaultThinkingLevel ?? 'off';
    const resolvedModelKey = formatModelKey(resolvedModel);

    const ctrl = new SubagentRunController(this.tracker, {
      ...options,
      roleName,
      task,
      modelKey: resolvedModelKey,
      resolvedThinking: String(thinkingLevel),
      initialResumable: false,
    });
    const runCtx = ctrl.createRunContext({ session: null });

    if (effectiveSignal?.aborted) {
      const abortMsg = redactSecrets(resolveAbortReason(effectiveSignal), options.getKnownSecrets?.());
      ctrl.failAndThrow(runCtx, {
        status: 'aborted',
        message: abortMsg,
        stopReason: 'aborted',
        responseChars: 0,
        modelKey: resolvedModelKey,
        extraProps: BATCH_ERROR_PROPS,
      });
    }

    ctrl.start(runCtx);

    let lastStopReason: string | undefined;
    let lastErrorMessage: string | undefined;
    let observedModelKey: string | null = resolvedModelKey;
    let finalAssistantMessage: AssistantMessage | null = null;
    let rawThinkingChars = 0;
    let runawayTriggered = false;
    const maxThinkingChars = resolveBatchMaxThinkingChars(roleName, options.maxThinkingChars);
    const runawayAbortController = new AbortController();
    const streamSignal = combineAbortSignals(effectiveSignal, runawayAbortController.signal);

    const onAbort = () => {
      const abortMsg = resolveAbortReason(effectiveSignal, ctrl.snapshot.error, lastErrorMessage);
      runCtx.finalize('aborted', 'aborted', abortMsg);
    };
    effectiveSignal?.addEventListener('abort', onAbort, { once: true });

    try {
      const runtime = wrapModelRuntimeWithReasoningOffFallback(options.modelRuntime);
      const userContent: string | (TextContent | ImageContent)[] =
        ctrl.initialImages.length > 0
          ? [{ type: 'text', text: task }, ...toPiImageContents(ctrl.initialImages)]
          : task;

      const context: Context = {
        systemPrompt: profile.systemPrompt,
        messages: [{ role: 'user', content: userContent, timestamp: ctrl.startedAt }],
      };
      const roleBudgets = BATCH_WORKER_THINKING_BUDGETS[roleName];
      const streamOptions: Record<string, unknown> = {
        signal: streamSignal.signal,
        ...(thinkingLevel ? { reasoning: thinkingLevel === 'off' ? 'off' : thinkingLevel } : {}),
        ...(thinkingLevel && thinkingLevel !== 'off' && roleBudgets ? { thinkingBudgets: roleBudgets } : {}),
      };

      const stream = runtime.streamSimple(resolvedModel, context, streamOptions);
      for await (const event of stream) {
        if (!event || typeof event !== 'object') continue;
        if (event.type === 'text_delta') {
          ctrl.handleTextDelta(runCtx, String(event.delta || ''), options.onDelta);
        } else if (event.type === 'thinking_delta') {
          const deltaStr = String(event.delta || '');
          rawThinkingChars += deltaStr.length;
          ctrl.handleThinkingDelta(runCtx, deltaStr);
          if (
            maxThinkingChars > 0 &&
            rawThinkingChars > maxThinkingChars &&
            ctrl.responseText.length === 0 &&
            !runawayTriggered
          ) {
            runawayTriggered = true;
            lastStopReason = 'thinking_runaway';
            runawayAbortController.abort();
            break;
          }
        } else if (event.type === 'done') {
          finalAssistantMessage = event.message as AssistantMessage;
        } else if (event.type === 'error') {
          finalAssistantMessage = (event.error ?? null) as AssistantMessage | null;
          lastStopReason = finalAssistantMessage?.stopReason ?? (event.reason === 'aborted' ? 'aborted' : 'error');
          lastErrorMessage =
            finalAssistantMessage?.errorMessage ??
            (typeof (event as any).message === 'string' ? (event as any).message : undefined);
        }
      }

      ctrl.streamDeltaFlusher.flush();

      if (runawayTriggered && !effectiveSignal?.aborted) {
        ctrl.failAndThrow(runCtx, {
          status: 'error',
          message: `Subagent thinking exceeded cap (${rawThinkingChars} > ${maxThinkingChars} chars with no response text; stopReason=thinking_runaway).`,
          stopReason: 'thinking_runaway',
          responseChars: 0,
          modelKey: observedModelKey,
          extraProps: {
            ...BATCH_ERROR_PROPS,
            thinkingRunaway: true,
            thinkingChars: rawThinkingChars,
            maxThinkingChars,
          },
        });
      }

      if (finalAssistantMessage) {
        lastStopReason = finalAssistantMessage.stopReason ?? lastStopReason;
        lastErrorMessage = finalAssistantMessage.errorMessage ?? lastErrorMessage;
        if (finalAssistantMessage.provider && finalAssistantMessage.model) {
          observedModelKey = `${finalAssistantMessage.provider}/${finalAssistantMessage.model}`;
          ctrl.snapshot.model = observedModelKey;
        }
        ctrl.applyAssistantFallbackContent(finalAssistantMessage.content, true);
        ctrl.recordUsage(
          finalAssistantMessage.usage,
          String(finalAssistantMessage.provider || resolvedModel?.provider || 'unknown'),
          String(
            finalAssistantMessage.responseModel ||
              finalAssistantMessage.model ||
              resolvedModel?.id ||
              'unknown'
          )
        );
      }

      const trimmed = redactSecrets(ctrl.responseText.trim(), options.getKnownSecrets?.());
      if (ctrl.isInteractiveRole) {
        ctrl.snapshot.responsePreview = clipTailText(trimmed, MAX_RESPONSE_PREVIEW_CHARS);
      }

      if (
        effectiveSignal?.aborted ||
        lastStopReason === 'aborted' ||
        (runCtx.finalized && ctrl.snapshot.status === 'aborted')
      ) {
        const abortMsg = redactSecrets(
          resolveAbortReason(effectiveSignal, ctrl.snapshot.error, lastErrorMessage),
          options.getKnownSecrets?.()
        );
        ctrl.failAndThrow(runCtx, {
          status: 'aborted',
          message: abortMsg,
          stopReason: lastStopReason ?? 'aborted',
          responseChars: trimmed.length,
          modelKey: observedModelKey,
          extraProps: BATCH_ERROR_PROPS,
        });
      }

      if (lastStopReason === 'error') {
        ctrl.failAndThrow(runCtx, {
          status: 'error',
          message: lastErrorMessage || 'Subagent model request failed.',
          stopReason: 'error',
          responseChars: trimmed.length,
          modelKey: observedModelKey,
          extraProps: BATCH_ERROR_PROPS,
        });
      }

      const invalidReason = detectInvalidToollessOutput(roleName, trimmed);
      if (invalidReason) {
        ctrl.failAndThrow(runCtx, {
          status: 'error',
          message: invalidReason,
          stopReason: lastStopReason ?? 'stop',
          responseChars: trimmed.length,
          modelKey: observedModelKey,
          extraProps: BATCH_ERROR_PROPS,
        });
      }

      if (roleName === 'role-checker' && !ctrl.snapshot.lastProgressAt) {
        ctrl.snapshot.lastProgressAt = new Date().toISOString();
        ctrl.snapshot.lastProgressSummary = '完成译文语义复核';
      }

      return ctrl.succeed(runCtx, trimmed, lastStopReason ?? 'stop', observedModelKey, {
        resumed: false,
        resumeFallback: false,
        resumable: false,
        deliveredSkillOrScript: false,
      });
    } catch (error: any) {
      if (!error?.metrics) {
        if (runawayTriggered && !effectiveSignal?.aborted) {
          ctrl.failAndThrow(runCtx, {
            status: 'error',
            message: `Subagent thinking exceeded cap (${rawThinkingChars} > ${maxThinkingChars} chars with no response text; stopReason=thinking_runaway).`,
            stopReason: 'thinking_runaway',
            responseChars: 0,
            modelKey: observedModelKey,
            extraProps: {
              ...BATCH_ERROR_PROPS,
              thinkingRunaway: true,
              thinkingChars: rawThinkingChars,
              maxThinkingChars,
            },
          });
        }
        const isAborted =
          Boolean(effectiveSignal?.aborted) ||
          ctrl.snapshot.status === 'aborted' ||
          String(error?.message || '').toLowerCase().includes('aborted');
        const msg = isAborted
          ? resolveAbortReason(effectiveSignal, ctrl.snapshot.error, error?.message, lastErrorMessage)
          : error?.message || String(error);
        ctrl.failAndThrow(runCtx, {
          status: isAborted ? 'aborted' : 'error',
          message: msg,
          stopReason: lastStopReason ?? (isAborted ? 'aborted' : 'error'),
          responseChars: ctrl.responseText.trim().length,
          modelKey: observedModelKey,
          existingError: error,
          extraProps: BATCH_ERROR_PROPS,
        });
      }
      throw error;
    } finally {
      ctrl.streamDeltaFlusher.flush();
      this.tracker.unregisterActiveRun(ctrl.taskId);
      effectiveSignal?.removeEventListener('abort', onAbort);
      streamSignal.cleanup();
    }
  }
}

import * as React from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  CheckCircle2,
  Clock,
  CornerDownRight,
  FileCode2,
  Flame,
  ImagePlus,
  ListEnd,
  Minimize2,
  RefreshCw,
  Square,
  XCircle,
} from 'lucide-react';
import { PixelCupLoader } from '@/components/brand/PixelCupLoader.js';
import { CompactionStatusBanner } from '@/components/chat/CompactionStatusBanner.js';
import { formatCompactionTokens } from '@/components/chat/CompactionDividerCard.js';
import { ImageAttachmentStrip } from '@/components/chat/ImageAttachmentStrip.js';
import { LoadEarlierBar } from '@/components/chat/LoadEarlierBar.js';
import { MessageItem } from '@/components/chat/MessageItem.js';
import { PendingQueueTray } from '@/components/chat/PendingQueueTray.js';
import { ToolCallGroup } from '@/components/chat/ToolCallGroup.js';
import { ToastItem } from '@/components/ui/ToastRegion.js';
import { ChatMessage, ToolCallItem } from '@/hooks/useAgentStream.js';
import { useImageAttachments } from '@/hooks/useImageAttachments.js';
import {
  EMPTY_PENDING_QUEUE,
  focusTextareaEnd,
  syncTextareaHeight,
  usePendingQueueController,
} from '@/hooks/usePendingQueueController.js';
import {
  ApiRequestError,
  ChatImageAttachment,
  clearSubagentQueue,
  compactSubagent,
  enqueueSubagentMessage,
  fetchSubagentTaskDetail,
  MAX_IMAGES_PER_MESSAGE,
  MessageWindowMeta,
  parseSlashCompactCommand,
  PendingQueueState,
  QueuedCompactionInfo,
  QueuedMessageMode,
  removeSubagentQueueItem,
  RestoredDraftPayload,
  sendSubagentMessage,
  SubagentChatMessage,
  SubagentChatToolCall,
  SubagentQueueRestoredEvent,
  SubagentQueueUpdatedEvent,
  SubagentStreamDeltaEvent,
  SubagentTaskSnapshot,
  SubagentTaskSummary,
  SubagentTaskToolEvent,
  switchSubagentQueueItemMode,
} from '@/lib/api.js';
import {
  getCachedSubagentTask,
  isSubagentTaskCacheFreshForSummary,
  loadSubagentTaskCached,
  setCachedSubagentTask,
} from '@/lib/subagentTaskCache.js';
import {
  applyOffsetDeltaChunk,
  collectUnseenLiveOverlays,
  LiveMessageOverlay,
  PreBaselineMessageBuffer,
  reconcileBufferedChunks,
  reconcileOverlayWithSnapshot,
} from '@/lib/subagentStreamReconcile.js';
import { prefersReducedMotion } from '@/lib/gsap.js';
import { cn } from '@/lib/utils.js';

export interface SubagentTaskViewProps {
  taskId: string | null;
  roleFilter?: string;
  workspace?: string;
  tasks: SubagentTaskSummary[];
  currentSessionId: string | null;
  isMainTurnRunning: boolean;
  isStopping?: boolean;
  motionAllowed?: boolean;
  modelSupportsImage?: boolean;
  activeDirectSubagentTaskId?: string | null;
  sseReconnectSeq?: number;
  subscribeSubagentStream?: (listener: (ev: SubagentStreamDeltaEvent) => void) => () => void;
  subscribeSubagentQueue?: (listener: (ev: SubagentQueueUpdatedEvent) => void) => () => void;
  subscribeSubagentQueueRestored?: (listener: (ev: SubagentQueueRestoredEvent) => void) => () => void;
  onShowToast?: (toast: Omit<ToastItem, 'id'>) => void;
  onBackToChat: () => void;
  onSelectTask: (taskId: string) => void;
  isFollowingRole?: boolean;
  onResumeFollowRole?: () => void;
  onAbortTurn: () => Promise<void> | void;
  onAbortSubagentTask?: (taskId: string) => Promise<RestoredDraftPayload | null | void> | void;
}

interface SubagentThreadGroup {
  threadId: string;
  latestTask: SubagentTaskSummary;
  turnCount: number;
  taskIds: string[];
}

type DisplayEntry = { chatMessage: ChatMessage; origin?: 'delegated' | 'direct_user'; turnTaskId?: string };

const SUBAGENT_ROLE_LABELS: Record<string, { display: string; assistant: string }> = {
  'role-checker': { display: 'Role Checker 审校专家', assistant: 'Role Checker' },
  translator: { display: 'Translator 批量译员', assistant: 'Translator' },
  'scene-summarizer': { display: 'Scene Summarizer 剧情摘要', assistant: 'Scene Summarizer' },
  'story-analyst': { display: 'Story Analyst 剧情与人设分析', assistant: 'Story Analyst' },
};

const TERMINAL_STATUS_META = {
  completed: { label: '已完成', className: 'border-ok/35 bg-ok-soft text-ok', icon: 'ok' as const },
  aborted: { label: '已中断', className: 'border-warn/35 bg-warn-soft text-warn', icon: 'warn' as const },
  error: { label: '失败', className: 'border-danger/35 bg-danger-soft text-danger', icon: 'error' as const },
};

function statusMeta(status: SubagentTaskSummary['status'], isThinking?: boolean, activityState?: string) {
  if (activityState === 'compacting') {
    return { label: '正在压缩上下文…', className: 'border-string/35 bg-string-soft text-string-ink', icon: 'loader' as const };
  }
  if (status === 'running') {
    return {
      label: isThinking ? '思考中' : activityState === 'running_tool' ? '执行工具中' : '生成中',
      className: 'border-string/35 bg-string-soft text-string-ink',
      icon: 'loader' as const,
    };
  }
  return TERMINAL_STATUS_META[status] ?? TERMINAL_STATUS_META.error;
}

function formatDuration(ms?: number): string {
  if (!ms || ms < 0) return '0s';
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  return sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

function formatClockTime(isoOrLabel?: string): string {
  if (!isoOrLabel) return '';
  const d = new Date(isoOrLabel);
  return Number.isNaN(d.getTime()) ? isoOrLabel : d.toLocaleTimeString();
}

function mapSubagentToolToItem(tc: SubagentChatToolCall | SubagentTaskToolEvent): ToolCallItem {
  const resultText = 'resultSummary' in tc ? tc.resultSummary : 'result' in tc ? tc.result : undefined;
  const args = 'argsSummary' in tc ? (tc.args ?? tc.argsSummary) : tc.args;
  return {
    callId: tc.callId,
    tool: tc.tool,
    args,
    isError: tc.isError,
    result:
      tc.status === 'running'
        ? undefined
        : {
            content: resultText ? [{ type: 'text', text: resultText }] : [],
            isError: tc.isError,
            details: {
              ...(tc.durationMs !== undefined ? { metrics: { durationMs: tc.durationMs } } : {}),
              ...(tc.savedOutputPath ? { savedOutputPath: tc.savedOutputPath } : {}),
              status: tc.status,
            },
          },
  };
}

function toDisplayMessages(
  snapshot: SubagentTaskSnapshot,
  overlays: Record<string, LiveMessageOverlay>
): DisplayEntry[] {
  const source: SubagentChatMessage[] = Array.isArray(snapshot.messages)
    ? snapshot.messages
    : [
        ...(snapshot.taskPrompt
          ? [{
              id: `${snapshot.taskId}-legacy-u`,
              role: 'user' as const,
              content: snapshot.taskPrompt,
              timestamp: snapshot.startedAt,
              turnTaskId: snapshot.taskId,
              origin: 'delegated' as const,
            }]
          : []),
        ...(snapshot.responsePreview || snapshot.toolCalls.length > 0 || snapshot.error
          ? [{
              id: `${snapshot.taskId}-legacy-a`,
              role: 'assistant' as const,
              content: snapshot.responsePreview || snapshot.error || '',
              tools: snapshot.toolCalls.map((t) => ({
                callId: t.callId,
                tool: t.tool,
                args: t.args,
                result: t.resultSummary,
                isError: t.isError,
                status: t.status,
                durationMs: t.durationMs,
                savedOutputPath: t.savedOutputPath,
                producedArtifact: t.producedArtifact,
              })),
              timestamp: snapshot.endedAt || snapshot.lastActivityAt,
              error: snapshot.status === 'error' || snapshot.status === 'aborted',
              turnTaskId: snapshot.taskId,
            }]
          : []),
      ];

  const seenIds = new Set<string>();
  const entries: DisplayEntry[] = source.map((m) => {
    seenIds.add(m.id);
    const live = overlays[m.id];
    const snapThinking = m.thinking ?? '';
    const snapContent = m.content ?? '';
    const resolvedThinking =
      live && live.thinking.offset > (m.thinkingOffset ?? snapThinking.length) ? live.thinking.text : snapThinking;
    const resolvedContent =
      live && live.content.offset > (m.contentOffset ?? snapContent.length) ? live.content.text : snapContent;
    return {
      origin: m.origin,
      turnTaskId: m.turnTaskId,
      chatMessage: {
        id: m.id,
        role: m.role,
        content: resolvedContent,
        ...(Array.isArray(m.images) && m.images.length > 0 ? { images: m.images } : {}),
        ...(resolvedThinking ? { thinking: resolvedThinking } : {}),
        ...(Array.isArray(m.tools) && m.tools.length > 0 ? { tools: m.tools.map(mapSubagentToolToItem) } : {}),
        timestamp: formatClockTime(m.timestamp),
        ...(m.error ? { error: true } : {}),
        ...(m.deliveryMode ? { deliveryMode: m.deliveryMode } : {}),
        ...(m.compaction ? { compaction: m.compaction } : {}),
      },
    };
  });

  for (const liveEntry of collectUnseenLiveOverlays(snapshot.taskId, snapshot.status, seenIds, overlays)) {
    entries.push({
      origin: undefined,
      turnTaskId: snapshot.taskId,
      chatMessage: {
        id: liveEntry.id,
        role: 'assistant',
        content: liveEntry.content,
        ...(liveEntry.thinking ? { thinking: liveEntry.thinking } : {}),
        timestamp: '',
      },
    });
  }

  return entries;
}

function StopButton({
  stopping,
  onClick,
  className,
}: {
  stopping: boolean;
  onClick: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      disabled={stopping}
      onClick={onClick}
      className={cn(
        'inline-flex h-8 items-center gap-1.5 rounded-xl border border-danger/35 bg-danger-soft px-2.5 text-xs font-medium text-danger transition-colors hover:bg-danger/15 disabled:cursor-wait disabled:opacity-65 cursor-pointer',
        className
      )}
    >
      <Square className="size-3 fill-current" aria-hidden="true" />
      <span>{stopping ? '正在停止…' : '停止'}</span>
    </button>
  );
}

export function SubagentTaskView({
  taskId,
  roleFilter,
  workspace,
  tasks,
  currentSessionId,
  isMainTurnRunning,
  isStopping = false,
  motionAllowed = true,
  modelSupportsImage,
  activeDirectSubagentTaskId = null,
  sseReconnectSeq = 0,
  subscribeSubagentStream,
  subscribeSubagentQueue,
  subscribeSubagentQueueRestored,
  onShowToast,
  onBackToChat,
  onSelectTask,
  isFollowingRole = false,
  onResumeFollowRole,
  onAbortTurn,
  onAbortSubagentTask,
}: SubagentTaskViewProps) {
  const { threadGroups, resolvedTaskId, activeSummary } = React.useMemo(() => {
    const filtered = roleFilter ? tasks.filter((t) => t.role === roleFilter) : tasks;
    const baseList = filtered.length > 0 ? filtered : tasks;
    const sessionScoped = currentSessionId
      ? baseList.filter((t) => !t.sessionId || t.sessionId === currentSessionId)
      : baseList;
    const sorted = [...(sessionScoped.length > 0 ? sessionScoped : baseList)].sort((a, b) =>
      b.startedAt.localeCompare(a.startedAt)
    );

    const groupsMap = new Map<string, SubagentThreadGroup>();
    for (const item of sorted) {
      const tid = item.threadId || item.taskId;
      const existing = groupsMap.get(tid);
      if (existing) {
        existing.turnCount += 1;
        existing.taskIds.push(item.taskId);
      } else {
        groupsMap.set(tid, { threadId: tid, latestTask: item, turnCount: 1, taskIds: [item.taskId] });
      }
    }

    const resolved = taskId ?? sorted[0]?.taskId ?? null;
    const summary = (resolved ? tasks.find((t) => t.taskId === resolved) : undefined) ?? null;
    return { threadGroups: Array.from(groupsMap.values()), resolvedTaskId: resolved, activeSummary: summary };
  }, [tasks, taskId, roleFilter, currentSessionId]);

  const initialCachedSnapshot = React.useMemo(
    () => getCachedSubagentTask(resolvedTaskId, workspace),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const [detail, setDetail] = React.useState<SubagentTaskSnapshot | null>(initialCachedSnapshot);
  const [loading, setLoading] = React.useState(() => Boolean(resolvedTaskId && !initialCachedSnapshot));
  const [revalidating, setRevalidating] = React.useState(false);
  const [stopping, setStopping] = React.useState(false);
  const [fetchError, setFetchError] = React.useState<string | null>(null);
  const [overlays, setOverlays] = React.useState<Record<string, LiveMessageOverlay>>({});
  const [pendingQueue, setPendingQueue] = React.useState<PendingQueueState>(() =>
    initialCachedSnapshot?.status === 'running' && initialCachedSnapshot.pendingQueue
      ? initialCachedSnapshot.pendingQueue
      : EMPTY_PENDING_QUEUE
  );
  const [optimisticTurn, setOptimisticTurn] = React.useState<{
    taskId: string;
    role: string;
    priorEntries: DisplayEntry[];
    userMessage: ChatMessage;
  } | null>(null);
  const [draft, setDraft] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [compactingSubagent, setCompactingSubagent] = React.useState(false);
  const [localQueuedCompaction, setLocalQueuedCompaction] = React.useState<QueuedCompactionInfo | null>(() =>
    initialCachedSnapshot?.status === 'running' ? (initialCachedSnapshot.queuedCompaction ?? null) : null
  );
  const [sendError, setSendError] = React.useState<string | null>(null);
  const [isAtBottom, setIsAtBottom] = React.useState(true);

  const scrollContainerRef = React.useRef<HTMLDivElement>(null);
  const bottomSentinelRef = React.useRef<HTMLDivElement>(null);
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const baselineReadyTaskRef = React.useRef<string | null>(initialCachedSnapshot?.taskId ?? null);
  const hydratedMessageIdsRef = React.useRef<Set<string>>(
    new Set((initialCachedSnapshot?.messages ?? []).map((m) => m.id))
  );
  const preBaselineBufferRef = React.useRef<Record<string, PreBaselineMessageBuffer>>({});
  const detailRef = React.useRef<SubagentTaskSnapshot | null>(detail);
  detailRef.current = detail;
  const workspaceRef = React.useRef<string | undefined>(workspace);
  workspaceRef.current = workspace;
  const activeSummaryRef = React.useRef<SubagentTaskSummary | null>(activeSummary);
  activeSummaryRef.current = activeSummary;
  const optimisticTaskIdRef = React.useRef<string | null>(null);
  optimisticTaskIdRef.current = optimisticTurn?.taskId ?? null;
  const activeDirectTaskIdRef = React.useRef<string | null>(null);
  activeDirectTaskIdRef.current = activeDirectSubagentTaskId;
  const loadDetailSeqRef = React.useRef(0);
  const inFlightTaskRef = React.useRef<string | null>(null);
  const trailingRefreshTaskRef = React.useRef<string | null>(null);
  const lastStructuralKeyRef = React.useRef<string | null>(null);
  const initialScrolledTaskRef = React.useRef<string | null>(null);
  const gapReloadTimerRef = React.useRef<number | null>(null);
  const overlayOrderSeqRef = React.useRef(0);
  const missingSnapMsgRequestedRef = React.useRef<Set<string>>(new Set());
  const resolvedTaskIdRef = React.useRef<string | null>(resolvedTaskId);
  resolvedTaskIdRef.current = resolvedTaskId;

  const structuralSummaryKey = React.useMemo(() => {
    if (!resolvedTaskId || !activeSummary) return '';
    return [
      resolvedTaskId,
      activeSummary.status,
      activeSummary.activityState,
      activeSummary.toolCallCount,
      activeSummary.artifactsCount,
      activeSummary.resumable ? 1 : 0,
      activeSummary.isThinking ? 1 : 0,
      activeSummary.compactionCount ?? 0,
      activeSummary.queuedCompaction ? `q:${activeSummary.queuedCompaction.focus ?? ''}` : '',
      activeSummary.pendingQueueCount ?? 0,
      activeSummary.userSteerCount ?? 0,
      activeSummary.role === 'translator' ? (activeSummary.lastProgressSummary ?? '') : '',
    ].join('|');
  }, [
    resolvedTaskId,
    activeSummary?.status,
    activeSummary?.activityState,
    activeSummary?.toolCallCount,
    activeSummary?.artifactsCount,
    activeSummary?.resumable,
    activeSummary?.isThinking,
    activeSummary?.compactionCount,
    activeSummary?.queuedCompaction?.focus,
    Boolean(activeSummary?.queuedCompaction),
    activeSummary?.pendingQueueCount,
    activeSummary?.userSteerCount,
    activeSummary?.role,
    activeSummary?.lastProgressSummary,
  ]);

  const scheduleGapReloadRef = React.useRef<(targetId: string) => void>(() => {});

  const hydrateSnapFields = React.useCallback((snap: SubagentTaskSnapshot | null) => {
    detailRef.current = snap;
    setDetail(snap);
    setPendingQueue(snap?.status === 'running' && snap.pendingQueue ? snap.pendingQueue : EMPTY_PENDING_QUEUE);
    if (!snap || snap.status !== 'running') {
      setLocalQueuedCompaction(null);
    } else if (snap.queuedCompaction !== undefined) {
      setLocalQueuedCompaction(snap.queuedCompaction ?? null);
    }
  }, []);

  const [isLoadingEarlier, setIsLoadingEarlier] = React.useState(false);
  const loadingEarlierRef = React.useRef(false);
  const pendingScrollRestoreRef = React.useRef<{ prevHeight: number; prevTop: number } | null>(null);
  const lastReconnectSeqRef = React.useRef(sseReconnectSeq);

  const applySnapshotAndReconcile = React.useCallback(
    (snap: SubagentTaskSnapshot) => {
      setCachedSubagentTask(snap, workspaceRef.current);
      const prevSnap = detailRef.current;
      let mergedSnap = snap;
      if (
        prevSnap &&
        prevSnap.taskId === snap.taskId &&
        Array.isArray(prevSnap.messages) &&
        Array.isArray(snap.messages) &&
        prevSnap.messageWindow &&
        snap.messageWindow &&
        prevSnap.messageWindow.startIndex < snap.messageWindow.startIndex
      ) {
        const incomingIds = new Set(snap.messages.map((m) => m.id));
        const keptEarlier = prevSnap.messages.filter((m) => !incomingIds.has(m.id));
        if (keptEarlier.length > 0) {
          mergedSnap = {
            ...snap,
            messages: [...keptEarlier, ...snap.messages],
            messageWindow: {
              totalCount: Math.max(prevSnap.messageWindow.totalCount, snap.messageWindow.totalCount),
              startIndex: prevSnap.messageWindow.startIndex,
              endIndex: snap.messageWindow.endIndex,
              hasMore: prevSnap.messageWindow.hasMore,
            },
          };
        }
      }

      const firstForTask = baselineReadyTaskRef.current !== mergedSnap.taskId;
      baselineReadyTaskRef.current = mergedSnap.taskId;
      if (firstForTask) hydratedMessageIdsRef.current = new Set((mergedSnap.messages ?? []).map((m) => m.id));
      const preBuf = firstForTask ? preBaselineBufferRef.current : {};
      if (firstForTask) preBaselineBufferRef.current = {};

      let needGapReload = false;
      setOverlays((prev) => {
        if (mergedSnap.status !== 'running') return {};
        const next: Record<string, LiveMessageOverlay> = firstForTask ? {} : { ...prev };
        const snapMsgIds = new Set<string>();
        for (const m of mergedSnap.messages ?? []) {
          snapMsgIds.add(m.id);
          if (m.role !== 'assistant') continue;
          const snapThinking = m.thinking ?? '';
          const snapContent = m.content ?? '';
          if (firstForTask) {
            const buf = preBuf[m.id];
            if (!buf) continue;
            const recT = reconcileBufferedChunks(snapThinking, m.thinkingOffset, buf.thinking);
            const recC = reconcileBufferedChunks(snapContent, m.contentOffset, buf.content);
            if (recT.gapDetected || recC.gapDetected) needGapReload = true;
            if (recT.aheadOfSnapshot || recC.aheadOfSnapshot) {
              next[m.id] = { thinking: recT.field, content: recC.field, firstSeenSeq: ++overlayOrderSeqRef.current };
            }
          } else {
            const existing = next[m.id];
            if (!existing) continue;
            const recT = reconcileOverlayWithSnapshot(snapThinking, m.thinkingOffset, existing.thinking);
            const recC = reconcileOverlayWithSnapshot(snapContent, m.contentOffset, existing.content);
            if (!recT.aheadOfSnapshot && !recC.aheadOfSnapshot) delete next[m.id];
            else next[m.id] = { ...existing, thinking: recT.field, content: recC.field };
          }
        }
        if (firstForTask) {
          const taskPrefix = `${mergedSnap.taskId}-`;
          for (const [msgId, buf] of Object.entries(preBuf)) {
            if (snapMsgIds.has(msgId) || !msgId.startsWith(taskPrefix)) continue;
            const recT = reconcileBufferedChunks('', 0, buf.thinking);
            const recC = reconcileBufferedChunks('', 0, buf.content);
            if (recT.aheadOfSnapshot || recC.aheadOfSnapshot) {
              next[msgId] = { thinking: recT.field, content: recC.field, firstSeenSeq: ++overlayOrderSeqRef.current };
              needGapReload = true;
            }
          }
        }
        return next;
      });

      hydrateSnapFields(mergedSnap);
      setLoading(false);
      setRevalidating(false);
      setOptimisticTurn((prev) => (prev && prev.taskId === mergedSnap.taskId ? null : prev));
      setFetchError(null);
      if (needGapReload) scheduleGapReloadRef.current(mergedSnap.taskId);
    },
    [hydrateSnapFields]
  );

  const loadDetail = React.useCallback(
    async (targetId: string, silent = false, force = false) => {
      if (!targetId) return;
      if (inFlightTaskRef.current === targetId) {
        if (force) trailingRefreshTaskRef.current = targetId;
        return;
      }

      const reqSeq = ++loadDetailSeqRef.current;
      inFlightTaskRef.current = targetId;
      const hasVisibleSnap = detailRef.current?.taskId === targetId;
      if (!silent && !hasVisibleSnap) setLoading(true);
      else if (hasVisibleSnap) setRevalidating(true);

      try {
        const snap = await loadSubagentTaskCached(targetId, { workspace: workspaceRef.current, force });
        if (resolvedTaskIdRef.current !== targetId || reqSeq !== loadDetailSeqRef.current || snap.taskId !== targetId) {
          return;
        }
        applySnapshotAndReconcile(snap);
      } catch (err: any) {
        if (err?.name === 'AbortError' || resolvedTaskIdRef.current !== targetId || reqSeq !== loadDetailSeqRef.current) {
          return;
        }
        const waitingOptimistic =
          optimisticTaskIdRef.current === targetId || activeDirectTaskIdRef.current === targetId;
        if (!waitingOptimistic) setFetchError(String(err?.message || err || '加载子代理详情失败'));
      } finally {
        if (inFlightTaskRef.current === targetId) inFlightTaskRef.current = null;
        if (resolvedTaskIdRef.current === targetId && reqSeq === loadDetailSeqRef.current) {
          setLoading(false);
          setRevalidating(false);
        }
        if (trailingRefreshTaskRef.current === targetId) {
          trailingRefreshTaskRef.current = null;
          if (resolvedTaskIdRef.current === targetId) void loadDetailRef.current(targetId, true, true);
        }
      }
    },
    [applySnapshotAndReconcile]
  );

  const loadDetailRef = React.useRef(loadDetail);
  loadDetailRef.current = loadDetail;

  scheduleGapReloadRef.current = (targetId: string) => {
    if (gapReloadTimerRef.current !== null) return;
    gapReloadTimerRef.current = window.setTimeout(() => {
      gapReloadTimerRef.current = null;
      if (resolvedTaskIdRef.current === targetId) void loadDetailRef.current(targetId, true, true);
    }, 120);
  };

  const clearGapTimer = () => {
    if (gapReloadTimerRef.current !== null) {
      window.clearTimeout(gapReloadTimerRef.current);
      gapReloadTimerRef.current = null;
    }
  };

  const currentSnap = detail && detail.taskId === resolvedTaskId ? detail : null;
  const activeRole = activeSummary?.role ?? currentSnap?.role ?? optimisticTurn?.role ?? roleFilter;
  const isTranslator = currentSnap?.interactive === false || activeRole === 'translator';
  const isWaitingOptimistic = Boolean(optimisticTurn && optimisticTurn.taskId === resolvedTaskId);
  const isCurrentRunning =
    activeSummary?.status === 'running' ||
    currentSnap?.status === 'running' ||
    (Boolean(resolvedTaskId) && activeDirectSubagentTaskId === resolvedTaskId) ||
    isWaitingOptimistic;
  const isCurrentThinking = Boolean(activeSummary?.isThinking ?? currentSnap?.isThinking);
  const liveProgressSummary = activeSummary?.lastProgressSummary ?? currentSnap?.lastProgressSummary ?? null;
  const effectiveActivityState = activeSummary?.activityState ?? currentSnap?.activityState;
  const isSubagentCompacting = effectiveActivityState === 'compacting' || compactingSubagent;
  const queuedSubagentCompaction =
    activeSummary?.queuedCompaction ?? currentSnap?.queuedCompaction ?? localQueuedCompaction;
  const canQueueCurrent = Boolean(resolvedTaskId && !isTranslator && isCurrentRunning && !isWaitingOptimistic);
  const isBlockedByOtherTask = !isCurrentRunning && (isMainTurnRunning || Boolean(activeDirectSubagentTaskId));
  const isInputDisabled =
    isBlockedByOtherTask || isWaitingOptimistic || sending || (!canQueueCurrent && isSubagentCompacting);

  const {
    images,
    setImages,
    imageNotice,
    isDraggingImage,
    fileInputRef,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    handleFileChange,
    removeImage,
    clearImages,
  } = useImageAttachments(isInputDisabled);

  const appendDraftSafely = React.useCallback((restoredText: string) => {
    const cleaned = restoredText.trim();
    if (!cleaned) return;
    setDraft((prev) => (!prev.trim() ? cleaned : `${prev.trimEnd()}\n\n${cleaned}`));
    requestAnimationFrame(() => focusTextareaEnd(textareaRef.current));
  }, []);

  const handleRestoreDraftAndImages = React.useCallback(
    (_id: string, text: string, recalledImages?: ChatImageAttachment[]) => {
      if (text) appendDraftSafely(text);
      if (recalledImages && recalledImages.length > 0) {
        setImages((prev) => [...prev, ...recalledImages].slice(0, MAX_IMAGES_PER_MESSAGE));
      }
    },
    [appendDraftSafely, setImages]
  );

  const {
    busyItemId: queueBusyItemId,
    clearing: queueClearing,
    announcement: queueAnnouncement,
    setAnnouncement: setQueueAnnouncement,
    applyRestoredDraft,
    handleSwitchMode: handleSwitchQueueMode,
    handleRecallItem: handleRecallQueueItem,
    handleDeleteItem: handleDeleteQueueItem,
    handleClearAll: handleClearQueue,
    resetQueueUi,
  } = usePendingQueueController({
    setQueue: setPendingQueue,
    switchMode: (itemId, nextMode) => switchSubagentQueueItemMode(resolvedTaskIdRef.current!, itemId, nextMode),
    removeItem: (itemId) => removeSubagentQueueItem(resolvedTaskIdRef.current!, itemId),
    clearAll: () => clearSubagentQueue(resolvedTaskIdRef.current!),
    onRestoreText: handleRestoreDraftAndImages,
    onShowToast,
    onError: (_title, message) => setSendError(message),
    onBeforeAction: () => setSendError(null),
  });

  // Hydrate synchronously from client cache & fetch at most ONCE when switching resolvedTaskId
  React.useEffect(() => {
    clearGapTimer();
    inFlightTaskRef.current = null;
    trailingRefreshTaskRef.current = null;
    initialScrolledTaskRef.current = null;
    preBaselineBufferRef.current = {};
    missingSnapMsgRequestedRef.current = new Set();
    setOverlays({});
    resetQueueUi();
    setCompactingSubagent(false);
    setFetchError(null);
    setSendError(null);
    setIsAtBottom(true);

    if (!resolvedTaskId) {
      baselineReadyTaskRef.current = null;
      hydratedMessageIdsRef.current = new Set();
      lastStructuralKeyRef.current = null;
      hydrateSnapFields(null);
      setLoading(false);
      setRevalidating(false);
      return;
    }

    lastStructuralKeyRef.current = structuralSummaryKey || null;
    const cached = getCachedSubagentTask(resolvedTaskId, workspace);
    if (cached) {
      baselineReadyTaskRef.current = cached.taskId;
      hydratedMessageIdsRef.current = new Set((cached.messages ?? []).map((m) => m.id));
      hydrateSnapFields(cached);
      setLoading(false);
      if (!isSubagentTaskCacheFreshForSummary(cached, activeSummaryRef.current)) {
        void loadDetailRef.current(resolvedTaskId, true, false);
      } else {
        setRevalidating(false);
      }
    } else {
      baselineReadyTaskRef.current = null;
      hydratedMessageIdsRef.current = new Set();
      hydrateSnapFields(null);
      setRevalidating(false);
      void loadDetailRef.current(resolvedTaskId, false, false);
    }

    return clearGapTimer;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedTaskId, workspace]);

  React.useEffect(() => {
    if (!resolvedTaskId || !structuralSummaryKey || lastStructuralKeyRef.current === structuralSummaryKey) return;
    lastStructuralKeyRef.current = structuralSummaryKey;
    void loadDetailRef.current(resolvedTaskId, true, true);
  }, [resolvedTaskId, structuralSummaryKey]);

  React.useEffect(() => {
    if (!resolvedTaskId || !isWaitingOptimistic) return undefined;
    const timer = window.setInterval(
      () => void loadDetailRef.current(resolvedTaskId, true, true),
      350
    );
    return () => window.clearInterval(timer);
  }, [resolvedTaskId, isWaitingOptimistic]);

  React.useEffect(() => {
    if (sseReconnectSeq === lastReconnectSeqRef.current) return;
    lastReconnectSeqRef.current = sseReconnectSeq;
    if (resolvedTaskId) {
      void loadDetailRef.current(resolvedTaskId, true, true);
    }
  }, [resolvedTaskId, sseReconnectSeq]);

  React.useEffect(() => {
    if (!subscribeSubagentStream || !resolvedTaskId) return undefined;
    return subscribeSubagentStream((ev) => {
      if (ev.taskId !== resolvedTaskId || !ev.delta) return;
      const chunk = { seq: ev.seq, offset: ev.offset, endOffset: ev.endOffset, delta: ev.delta };
      if (baselineReadyTaskRef.current !== resolvedTaskId) {
        const cur = preBaselineBufferRef.current[ev.messageId] ?? { thinking: [], content: [] };
        preBaselineBufferRef.current[ev.messageId] = {
          thinking: ev.kind === 'thinking' ? [...cur.thinking, chunk] : cur.thinking,
          content: ev.kind === 'text' ? [...cur.content, chunk] : cur.content,
        };
        return;
      }

      let needReload = false;
      const snapMsg = detailRef.current?.messages?.find((m) => m.id === ev.messageId);
      if (!snapMsg && !missingSnapMsgRequestedRef.current.has(ev.messageId)) {
        missingSnapMsgRequestedRef.current.add(ev.messageId);
        needReload = true;
      }
      setOverlays((prev) => {
        const snapThinking = snapMsg?.thinking ?? '';
        const snapContent = snapMsg?.content ?? '';
        const base: LiveMessageOverlay = prev[ev.messageId] ?? {
          thinking: { text: snapThinking, offset: snapMsg?.thinkingOffset ?? snapThinking.length },
          content: { text: snapContent, offset: snapMsg?.contentOffset ?? snapContent.length },
          firstSeenSeq: ++overlayOrderSeqRef.current,
        };
        const fieldKey = ev.kind === 'thinking' ? 'thinking' : 'content';
        const applied = applyOffsetDeltaChunk(base[fieldKey], chunk, { allowLegacyAppend: true });
        if (applied.gapDetected) needReload = true;
        if (!applied.changed) return prev;
        return { ...prev, [ev.messageId]: { ...base, [fieldKey]: applied.next } };
      });
      if (needReload) scheduleGapReloadRef.current(resolvedTaskId);
    });
  }, [subscribeSubagentStream, resolvedTaskId]);

  React.useEffect(() => {
    if (!subscribeSubagentQueue || !resolvedTaskId) return undefined;
    return subscribeSubagentQueue((ev) => {
      if (ev.taskId === resolvedTaskId) setPendingQueue(ev.queue ?? EMPTY_PENDING_QUEUE);
    });
  }, [subscribeSubagentQueue, resolvedTaskId]);

  React.useEffect(() => {
    if (!subscribeSubagentQueueRestored || !resolvedTaskId) return undefined;
    return subscribeSubagentQueueRestored((ev) => {
      if (ev.taskId !== resolvedTaskId || !ev.restoredDraft) return;
      setPendingQueue(EMPTY_PENDING_QUEUE);
      applyRestoredDraft(ev.restoredDraft, ev.reason);
    });
  }, [subscribeSubagentQueueRestored, resolvedTaskId, applyRestoredDraft]);

  const snapMessageWindow: MessageWindowMeta | null = currentSnap?.messageWindow ?? null;
  const hasMoreMessages = Boolean(snapMessageWindow?.hasMore && (snapMessageWindow?.startIndex ?? 0) > 0);
  const remainingEarlierCount = hasMoreMessages ? (snapMessageWindow?.startIndex ?? 0) : 0;

  const handleLoadEarlierMessages = React.useCallback(async () => {
    const snap = detailRef.current;
    const win = snap?.messageWindow;
    if (
      loadingEarlierRef.current ||
      !resolvedTaskId ||
      !snap ||
      snap.taskId !== resolvedTaskId ||
      !win?.hasMore ||
      win.startIndex <= 0
    ) {
      return;
    }
    loadingEarlierRef.current = true;
    setIsLoadingEarlier(true);
    try {
      const olderSnap = await fetchSubagentTaskDetail(resolvedTaskId, undefined, {
        before: win.startIndex,
        limit: 60,
      });
      if (resolvedTaskIdRef.current !== resolvedTaskId || olderSnap.taskId !== resolvedTaskId) return;
      const scroller = scrollContainerRef.current;
      if (scroller) {
        pendingScrollRestoreRef.current = { prevHeight: scroller.scrollHeight, prevTop: scroller.scrollTop };
      }
      const olderMsgs = olderSnap.messages ?? [];
      for (const m of olderMsgs) {
        hydratedMessageIdsRef.current.add(m.id);
      }
      setDetail((prev) => {
        if (!prev || prev.taskId !== resolvedTaskId) return prev;
        const curMsgs = prev.messages ?? [];
        const existingIds = new Set(curMsgs.map((m) => m.id));
        const freshOlder = olderMsgs.filter((m) => !existingIds.has(m.id));
        const nextWin: MessageWindowMeta = olderSnap.messageWindow
          ? {
              totalCount: Math.max(prev.messageWindow?.totalCount ?? 0, olderSnap.messageWindow.totalCount),
              startIndex: Math.min(prev.messageWindow?.startIndex ?? win.startIndex, olderSnap.messageWindow.startIndex),
              endIndex: Math.max(prev.messageWindow?.endIndex ?? curMsgs.length, olderSnap.messageWindow.endIndex),
              hasMore: olderSnap.messageWindow.hasMore,
            }
          : {
              totalCount: curMsgs.length + freshOlder.length,
              startIndex: 0,
              endIndex: curMsgs.length + freshOlder.length,
              hasMore: false,
            };
        const updated: SubagentTaskSnapshot = {
          ...prev,
          messages: freshOlder.length > 0 ? [...freshOlder, ...curMsgs] : curMsgs,
          messageWindow: nextWin,
        };
        detailRef.current = updated;
        return updated;
      });
    } catch (err) {
      console.error('Failed to load earlier subagent messages:', err);
    } finally {
      loadingEarlierRef.current = false;
      setIsLoadingEarlier(false);
    }
  }, [resolvedTaskId]);

  React.useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return undefined;
    const handleScroll = () => {
      setIsAtBottom(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 96);
      if (scroller.scrollTop < 160 && hasMoreMessages && !loadingEarlierRef.current) {
        void handleLoadEarlierMessages();
      }
    };
    scroller.addEventListener('scroll', handleScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', handleScroll);
  }, [handleLoadEarlierMessages, hasMoreMessages]);

  const modelBlocksImages = images.length > 0 && modelSupportsImage === false;
  const hasDraft = draft.trim().length > 0 || images.length > 0;
  const canSubmitSubagent = hasDraft && !sending && !modelBlocksImages;

  const displayMessages = React.useMemo<DisplayEntry[]>(() => {
    if (currentSnap && currentSnap.interactive !== false && currentSnap.role !== 'translator') {
      return toDisplayMessages(currentSnap, overlays);
    }
    if (optimisticTurn && optimisticTurn.taskId === resolvedTaskId) {
      return [
        ...optimisticTurn.priorEntries,
        { origin: 'direct_user', turnTaskId: optimisticTurn.taskId, chatMessage: optimisticTurn.userMessage },
        {
          origin: undefined,
          turnTaskId: optimisticTurn.taskId,
          chatMessage: { id: `${optimisticTurn.taskId}-pending-a`, role: 'assistant', content: '', timestamp: '' },
        },
      ];
    }
    return [];
  }, [currentSnap, overlays, optimisticTurn, resolvedTaskId]);

  React.useLayoutEffect(() => {
    const restore = pendingScrollRestoreRef.current;
    const scroller = scrollContainerRef.current;
    if (!restore || !scroller) return;
    pendingScrollRestoreRef.current = null;
    const delta = scroller.scrollHeight - restore.prevHeight;
    scroller.scrollTop = Math.max(0, restore.prevTop + delta);
  }, [displayMessages.length]);

  React.useLayoutEffect(() => {
    if (!resolvedTaskId || displayMessages.length === 0 || initialScrolledTaskRef.current === resolvedTaskId) return;
    if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
    initialScrolledTaskRef.current = resolvedTaskId;
  }, [resolvedTaskId, displayMessages.length]);

  const lastEntry = displayMessages[displayMessages.length - 1]?.chatMessage;
  const streamTick = `${displayMessages.length}:${lastEntry?.thinking?.length ?? 0}:${lastEntry?.content.length ?? 0}:${lastEntry?.tools?.length ?? 0}`;
  React.useEffect(() => {
    if (isAtBottom && !pendingScrollRestoreRef.current) {
      bottomSentinelRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
    }
  }, [isAtBottom, streamTick]);

  React.useEffect(() => {
    if (!isCurrentRunning && !isMainTurnRunning) setStopping(false);
  }, [isCurrentRunning, isMainTurnRunning]);

  React.useEffect(() => {
    syncTextareaHeight(textareaRef.current);
  }, [draft]);

  const isStoppingActive = stopping || isStopping;

  const handleStopActive = async () => {
    if (isStoppingActive) return;
    setStopping(true);
    const abortSubagent = async (targetId: string) => {
      const restored = await onAbortSubagentTask!(targetId);
      if (restored?.text) applyRestoredDraft(restored, 'aborted');
      setOptimisticTurn((prev) => (prev && prev.taskId === targetId ? null : prev));
      void loadDetailRef.current(targetId, true, true);
    };
    try {
      if (resolvedTaskId && activeDirectSubagentTaskId === resolvedTaskId && onAbortSubagentTask) {
        await abortSubagent(resolvedTaskId);
      } else if (isMainTurnRunning) {
        await Promise.resolve(onAbortTurn());
        if (resolvedTaskId) void loadDetailRef.current(resolvedTaskId, true, true);
      } else if (resolvedTaskId && onAbortSubagentTask) {
        await abortSubagent(resolvedTaskId);
      } else {
        await Promise.resolve(onAbortTurn());
      }
    } finally {
      setStopping(false);
    }
  };

  const startNewDirectTurn = async (trimmed: string, attachedImages?: ChatImageAttachment[]) => {
    if (!resolvedTaskId || isTranslator) return;
    const priorSnapEntries = displayMessages;
    const hasImages = Boolean(attachedImages && attachedImages.length > 0);
    setSending(true);
    setSendError(null);
    try {
      const res = await sendSubagentMessage(resolvedTaskId, trimmed, attachedImages);
      setDraft('');
      clearImages();
      setOptimisticTurn({
        taskId: res.taskId,
        role: activeRole || 'role-checker',
        priorEntries: priorSnapEntries,
        userMessage: {
          id: `${res.taskId}-opt-u`,
          role: 'user',
          content: trimmed || (hasImages ? '请查看附带的图片并协助定位问题。' : ''),
          ...(hasImages ? { images: attachedImages } : {}),
          timestamp: new Date().toLocaleTimeString(),
        },
      });
      setIsAtBottom(true);
      onSelectTask(res.taskId);
    } catch (err: any) {
      setSendError(err instanceof Error ? err.message : '发送消息失败');
    } finally {
      setSending(false);
    }
  };

  const handleCompactSubagent = async (focus?: string) => {
    if (!resolvedTaskId || isTranslator || sending) return;
    const previousDraft = draft;
    setSending(true);
    setCompactingSubagent(!canQueueCurrent);
    setSendError(null);
    try {
      const res = await compactSubagent(resolvedTaskId, focus);
      setDraft('');
      if (res.status === 'queued') {
        const resolvedFocus = res.focus ?? focus;
        setLocalQueuedCompaction(resolvedFocus ? { focus: resolvedFocus } : {});
        setQueueAnnouncement('已排队：本轮结束后压缩上下文');
        onShowToast?.({
          tone: 'info',
          title: '已排队：本轮结束后压缩上下文',
          message: res.message || '将在子代理当前回合完成后自动执行上下文压缩。',
          durationMs: 4200,
        });
        void loadDetail(resolvedTaskId, true, true);
      } else if (res.status === 'noop') {
        onShowToast?.({
          tone: 'info',
          title: '当前对话较短，无需压缩',
          message: res.message || '子代理当前上下文较短，暂无需压缩。',
          durationMs: 4000,
        });
      } else if (res.status === 'compacted') {
        setLocalQueuedCompaction(null);
        void loadDetail(resolvedTaskId, true, true);
      }
    } catch (err: any) {
      setDraft(previousDraft);
      setSendError(err instanceof Error ? err.message : '压缩子代理上下文失败');
    } finally {
      setCompactingSubagent(false);
      setSending(false);
    }
  };

  const handleQueueSend = async (mode: QueuedMessageMode) => {
    if (!resolvedTaskId || isTranslator || !canQueueCurrent || sending || modelBlocksImages) return;
    const trimmed = draft.trim();
    const attachedImages = images.length > 0 ? [...images] : undefined;
    if (!trimmed && !attachedImages) return;
    const compactCmd = !attachedImages ? parseSlashCompactCommand(trimmed) : null;
    if (compactCmd) return handleCompactSubagent(compactCmd.focus);
    setSending(true);
    setSendError(null);
    try {
      const res = await enqueueSubagentMessage(resolvedTaskId, trimmed, mode, attachedImages);
      setPendingQueue(res.queue);
      setDraft('');
      clearImages();
      setQueueAnnouncement(mode === 'steer' ? '已加入子代理插话队列' : '已加入子代理排队队列');
    } catch (err: any) {
      if (err instanceof ApiRequestError && err.code === 'TASK_NOT_RUNNING' && !isMainTurnRunning && !activeDirectSubagentTaskId) {
        setSending(false);
        await startNewDirectTurn(trimmed, attachedImages);
        return;
      }
      setSendError(err instanceof Error ? err.message : '加入队列失败');
    } finally {
      setSending(false);
    }
  };

  const handleSendDirect = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!resolvedTaskId || isTranslator || isInputDisabled || modelBlocksImages) return;
    const trimmed = draft.trim();
    const attachedImages = images.length > 0 ? [...images] : undefined;
    if (!trimmed && !attachedImages) return;
    const compactCmd = !attachedImages ? parseSlashCompactCommand(trimmed) : null;
    if (compactCmd) return handleCompactSubagent(compactCmd.focus);
    if (canQueueCurrent) return handleQueueSend('steer');
    await startNewDirectTurn(trimmed, attachedImages);
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (canQueueCurrent) {
      e.preventDefault();
      void handleQueueSend(e.altKey ? 'followUp' : 'steer');
    } else if (!e.altKey) {
      e.preventDefault();
      void handleSendDirect();
    }
  };

  const primaryInfo = activeSummary ?? currentSnap;
  const activeThreadId = primaryInfo?.threadId ?? resolvedTaskId;
  const currentThreadTurnCount = threadGroups.find((g) => g.threadId === activeThreadId)?.turnCount ?? 1;
  const meta = primaryInfo
    ? statusMeta(primaryInfo.status, isCurrentThinking, compactingSubagent ? 'compacting' : primaryInfo.activityState)
    : null;
  const roleLabel = (activeRole && SUBAGENT_ROLE_LABELS[activeRole]) || null;
  const assistantDisplayLabel = roleLabel?.assistant || activeRole || 'Subagent';
  const streamingAssistantIdx =
    displayMessages.length > 0 && displayMessages[displayMessages.length - 1].chatMessage.role === 'assistant'
      ? displayMessages.length - 1
      : -1;

  const maxTools = activeSummary?.maxToolCalls ?? currentSnap?.maxToolCalls;
  const toolCount = activeSummary?.toolCallCount ?? currentSnap?.toolCallCount ?? 0;
  const maxStall = activeSummary?.maxStallCalls ?? currentSnap?.maxStallCalls;
  const stallCount = activeSummary?.callsSinceProgress ?? currentSnap?.callsSinceProgress;
  const isResumable = activeSummary?.resumable ?? currentSnap?.resumable;
  const compactionCount = activeSummary?.compactionCount ?? currentSnap?.compactionCount ?? 0;
  const subagentContextUsage = activeSummary?.contextUsage ?? currentSnap?.contextUsage ?? null;
  const subagentContextDisplay = React.useMemo(() => {
    if (!subagentContextUsage || subagentContextUsage.tokens === null) return null;
    const { tokens, contextWindow, percent, triggerTokens } = subagentContextUsage;
    const hasEffectiveTrigger =
      typeof triggerTokens === 'number' && Number.isFinite(triggerTokens) && triggerTokens > 0 && triggerTokens < contextWindow;
    if (hasEffectiveTrigger) {
      const triggerPct = Math.min(100, Math.max(0, (tokens / triggerTokens) * 100));
      return {
        label: `上下文 ${formatCompactionTokens(tokens)} / ${formatCompactionTokens(triggerTokens)} (${triggerPct.toFixed(0)}%)`,
        windowTag: `· 窗口 ${formatCompactionTokens(contextWindow)}`,
        title: `当前上下文 ${tokens.toLocaleString()} / 自动压缩触发线 ${triggerTokens.toLocaleString()}（模型物理窗口 ${contextWindow.toLocaleString()}）`,
      };
    }
    return {
      label: `上下文 ${formatCompactionTokens(tokens)} / ${formatCompactionTokens(contextWindow)}${
        percent !== null ? ` (${Math.round(percent)}%)` : ''
      }`,
      windowTag: null,
      title: `当前上下文 ${tokens.toLocaleString()} / 模型窗口 ${contextWindow.toLocaleString()}`,
    };
  }, [subagentContextUsage]);
  const artifacts = currentSnap?.artifacts ?? [];
  const pivotWarnings = currentSnap?.pivotWarnings ?? [];
  const otherRunningSameRole = React.useMemo(() => {
    if (!activeRole || isFollowingRole) return null;
    return (
      tasks.find(
        (t) =>
          t.role === activeRole &&
          t.status === 'running' &&
          t.taskId !== resolvedTaskId &&
          (!currentSessionId || !t.sessionId || t.sessionId === currentSessionId)
      ) ?? null
    );
  }, [activeRole, isFollowingRole, tasks, resolvedTaskId, currentSessionId]);

  return (
    <section
      aria-label="子代理详情与对话视图"
      className="pc-subagent-enter flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas/35"
    >
      <header className="relative shrink-0 border-b border-line bg-sheet/92 px-4 py-2.5 backdrop-blur-sm sm:px-6">
        {(loading || revalidating) && <div className="pc-subagent-hairline" aria-hidden="true" />}
        <div className="mx-auto flex w-full max-w-[49rem] flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={onBackToChat}
                className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-line-strong bg-surface-raised px-2.5 text-xs font-medium text-ink transition-colors hover:border-string hover:text-string-ink cursor-pointer"
              >
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                <span>返回主对话</span>
              </button>
              <span className="text-sm font-semibold text-ink">{roleLabel?.display || activeRole || 'Subagent'}</span>
              {meta && (
                <span className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium', meta.className)}>
                  {meta.icon === 'loader' && <PixelCupLoader className="text-string" />}
                  {meta.icon === 'ok' && <CheckCircle2 className="size-3" aria-hidden="true" />}
                  {meta.icon === 'warn' && <AlertTriangle className="size-3" aria-hidden="true" />}
                  {meta.icon === 'error' && <XCircle className="size-3" aria-hidden="true" />}
                  <span>{meta.label}</span>
                </span>
              )}
              {isResumable && !isTranslator && (
                <span
                  className="inline-flex items-center gap-1 rounded-full border border-string/30 bg-string-soft/70 px-2 py-0.5 text-[11px] font-medium text-string-ink"
                  title="子代理会话仍保留在热缓存池中，可无缝接续上下文"
                >
                  <Flame className="size-3" aria-hidden="true" />
                  <span>热缓存</span>
                </span>
              )}
              {queuedSubagentCompaction && !isSubagentCompacting && !isTranslator && (
                <span
                  className="inline-flex items-center gap-1 rounded-full border border-line bg-well px-2 py-0.5 text-[11px] font-medium text-ink-2"
                  title={
                    queuedSubagentCompaction.focus
                      ? `本轮结束后将压缩上下文：${queuedSubagentCompaction.focus}`
                      : '已排队：本轮结束后将自动执行 /compact'
                  }
                >
                  <Minimize2 className="size-3 text-string" aria-hidden="true" />
                  <span>已排队 /compact</span>
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {threadGroups.length > 0 && (
                <label className="flex items-center gap-1.5 text-xs text-ink-3">
                  <span className="sr-only">选择子代理会话线</span>
                  <select
                    aria-label="选择子代理会话线"
                    value={activeThreadId ?? ''}
                    onChange={(e) => {
                      const picked = threadGroups.find((g) => g.threadId === e.target.value);
                      if (picked) onSelectTask(picked.latestTask.taskId);
                    }}
                    className="h-8 max-w-[16rem] rounded-xl border border-line-strong bg-surface-raised px-2.5 text-xs text-ink focus:outline-none focus:ring-2 focus:ring-string/40"
                  >
                    {threadGroups.map((grp) => {
                      const t = grp.latestTask;
                      const m = statusMeta(t.status, t.isThinking, t.activityState);
                      const stageLabel = t.activityState === 'compacting' ? '压缩中' : m.label;
                      const turnLabel = grp.turnCount > 1 ? ` · ${grp.turnCount} 轮` : '';
                      return (
                        <option key={grp.threadId} value={grp.threadId}>
                          {t.role} · {stageLabel}
                          {turnLabel} · {t.taskSummary.slice(0, 26)}
                        </option>
                      );
                    })}
                  </select>
                </label>
              )}

              {otherRunningSameRole && onResumeFollowRole && (
                <button
                  type="button"
                  onClick={onResumeFollowRole}
                  className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-string/40 bg-string-soft px-2.5 text-xs font-medium text-string-ink transition-colors hover:bg-string/20 cursor-pointer"
                  title="切回自动跟随该角色最新运行中的分片"
                >
                  <span className="size-1.5 rounded-full bg-string animate-pulse" aria-hidden="true" />
                  <span>跟随运行中分片</span>
                </button>
              )}

              {resolvedTaskId && (
                <button
                  type="button"
                  onClick={() => void loadDetail(resolvedTaskId, false, true)}
                  disabled={loading || revalidating}
                  aria-label="刷新子代理详情"
                  className="inline-flex size-8 items-center justify-center rounded-xl border border-transparent text-ink-3 transition-colors hover:border-line-strong hover:bg-surface-raised hover:text-ink disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={cn('size-3.5', (loading || revalidating) && 'animate-spin')} aria-hidden="true" />
                </button>
              )}

              {(isCurrentRunning || isMainTurnRunning) && (
                <StopButton stopping={isStoppingActive} onClick={() => void handleStopActive()} />
              )}
            </div>
          </div>

          {primaryInfo && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-3">
              <span
                className="inline-flex items-center gap-1 rounded-md border border-line bg-well/75 px-1.5 py-0.5 font-mono text-ink-2"
                title="子代理当前使用的模型与思考强度"
              >
                <span>{(activeSummary?.model ?? currentSnap?.model) || '默认模型'}</span>
                <span className="text-ink-3/70" aria-hidden="true">·</span>
                <span>思考 {(activeSummary?.thinkingLevel ?? currentSnap?.thinkingLevel) || '默认'}</span>
              </span>
              <span>工具 {toolCount}{maxTools ? `/${maxTools}` : ''} 次</span>
              {maxStall !== undefined && stallCount !== undefined && <span>停滞 {stallCount}/{maxStall}</span>}
              {currentSnap && <span>Tokens {currentSnap.usage.totalTokens.toLocaleString()}</span>}
              {subagentContextDisplay && (
                <span className="font-mono tabular-nums" title={subagentContextDisplay.title}>
                  {subagentContextDisplay.label}
                  {subagentContextDisplay.windowTag && (
                    <span className="text-ink-3/75"> {subagentContextDisplay.windowTag}</span>
                  )}
                </span>
              )}
              {compactionCount > 0 && <span>已压缩 {compactionCount} 次</span>}
              <span className="inline-flex items-center gap-1 font-mono">
                <Clock className="size-3" aria-hidden="true" />
                {formatDuration(activeSummary?.durationMs ?? currentSnap?.durationMs)}
              </span>
              {currentThreadTurnCount > 1 && <span>共 {currentThreadTurnCount} 轮对话</span>}
              {currentSnap?.resumedFromTaskId && (
                <span className="font-mono">接续自 {currentSnap.resumedFromTaskId.slice(-8)}</span>
              )}
            </div>
          )}

          {(artifacts.length > 0 || pivotWarnings.length > 0) && (
            <div className="flex flex-wrap items-start gap-2 pt-0.5 text-xs">
              {artifacts.length > 0 && (
                <details className="rounded-lg border border-line bg-well/70 px-2.5 py-1 text-ink-2">
                  <summary className="cursor-pointer select-none font-medium text-ink">落盘产物 ({artifacts.length})</summary>
                  <ul className="mt-1.5 space-y-1 border-t border-line/70 pt-1.5 font-mono text-[11px]">
                    {artifacts.map((art) => (
                      <li key={art} className="flex items-center gap-1.5 break-all">
                        <FileCode2 className="size-3 shrink-0 text-string-ink" aria-hidden="true" />
                        <span>{art}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {pivotWarnings.length > 0 && (
                <details className="rounded-lg border border-warn/35 bg-warn-soft/50 px-2.5 py-1 text-warn">
                  <summary className="cursor-pointer select-none font-medium">拐点 / 熔断提醒 ({pivotWarnings.length})</summary>
                  <ul className="mt-1.5 space-y-1 border-t border-warn/25 pt-1.5 text-[11px] leading-5">
                    {pivotWarnings.map((w, idx) => (
                      <li key={`${idx}-${w.slice(0, 20)}`} className="whitespace-pre-wrap break-words">{w}</li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
        </div>
      </header>

      <div ref={scrollContainerRef} className="pc-stage-scroll pc-scroller min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[49rem] px-4 pt-5 pb-12 sm:px-6">
          {!resolvedTaskId && (
            <div className="rounded-2xl border border-dashed border-line-strong bg-surface-raised/60 p-8 text-center text-sm text-ink-3">
              当前工作区暂无子代理执行记录。在主对话中下达拆包、逆向或审校任务后，这里将实时呈现其思考与对话过程。
            </div>
          )}

          {fetchError && !currentSnap && (
            <div role="alert" className="mb-4 rounded-xl border border-danger/35 bg-danger-soft px-4 py-3 text-xs text-danger">
              {fetchError}
            </div>
          )}

          {resolvedTaskId && isTranslator && primaryInfo && (
            <div className="space-y-4">
              <div className="rounded-2xl border border-line bg-surface-raised p-4 text-xs leading-6 text-ink-2">
                <p className="font-medium text-ink">
                  Translator 为高吞吐批量翻译节点，界面仅展示轻量摘要与工具轨迹（不保存逐条对话全文）。
                </p>
                {(isCurrentRunning || liveProgressSummary) && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="mt-2.5 flex items-center gap-2 rounded-xl border border-line bg-well/75 px-3 py-2 text-xs text-ink"
                  >
                    {isCurrentRunning && <PixelCupLoader className="text-string" />}
                    <span className="font-mono">
                      {liveProgressSummary || (isCurrentThinking ? '模型思考中…' : '等待模型返回译文流…')}
                    </span>
                  </div>
                )}
                {currentSnap?.taskPrompt && (
                  <p className="mt-2 font-mono text-[11px] text-ink-3">{currentSnap.taskPrompt}</p>
                )}
                {(currentSnap?.error ?? activeSummary?.error) && (
                  <p className="mt-2 whitespace-pre-wrap text-danger">{currentSnap?.error ?? activeSummary?.error}</p>
                )}
              </div>
              {currentSnap && currentSnap.toolCalls.length > 0 && (
                <ToolCallGroup tools={currentSnap.toolCalls.map(mapSubagentToolToItem)} />
              )}
            </div>
          )}

          {resolvedTaskId && !isTranslator && (
            <>
              {loading && displayMessages.length === 0 ? (
                <div role="status" aria-live="polite" className="space-y-6 py-2">
                  {activeSummary?.taskSummary && (
                    <div className="flex flex-col items-end gap-1.5">
                      <span className="rounded-full border border-string/30 bg-string-soft/75 px-2 py-0.5 text-[10px] font-medium text-string-ink">
                        任务摘要
                      </span>
                      <div className="max-w-[min(82%,36rem)] rounded-[18px] bg-well/85 px-4 py-2.5 text-[0.9375rem] leading-6 text-ink/90">
                        {activeSummary.taskSummary}
                      </div>
                    </div>
                  )}
                  <div className="space-y-3 rounded-2xl border border-line/80 bg-surface-raised/65 p-4">
                    <div className="flex items-center gap-2 text-xs text-ink-3">
                      <PixelCupLoader className="text-string" />
                      <span>加载子代理对话历史…</span>
                    </div>
                    <div className="space-y-2 pt-1" aria-hidden="true">
                      <div className="pc-skeleton-bar h-3.5 w-3/4" />
                      <div className="pc-skeleton-bar h-3.5 w-11/12" />
                      <div className="pc-skeleton-bar h-3.5 w-1/2" />
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  <LoadEarlierBar
                    remainingCount={remainingEarlierCount}
                    loading={isLoadingEarlier}
                    onLoadEarlier={() => void handleLoadEarlierMessages()}
                  />
                  <div role="log" aria-label={`${assistantDisplayLabel} 对话记录`} className="space-y-7">
                    {displayMessages.map((entry, idx) => {
                      const isStreamingMsg = isCurrentRunning && !isSubagentCompacting && idx === streamingAssistantIdx;
                      const isMsgThinking = isStreamingMsg && isCurrentThinking;
                      const userBadge =
                        entry.chatMessage.role === 'user' && !entry.chatMessage.deliveryMode && entry.origin === 'delegated'
                          ? '主代理委派'
                          : undefined;
                      return (
                        <MessageItem
                          key={entry.chatMessage.id}
                          message={entry.chatMessage}
                          isStreaming={isStreamingMsg}
                          isThinking={isMsgThinking}
                          skipEntranceAnimation={hydratedMessageIdsRef.current.has(entry.chatMessage.id)}
                          statusLabel={
                            isMsgThinking ? '深度思考中…' : effectiveActivityState === 'running_tool' ? '执行工具中…' : '生成中…'
                          }
                          assistantLabel={assistantDisplayLabel}
                          userBadge={userBadge}
                          motionAllowed={motionAllowed}
                        />
                      );
                    })}
                  </div>
                </>
              )}

              {currentSnap && (currentSnap.status === 'error' || currentSnap.status === 'aborted') && currentSnap.error && (
                <div
                  role="alert"
                  className={cn(
                    'mt-5 flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs leading-5',
                    currentSnap.status === 'aborted'
                      ? 'border-warn/35 bg-warn-soft/60 text-warn'
                      : 'border-danger/35 bg-danger-soft text-danger'
                  )}
                >
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span className="whitespace-pre-wrap break-words">{currentSnap.error}</span>
                </div>
              )}
            </>
          )}

          <div ref={bottomSentinelRef} className="h-px" aria-hidden="true" />
        </div>

        {!isAtBottom && displayMessages.length > 0 && (
          <div className="pointer-events-none sticky bottom-3 flex justify-center">
            <button
              type="button"
              onClick={() => {
                setIsAtBottom(true);
                const scroller = scrollContainerRef.current;
                if (scroller) {
                  scroller.scrollTo({ top: scroller.scrollHeight, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
                } else {
                  bottomSentinelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
                }
              }}
              className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-surface-raised/95 px-3 py-1 text-xs font-medium text-ink shadow-[var(--shadow-card)] backdrop-blur-sm hover:border-string hover:text-string-ink cursor-pointer"
            >
              <ArrowDown className="size-3.5" aria-hidden="true" />
              <span>回到底部</span>
            </button>
          </div>
        )}
      </div>

      {resolvedTaskId && !isTranslator && (
        <div
          className="pc-composer-scrim shrink-0 px-3 pt-3 sm:px-6"
          style={{ paddingBottom: 'max(0.875rem, env(safe-area-inset-bottom, 0px))' }}
        >
          <form onSubmit={(e) => void handleSendDirect(e)} className="mx-auto w-full max-w-[49rem]">
            <PendingQueueTray
              queue={pendingQueue}
              timingHint={
                canQueueCurrent
                  ? {
                      text:
                        activeSummary?.activityState === 'running_tool'
                          ? '待当前工具安全完成后立即介入'
                          : '待当前推理步骤结束后立即介入',
                    }
                  : null
              }
              busyItemId={queueBusyItemId}
              clearing={queueClearing}
              statusAnnouncement={queueAnnouncement}
              onSwitchMode={(item, mode) => void handleSwitchQueueMode(item, mode)}
              onRecallItem={(item) => void handleRecallQueueItem(item)}
              onDeleteItem={(item) => void handleDeleteQueueItem(item)}
              onClearAll={() => void handleClearQueue()}
            />

            <CompactionStatusBanner isCompacting={isSubagentCompacting} queuedCompaction={queuedSubagentCompaction} />

            {sendError && (
              <div role="alert" className="mb-2 rounded-xl border border-danger/35 bg-danger-soft px-3 py-1.5 text-xs text-danger">
                {sendError}
              </div>
            )}

            <div
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={cn(
                'relative overflow-hidden rounded-2xl border bg-surface-raised/92 backdrop-blur-md transition-[border-color,box-shadow] shadow-[var(--shadow-float)]',
                isInputDisabled
                  ? 'border-line'
                  : isDraggingImage
                    ? 'border-string ring-2 ring-string/25'
                    : 'border-line-strong focus-within:border-string/65 focus-within:shadow-[0_0_0_3px_color-mix(in_oklab,var(--string)_14%,transparent),var(--shadow-float)]'
              )}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                className="visually-hidden"
                aria-hidden="true"
                tabIndex={-1}
                onChange={handleFileChange}
              />

              <ImageAttachmentStrip
                images={images}
                disabled={sending}
                modelSupportsImage={modelSupportsImage}
                onRemove={removeImage}
              />

              {imageNotice && (
                <div role="status" className="border-b border-line/60 bg-danger-soft/70 px-4 py-1.5 text-[11px] text-danger">
                  {imageNotice}
                </div>
              )}

              <textarea
                ref={textareaRef}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleTextareaKeyDown}
                onPaste={handlePaste}
                rows={1}
                disabled={isInputDisabled}
                aria-label={
                  canQueueCurrent ? `向运行中的 ${assistantDisplayLabel} 发送插话或排队指令` : `向 ${assistantDisplayLabel} 发送消息`
                }
                placeholder={
                  canQueueCurrent
                    ? `运行中可随时插话指导 ${assistantDisplayLabel}…（Enter 插话 · Alt+Enter 排队 · 可粘贴截图）`
                    : isSubagentCompacting
                      ? '压缩完成后可继续对话…'
                      : isBlockedByOtherTask
                        ? '其他对话或子代理正在运行中，请切换至运行中的视图插话或等待完成…'
                        : isWaitingOptimistic
                          ? '正在启动子代理会话…'
                          : `直接与 ${assistantDisplayLabel} 对话追问、补充截图/线索或输入 /compact 压缩上下文…`
                }
                className="pc-textarea block w-full bg-transparent px-4 pt-3 pb-1.5 text-[0.9375rem] leading-6 text-ink placeholder:text-ink-3 focus:outline-none disabled:cursor-not-allowed disabled:opacity-70"
              />

              <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1 text-[11px] text-ink-3">
                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isInputDisabled || images.length >= MAX_IMAGES_PER_MESSAGE}
                    aria-label="附加图片截图"
                    title={
                      images.length >= MAX_IMAGES_PER_MESSAGE
                        ? `最多附加 ${MAX_IMAGES_PER_MESSAGE} 张图片`
                        : '附加图片（支持 Ctrl+V 粘贴或拖拽上传）'
                    }
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-xl border border-line bg-well/75 text-ink-2 transition-colors hover:border-line-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                  >
                    <ImagePlus className="size-3.5" aria-hidden="true" />
                  </button>
                  <span className="min-w-0 truncate">
                    {canQueueCurrent
                      ? isMainTurnRunning
                        ? '插话直接作用于当前子代理（不中断运行中工具），完成后摘要回传主代理'
                        : 'Enter 插话 · Alt+Enter 排队（本步完成后无损介入，重置停滞计数）'
                      : isBlockedByOtherTask
                        ? '当前任务已结束；如需插话请切换至正在运行的对话'
                        : isResumable
                          ? '命中热缓存 · 回复后自动同步要点到主对话'
                          : '将自动摘要历史并接续新会话 · 回复后同步到主对话'}
                  </span>
                </div>

                <div className="ml-auto flex items-center gap-1.5">
                  {canQueueCurrent ? (
                    <>
                      <StopButton
                        stopping={isStoppingActive}
                        onClick={() => void handleStopActive()}
                        className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-danger"
                      />
                      <button
                        type="button"
                        disabled={!canSubmitSubagent}
                        onClick={() => void handleQueueSend('followUp')}
                        title="排队 Follow-up (Alt+Enter)：本轮完成后顺延执行"
                        aria-label={`排入 ${assistantDisplayLabel} 队尾`}
                        className="inline-flex h-8 items-center gap-1 rounded-xl border border-voice/35 bg-voice-soft px-2.5 text-xs font-medium text-voice transition-colors hover:border-voice/60 disabled:cursor-not-allowed disabled:border-line disabled:bg-well disabled:text-ink-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-voice cursor-pointer"
                      >
                        <ListEnd className="size-3.5" aria-hidden="true" />
                        <span>排队</span>
                      </button>
                      <button
                        type="submit"
                        disabled={!canSubmitSubagent}
                        title="插话 Steer (Enter)：当前步骤结束后立即介入"
                        aria-label={`向 ${assistantDisplayLabel} 发送实时插话`}
                        className="inline-flex h-8 items-center gap-1 rounded-xl bg-string px-3 text-xs font-medium text-on-string shadow-xs transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:border disabled:border-line disabled:bg-well disabled:text-ink-3 disabled:shadow-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-string cursor-pointer"
                      >
                        <CornerDownRight className="size-3.5" aria-hidden="true" />
                        <span>插话</span>
                      </button>
                    </>
                  ) : isBlockedByOtherTask || isWaitingOptimistic ? (
                    <StopButton stopping={isStoppingActive} onClick={() => void handleStopActive()} />
                  ) : (
                    <button
                      type="submit"
                      disabled={!canSubmitSubagent}
                      aria-label="发送给子代理"
                      className={cn(
                        'inline-flex size-8 items-center justify-center rounded-xl transition-colors cursor-pointer',
                        canSubmitSubagent ? 'bg-string text-on-string shadow-sm hover:bg-string/90' : 'bg-well text-ink-3 cursor-not-allowed'
                      )}
                    >
                      <ArrowUp className="size-4" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}

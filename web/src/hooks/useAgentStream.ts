import { useState, useEffect, useRef, useCallback, type MutableRefObject } from 'react';
import {
  ActiveTurnSnapshot,
  BatchProgressEvent,
  ChatFormRecord,
  ChatImageAttachment,
  CompactionMessageMeta,
  CompactionReason,
  CompactionSummaryInfo,
  getWorkspaceStreamUrl,
  LiveSmokeState,
  MessageWindowMeta,
  ModelsState,
  normalizeWorkspaceKey,
  PendingQueueState,
  QueuedCompactionInfo,
  QueuedMessageMode,
  RestoredDraftPayload,
  SessionHistoryState,
  SessionSummary,
  SessionTokenUsageSnapshot,
  SmokeConfigState,
  SubagentQueueRestoredEvent,
  SubagentQueueUpdatedEvent,
  SubagentStreamDeltaEvent,
  SubagentTaskSummary,
  ThinkingLevel,
  TranslatorConfigState,
  TurnPhase,
  WorkbenchTranslateJobState,
  WorkspaceState,
} from '@/lib/api.js';
import { EMPTY_PENDING_QUEUE } from './usePendingQueueController.js';

export interface ToolCallItem {
  callId?: string;
  tool: string;
  args?: any;
  result?: any;
  isError?: boolean;
  liveDeltaChars?: number;
  subagentTaskId?: string;
  subagentTaskIds?: string[];
  subagentRole?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'compaction';
  content: string;
  images?: ChatImageAttachment[];
  thinking?: string;
  tools?: ToolCallItem[];
  timestamp: string;
  error?: boolean;
  deliveryMode?: QueuedMessageMode;
  compaction?: CompactionMessageMeta;
}

export interface CompactionEndEvent {
  reason?: CompactionReason;
  status?: 'compacted' | 'noop' | 'aborted' | 'error';
  result?: CompactionSummaryInfo;
  error?: string;
}

export interface UseAgentStreamOptions {
  workspace?: string;
  onReconnect?: () => void;
  onBatchProgress?: (event?: BatchProgressEvent | null) => void;
  onSkillsUpdated?: (skills: string[]) => void;
  onSmokeConfigUpdated?: (config: SmokeConfigState) => void;
  onWorkspaceChanged?: (workspace: string) => void;
  onWorkspacesStatus?: (overview: WorkspaceState) => void;
  onSessionReady?: (sessionId: string | null) => void;
  onCompactionEnd?: (ev: CompactionEndEvent) => void;
  onWorkbenchTranslateState?: (job: WorkbenchTranslateJobState) => void;
}

export const MAX_SUBAGENT_TASKS = 80;

const normalizeQueueState = (raw: any): PendingQueueState => ({
  steering: Array.isArray(raw?.steering) ? raw.steering : [],
  followUp: Array.isArray(raw?.followUp) ? raw.followUp : [],
});

const indexChatForms = (forms: ChatFormRecord[]): Record<string, ChatFormRecord> => {
  const next: Record<string, ChatFormRecord> = {};
  for (const f of forms) if (f?.formId) next[f.formId] = f;
  return next;
};

const isToolPending = (t: ToolCallItem): boolean => t.result === undefined || t.result === null;

function dispatchListeners<T>(listeners: Set<(ev: T) => void>, ev: T): void {
  for (const listener of listeners) {
    try {
      listener(ev);
    } catch {
      // Isolate listener errors
    }
  }
}

function subscribeListener<T>(
  ref: MutableRefObject<Set<(ev: T) => void>>,
  listener: (ev: T) => void
): () => void {
  ref.current.add(listener);
  return () => {
    ref.current.delete(listener);
  };
}

export function toCompactionChatMessage(result: CompactionSummaryInfo): ChatMessage {
  const parsedDate = result.timestamp ? new Date(result.timestamp) : null;
  const timestamp =
    parsedDate && !Number.isNaN(parsedDate.getTime())
      ? parsedDate.toLocaleTimeString()
      : result.timestamp || '';
  return {
    id: result.id,
    role: 'compaction',
    content: result.summary || '',
    timestamp,
    compaction: {
      reason: result.reason,
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
      ...(result.focus ? { focus: result.focus } : {}),
      ...(result.checkpointPath ? { checkpointPath: result.checkpointPath } : {}),
    },
  };
}

export function appendCompactionMessageIfMissing(
  prev: ChatMessage[],
  result: CompactionSummaryInfo
): ChatMessage[] {
  if (!result?.id || prev.some((m) => m.id === result.id)) return prev;
  return [...prev, toCompactionChatMessage(result)];
}

export function shouldSkipEmptyTurnFinish(params: {
  aborted: boolean;
  hadCommittedSegment: boolean;
  thinking: string;
  response: string;
  toolsCount: number;
}): boolean {
  return (
    !params.aborted &&
    params.hadCommittedSegment &&
    !params.thinking &&
    !params.response &&
    params.toolsCount === 0
  );
}

export function parseSseJson<T = any>(raw: unknown): T | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function computeSessionHistoryFingerprint(state: SessionHistoryState): string {
  const msgs = Array.isArray(state.messages) ? state.messages : [];
  const last = msgs[msgs.length - 1];
  const lastTools = Array.isArray(last?.tools) ? last.tools : [];
  const lastTool = lastTools[lastTools.length - 1];
  return [
    normalizeWorkspaceKey(state.workspace),
    state.sessionId ?? '',
    msgs.length,
    msgs[0]?.id ?? '',
    last?.id ?? '',
    last?.content?.length ?? 0,
    last?.thinking?.length ?? 0,
    lastTools.length,
    lastTool && !isToolPending(lastTool) ? 1 : 0,
    state.isRunning ? 1 : 0,
    state.isCompacting ? 1 : 0,
    state.tokenUsage?.total?.totalTokens ?? -1,
    state.messageWindow?.startIndex ?? -1,
    state.messageWindow?.totalCount ?? -1,
    Array.isArray(state.subagentTasks) ? state.subagentTasks.length : 0,
    Array.isArray(state.chatForms) ? state.chatForms.length : 0,
  ].join('|');
}

export function upsertSubagentTaskList(
  prev: SubagentTaskSummary[],
  incoming: SubagentTaskSummary
): SubagentTaskSummary[] {
  const next = prev.filter((t) => t.taskId !== incoming.taskId);
  next.unshift(incoming);
  next.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return next.slice(0, MAX_SUBAGENT_TASKS);
}

export function useAgentStream(options?: UseAgentStreamOptions) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [messageWindow, setMessageWindow] = useState<MessageWindowMeta>({
    totalCount: 0,
    startIndex: 0,
    endIndex: 0,
    hasMore: false,
  });
  const [isStreaming, setIsStreaming] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const [queuedCompaction, setQueuedCompaction] = useState<QueuedCompactionInfo | null>(null);
  const [turnPhase, setTurnPhase] = useState<TurnPhase>('connecting');
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts?: number } | null>(null);
  const [currentThinking, setCurrentThinking] = useState('');
  const [currentResponse, setCurrentResponse] = useState('');
  const [currentTools, setCurrentTools] = useState<ToolCallItem[]>([]);
  const [pendingQueue, setPendingQueue] = useState<PendingQueueState>(EMPTY_PENDING_QUEUE);
  const [lastRestoredDraft, setLastRestoredDraft] = useState<RestoredDraftPayload | null>(null);
  const [subagentTasks, setSubagentTasks] = useState<SubagentTaskSummary[]>([]);
  const [activeDirectSubagentTaskId, setActiveDirectSubagentTaskId] = useState<string | null>(null);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const [latestThinkingLevel, setLatestThinkingLevel] = useState<ThinkingLevel | null>(null);
  const [latestModelsState, setLatestModelsState] = useState<ModelsState | null>(null);
  const [latestTranslatorConfig, setLatestTranslatorConfig] = useState<TranslatorConfigState | null>(null);
  const [latestSmokeConfig, setLatestSmokeConfig] = useState<SmokeConfigState | null>(null);
  const [translatorSyncStatus, setTranslatorSyncStatus] = useState<{
    seq?: number;
    phase: 'starting' | 'restarting' | 'ready' | 'error';
    status?: 'started' | 'restarted' | 'already_running' | 'skipped' | 'failed';
    message: string;
    concurrency?: number;
    version?: string;
    managedByPaperCup?: boolean;
  } | null>(null);
  const [latestSessionState, setLatestSessionState] = useState<SessionHistoryState | null>(null);
  const [latestSessionsList, setLatestSessionsList] = useState<{
    sessionId: string | null;
    sessions: SessionSummary[];
  } | null>(null);
  const [tokenUsage, setTokenUsage] = useState<SessionTokenUsageSnapshot | null>(null);
  const [chatForms, setChatForms] = useState<Record<string, ChatFormRecord>>({});
  const [liveSmokeState, setLiveSmokeState] = useState<LiveSmokeState | null>(null);

  const thinkingRef = useRef('');
  const responseRef = useRef('');
  const toolsRef = useRef<ToolCallItem[]>([]);
  const turnErroredRef = useRef(false);
  const segmentCommittedInTurnRef = useRef(false);
  const isStreamingRef = useRef(false);
  const activeSessionIdRef = useRef<string | null>(null);
  const lastHydratedWorkspaceRef = useRef<string | null>(null);
  const lastHydratedFingerprintRef = useRef<string | null>(null);
  const hasOpenedSseRef = useRef(false);
  const msgSeqRef = useRef(0);
  const subagentStreamListenersRef = useRef<Set<(ev: SubagentStreamDeltaEvent) => void>>(new Set());
  const subagentQueueListenersRef = useRef<Set<(ev: SubagentQueueUpdatedEvent) => void>>(new Set());
  const subagentQueueRestoredListenersRef = useRef<Set<(ev: SubagentQueueRestoredEvent) => void>>(new Set());
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const boundWorkspace = (options?.workspace || '').trim();

  const nextId = () => `${Date.now()}-${++msgSeqRef.current}`;

  const resetStreaming = useCallback(() => {
    thinkingRef.current = '';
    responseRef.current = '';
    toolsRef.current = [];
    setCurrentThinking('');
    setCurrentResponse('');
    setCurrentTools([]);
    setTurnPhase('connecting');
    setRetryInfo(null);
  }, []);

  const stopStreamingFlags = useCallback(() => {
    isStreamingRef.current = false;
    segmentCommittedInTurnRef.current = false;
    setIsStreaming(false);
    setIsThinking(false);
  }, []);

  const resetLiveSessionState = useCallback(
    (opts?: { clearMessages?: boolean; clearChatForms?: boolean; clearTokenUsage?: boolean; clearWorkspaceRef?: boolean }) => {
      lastHydratedFingerprintRef.current = null;
      if (opts?.clearWorkspaceRef) lastHydratedWorkspaceRef.current = null;
      turnErroredRef.current = false;
      stopStreamingFlags();
      setIsCompacting(false);
      setQueuedCompaction(null);
      setPendingQueue(EMPTY_PENDING_QUEUE);
      setActiveDirectSubagentTaskId(null);
      setSubagentTasks([]);
      if (opts?.clearMessages) {
        setMessages([]);
        setMessageWindow({ totalCount: 0, startIndex: 0, endIndex: 0, hasMore: false });
      }
      if (opts?.clearChatForms) setChatForms({});
      if (opts?.clearTokenUsage) setTokenUsage(null);
      resetStreaming();
    },
    [resetStreaming, stopStreamingFlags]
  );

  const applyActiveTurnSnapshot = useCallback((snapshot: ActiveTurnSnapshot) => {
    isStreamingRef.current = true;
    turnErroredRef.current = false;
    thinkingRef.current = snapshot.thinking || '';
    responseRef.current = snapshot.response || '';
    toolsRef.current = Array.isArray(snapshot.tools) ? snapshot.tools.map((t) => ({ ...t })) : [];
    const resolvedPhase: TurnPhase =
      snapshot.phase ??
      (snapshot.isThinking ? 'thinking' : snapshot.response ? 'generating' : 'connecting');
    setIsStreaming(true);
    setIsThinking(Boolean(snapshot.isThinking));
    setTurnPhase(resolvedPhase);
    setRetryInfo(
      resolvedPhase === 'retrying' && typeof snapshot.retryAttempt === 'number'
        ? {
            attempt: snapshot.retryAttempt,
            ...(typeof snapshot.retryMaxAttempts === 'number' ? { maxAttempts: snapshot.retryMaxAttempts } : {}),
          }
        : null
    );
    setCurrentThinking(thinkingRef.current);
    setCurrentResponse(responseRef.current);
    setCurrentTools([...toolsRef.current]);
    if (snapshot.model) setActiveModel(snapshot.model);
  }, []);

  const applyHydratedSession = useCallback(
    (data: SessionHistoryState, fromSse: boolean) => {
      activeSessionIdRef.current = data.sessionId ?? null;
      if (data.workspace) lastHydratedWorkspaceRef.current = normalizeWorkspaceKey(data.workspace);
      const fp = computeSessionHistoryFingerprint(data);
      const isDuplicate = fp === lastHydratedFingerprintRef.current;
      if (fromSse) {
        turnErroredRef.current = false;
        segmentCommittedInTurnRef.current = false;
        isStreamingRef.current = Boolean(data.isRunning);
      }
      if (!isDuplicate) {
        lastHydratedFingerprintRef.current = fp;
        if (fromSse) {
          setIsStreaming(Boolean(data.isRunning));
          setIsThinking(Boolean(data.activeTurn?.isThinking));
        }
        setIsCompacting(Boolean(data.isCompacting));
        setQueuedCompaction(data.queuedCompaction ?? null);
        setActiveDirectSubagentTaskId(data.activeDirectSubagentTaskId ?? null);
        if (Array.isArray(data.subagentTasks)) {
          setSubagentTasks(data.subagentTasks.slice(0, MAX_SUBAGENT_TASKS));
        }
        if (data.tokenUsage) setTokenUsage(data.tokenUsage);
        if (Array.isArray(data.chatForms)) setChatForms(indexChatForms(data.chatForms));
        else if (!fromSse) setChatForms({});
        setPendingQueue(
          (fromSse || data.isRunning) && data.pendingQueue
            ? normalizeQueueState(data.pendingQueue)
            : EMPTY_PENDING_QUEUE
        );
        if (data.isRunning && data.activeTurn) {
          applyActiveTurnSnapshot(data.activeTurn);
        } else {
          if (!fromSse) stopStreamingFlags();
          resetStreaming();
        }
        if (Array.isArray(data.messages)) {
          setMessages(data.messages);
          setMessageWindow(
            data.messageWindow ?? {
              totalCount: data.messages.length,
              startIndex: 0,
              endIndex: data.messages.length,
              hasMore: false,
            }
          );
        } else if (!fromSse) {
          setMessages([]);
          setMessageWindow({ totalCount: 0, startIndex: 0, endIndex: 0, hasMore: false });
        }
      }
      if (fromSse && Array.isArray(data.sessions)) setLatestSessionState(data);
    },
    [applyActiveTurnSnapshot, resetStreaming, stopStreamingFlags]
  );

  useEffect(() => {
    if (!boundWorkspace) return undefined;

    let disposed = false;
    const boundWsKey = normalizeWorkspaceKey(boundWorkspace);
    const alreadyHydratedForWorkspace =
      Boolean(boundWsKey) && lastHydratedWorkspaceRef.current === boundWsKey;

    hasOpenedSseRef.current = false;
    setLatestSessionState(null);
    setLatestSessionsList(null);

    if (!alreadyHydratedForWorkspace) {
      activeSessionIdRef.current = null;
      resetLiveSessionState({ clearChatForms: true });
    }

    const es = new EventSource(getWorkspaceStreamUrl(boundWorkspace));
    let receivedInitialSync = false;

    const onJson = <T = any>(
      eventName: string,
      handler: (data: T) => void,
      opts?: { checkDisposed?: boolean; allowEmpty?: boolean }
    ) => {
      es.addEventListener(eventName, (e) => {
        if (opts?.checkDisposed && disposed) return;
        const data = parseSseJson<T>(e.data);
        if (!data && !opts?.allowEmpty) return;
        handler(data as T);
      });
    };

    const appendUniqueMessage = (msg: ChatMessage) => {
      lastHydratedFingerprintRef.current = null;
      setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
    };

    const commitTurnMessage = (content: string, isError = false) => {
      const finalThinking = thinkingRef.current;
      const finalTools = toolsRef.current;
      lastHydratedFingerprintRef.current = null;
      setMessages((prev) => [
        ...prev,
        {
          id: nextId(),
          role: 'assistant',
          content,
          thinking: finalThinking || undefined,
          tools: finalTools.length > 0 ? [...finalTools] : undefined,
          timestamp: new Date().toLocaleTimeString(),
          ...(isError ? { error: true } : {}),
        },
      ]);
      resetStreaming();
    };

    es.onopen = () => {
      if (disposed) return;
      if (hasOpenedSseRef.current) optionsRef.current?.onReconnect?.();
      else hasOpenedSseRef.current = true;
    };

    onJson<WorkspaceState>('workspaces_status', (data) => {
      if (typeof data.active === 'string') optionsRef.current?.onWorkspacesStatus?.(data);
    }, { checkDisposed: true });

    onJson('sync_state', (data) => {
      if ('sessionId' in data) {
        activeSessionIdRef.current = typeof data.sessionId === 'string' ? data.sessionId : null;
      }
      if (Array.isArray(data.subagentTasks)) {
        setSubagentTasks((data.subagentTasks as SubagentTaskSummary[]).slice(0, MAX_SUBAGENT_TASKS));
      }
      if ('activeDirectSubagentTaskId' in data) {
        setActiveDirectSubagentTaskId(data.activeDirectSubagentTaskId ?? null);
      }
      if (data.tokenUsage) setTokenUsage(data.tokenUsage as SessionTokenUsageSnapshot);
      if (Array.isArray(data.chatForms)) setChatForms(indexChatForms(data.chatForms as ChatFormRecord[]));
      if (data.pendingQueue) setPendingQueue(normalizeQueueState(data.pendingQueue));
      else if (data.isRunning === false) setPendingQueue(EMPTY_PENDING_QUEUE);
      if (typeof data.isCompacting === 'boolean') setIsCompacting(data.isCompacting);
      if ('queuedCompaction' in data) setQueuedCompaction(data.queuedCompaction ?? null);
      else if (data.isRunning === false) setQueuedCompaction(null);

      const isInitialSyncForConnection = !receivedInitialSync;
      receivedInitialSync = true;
      if (data.isRunning && data.activeTurn) {
        applyActiveTurnSnapshot(data.activeTurn as ActiveTurnSnapshot);
      } else if (data.isRunning === false && isStreamingRef.current) {
        stopStreamingFlags();
        resetStreaming();
        if (!isInitialSyncForConnection) optionsRef.current?.onReconnect?.();
      }
    }, { checkDisposed: true });

    onJson<{ reason?: CompactionReason } | null>('compaction_start', (data) => {
      setIsCompacting(true);
      if (data?.reason === 'manual') setQueuedCompaction(null);
    }, { allowEmpty: true });

    onJson<CompactionEndEvent | null>('compaction_end', (data) => {
      setIsCompacting(false);
      if (data?.status === 'compacted' && data.result) {
        if (isStreamingRef.current && !thinkingRef.current && !responseRef.current && toolsRef.current.length === 0) {
          segmentCommittedInTurnRef.current = true;
        }
        lastHydratedFingerprintRef.current = null;
        setMessages((prev) => appendCompactionMessageIfMissing(prev, data.result!));
      }
      if (data) optionsRef.current?.onCompactionEnd?.(data);
    }, { allowEmpty: true });

    onJson<{ queued?: boolean; focus?: string }>('compaction_queued', (data) => {
      setQueuedCompaction(data.queued ? (data.focus ? { focus: data.focus } : {}) : null);
    });

    onJson<ChatFormRecord>('chat_form_updated', (form) => {
      if (form.formId) setChatForms((prev) => ({ ...prev, [form.formId]: form }));
    });

    onJson('turn_queue_updated', (data) => setPendingQueue(normalizeQueueState(data)));

    onJson('turn_segment_commit', (data) => {
      const committed = data.message as ChatMessage | undefined;
      if (committed?.role === 'assistant') {
        segmentCommittedInTurnRef.current = true;
        appendUniqueMessage(committed);
      }
      setIsThinking(false);
      resetStreaming();
    });

    onJson('turn_user_injected', (data) => {
      const injected = data.message as ChatMessage | undefined;
      if (injected?.role === 'user' && (injected.content || injected.images?.length)) {
        segmentCommittedInTurnRef.current = false;
        appendUniqueMessage(injected);
      }
    });

    onJson<SubagentQueueUpdatedEvent>('subagent_queue_updated', (ev) => {
      if (ev.taskId && ev.queue) dispatchListeners(subagentQueueListenersRef.current, ev);
    });
    onJson<SubagentQueueRestoredEvent>('subagent_queue_restored', (ev) => {
      if (ev.taskId && ev.restoredDraft) dispatchListeners(subagentQueueRestoredListenersRef.current, ev);
    });
    onJson<SubagentStreamDeltaEvent>('subagent_stream_delta', (ev) => {
      if (ev.taskId && ev.messageId) dispatchListeners(subagentStreamListenersRef.current, ev);
    });

    onJson<SubagentTaskSummary>('subagent_task_updated', (summary) => {
      if (!summary.taskId) return;
      if (summary.sessionId && activeSessionIdRef.current && summary.sessionId !== activeSessionIdRef.current) {
        return;
      }
      setSubagentTasks((prev) => upsertSubagentTaskList(prev, summary));
      if (summary.parentCallId) {
        const idx = toolsRef.current.findIndex((t) => t.callId === summary.parentCallId);
        if (idx !== -1) {
          toolsRef.current = toolsRef.current.map((t, i) => {
            if (i !== idx) return t;
            const nextIds = t.subagentTaskIds ? [...t.subagentTaskIds] : [];
            if (!nextIds.includes(summary.taskId)) nextIds.push(summary.taskId);
            return {
              ...t,
              subagentRole: summary.role,
              subagentTaskId: summary.taskId,
              ...(t.tool !== 'delegate_task' ? { subagentTaskIds: nextIds } : {}),
            };
          });
          setCurrentTools([...toolsRef.current]);
        }
      }
    });

    onJson('model_changed', (data) => {
      if (typeof data.model === 'string' && data.model) setActiveModel(data.model);
      else if (data.model === null) setActiveModel(null);
    });

    onJson('thinking_changed', (data) => {
      if (typeof data.thinkingLevel === 'string' && data.thinkingLevel) {
        setLatestThinkingLevel(data.thinkingLevel as ThinkingLevel);
      }
    });

    onJson('models_updated', (data) => {
      if (Array.isArray(data.models)) setLatestModelsState(data as ModelsState);
    });

    onJson('translator_config_updated', (data) => {
      if (data.global && data.effective) setLatestTranslatorConfig(data as TranslatorConfigState);
    });

    onJson('translator_sync_status', (data) => {
      if (
        (data.phase === 'starting' || data.phase === 'restarting' || data.phase === 'ready' || data.phase === 'error') &&
        typeof data.message === 'string'
      ) {
        setTranslatorSyncStatus({
          ...(typeof data.seq === 'number' ? { seq: data.seq } : {}),
          phase: data.phase,
          ...(typeof data.status === 'string' ? { status: data.status } : {}),
          message: data.message,
          ...(typeof data.concurrency === 'number' ? { concurrency: data.concurrency } : {}),
          ...(typeof data.version === 'string' && data.version ? { version: data.version } : {}),
          ...(typeof data.managedByPaperCup === 'boolean' ? { managedByPaperCup: data.managedByPaperCup } : {}),
        });
      }
    });

    onJson<BatchProgressEvent | null>('batch_progress', (data) => {
      optionsRef.current?.onBatchProgress?.(data ?? null);
    }, { allowEmpty: true });

    onJson<WorkbenchTranslateJobState>('workbench_translate_state', (data) => {
      optionsRef.current?.onWorkbenchTranslateState?.(data);
    });

    onJson<{ skills?: unknown } | null>('skills_updated', (data) => {
      optionsRef.current?.onSkillsUpdated?.(Array.isArray(data?.skills) ? data.skills.map(String) : []);
    }, { allowEmpty: true });

    onJson<SmokeConfigState>('smoke_config_updated', (data) => {
      if (data.global && data.effective) {
        setLatestSmokeConfig(data);
        optionsRef.current?.onSmokeConfigUpdated?.(data);
      }
    });

    onJson<{ workspace?: unknown }>('workspace_changed', (data) => {
      if (!boundWorkspace && typeof data.workspace === 'string' && data.workspace) {
        optionsRef.current?.onWorkspaceChanged?.(data.workspace);
      }
    });

    onJson<{ sessionId?: unknown } | null>('session_ready', (data) => {
      const sid = typeof data?.sessionId === 'string' ? data.sessionId : null;
      if (sid !== null) activeSessionIdRef.current = sid;
      optionsRef.current?.onSessionReady?.(sid);
    }, { allowEmpty: true });

    onJson<SessionTokenUsageSnapshot>('token_usage', (data) => {
      if (typeof data === 'object' && data.total) setTokenUsage(data);
    });

    onJson<LiveSmokeState>('smoke_live_state', (data) => {
      if (typeof data === 'object' && typeof data.status === 'string') setLiveSmokeState(data);
    });

    onJson<SessionHistoryState>('session_changed', (data) => {
      if (data.workspace && boundWsKey && normalizeWorkspaceKey(data.workspace) !== boundWsKey) return;
      applyHydratedSession(data, true);
    }, { checkDisposed: true });

    onJson<{ sessionId?: unknown; sessions?: SessionSummary[] }>('sessions_updated', (data) => {
      if (!Array.isArray(data.sessions)) return;
      const sid = typeof data.sessionId === 'string' ? data.sessionId : null;
      if (sid !== null) activeSessionIdRef.current = sid;
      setLatestSessionsList({ sessionId: sid, sessions: data.sessions });
    }, { checkDisposed: true });

    onJson<{ sessionId?: unknown } | null>('session_reset', (data) => {
      resetLiveSessionState({ clearMessages: true });
      const resetSid = typeof data?.sessionId === 'string' ? data.sessionId : null;
      activeSessionIdRef.current = resetSid;
      setTokenUsage((prev) => (resetSid && prev?.sessionId === resetSid ? prev : null));
    }, { checkDisposed: true, allowEmpty: true });

    onJson<any>('turn_started', (data) => {
      turnErroredRef.current = false;
      segmentCommittedInTurnRef.current = false;
      isStreamingRef.current = true;
      setIsStreaming(true);
      setIsThinking(false);
      setPendingQueue(EMPTY_PENDING_QUEUE);
      if (typeof data?.model === 'string' && data.model) setActiveModel(data.model);
      resetStreaming();
    }, { allowEmpty: true });

    onJson<any>('turn_retry', (data) => {
      setIsThinking(false);
      setTurnPhase('retrying');
      const attempt = typeof data?.attempt === 'number' ? data.attempt : 1;
      const maxAttempts = typeof data?.maxAttempts === 'number' ? data.maxAttempts : undefined;
      setRetryInfo({ attempt, ...(maxAttempts !== undefined ? { maxAttempts } : {}) });
    }, { allowEmpty: true });

    onJson<{ delta?: unknown }>('thinking_delta', (data) => {
      if (typeof data.delta !== 'string') return;
      setIsThinking(true);
      setTurnPhase('thinking');
      setRetryInfo(null);
      thinkingRef.current += data.delta;
      setCurrentThinking(thinkingRef.current);
    });

    onJson<{ delta?: unknown }>('text_delta', (data) => {
      if (typeof data.delta !== 'string') return;
      setIsThinking(false);
      setTurnPhase('generating');
      setRetryInfo(null);
      responseRef.current += data.delta;
      setCurrentResponse(responseRef.current);
    });

    onJson('subagent_delta', (data) => {
      const deltaLen = typeof data.delta === 'string' ? data.delta.length : 0;
      if (!deltaLen) return;
      const callId = typeof data.callId === 'string' && data.callId ? data.callId : undefined;
      const idx = callId
        ? toolsRef.current.findIndex((t) => t.callId === callId)
        : toolsRef.current.findIndex((t) => t.tool === 'delegate_task' && isToolPending(t));
      if (idx !== -1) {
        toolsRef.current = toolsRef.current.map((t, i) =>
          i === idx ? { ...t, liveDeltaChars: (t.liveDeltaChars ?? 0) + deltaLen } : t
        );
        setCurrentTools([...toolsRef.current]);
      }
    });

    onJson('tool_start', (data) => {
      if (typeof data.tool !== 'string') return;
      setIsThinking(false);
      setTurnPhase('tool');
      setRetryInfo(null);
      toolsRef.current = [
        ...toolsRef.current,
        {
          ...(typeof data.callId === 'string' && data.callId ? { callId: data.callId } : {}),
          tool: data.tool,
          args: data.args,
          ...(typeof data.subagentRole === 'string' ? { subagentRole: data.subagentRole } : {}),
        },
      ];
      setCurrentTools([...toolsRef.current]);
    });

    onJson('tool_end', (data) => {
      const callId = typeof data.callId === 'string' && data.callId ? data.callId : undefined;
      let pendingIdx = callId
        ? toolsRef.current.findIndex((t) => t.callId === callId && isToolPending(t))
        : -1;
      if (pendingIdx === -1) {
        pendingIdx = toolsRef.current.findIndex((t) => t.tool === data.tool && isToolPending(t));
      }
      if (pendingIdx !== -1) {
        toolsRef.current = toolsRef.current.map((t, idx) =>
          idx === pendingIdx
            ? {
                ...t,
                result: data.result,
                isError: Boolean(data.isError),
                ...(typeof data.subagentTaskId === 'string' ? { subagentTaskId: data.subagentTaskId } : {}),
                ...(Array.isArray(data.subagentTaskIds) ? { subagentTaskIds: data.subagentTaskIds } : {}),
                ...(typeof data.subagentRole === 'string' ? { subagentRole: data.subagentRole } : {}),
              }
            : t
        );
      }
      setCurrentTools([...toolsRef.current]);
      if (!toolsRef.current.some(isToolPending) && isStreamingRef.current) setTurnPhase('thinking');
    });

    onJson<any>('turn_finished', (parsed) => {
      const hadCommittedSegment = segmentCommittedInTurnRef.current;
      stopStreamingFlags();
      setPendingQueue(EMPTY_PENDING_QUEUE);
      if (parsed?.restoredDraft?.text) setLastRestoredDraft(parsed.restoredDraft as RestoredDraftPayload);
      if (turnErroredRef.current) {
        turnErroredRef.current = false;
        resetStreaming();
        return;
      }
      const aborted = parsed?.status === 'aborted';
      const finalResponse = responseRef.current;
      if (
        shouldSkipEmptyTurnFinish({
          aborted,
          hadCommittedSegment,
          thinking: thinkingRef.current,
          response: finalResponse,
          toolsCount: toolsRef.current.length,
        })
      ) {
        resetStreaming();
        return;
      }
      commitTurnMessage(
        aborted
          ? finalResponse
            ? `${finalResponse}\n\n*(已手动中止)*`
            : '已中止任务。'
          : finalResponse || '已完成任务。'
      );
    }, { allowEmpty: true });

    onJson<any>('turn_error', (data) => {
      turnErroredRef.current = true;
      stopStreamingFlags();
      setPendingQueue(EMPTY_PENDING_QUEUE);
      if (data?.restoredDraft?.text) setLastRestoredDraft(data.restoredDraft as RestoredDraftPayload);
      const errNotice = `执行出错: ${data?.message || '未知错误'}`;
      commitTurnMessage(responseRef.current ? `${responseRef.current}\n\n${errNotice}` : errNotice, true);
    }, { allowEmpty: true });

    return () => {
      disposed = true;
      es.close();
    };
  }, [boundWorkspace, applyActiveTurnSnapshot, applyHydratedSession, resetLiveSessionState, resetStreaming, stopStreamingFlags]);

  const addUserMessage = useCallback((prompt: string, images?: ChatImageAttachment[]): string => {
    const id = nextId();
    lastHydratedFingerprintRef.current = null;
    setMessages((prev) => [
      ...prev,
      {
        id,
        role: 'user',
        content: prompt,
        ...(images && images.length > 0 ? { images } : {}),
        timestamp: new Date().toLocaleTimeString(),
      },
    ]);
    return id;
  }, []);

  const removeMessage = useCallback((id: string) => {
    lastHydratedFingerprintRef.current = null;
    setMessages((prev) => prev.filter((m) => m.id !== id));
  }, []);

  const addErrorMessage = useCallback((message: string) => {
    lastHydratedFingerprintRef.current = null;
    setMessages((prev) => [
      ...prev,
      {
        id: nextId(),
        role: 'assistant',
        content: `请求失败: ${message}`,
        timestamp: new Date().toLocaleTimeString(),
        error: true,
      },
    ]);
  }, []);

  const clearSessionForSwitch = useCallback(() => {
    activeSessionIdRef.current = null;
    resetLiveSessionState({
      clearMessages: true,
      clearChatForms: true,
      clearTokenUsage: true,
      clearWorkspaceRef: true,
    });
  }, [resetLiveSessionState]);

  const prependEarlierMessages = useCallback(
    (older: ChatMessage[], nextWindow?: MessageWindowMeta) => {
      if (older.length > 0) {
        setMessages((prev) => {
          const existingIds = new Set(prev.map((m) => m.id));
          const freshOlder = older.filter((m) => !existingIds.has(m.id));
          return freshOlder.length > 0 ? [...freshOlder, ...prev] : prev;
        });
      }
      if (nextWindow) {
        setMessageWindow((prev) => ({
          totalCount: Math.max(prev.totalCount, nextWindow.totalCount),
          startIndex: Math.min(prev.startIndex, nextWindow.startIndex),
          endIndex: Math.max(prev.endIndex, nextWindow.endIndex),
          hasMore: nextWindow.hasMore,
        }));
      }
    },
    []
  );

  const hydrateSessionState = useCallback(
    (state: SessionHistoryState) => applyHydratedSession(state, false),
    [applyHydratedSession]
  );

  const subscribeSubagentStream = useCallback(
    (listener: (ev: SubagentStreamDeltaEvent) => void) => subscribeListener(subagentStreamListenersRef, listener),
    []
  );
  const subscribeSubagentQueue = useCallback(
    (listener: (ev: SubagentQueueUpdatedEvent) => void) => subscribeListener(subagentQueueListenersRef, listener),
    []
  );
  const subscribeSubagentQueueRestored = useCallback(
    (listener: (ev: SubagentQueueRestoredEvent) => void) =>
      subscribeListener(subagentQueueRestoredListenersRef, listener),
    []
  );
  const upsertChatForm = useCallback((form: ChatFormRecord) => {
    if (form?.formId) setChatForms((prev) => ({ ...prev, [form.formId]: form }));
  }, []);
  const appendCompactionResult = useCallback((result: CompactionSummaryInfo) => {
    setMessages((prev) => appendCompactionMessageIfMissing(prev, result));
  }, []);
  const applyTokenUsage = useCallback((nextUsage: SessionTokenUsageSnapshot) => setTokenUsage(nextUsage), []);

  return {
    messages,
    messageWindow,
    prependEarlierMessages,
    isStreaming,
    isThinking,
    isCompacting,
    queuedCompaction,
    setQueuedCompaction,
    turnPhase,
    retryInfo,
    currentThinking,
    currentResponse,
    currentTools,
    pendingQueue,
    setPendingQueue,
    lastRestoredDraft,
    subagentTasks,
    activeDirectSubagentTaskId,
    activeModel,
    latestThinkingLevel,
    latestModelsState,
    latestTranslatorConfig,
    latestSmokeConfig,
    translatorSyncStatus,
    latestSessionState,
    latestSessionsList,
    tokenUsage,
    applyTokenUsage,
    liveSmokeState,
    setLiveSmokeState,
    chatForms,
    upsertChatForm,
    appendCompactionResult,
    hydrateSessionState,
    clearSessionForSwitch,
    subscribeSubagentStream,
    subscribeSubagentQueue,
    subscribeSubagentQueueRestored,
    addUserMessage,
    removeMessage,
    addErrorMessage,
  };
}

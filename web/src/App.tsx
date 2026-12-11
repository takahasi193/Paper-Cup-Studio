import * as React from 'react';
import { ArrowDown } from 'lucide-react';
import { PixelCupLoader } from '@/components/brand/PixelCupLoader.js';
import { Composer, type DraftInjectionRequest } from '@/components/chat/Composer.js';
import { EmptyState } from '@/components/chat/EmptyState.js';
import { LoadEarlierBar } from '@/components/chat/LoadEarlierBar.js';
import { MessageItem } from '@/components/chat/MessageItem.js';
import { PendingQueueTimingHint } from '@/components/chat/PendingQueueTray.js';
import { ApiKeyDialog } from '@/components/dialogs/ApiKeyDialog.js';
import { ConfirmDialog } from '@/components/dialogs/ConfirmDialog.js';
import { SettingsDialog } from '@/components/dialogs/SettingsDialog.js';
import { WorkspaceDialog } from '@/components/dialogs/WorkspaceDialog.js';
import { EngineeringPanel } from '@/components/engineering/EngineeringPanel.js';
import { SmokeViewportPanel } from '@/components/smoke/SmokeViewportPanel.js';
import { Sidebar } from '@/components/layout/Sidebar.js';
import { TopBar } from '@/components/layout/TopBar.js';
import { SubagentTaskView } from '@/components/subagent/SubagentTaskView.js';
import { Drawer } from '@/components/ui/Drawer.js';
import { ToastRegion } from '@/components/ui/ToastRegion.js';
import { useAmbientMotion } from '@/hooks/useAmbientMotion.js';
import { ChatMessage, CompactionEndEvent, useAgentStream } from '@/hooks/useAgentStream.js';
import { useColorScheme } from '@/hooks/useColorScheme.js';
import { useDialogRegistry } from '@/hooks/useDialogRegistry.js';
import { usePendingQueueController } from '@/hooks/usePendingQueueController.js';
import { useWorkbenchSync } from '@/hooks/useWorkbenchSync.js';
import { readInitialTabWorkspaceHint, useWorkspaces } from '@/hooks/useWorkspaces.js';
import {
  abortSubagentTask,
  abortTurn,
  ApiRequestError,
  cancelChatFormRequest,
  ChatImageAttachment,
  clearTurnQueue,
  compactSession,
  deleteSession,
  enqueueTurnMessage,
  fetchLiveSmokeState,
  fetchModels,
  fetchSessionHistory,
  fetchTranslatorConfig,
  fetchWorkspaces,
  ModelOption,
  ModelsState,
  normalizeWorkspaceKey,
  openWorkspaceSession,
  ProviderStatusInfo,
  QueuedMessageMode,
  removeTurnQueueItem,
  resetSession,
  resolveEngineDisplay,
  RestoredDraftPayload,
  selectModel,
  selectSession,
  selectWorkspace,
  SessionHistoryState,
  SessionSummary,
  startTurn,
  submitChatForm,
  SubmitChatFormItemPayload,
  switchTurnQueueItemMode,
  ThinkingLevel,
  TranslatorConfigState,
  updateThinkingLevel,
  WorkspaceRuntimeStatus,
} from '@/lib/api.js';
import { getActiveSubagentRoles } from '@/lib/toolLabels.js';
import { resolveAutoFollowSubagentTaskId } from '@/lib/subagentStreamReconcile.js';
import { gsap, prefersReducedMotion } from '@/lib/gsap.js';
import { cn, isAbortError } from '@/lib/utils.js';

const makeSessionCacheKey = (wsPath: string, sessionId: string): string => {
  const wsKey = normalizeWorkspaceKey(wsPath);
  return wsKey && sessionId ? `${wsKey}::${sessionId}` : '';
};

export function App() {
  const {
    isEngineeringPinned,
    isSmokeViewportOpen,
    setIsSmokeViewportOpen,
    isEngineeringDrawerOpen,
    setIsEngineeringDrawerOpen,
    isSidebarPinned,
    isSidebarDrawerOpen,
    setIsSidebarDrawerOpen,
    isSwitcherOpen,
    setIsSwitcherOpen,
    isApiKeyModalOpen,
    setIsApiKeyModalOpen,
    isSettingsOpen,
    setIsSettingsOpen,
    pendingDeleteSession,
    setPendingDeleteSession,
    toasts,
    pushToast,
    dismissToast,
    isAnyModalOpen,
    isDesktopSidebar,
    isDesktopEngineering,
    isSidebarVisible,
    isEngineeringOpen,
    sidebarDrawerId,
    engineeringDrawerId,
    smokeDrawerId,
    toggleEngineeringPanel,
    closePinnedEngineeringPanel,
    toggleSmokeViewport,
    toggleSidebar,
  } = useDialogRegistry();

  const {
    activeWorkspace,
    activeWorkspaceRef,
    recentWorkspaces,
    setRecentWorkspaces,
    workspaceRuntimes,
    unreadWorkspaceAlerts,
    otherWorkspaceSessions,
    bindActiveWorkspace,
    replaceWorkspaceRuntimes,
    applyWorkspacesOverview,
    handleWorkspacesStatus,
    lookupOtherWorkspaceState,
    invalidateOtherWorkspaceCache,
    seedOtherWorkspaceCache,
    handleExpandOtherWorkspace,
  } = useWorkspaces({ pushToast });

  const {
    engineeringStatus,
    workbenchState,
    corpusVersion,
    livePostQaProgress,
    workspaceFetchEpochRef,
    beginWorkspaceFetchBatch,
    clearWorkbenchState,
    clearLivePostQaProgress,
    fetchWorkbenchForEpoch,
    refreshEngineeringStatus,
    handleBatchProgress,
    handleWorkbenchTranslateState,
    handleSkillsUpdated,
    handleSmokeConfigUpdated,
  } = useWorkbenchSync({ pushToast });

  const [models, setModels] = React.useState<ModelOption[]>([]);
  const [providers, setProviders] = React.useState<ProviderStatusInfo[]>([]);
  const [sessions, setSessions] = React.useState<SessionSummary[]>([]);
  const sessionsRef = React.useRef<SessionSummary[]>(sessions);
  sessionsRef.current = sessions;
  const [activeSessionId, setActiveSessionId] = React.useState<string | null>(null);
  const [selectedModel, setSelectedModel] = React.useState<string | null>(null);
  const [isSwitchingModel, setIsSwitchingModel] = React.useState(false);
  const [thinkingLevel, setThinkingLevel] = React.useState<ThinkingLevel>('low');
  const [availableThinkingLevels, setAvailableThinkingLevels] = React.useState<ThinkingLevel[]>([]);
  const [isSwitchingThinking, setIsSwitchingThinking] = React.useState(false);
  const [isSwitchingSession, setIsSwitchingSession] = React.useState(false);
  const [translatorConfig, setTranslatorConfig] = React.useState<TranslatorConfigState | null>(null);
  const [isAtBottom, setIsAtBottom] = React.useState(true);
  const [hasUnreadStreamUpdate, setHasUnreadStreamUpdate] = React.useState(false);
  const [activeSubagentView, setActiveSubagentView] = React.useState<{
    taskId: string | null;
    roleFilter?: string;
    followRole?: boolean;
  } | null>(null);
  const [isStoppingTurn, setIsStoppingTurn] = React.useState(false);
  const [mainDraftInjection, setMainDraftInjection] = React.useState<DraftInjectionRequest | null>(null);

  const {
    preference: schemePreference,
    setPreference: setSchemePreference,
    toggleQuickScheme,
    systemScheme,
    resolvedScheme,
  } = useColorScheme();
  const { ambientEnabled, setAmbientEnabled, motionAllowed } = useAmbientMotion();

  const applyModelsState = React.useCallback((state: ModelsState) => {
    setModels(state.models);
    setSelectedModel(state.current);
    if (Array.isArray(state.providers)) setProviders(state.providers);
    if (state.thinkingLevel) setThinkingLevel(state.thinkingLevel);
    if (Array.isArray(state.availableThinkingLevels)) setAvailableThinkingLevels(state.availableThinkingLevels);
  }, []);

  const sessionSwitchSeqRef = React.useRef(0);
  const sessionSwitchAbortRef = React.useRef<AbortController | null>(null);
  const sessionHistoryCacheRef = React.useRef<Map<string, SessionHistoryState>>(new Map());
  const hydratedMessageIdsRef = React.useRef<Set<string>>(new Set());
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const bottomRef = React.useRef<HTMLDivElement>(null);

  const beginSessionSwitch = (withAbortController = false) => {
    sessionSwitchAbortRef.current?.abort();
    const controller = withAbortController ? new AbortController() : null;
    sessionSwitchAbortRef.current = controller;
    return { reqSeq: ++sessionSwitchSeqRef.current, controller };
  };

  const scrollToBottomImmediate = React.useCallback(() => {
    requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    });
  }, []);

  const cacheSessionHistory = React.useCallback((state: SessionHistoryState | null | undefined) => {
    if (!state?.workspace || !state?.sessionId) return;
    const key = makeSessionCacheKey(state.workspace, state.sessionId);
    if (!key) return;
    const cache = sessionHistoryCacheRef.current;
    cache.delete(key);
    cache.set(key, state);
    while (cache.size > 12) {
      const oldest = cache.keys().next().value;
      if (!oldest) break;
      cache.delete(oldest);
    }
  }, []);

  const hydrateFromReconnectRef = React.useRef<() => void>(() => {});
  const [sseReconnectSeq, setSseReconnectSeq] = React.useState(0);
  const loadWorkspaceDataRef = React.useRef<(forceRefreshEngineering?: boolean) => void>(() => {});
  const handleStreamReconnect = React.useCallback(() => {
    setSseReconnectSeq((prev) => prev + 1);
    hydrateFromReconnectRef.current();
  }, []);
  const handleExternalWorkspaceChanged = React.useCallback(
    (workspace: string) => {
      if (normalizeWorkspaceKey(workspace) !== normalizeWorkspaceKey(activeWorkspaceRef.current)) {
        setActiveSubagentView(null);
        loadWorkspaceDataRef.current(true);
      }
    },
    [activeWorkspaceRef]
  );
  const handleSessionReady = React.useCallback((sid: string | null) => {
    if (sid) setActiveSessionId((prev) => prev ?? sid);
  }, []);
  const handleCompactionEnd = React.useCallback(
    (ev: CompactionEndEvent) => {
      if (ev.status === 'error' && ev.error && ev.reason !== 'manual') {
        pushToast({ tone: 'warning', title: '上下文压缩失败', message: ev.error, durationMs: 5200 });
      }
    },
    [pushToast]
  );

  const {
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
  } = useAgentStream({
    workspace: activeWorkspace,
    onReconnect: handleStreamReconnect,
    onBatchProgress: handleBatchProgress,
    onSkillsUpdated: handleSkillsUpdated,
    onSmokeConfigUpdated: handleSmokeConfigUpdated,
    onWorkspaceChanged: handleExternalWorkspaceChanged,
    onWorkspacesStatus: handleWorkspacesStatus,
    onSessionReady: handleSessionReady,
    onCompactionEnd: handleCompactionEnd,
    onWorkbenchTranslateState: handleWorkbenchTranslateState,
  });

  const handleMainRestoreText = React.useCallback(
    (id: string, text: string, images?: ChatImageAttachment[]) => {
      setMainDraftInjection({ id, text, ...(images?.length ? { images } : {}) });
    },
    []
  );

  const {
    busyItemId: mainQueueBusyItemId,
    clearing: mainQueueClearing,
    announcement: mainQueueAnnouncement,
    setAnnouncement: setMainQueueAnnouncement,
    applyRestoredDraft: applyMainRestoredDraft,
    handleSwitchMode: handleSwitchMainQueueMode,
    handleRecallItem: handleRecallMainQueueItem,
    handleDeleteItem: handleDeleteMainQueueItem,
    handleClearAll: handleClearMainQueue,
  } = usePendingQueueController({
    setQueue: setPendingQueue,
    switchMode: switchTurnQueueItemMode,
    removeItem: removeTurnQueueItem,
    clearAll: clearTurnQueue,
    onRestoreText: handleMainRestoreText,
    onShowToast: pushToast,
    onError: (title, message) => pushToast({ tone: 'warning', title, message }),
  });

  React.useEffect(() => {
    if (lastRestoredDraft) applyMainRestoredDraft(lastRestoredDraft);
  }, [lastRestoredDraft, applyMainRestoredDraft]);

  const applySessionState = React.useCallback(
    (state: SessionHistoryState) => {
      hydratedMessageIdsRef.current = new Set(Array.isArray(state.messages) ? state.messages.map((m) => m.id) : []);
      cacheSessionHistory(state);
      hydrateSessionState(state);
      if (state.workspace && !activeWorkspaceRef.current) bindActiveWorkspace(state.workspace);
      setActiveSessionId(state.sessionId);
      if (Array.isArray(state.sessions)) setSessions(state.sessions);
    },
    [activeWorkspaceRef, bindActiveWorkspace, cacheSessionHistory, hydrateSessionState]
  );

  React.useEffect(() => () => sessionSwitchAbortRef.current?.abort(), []);

  const fetchWorkspaceAuxResources = React.useCallback(
    (epoch: number, signal: AbortSignal) => {
      fetchModels(signal)
        .then((state) => {
          if (workspaceFetchEpochRef.current === epoch) applyModelsState(state);
        })
        .catch((err) => {
          if (!isAbortError(err)) console.error('Failed to load models:', err);
        });
      fetchTranslatorConfig(signal)
        .then((cfg) => {
          if (workspaceFetchEpochRef.current === epoch) setTranslatorConfig(cfg);
        })
        .catch((err) => {
          if (!isAbortError(err)) console.error('Failed to load translator config:', err);
        });
    },
    [applyModelsState, workspaceFetchEpochRef]
  );

  const syncPrevWorkspaceCache = React.useCallback(
    (prevWorkspace: string, nextWorkspace: string, prevSessions: SessionSummary[]) => {
      invalidateOtherWorkspaceCache(nextWorkspace);
      if (prevWorkspace && prevWorkspace.toLowerCase() !== nextWorkspace.toLowerCase()) {
        if (prevSessions.length > 0) seedOtherWorkspaceCache(prevWorkspace, prevSessions);
        else invalidateOtherWorkspaceCache(prevWorkspace);
      }
    },
    [invalidateOtherWorkspaceCache, seedOtherWorkspaceCache]
  );

  hydrateFromReconnectRef.current = () => {
    const { epoch, signal } = beginWorkspaceFetchBatch();
    fetchSessionHistory(signal)
      .then((state) => {
        if (workspaceFetchEpochRef.current === epoch) applySessionState(state);
      })
      .catch((err) => {
        if (!isAbortError(err)) console.error(err);
      });
    fetchWorkspaceAuxResources(epoch, signal);
    fetchWorkbenchForEpoch(epoch, signal, false);
  };

  const fetchCurrentWorkspaceResources = React.useCallback(
    (epoch: number, signal: AbortSignal, forceRefreshEngineering = false) => {
      fetchSessionHistory(signal)
        .then((state) => {
          if (workspaceFetchEpochRef.current !== epoch) return;
          applySessionState(state);
          setIsSwitchingSession(false);
        })
        .catch((err) => {
          if (!isAbortError(err)) {
            console.error('Failed to load session history:', err);
            setIsSwitchingSession(false);
          }
        })
        .finally(() => fetchWorkbenchForEpoch(epoch, signal, forceRefreshEngineering));
      fetchWorkspaceAuxResources(epoch, signal);
    },
    [applySessionState, fetchWorkbenchForEpoch, fetchWorkspaceAuxResources, workspaceFetchEpochRef]
  );

  const loadWorkspaceData = React.useCallback(
    (forceRefreshEngineering = false) => {
      const { epoch, signal } = beginWorkspaceFetchBatch();
      void (async () => {
        try {
          const ws = await fetchWorkspaces(signal);
          if (workspaceFetchEpochRef.current !== epoch) return;
          applyWorkspacesOverview(ws, { syncActive: false });

          const tabHint = activeWorkspaceRef.current || readInitialTabWorkspaceHint();
          let resolvedTarget = ws.active;
          if (tabHint) {
            const matchedRecent = (ws.recent || []).find(
              (p) => normalizeWorkspaceKey(p) === normalizeWorkspaceKey(tabHint)
            );
            if (matchedRecent) {
              resolvedTarget = matchedRecent;
            } else {
              try {
                const validated = await selectWorkspace(tabHint, { updateGlobalActive: false });
                if (workspaceFetchEpochRef.current !== epoch) return;
                applyWorkspacesOverview(validated, { syncActive: false });
                resolvedTarget = validated.active || tabHint;
              } catch {
                resolvedTarget = ws.active;
              }
            }
          }

          bindActiveWorkspace(resolvedTarget);
          fetchCurrentWorkspaceResources(epoch, signal, forceRefreshEngineering);
        } catch (err) {
          if (!isAbortError(err)) console.error('Failed to load workspaces:', err);
        }
      })();
    },
    [
      activeWorkspaceRef,
      applyWorkspacesOverview,
      beginWorkspaceFetchBatch,
      bindActiveWorkspace,
      fetchCurrentWorkspaceResources,
      workspaceFetchEpochRef,
    ]
  );
  loadWorkspaceDataRef.current = loadWorkspaceData;

  React.useEffect(() => setSelectedModel(activeModel), [activeModel]);
  React.useEffect(() => {
    if (latestThinkingLevel) setThinkingLevel(latestThinkingLevel);
  }, [latestThinkingLevel]);
  React.useEffect(() => {
    if (latestModelsState) applyModelsState(latestModelsState);
  }, [latestModelsState, applyModelsState]);
  React.useEffect(() => {
    if (latestTranslatorConfig) setTranslatorConfig(latestTranslatorConfig);
  }, [latestTranslatorConfig]);

  const wasStreamingRef = React.useRef(false);
  React.useEffect(() => {
    if (wasStreamingRef.current && !isStreaming) {
      const key = makeSessionCacheKey(activeWorkspaceRef.current, activeSessionId ?? '');
      if (key) sessionHistoryCacheRef.current.delete(key);
      clearLivePostQaProgress();
      void refreshEngineeringStatus(false);
    }
    wasStreamingRef.current = isStreaming;
  }, [isStreaming, clearLivePostQaProgress, refreshEngineeringStatus, activeSessionId, activeWorkspaceRef]);

  const seenSyncSeqsRef = React.useRef<Set<number>>(new Set());
  const markSyncSeqHandled = React.useCallback((seq: number | undefined) => {
    if (typeof seq !== 'number' || !Number.isFinite(seq)) return;
    seenSyncSeqsRef.current.add(seq);
    if (seenSyncSeqsRef.current.size > 60) {
      const first = seenSyncSeqsRef.current.values().next().value;
      if (first !== undefined) seenSyncSeqsRef.current.delete(first);
    }
  }, []);

  React.useEffect(() => {
    if (!translatorSyncStatus) return;
    if (translatorSyncStatus.seq !== undefined) {
      if (seenSyncSeqsRef.current.has(translatorSyncStatus.seq)) return;
      markSyncSeqHandled(translatorSyncStatus.seq);
    }
    if (translatorSyncStatus.phase === 'ready' || translatorSyncStatus.phase === 'error') {
      void refreshEngineeringStatus(true);
    }
    if (isSettingsOpen || translatorSyncStatus.status === 'skipped') return;
    if (
      translatorSyncStatus.phase === 'ready' &&
      (translatorSyncStatus.status === 'started' || translatorSyncStatus.status === 'restarted')
    ) {
      pushToast({ tone: 'success', title: 'Ollama 后台服务已就绪', message: translatorSyncStatus.message, durationMs: 7500 });
    } else if (translatorSyncStatus.phase === 'error') {
      pushToast({ tone: 'warning', title: '本机 Ollama 自动拉起未完成', message: translatorSyncStatus.message, durationMs: 7500 });
    }
  }, [translatorSyncStatus, isSettingsOpen, markSyncSeqHandled, pushToast, refreshEngineeringStatus]);

  React.useEffect(() => {
    if (!latestSessionState) return;
    if (
      latestSessionState.workspace &&
      activeWorkspaceRef.current &&
      normalizeWorkspaceKey(latestSessionState.workspace) !== normalizeWorkspaceKey(activeWorkspaceRef.current)
    ) {
      return;
    }
    applySessionState(latestSessionState);
  }, [latestSessionState, applySessionState, activeWorkspaceRef]);

  React.useEffect(() => {
    if (latestSessionsList) {
      setActiveSessionId(latestSessionsList.sessionId);
      setSessions(latestSessionsList.sessions);
    }
  }, [latestSessionsList]);

  const runModelConfigUpdate = async (
    setPending: React.Dispatch<React.SetStateAction<boolean>>,
    action: () => Promise<ModelsState>,
    logLabel: string,
    fallbackMsg: string
  ) => {
    setPending(true);
    try {
      applyModelsState(await action());
    } catch (err) {
      console.error(logLabel, err);
      addErrorMessage(err instanceof Error ? err.message : fallbackMsg);
    } finally {
      setPending(false);
    }
  };

  const handleModelChange = (modelKey: string) =>
    runModelConfigUpdate(setIsSwitchingModel, () => selectModel(modelKey), 'Failed to switch model:', '切换模型失败');

  const handleThinkingChange = (level: ThinkingLevel) =>
    runModelConfigUpdate(setIsSwitchingThinking, () => updateThinkingLevel(level), 'Failed to switch thinking level:', '切换思考深度失败');

  const handleWorkspaceChanged = (
    newActive: string,
    recent: string[],
    runtimes?: WorkspaceRuntimeStatus[]
  ) => {
    const prevWorkspace = activeWorkspaceRef.current;
    const prevSessions = sessionsRef.current;
    const cachedTargetSessions = lookupOtherWorkspaceState(newActive)?.sessions;
    beginSessionSwitch(false);
    const { epoch, signal } = beginWorkspaceFetchBatch();
    if (prevWorkspace && prevWorkspace.toLowerCase() !== newActive.toLowerCase()) {
      clearSessionForSwitch();
      setActiveSessionId(null);
      setSessions(cachedTargetSessions && cachedTargetSessions.length > 0 ? cachedTargetSessions : []);
      setIsSwitchingSession(true);
    }
    bindActiveWorkspace(newActive);
    setRecentWorkspaces(recent);
    replaceWorkspaceRuntimes(runtimes);
    setActiveSubagentView(null);
    setMainDraftInjection(null);
    clearWorkbenchState();
    syncPrevWorkspaceCache(prevWorkspace, newActive, prevSessions);
    fetchCurrentWorkspaceResources(epoch, signal, false);
  };

  const handleQuickSwitchWorkspace = async (wsPath: string) => {
    const { reqSeq } = beginSessionSwitch(false);
    try {
      const res = await selectWorkspace(wsPath, { updateGlobalActive: false });
      if (sessionSwitchSeqRef.current !== reqSeq) return;
      handleWorkspaceChanged(res.active || wsPath, res.recent, res.runtimes);
    } catch (err) {
      if (sessionSwitchSeqRef.current !== reqSeq) return;
      console.error('Failed to switch workspace:', err);
      pushToast({ tone: 'warning', title: '切换工作区失败', message: err instanceof Error ? err.message : '操作失败' });
    }
  };

  const handleOpenWorkspaceSession = async (wsPath: string, sessionId: string) => {
    const targetRuntime = workspaceRuntimes[normalizeWorkspaceKey(wsPath)];
    if (targetRuntime?.busy) {
      if (!targetRuntime.sessionId || targetRuntime.sessionId === sessionId) {
        await handleQuickSwitchWorkspace(wsPath);
        return;
      }
      pushToast({
        tone: 'info',
        title: '目标工作区正在运行',
        message: '请先切换到该工作区，待当前回合完成后再切换其历史会话。',
      });
      return;
    }
    const { reqSeq, controller } = beginSessionSwitch(true);
    const prevWorkspace = activeWorkspaceRef.current;
    const prevSessionId = activeSessionId;
    const prevSessions = sessionsRef.current;
    const cachedTargetSessions = lookupOtherWorkspaceState(wsPath)?.sessions;
    const cachedHistory = sessionHistoryCacheRef.current.get(makeSessionCacheKey(wsPath, sessionId));

    const { epoch, signal } = beginWorkspaceFetchBatch();
    clearSessionForSwitch();
    bindActiveWorkspace(wsPath);
    setActiveSubagentView(null);
    setMainDraftInjection(null);
    clearWorkbenchState();
    if (cachedHistory) {
      applySessionState({ ...cachedHistory, isRunning: false, isCompacting: false, activeTurn: null });
      setIsSwitchingSession(false);
    } else {
      setActiveSessionId(sessionId);
      if (cachedTargetSessions && cachedTargetSessions.length > 0) setSessions(cachedTargetSessions);
      setIsSwitchingSession(true);
    }
    syncPrevWorkspaceCache(prevWorkspace, wsPath, prevSessions);

    try {
      const res = await openWorkspaceSession(wsPath, sessionId, controller!.signal);
      if (sessionSwitchSeqRef.current !== reqSeq) return;
      const targetWorkspace = res.session?.workspace || res.workspaces.active || wsPath;
      bindActiveWorkspace(targetWorkspace);
      setRecentWorkspaces(res.workspaces.recent || [targetWorkspace]);
      replaceWorkspaceRuntimes(res.workspaces.runtimes);
      syncPrevWorkspaceCache(prevWorkspace, targetWorkspace, prevSessions);
      applySessionState(res.session);
      setIsSwitchingSession(false);
      window.setTimeout(() => fetchWorkbenchForEpoch(epoch, signal, false), 0);
      fetchWorkspaceAuxResources(epoch, signal);
    } catch (err) {
      if (isAbortError(err) || sessionSwitchSeqRef.current !== reqSeq) return;
      setIsSwitchingSession(false);
      if (prevWorkspace && prevWorkspace.toLowerCase() !== wsPath.toLowerCase()) {
        bindActiveWorkspace(prevWorkspace);
        if (prevSessions.length > 0) setSessions(prevSessions);
        const prevCached = prevSessionId
          ? sessionHistoryCacheRef.current.get(makeSessionCacheKey(prevWorkspace, prevSessionId))
          : undefined;
        if (prevCached) {
          applySessionState(prevCached);
        } else {
          const rollback = beginWorkspaceFetchBatch();
          fetchCurrentWorkspaceResources(rollback.epoch, rollback.signal, false);
        }
      }
      console.error('Failed to open workspace session:', err);
      pushToast({ tone: 'warning', title: '打开历史工作区对话失败', message: err instanceof Error ? err.message : '操作失败' });
    }
  };

  const isSessionLocked = isStreaming || isCompacting || Boolean(activeDirectSubagentTaskId);

  const handleNewSession = async () => {
    if (isSessionLocked) return;
    const { reqSeq } = beginSessionSwitch(false);
    try {
      setActiveSubagentView(null);
      setIsSwitchingSession(true);
      const fresh = await resetSession();
      if (sessionSwitchSeqRef.current !== reqSeq) return;
      applySessionState(fresh);
      setIsSwitchingSession(false);
      if (activeWorkspace) invalidateOtherWorkspaceCache(activeWorkspace);
    } catch (err) {
      if (sessionSwitchSeqRef.current !== reqSeq) return;
      setIsSwitchingSession(false);
      console.error('Error resetting session:', err);
      addErrorMessage(err instanceof Error ? err.message : '新建对话失败');
    }
  };

  const handleSelectSession = async (sessionId: string) => {
    if (isSessionLocked) return;
    setActiveSubagentView(null);
    if (sessionId === activeSessionId && !isSwitchingSession) return;
    const { reqSeq, controller } = beginSessionSwitch(true);
    const cached = sessionHistoryCacheRef.current.get(makeSessionCacheKey(activeWorkspaceRef.current, sessionId));
    setActiveSessionId(sessionId);
    if (cached) {
      applySessionState(cached);
      setIsSwitchingSession(false);
    } else {
      setIsSwitchingSession(true);
    }
    try {
      const next = await selectSession(sessionId, controller!.signal);
      if (sessionSwitchSeqRef.current !== reqSeq) return;
      applySessionState(next);
      setIsSwitchingSession(false);
    } catch (err) {
      if (isAbortError(err) || sessionSwitchSeqRef.current !== reqSeq) return;
      setIsSwitchingSession(false);
      console.error('Error switching session:', err);
      addErrorMessage(err instanceof Error ? err.message : '切换对话失败');
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    if (isSessionLocked) return;
    const { reqSeq } = beginSessionSwitch(false);
    const deletedKey = makeSessionCacheKey(activeWorkspaceRef.current, sessionId);
    if (deletedKey) sessionHistoryCacheRef.current.delete(deletedKey);
    try {
      const next = await deleteSession(sessionId);
      if (sessionSwitchSeqRef.current !== reqSeq) return;
      applySessionState(next);
      setIsSwitchingSession(false);
      if (activeWorkspace) invalidateOtherWorkspaceCache(activeWorkspace);
    } catch (err) {
      if (sessionSwitchSeqRef.current !== reqSeq) return;
      console.error('Error deleting session:', err);
      addErrorMessage(err instanceof Error ? err.message : '删除对话失败');
    }
  };

  const confirmDeleteSession = async () => {
    if (!pendingDeleteSession) return;
    const targetId = pendingDeleteSession.id;
    setPendingDeleteSession(null);
    await handleDeleteSession(targetId);
  };

  React.useEffect(() => loadWorkspaceData(), [loadWorkspaceData]);

  React.useEffect(() => {
    const root = scrollRef.current;
    const sentinel = bottomRef.current;
    if (!root || !sentinel) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        setIsAtBottom(entry.isIntersecting);
        if (entry.isIntersecting) setHasUnreadStreamUpdate(false);
      },
      { root, rootMargin: '0px 0px 96px 0px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [activeSubagentView, isEngineeringOpen]);

  const [isLoadingEarlierMessages, setIsLoadingEarlierMessages] = React.useState(false);
  const loadingEarlierMessagesRef = React.useRef(false);
  const pendingScrollRestoreRef = React.useRef<{ prevHeight: number; prevTop: number } | null>(null);

  const handleLoadEarlierMessages = React.useCallback(async () => {
    if (loadingEarlierMessagesRef.current || !messageWindow.hasMore || messageWindow.startIndex <= 0) return;
    const expectedSessionId = activeSessionId;
    loadingEarlierMessagesRef.current = true;
    setIsLoadingEarlierMessages(true);
    try {
      const olderState = await fetchSessionHistory(undefined, {
        before: messageWindow.startIndex,
        limit: 60,
      });
      if (expectedSessionId && olderState.sessionId && olderState.sessionId !== expectedSessionId) return;
      const el = scrollRef.current;
      if (el) {
        pendingScrollRestoreRef.current = { prevHeight: el.scrollHeight, prevTop: el.scrollTop };
      }
      for (const m of olderState.messages ?? []) {
        hydratedMessageIdsRef.current.add(m.id);
      }
      prependEarlierMessages(olderState.messages ?? [], olderState.messageWindow);
    } catch (err) {
      if (!isAbortError(err)) {
        console.error('Failed to load earlier messages:', err);
      }
    } finally {
      loadingEarlierMessagesRef.current = false;
      setIsLoadingEarlierMessages(false);
    }
  }, [activeSessionId, messageWindow.hasMore, messageWindow.startIndex, prependEarlierMessages]);

  React.useLayoutEffect(() => {
    const restore = pendingScrollRestoreRef.current;
    const el = scrollRef.current;
    if (!restore || !el) return;
    pendingScrollRestoreRef.current = null;
    const delta = el.scrollHeight - restore.prevHeight;
    el.scrollTop = Math.max(0, restore.prevTop + delta);
  }, [messages.length]);

  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el || activeSubagentView || !messageWindow.hasMore) return undefined;
    const onScroll = () => {
      if (el.scrollTop < 160 && !loadingEarlierMessagesRef.current) {
        void handleLoadEarlierMessages();
      }
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [activeSubagentView, handleLoadEarlierMessages, messageWindow.hasMore]);

  React.useEffect(() => {
    const el = scrollRef.current;
    if (activeSubagentView || pendingScrollRestoreRef.current) return;
    if (el && isAtBottom) {
      el.scrollTop = el.scrollHeight;
      setHasUnreadStreamUpdate(false);
    } else if (isStreaming && !isAtBottom) {
      setHasUnreadStreamUpdate(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, currentThinking, currentResponse, currentTools, isCompacting]);

  React.useEffect(() => {
    if (!activeSubagentView || !activeSubagentView.roleFilter) return;
    const nextTaskId = resolveAutoFollowSubagentTaskId({
      tasks: subagentTasks,
      roleFilter: activeSubagentView.roleFilter,
      currentTaskId: activeSubagentView.taskId,
      followRole: activeSubagentView.followRole === true,
      activeSessionId,
    });
    if (nextTaskId && nextTaskId !== activeSubagentView.taskId) {
      setActiveSubagentView((prev) =>
        prev && prev.roleFilter === activeSubagentView.roleFilter
          ? { ...prev, taskId: nextTaskId }
          : prev
      );
    }
  }, [activeSubagentView, subagentTasks, activeSessionId]);

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    setHasUnreadStreamUpdate(false);
    if (prefersReducedMotion()) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    gsap.to(el, {
      scrollTo: { y: 'max', autoKill: true },
      duration: 0.45,
      ease: 'power3.out',
      overwrite: 'auto',
      onComplete: () => {
        if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      },
    });
  };

  const handleOpenSubagentTask = React.useCallback((taskId: string, role?: string) => {
    setActiveSubagentView({ taskId, roleFilter: role, followRole: false });
  }, []);

  const handleOpenSubagentRole = (role: string) => {
    const nextTaskId = resolveAutoFollowSubagentTaskId({
      tasks: subagentTasks,
      roleFilter: role,
      currentTaskId: null,
      followRole: true,
      activeSessionId,
    });
    setActiveSubagentView({ taskId: nextTaskId, roleFilter: role, followRole: true });
  };

  const handleSend = async (prompt: string, images?: ChatImageAttachment[]): Promise<boolean> => {
    setActiveSubagentView(null);
    const hasImages = Boolean(images && images.length > 0);
    const optimisticText = prompt.trim() ? prompt : hasImages ? '请查看附带的图片并协助定位问题。' : prompt;
    const optimisticMsgId = addUserMessage(optimisticText, images);
    scrollToBottomImmediate();
    try {
      await startTurn(prompt, selectedModel || undefined, images);
      return true;
    } catch (err) {
      console.error('Error triggering turn:', err);
      removeMessage(optimisticMsgId);
      pushToast({ tone: 'warning', title: '发送消息失败', message: err instanceof Error ? err.message : '无法连接服务端' });
      return false;
    }
  };

  const handleCompact = async (focus?: string): Promise<boolean> => {
    setActiveSubagentView(null);
    try {
      const res = await compactSession(focus);
      if (res.tokenUsage) applyTokenUsage(res.tokenUsage);
      if (res.status === 'queued') {
        const resolvedFocus = res.focus ?? focus;
        setQueuedCompaction(resolvedFocus ? { focus: resolvedFocus } : {});
        setMainQueueAnnouncement('已排队：本轮结束后压缩上下文');
        pushToast({
          tone: 'info',
          title: '已排队：本轮结束后压缩上下文',
          message: res.message || '将在当前回合完成后自动执行上下文压缩。',
          durationMs: 4200,
        });
      } else if (res.status === 'noop') {
        pushToast({
          tone: 'info',
          title: '当前对话较短，无需压缩',
          message: res.message || '当前上下文较短，暂无需压缩。',
          durationMs: 4000,
        });
      } else if (res.status === 'compacted' && res.result) {
        appendCompactionResult(res.result);
      }
      return true;
    } catch (err) {
      pushToast({ tone: 'warning', title: '压缩上下文失败', message: err instanceof Error ? err.message : '操作失败', durationMs: 5200 });
      return false;
    }
  };

  const handleSubmitChatForm = React.useCallback(
    async (
      formId: string,
      payload: { items: SubmitChatFormItemPayload[]; dismissedNames?: string[]; autoContinue: boolean }
    ) => {
      const res = await submitChatForm(formId, {
        items: payload.items,
        ...(payload.dismissedNames?.length ? { dismissedNames: payload.dismissedNames } : {}),
        autoContinue: payload.autoContinue,
        model: selectedModel || undefined,
      });
      upsertChatForm(res.form);
      void refreshEngineeringStatus(false);
      if (res.startedTurn && res.userPrompt) {
        addUserMessage(res.userPrompt);
        scrollToBottomImmediate();
        pushToast({
          tone: 'success',
          title: '角色译名已锁定',
          message: `已锁定 ${res.form.items.length} 位角色译名（同步 ${res.glossaryEntriesAdded} 条术语），正在继续翻译…`,
        });
      } else if (res.queuedTurn) {
        pushToast({
          tone: 'success',
          title: res.replacedQueuedItem ? '已更新排队中的角色译名' : '角色译名已锁定并加入队列',
          message: res.replacedQueuedItem
            ? `已同步更新待发送队列中的 ${res.form.items.length} 位角色译名，当前回复结束后将自动开始翻译。`
            : `已锁定 ${res.form.items.length} 位角色译名（同步 ${res.glossaryEntriesAdded} 条术语），当前回复结束后将自动开始翻译。`,
        });
      } else if (res.deferredReason) {
        pushToast({
          tone: 'info',
          title: '角色译名已保存并锁定',
          message: res.deferredReason,
        });
      } else {
        pushToast({
          tone: 'success',
          title: '角色译名已保存并锁定',
          message: `已锁定 ${res.form.items.length} 位角色译名并同步 ${res.glossaryEntriesAdded} 条术语。`,
        });
      }
    },
    [addUserMessage, pushToast, refreshEngineeringStatus, scrollToBottomImmediate, selectedModel, upsertChatForm]
  );

  const handleCancelChatForm = React.useCallback(
    async (formId: string) => {
      const res = await cancelChatFormRequest(formId);
      upsertChatForm(res.form);
      pushToast({
        tone: 'info',
        title: '已取消角色确认表单',
        message: '你可以继续在对话中指示 Paper Cup 重新整理角色表。',
      });
    },
    [pushToast, upsertChatForm]
  );

  const handleQueueSend = async (
    prompt: string,
    mode: QueuedMessageMode,
    images?: ChatImageAttachment[]
  ): Promise<boolean> => {
    try {
      const res = await enqueueTurnMessage(prompt, mode, images);
      setPendingQueue(res.queue);
      setMainQueueAnnouncement(mode === 'steer' ? '已加入插话队列' : '已加入排队队列');
      return true;
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'TURN_NOT_RUNNING' && !activeDirectSubagentTaskId) {
        return handleSend(prompt, images);
      }
      pushToast({
        tone: 'warning',
        title: mode === 'steer' ? '发送插话失败' : '加入排队失败',
        message: err instanceof Error ? err.message : '操作失败',
      });
      return false;
    }
  };

  const handleAbort = async () => {
    if (isStoppingTurn) return;
    setIsStoppingTurn(true);
    try {
      const res = await abortTurn();
      if (res?.restoredDraft) applyMainRestoredDraft(res.restoredDraft, 'aborted');
    } catch (err) {
      console.error('Error aborting turn:', err);
      addErrorMessage(err instanceof Error ? err.message : '中止执行失败');
    } finally {
      setIsStoppingTurn(false);
    }
  };

  const handleAbortSubagentTask = async (targetTaskId: string): Promise<RestoredDraftPayload | null> => {
    try {
      const res = await abortSubagentTask(targetTaskId);
      return res?.restoredDraft ?? null;
    } catch (err) {
      console.error('Error aborting subagent task:', err);
      pushToast({ tone: 'warning', title: '中止子代理失败', message: err instanceof Error ? err.message : '中止执行失败' });
      return null;
    }
  };

  React.useEffect(() => {
    if (!activeWorkspace) return;
    let cancelled = false;
    void fetchLiveSmokeState()
      .then((res) => {
        if (!cancelled && res.state) setLiveSmokeState(res.state);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeWorkspace, setLiveSmokeState]);

  const handleAttachLiveSmokeScreenshot = React.useCallback(
    (attachment: ChatImageAttachment, suggestedPrompt?: string) => {
      setActiveSubagentView(null);
      setMainDraftInjection({
        id: `smoke-snap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        text: suggestedPrompt ?? '',
        images: [attachment],
      });
    },
    []
  );

  const runningToolItem = React.useMemo(
    () => currentTools.find((t) => t.result === undefined || t.result === null) ?? null,
    [currentTools]
  );
  const statusLabel = !isStreaming
    ? '就绪'
    : turnPhase === 'retrying'
      ? retryInfo?.maxAttempts
        ? `重试连接 (${retryInfo.attempt}/${retryInfo.maxAttempts})`
        : '重试连接中'
      : turnPhase === 'connecting'
        ? '连接网关中'
        : isThinking || turnPhase === 'thinking'
          ? '思考中'
          : runningToolItem || turnPhase === 'tool'
            ? '调用工具中'
            : '生成中';

  const streamingMessage: ChatMessage = {
    id: 'streaming',
    role: 'assistant',
    content: currentResponse,
    thinking: currentThinking || undefined,
    tools: currentTools.length > 0 ? currentTools : undefined,
    timestamp: '',
  };

  const engineLabel = React.useMemo(() => resolveEngineDisplay(engineeringStatus).shortLabel, [engineeringStatus]);
  const hasEngineeringAlert = Boolean(
    (engineeringStatus?.batchProgress?.qaFailed ?? 0) > 0 || (engineeringStatus?.postQa && !engineeringStatus.postQa.ok)
  );
  const activeSubagentRoles = React.useMemo(
    () => getActiveSubagentRoles(currentTools, { translatorMode: translatorConfig?.effective.mode }),
    [currentTools, translatorConfig?.effective.mode]
  );
  const activeSubagentRole = React.useMemo(() => {
    if (!activeSubagentView) return null;
    if (activeSubagentView.taskId) {
      const found = subagentTasks.find((t) => t.taskId === activeSubagentView.taskId);
      if (found) return found.role;
    }
    return activeSubagentView.roleFilter ?? null;
  }, [activeSubagentView, subagentTasks]);

  const isAnyTurnBusy = isSessionLocked || workbenchState?.translateJob.status === 'running';
  React.useEffect(() => {
    if (!isAnyTurnBusy) setIsStoppingTurn(false);
  }, [isAnyTurnBusy]);

  const isAnyWorkspaceBusy = React.useMemo(
    () => isAnyTurnBusy || Object.values(workspaceRuntimes).some((rt) => rt.busy),
    [isAnyTurnBusy, workspaceRuntimes]
  );
  const topStatusLabel = isCompacting
    ? '正在压缩上下文'
    : !isStreaming
      ? activeDirectSubagentTaskId
        ? '子代理对话中'
        : '就绪'
      : statusLabel;

  const runningDelegatedSubagent = React.useMemo(
    () =>
      isStreaming
        ? (subagentTasks.find(
            (t) =>
              t.status === 'running' &&
              t.role !== 'translator' &&
              (!activeSessionId || !t.sessionId || t.sessionId === activeSessionId)
          ) ?? null)
        : null,
    [isStreaming, subagentTasks, activeSessionId]
  );

  const mainQueueTimingHint = React.useMemo<PendingQueueTimingHint | null>(() => {
    if (!isStreaming) return null;
    if (runningDelegatedSubagent) {
      return {
        text: `子代理 ${runningDelegatedSubagent.role} 运行中，返回后接入主对话`,
        actionLabel: `前往 ${runningDelegatedSubagent.role} 插话`,
        onAction: () => handleOpenSubagentTask(runningDelegatedSubagent.taskId, runningDelegatedSubagent.role),
      };
    }
    if (runningToolItem) return { text: `待当前工具 (${runningToolItem.tool}) 安全完成后立即介入` };
    return { text: '待当前推理步骤结束后立即介入' };
  }, [isStreaming, runningDelegatedSubagent, runningToolItem, handleOpenSubagentTask]);

  const handleOpenActiveDirectSubagent = React.useCallback(() => {
    if (!activeDirectSubagentTaskId) return;
    const found = subagentTasks.find((t) => t.taskId === activeDirectSubagentTaskId);
    handleOpenSubagentTask(activeDirectSubagentTaskId, found?.role);
  }, [activeDirectSubagentTaskId, subagentTasks, handleOpenSubagentTask]);

  const isChatEmpty = messages.length === 0 && !isStreaming && !isCompacting;

  const sidebarProps = {
    activeWorkspace,
    engineLabel,
    recentWorkspaces,
    workspaceRuntimes,
    unreadWorkspaceAlerts,
    onOpenWorkspaceSwitcher: () => setIsSwitcherOpen(true),
    sessions,
    activeSessionId,
    busy: isAnyTurnBusy,
    onNewSession: () => void handleNewSession(),
    onSelectSession: (id: string) => void handleSelectSession(id),
    onRequestDeleteSession: (session: SessionSummary) => setPendingDeleteSession(session),
    otherWorkspaceSessions,
    onExpandOtherWorkspace: handleExpandOtherWorkspace,
    onOpenWorkspaceSession: (wsPath: string, sessionId: string) => void handleOpenWorkspaceSession(wsPath, sessionId),
    onSwitchWorkspace: (wsPath: string) => void handleQuickSwitchWorkspace(wsPath),
    isEngineeringActive: isEngineeringOpen,
    onToggleEngineering: toggleEngineeringPanel,
    activeSubagentRoles,
    subagentTasks,
    activeSubagentRole,
    onOpenSubagentRole: handleOpenSubagentRole,
    schemePreference,
    resolvedScheme,
    onOpenSettings: () => setIsSettingsOpen(true),
    onOpenApiKey: () => setIsApiKeyModalOpen(true),
  };

  const messageSharedProps = {
    isTurnBusy: isAnyTurnBusy,
    motionAllowed,
    subagentTasks,
    onOpenSubagentTask: handleOpenSubagentTask,
    chatForms,
    onSubmitChatForm: handleSubmitChatForm,
    onCancelChatForm: handleCancelChatForm,
  };

  const engineeringSharedProps = {
    status: engineeringStatus,
    workbenchState,
    corpusVersion,
    livePostQaProgress,
    onRefresh: () => refreshEngineeringStatus(true),
    onSendPrompt: (prompt: string) => void handleSend(prompt),
    onShowToast: pushToast,
    busy: isAnyTurnBusy,
  };

  const smokeViewportSharedProps = {
    activeWorkspace,
    liveState: liveSmokeState,
    onStateChange: setLiveSmokeState,
    onClose: () => setIsSmokeViewportOpen(false),
    onAttachScreenshot: handleAttachLiveSmokeScreenshot,
    onShowToast: pushToast,
  };

  return (
    <div
      className="relative flex h-dvh w-full overflow-hidden bg-canvas text-ink"
      style={{
        paddingTop: 'env(safe-area-inset-top, 0px)',
        paddingLeft: 'env(safe-area-inset-left, 0px)',
        paddingRight: 'env(safe-area-inset-right, 0px)',
      }}
    >
      <div className="pc-studio-ambient" aria-hidden="true" />
      <div className="pc-paper-grain" aria-hidden="true" />

      {isDesktopSidebar ? (
        isSidebarPinned && (
          <aside className="relative z-10 h-full w-[16.75rem] shrink-0" aria-label="导航侧边栏">
            <Sidebar {...sidebarProps} />
          </aside>
        )
      ) : (
        <Drawer
          id={sidebarDrawerId}
          side="start"
          isOpen={isSidebarDrawerOpen}
          onClose={() => setIsSidebarDrawerOpen(false)}
          ariaLabel="导航侧边栏"
        >
          <Sidebar {...sidebarProps} inDrawer onCloseDrawer={() => setIsSidebarDrawerOpen(false)} />
        </Drawer>
      )}

      <main
        className={cn(
          'pc-stage-frame relative z-10 flex min-w-0 flex-1 flex-col overflow-hidden lg:my-2.5 lg:rounded-[22px]',
          isDesktopSidebar && isSidebarPinned ? 'lg:ml-1' : 'lg:ml-2.5',
          isDesktopEngineering && (isEngineeringPinned || isSmokeViewportOpen) ? 'xl:mr-1.5' : 'lg:mr-2.5'
        )}
      >
        <TopBar
          activeWorkspace={activeWorkspace}
          engineLabel={engineLabel}
          onOpenWorkspaceSwitcher={() => setIsSwitcherOpen(true)}
          sessions={sessions}
          activeSessionId={activeSessionId}
          onSelectSession={(id) => void handleSelectSession(id)}
          resolvedScheme={resolvedScheme}
          onToggleQuickScheme={toggleQuickScheme}
          isStreaming={isAnyTurnBusy}
          statusLabel={topStatusLabel}
          motionAllowed={motionAllowed}
          isDesktopSidebar={isDesktopSidebar}
          isSidebarVisible={isSidebarVisible}
          onToggleSidebar={toggleSidebar}
          sidebarDrawerId={sidebarDrawerId}
          isDesktopEngineering={isDesktopEngineering}
          isEngineeringOpen={isEngineeringOpen}
          hasEngineeringAlert={hasEngineeringAlert}
          onToggleEngineering={toggleEngineeringPanel}
          engineeringDrawerId={engineeringDrawerId}
          isSmokeViewportOpen={isSmokeViewportOpen}
          isLiveSmokeRunning={liveSmokeState?.status === 'running' || liveSmokeState?.status === 'starting'}
          onToggleSmokeViewport={toggleSmokeViewport}
          smokeDrawerId={smokeDrawerId}
        />

        {activeSubagentView ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <SubagentTaskView
              taskId={activeSubagentView.taskId}
              roleFilter={activeSubagentView.roleFilter}
              workspace={activeWorkspace}
              tasks={subagentTasks}
              currentSessionId={activeSessionId}
              isMainTurnRunning={isStreaming}
              isStopping={isStoppingTurn}
              motionAllowed={motionAllowed}
              activeDirectSubagentTaskId={activeDirectSubagentTaskId}
              sseReconnectSeq={sseReconnectSeq}
              subscribeSubagentStream={subscribeSubagentStream}
              subscribeSubagentQueue={subscribeSubagentQueue}
              subscribeSubagentQueueRestored={subscribeSubagentQueueRestored}
              onShowToast={pushToast}
              onBackToChat={() => setActiveSubagentView(null)}
              onSelectTask={(nextId) => {
                const matched = subagentTasks.find((t) => t.taskId === nextId);
                setActiveSubagentView({
                  taskId: nextId,
                  roleFilter: matched?.role ?? activeSubagentView.roleFilter,
                  followRole: false,
                });
              }}
              isFollowingRole={activeSubagentView.followRole === true}
              onResumeFollowRole={() => {
                const role = activeSubagentView.roleFilter ?? activeSubagentRole;
                if (!role) return;
                const nextTaskId = resolveAutoFollowSubagentTaskId({
                  tasks: subagentTasks,
                  roleFilter: role,
                  currentTaskId: null,
                  followRole: true,
                  activeSessionId,
                });
                setActiveSubagentView({ taskId: nextTaskId, roleFilter: role, followRole: true });
              }}
              onAbortTurn={handleAbort}
              onAbortSubagentTask={handleAbortSubagentTask}
              modelSupportsImage={models.find((m) => m.key === (selectedModel || models[0]?.key))?.supportsImage}
            />
          </div>
        ) : (
          <>
            <div
              ref={scrollRef}
              data-scrolled-up={(!isAtBottom && !isChatEmpty) || undefined}
              className="pc-stage-scroll pc-scroller relative flex-1 overflow-y-auto"
            >
              {isSwitchingSession && messages.length === 0 ? (
                <div role="status" aria-live="polite" className="flex h-full items-center justify-center gap-2.5 text-sm text-ink-3">
                  <PixelCupLoader className="text-string" />
                  <span>正在加载对话…</span>
                </div>
              ) : isChatEmpty ? (
                <EmptyState
                  onSelectPrompt={(prompt) => void handleSend(prompt)}
                  motionAllowed={motionAllowed}
                  activeWorkspace={activeWorkspace}
                  engineeringStatus={engineeringStatus}
                  onOpenWorkspaceSwitcher={() => setIsSwitcherOpen(true)}
                />
              ) : (
                <div className="mx-auto w-full max-w-[48rem] px-4 pt-6 pb-16 sm:px-6">
                  {isSwitchingSession && (
                    <div
                      role="status"
                      aria-live="polite"
                      className="mb-3 flex items-center justify-center gap-2 rounded-xl border border-line bg-well/65 px-3 py-1.5 text-xs text-ink-2"
                    >
                      <PixelCupLoader className="text-string" />
                      <span>正在切换对话…</span>
                    </div>
                  )}
                  <LoadEarlierBar
                    remainingCount={messageWindow.hasMore ? messageWindow.startIndex : 0}
                    loading={isLoadingEarlierMessages}
                    onLoadEarlier={() => void handleLoadEarlierMessages()}
                  />
                  <div role="log" aria-label="对话记录" className="space-y-6">
                    {messages.map((m) => (
                      <MessageItem
                        key={m.id}
                        message={m}
                        skipEntranceAnimation={hydratedMessageIdsRef.current.has(m.id)}
                        {...messageSharedProps}
                      />
                    ))}
                  </div>

                  {isStreaming && (
                    <div className="mt-6">
                      <MessageItem
                        message={streamingMessage}
                        isStreaming
                        isThinking={isThinking}
                        statusLabel={`${statusLabel}…`}
                        {...messageSharedProps}
                      />
                    </div>
                  )}

                  {isCompacting && (
                    <div
                      role="status"
                      aria-live="polite"
                      className="mt-4 flex items-center justify-center gap-2 rounded-xl border border-line bg-well/65 px-3 py-2 text-xs text-ink-2"
                    >
                      <PixelCupLoader className="text-string" />
                      <span>正在压缩上下文…</span>
                    </div>
                  )}
                  <div ref={bottomRef} className="h-px" aria-hidden="true" />
                </div>
              )}

              {!isChatEmpty && (
                <div className="pc-scroll-bottom-wrap">
                  <button
                    type="button"
                    onClick={scrollToBottom}
                    className="pc-scroll-bottom inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-surface-raised/95 px-3 py-1 text-[11px] font-medium text-ink shadow-[var(--shadow-card)] backdrop-blur-sm transition-colors hover:border-string hover:text-string-ink cursor-pointer"
                  >
                    <ArrowDown className="size-3" aria-hidden="true" />
                    <span>{hasUnreadStreamUpdate ? '有新进展' : '回到底部'}</span>
                  </button>
                </div>
              )}
            </div>

            <div
              className="pc-composer-scrim relative z-20 shrink-0 border-t border-line bg-sheet/95 px-4 pt-3 sm:px-6"
              style={{ paddingBottom: 'max(0.9rem, env(safe-area-inset-bottom, 0px))' }}
            >
              <div className="mx-auto w-full max-w-[52rem]">
                <Composer
                  onSend={handleSend}
                  onQueueSend={handleQueueSend}
                  onCompact={handleCompact}
                  onAbort={handleAbort}
                  isStopping={isStoppingTurn}
                  busy={isAnyTurnBusy}
                  isMainStreaming={isStreaming}
                  isCompacting={isCompacting}
                  queuedCompaction={queuedCompaction}
                  isBlockedByDirectSubagent={Boolean(activeDirectSubagentTaskId) && !isStreaming}
                  onOpenActiveSubagent={handleOpenActiveDirectSubagent}
                  pendingQueue={pendingQueue}
                  queueTimingHint={mainQueueTimingHint}
                  queueBusyItemId={mainQueueBusyItemId}
                  queueClearing={mainQueueClearing}
                  queueStatusAnnouncement={mainQueueAnnouncement}
                  onSwitchQueueMode={(item, mode) => void handleSwitchMainQueueMode(item, mode)}
                  onRecallQueueItem={(item) => void handleRecallMainQueueItem(item)}
                  onDeleteQueueItem={(item) => void handleDeleteMainQueueItem(item)}
                  onClearQueue={() => void handleClearMainQueue()}
                  draftInjection={mainDraftInjection}
                  onDraftInjectionConsumed={(id) => setMainDraftInjection((prev) => (prev?.id === id ? null : prev))}
                  motionAllowed={motionAllowed}
                  models={models}
                  selectedModel={selectedModel}
                  onModelChange={handleModelChange}
                  switchingModel={isSwitchingModel}
                  thinkingLevel={thinkingLevel}
                  availableThinkingLevels={availableThinkingLevels}
                  onThinkingChange={handleThinkingChange}
                  switchingThinking={isSwitchingThinking}
                  onOpenApiKeyModal={() => setIsApiKeyModalOpen(true)}
                  tokenUsage={tokenUsage}
                />
              </div>
            </div>
          </>
        )}
      </main>

      {isDesktopEngineering ? (
        isEngineeringPinned ? (
          <aside
            className="pc-stage-frame relative z-10 w-[22.5rem] shrink-0 overflow-hidden xl:my-2.5 xl:mr-2.5 xl:ml-1 xl:rounded-[22px] 2xl:w-[24.5rem]"
            aria-label="工程状态"
          >
            <EngineeringPanel {...engineeringSharedProps} onClose={closePinnedEngineeringPanel} />
          </aside>
        ) : isSmokeViewportOpen ? (
          <aside
            className="pc-stage-frame relative z-10 w-[26rem] shrink-0 overflow-hidden xl:my-2.5 xl:mr-2.5 xl:ml-1 xl:rounded-[22px] 2xl:w-[29rem]"
            aria-label="实时游戏视口"
          >
            <SmokeViewportPanel {...smokeViewportSharedProps} />
          </aside>
        ) : null
      ) : (
        <>
          <Drawer
            id={engineeringDrawerId}
            side="end"
            isOpen={isEngineeringDrawerOpen}
            onClose={() => setIsEngineeringDrawerOpen(false)}
            ariaLabel="工程状态"
          >
            <EngineeringPanel
              {...engineeringSharedProps}
              onClose={() => setIsEngineeringDrawerOpen(false)}
              closeDataAutofocus
              inDrawer
            />
          </Drawer>
          <Drawer
            id={smokeDrawerId}
            side="end"
            isOpen={isSmokeViewportOpen}
            onClose={() => setIsSmokeViewportOpen(false)}
            ariaLabel="实时游戏视口"
          >
            <SmokeViewportPanel {...smokeViewportSharedProps} closeDataAutofocus inDrawer />
          </Drawer>
        </>
      )}

      <WorkspaceDialog
        isOpen={isSwitcherOpen}
        onClose={() => setIsSwitcherOpen(false)}
        activeWorkspace={activeWorkspace}
        recentWorkspaces={recentWorkspaces}
        workspaceRuntimes={workspaceRuntimes}
        onWorkspaceChanged={handleWorkspaceChanged}
        onWorkspacesListUpdated={(overview) => applyWorkspacesOverview(overview, { syncActive: false })}
      />

      <ApiKeyDialog
        isOpen={isApiKeyModalOpen}
        onClose={() => setIsApiKeyModalOpen(false)}
        providers={providers}
        currentModel={selectedModel}
        busy={isAnyWorkspaceBusy}
        onModelsUpdated={applyModelsState}
      />

      <SettingsDialog
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        preference={schemePreference}
        systemScheme={systemScheme}
        onSelectScheme={setSchemePreference}
        ambientEnabled={ambientEnabled}
        onToggleAmbient={setAmbientEnabled}
        onOpenApiKey={() => setIsApiKeyModalOpen(true)}
        translatorConfig={translatorConfig}
        latestSmokeConfig={latestSmokeConfig}
        onTranslatorConfigUpdated={(next) => {
          markSyncSeqHandled(next.ollamaSync?.syncSeq);
          setTranslatorConfig(next);
          void refreshEngineeringStatus(true);
        }}
        onToolsUpdated={() => void refreshEngineeringStatus(true)}
        onOllamaSyncSeq={markSyncSeqHandled}
        onShowToast={pushToast}
        busy={isAnyTurnBusy}
      />

      <ConfirmDialog
        isOpen={Boolean(pendingDeleteSession)}
        onClose={() => setPendingDeleteSession(null)}
        onConfirm={confirmDeleteSession}
        title="删除对话"
        description={
          pendingDeleteSession
            ? `确定要删除会话「${pendingDeleteSession.title}」吗？此操作仅移除会话记录，不会删除工作区目录中的任何游戏文件。`
            : ''
        }
        busy={isAnyTurnBusy}
      />

      <ToastRegion toasts={toasts} onDismiss={dismissToast} suppress={isAnyModalOpen} />
    </div>
  );
}

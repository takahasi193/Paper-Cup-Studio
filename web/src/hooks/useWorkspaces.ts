import * as React from 'react';
import type { OtherWorkspaceSessionsState, WorkspaceAlertStatus } from '@/components/layout/Sidebar.js';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import {
  fetchWorkspaceSessions,
  indexWorkspaceRuntimes,
  lookupWorkspaceMapEntry,
  normalizeWorkspaceKey,
  setClientWorkspace,
  type SessionSummary,
  type WorkspaceRuntimeStatus,
  type WorkspaceState,
} from '@/lib/api.js';
import { getPathBase } from '@/lib/paths.js';

const TAB_WORKSPACE_KEY = 'papercup:tab-workspace';

export function readInitialTabWorkspaceHint(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const fromQuery = new URLSearchParams(window.location.search).get('workspace')?.trim();
    if (fromQuery) return fromQuery;
  } catch {
    // Ignore URL parse error
  }
  try {
    const fromSession = window.sessionStorage.getItem(TAB_WORKSPACE_KEY)?.trim();
    if (fromSession) return fromSession;
  } catch {
    // Ignore sessionStorage read error
  }
  return null;
}

export function persistTabWorkspace(wsPath: string): void {
  if (typeof window === 'undefined' || !wsPath.trim()) return;
  try {
    window.sessionStorage.setItem(TAB_WORKSPACE_KEY, wsPath);
  } catch {
    // Ignore sessionStorage write error
  }
}

export interface UseWorkspacesOptions {
  pushToast: (toast: Omit<ToastItem, 'id'>) => void;
}

function omitWorkspaceKey(
  prev: Record<string, OtherWorkspaceSessionsState>,
  wsPath: string
): { next: Record<string, OtherWorkspaceSessionsState>; removed: boolean } {
  const lower = wsPath.toLowerCase();
  let removed = false;
  const next: Record<string, OtherWorkspaceSessionsState> = {};
  for (const [key, val] of Object.entries(prev)) {
    if (key.toLowerCase() === lower) removed = true;
    else next[key] = val;
  }
  return { next, removed };
}

export function useWorkspaces({ pushToast }: UseWorkspacesOptions) {
  const [activeWorkspace, setActiveWorkspace] = React.useState('');
  const [recentWorkspaces, setRecentWorkspaces] = React.useState<string[]>([]);
  const [workspaceRuntimes, setWorkspaceRuntimes] = React.useState<Record<string, WorkspaceRuntimeStatus>>({});
  const [unreadWorkspaceAlerts, setUnreadWorkspaceAlerts] = React.useState<Record<string, WorkspaceAlertStatus>>({});
  const [otherWorkspaceSessions, setOtherWorkspaceSessions] = React.useState<Record<string, OtherWorkspaceSessionsState>>({});

  const activeWorkspaceRef = React.useRef(activeWorkspace);
  activeWorkspaceRef.current = activeWorkspace;
  const prevWorkspaceRuntimesRef = React.useRef<Record<string, WorkspaceRuntimeStatus>>({});
  const otherWorkspaceSessionsRef = React.useRef(otherWorkspaceSessions);
  otherWorkspaceSessionsRef.current = otherWorkspaceSessions;
  const inFlightOtherWsRef = React.useRef<Set<string>>(new Set());

  const clearWorkspaceAlert = React.useCallback((wsPath: string) => {
    const key = normalizeWorkspaceKey(wsPath);
    if (!key) return;
    setUnreadWorkspaceAlerts((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const bindActiveWorkspace = React.useCallback(
    (nextWorkspace: string) => {
      const trimmed = nextWorkspace.trim();
      if (!trimmed) return;
      setClientWorkspace(trimmed);
      persistTabWorkspace(trimmed);
      activeWorkspaceRef.current = trimmed;
      setActiveWorkspace(trimmed);
      clearWorkspaceAlert(trimmed);
      if (typeof document !== 'undefined') {
        document.title = `${getPathBase(trimmed) || trimmed} · Paper Cup Studio`;
      }
    },
    [clearWorkspaceAlert]
  );

  const replaceWorkspaceRuntimes = React.useCallback((runtimes?: WorkspaceRuntimeStatus[]) => {
    if (!Array.isArray(runtimes)) return;
    const nextMap = indexWorkspaceRuntimes(runtimes);
    prevWorkspaceRuntimesRef.current = nextMap;
    setWorkspaceRuntimes(nextMap);
  }, []);

  const applyWorkspacesOverview = React.useCallback(
    (overview: WorkspaceState, options?: { syncActive?: boolean }) => {
      const recentList =
        Array.isArray(overview.recent) && overview.recent.length > 0
          ? overview.recent
          : overview.active
            ? [overview.active]
            : [];
      if (recentList.length > 0) setRecentWorkspaces(recentList);
      if (options?.syncActive && overview.active) bindActiveWorkspace(overview.active);
      if (!Array.isArray(overview.runtimes)) return;

      const nextMap = indexWorkspaceRuntimes(overview.runtimes);
      const prevMap = prevWorkspaceRuntimesRef.current;
      const currentKey = normalizeWorkspaceKey(activeWorkspaceRef.current);
      for (const [key, nextRt] of Object.entries(nextMap)) {
        if (key === currentKey || !prevMap[key]?.busy || nextRt.busy) continue;
        const label = getPathBase(nextRt.workspace) || nextRt.workspace;
        if (nextRt.lastTerminalStatus === 'completed') {
          setUnreadWorkspaceAlerts((prev) => ({ ...prev, [key]: 'completed' }));
          pushToast({
            tone: 'success',
            title: `工作区「${label}」已完成`,
            message: '后台会话已处理完成，点击左侧工作区可随时查看结果。',
            durationMs: 5200,
          });
        } else if (nextRt.lastTerminalStatus === 'error') {
          setUnreadWorkspaceAlerts((prev) => ({ ...prev, [key]: 'error' }));
          pushToast({
            tone: 'warning',
            title: `工作区「${label}」执行出错`,
            message: nextRt.lastError || '后台会话遇到错误，点击左侧工作区查看详情。',
            durationMs: 6400,
          });
        }
      }
      prevWorkspaceRuntimesRef.current = nextMap;
      setWorkspaceRuntimes(nextMap);
    },
    [bindActiveWorkspace, pushToast]
  );

  const handleWorkspacesStatus = React.useCallback(
    (overview: WorkspaceState) => applyWorkspacesOverview(overview, { syncActive: false }),
    [applyWorkspacesOverview]
  );

  const lookupOtherWorkspaceState = React.useCallback(
    (wsPath: string) => lookupWorkspaceMapEntry(otherWorkspaceSessionsRef.current, wsPath),
    []
  );

  const invalidateOtherWorkspaceCache = React.useCallback((wsPath: string) => {
    setOtherWorkspaceSessions((prev) => {
      const { next, removed } = omitWorkspaceKey(prev, wsPath);
      return removed ? next : prev;
    });
  }, []);

  const seedOtherWorkspaceCache = React.useCallback((wsPath: string, list: SessionSummary[]) => {
    if (!wsPath || list.length === 0) return;
    setOtherWorkspaceSessions((prev) => {
      const { next } = omitWorkspaceKey(prev, wsPath);
      next[wsPath] = { loading: false, loaded: true, sessions: list };
      return next;
    });
  }, []);

  const handleExpandOtherWorkspace = React.useCallback(
    (wsPath: string, force = false) => {
      const wsKey = normalizeWorkspaceKey(wsPath) || wsPath;
      const cur = lookupOtherWorkspaceState(wsPath);
      if (inFlightOtherWsRef.current.has(wsKey) || cur?.loading || (cur?.loaded && !cur.error && !force)) return;

      inFlightOtherWsRef.current.add(wsKey);
      setOtherWorkspaceSessions((prev) => ({
        ...prev,
        [wsPath]: { loading: true, loaded: false, sessions: cur?.sessions ?? prev[wsPath]?.sessions ?? [] },
      }));

      fetchWorkspaceSessions(wsPath)
        .then((res) =>
          setOtherWorkspaceSessions((prev) => ({
            ...prev,
            [wsPath]: { loading: false, loaded: true, sessions: res.sessions },
          }))
        )
        .catch((err) =>
          setOtherWorkspaceSessions((prev) => ({
            ...prev,
            [wsPath]: { loading: false, loaded: false, error: err instanceof Error ? err.message : '加载失败', sessions: [] },
          }))
        )
        .finally(() => inFlightOtherWsRef.current.delete(wsKey));
    },
    [lookupOtherWorkspaceState]
  );

  return {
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
  };
}

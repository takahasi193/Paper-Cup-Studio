/**
 * Workspace management and engineering status API endpoints.
 */

import { apiRequest } from './client.js';
import type { EngineeringStatus, SessionHistoryState, SessionSummary, WorkspaceState } from './types.js';

export async function fetchWorkspaces(signal?: AbortSignal): Promise<WorkspaceState> {
  const res = await fetch('/api/workspaces', { signal });
  if (!res.ok) throw new Error('Failed to load workspaces');
  return res.json();
}

export function selectWorkspace(
  workspacePath: string,
  options?: { updateGlobalActive?: boolean }
): Promise<WorkspaceState> {
  return apiRequest('/api/workspaces/select', 'Failed to switch workspace', {
    method: 'POST',
    body: {
      workspace: workspacePath,
      ...(options?.updateGlobalActive === false ? { updateGlobalActive: false } : {}),
    },
  });
}

export function removeWorkspace(workspacePath: string): Promise<WorkspaceState> {
  return apiRequest('/api/workspaces/remove', 'Failed to remove workspace', {
    method: 'POST',
    body: { workspace: workspacePath },
  });
}

export function pickWorkspaceFolder(
  initialDir?: string
): Promise<{ ok: boolean; canceled: boolean; path: string | null }> {
  return apiRequest('/api/workspaces/pick', 'Failed to pick workspace folder', {
    method: 'POST',
    body: initialDir ? { initialDir } : {},
  });
}

export function fetchWorkspaceSessions(
  workspacePath: string,
  signal?: AbortSignal
): Promise<{ workspace: string; sessions: SessionSummary[] }> {
  return apiRequest(
    `/api/workspaces/sessions?workspace=${encodeURIComponent(workspacePath)}`,
    'Failed to load workspace sessions',
    { signal }
  );
}

export function openWorkspaceSession(
  workspacePath: string,
  sessionId: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; workspaces: WorkspaceState; session: SessionHistoryState }> {
  return apiRequest('/api/workspaces/open-session', 'Failed to open workspace session', {
    method: 'POST',
    body: { workspace: workspacePath, sessionId, updateGlobalActive: false },
    signal,
  });
}

export function fetchEngineeringStatus(
  forceRefresh = false,
  signal?: AbortSignal
): Promise<EngineeringStatus> {
  return apiRequest(
    forceRefresh ? '/api/engineering/status?refresh=1' : '/api/engineering/status',
    'Failed to fetch engineering status',
    { signal }
  );
}

import {
  fetchSubagentTaskDetail,
  getClientWorkspace,
  normalizeWorkspaceKey,
  SubagentTaskSnapshot,
  SubagentTaskSummary,
} from '@/lib/api.js';

interface CachedSnapshotEntry {
  snapshot: SubagentTaskSnapshot;
  cachedAt: number;
}

const MAX_CACHE_ENTRIES = 48;
const RUNNING_PREFETCH_FRESH_MS = 1200;

const snapshotCache = new Map<string, CachedSnapshotEntry>();
const inFlightRequests = new Map<string, Promise<SubagentTaskSnapshot>>();

function buildCacheKey(taskId: string, workspace?: string | null): string {
  const cleanId = taskId.trim();
  if (!cleanId) return '';
  const ws = normalizeWorkspaceKey(workspace ?? getClientWorkspace() ?? '');
  return `${ws}::${cleanId}`;
}

export function getCachedSubagentTask(
  taskId: string | null | undefined,
  workspace?: string | null
): SubagentTaskSnapshot | null {
  const key = taskId ? buildCacheKey(taskId, workspace) : '';
  const entry = key ? snapshotCache.get(key) : undefined;
  if (!entry) return null;
  snapshotCache.delete(key);
  snapshotCache.set(key, entry);
  return entry.snapshot;
}

export function setCachedSubagentTask(
  snapshot: SubagentTaskSnapshot,
  workspace?: string | null
): void {
  const key = snapshot?.taskId ? buildCacheKey(snapshot.taskId, workspace) : '';
  if (!key) return;
  snapshotCache.delete(key);
  snapshotCache.set(key, { snapshot, cachedAt: Date.now() });
  while (snapshotCache.size > MAX_CACHE_ENTRIES) {
    const oldest = snapshotCache.keys().next().value;
    if (!oldest) break;
    snapshotCache.delete(oldest);
  }
}

export function isSubagentTaskCacheFreshForSummary(
  cached: SubagentTaskSnapshot | null,
  summary: SubagentTaskSummary | null | undefined
): boolean {
  if (!cached || !summary || cached.taskId !== summary.taskId) return false;
  if (cached.status === 'running' || summary.status === 'running') return false;
  return (
    cached.status === summary.status &&
    cached.activityState === summary.activityState &&
    cached.toolCallCount === summary.toolCallCount &&
    cached.artifactsCount === summary.artifactsCount &&
    (cached.compactionCount ?? 0) === (summary.compactionCount ?? 0) &&
    Boolean(cached.resumable) === Boolean(summary.resumable)
  );
}

export function loadSubagentTaskCached(
  taskId: string,
  options?: { workspace?: string | null; force?: boolean }
): Promise<SubagentTaskSnapshot> {
  const cleanId = taskId.trim();
  const key = buildCacheKey(cleanId, options?.workspace);
  const existing = !options?.force && key ? inFlightRequests.get(key) : undefined;
  if (existing) return existing;

  const req = fetchSubagentTaskDetail(cleanId)
    .then((snap) => {
      setCachedSubagentTask(snap, options?.workspace);
      return snap;
    })
    .finally(() => {
      if (key && inFlightRequests.get(key) === req) inFlightRequests.delete(key);
    });

  if (key) inFlightRequests.set(key, req);
  return req;
}

export function prefetchSubagentTask(
  taskId: string | null | undefined,
  options?: { workspace?: string | null; summary?: SubagentTaskSummary | null }
): void {
  const cleanId = taskId?.trim();
  const key = cleanId ? buildCacheKey(cleanId, options?.workspace) : '';
  if (!cleanId || !key || inFlightRequests.has(key)) return;

  const entry = snapshotCache.get(key);
  if (entry) {
    if (options?.summary && isSubagentTaskCacheFreshForSummary(entry.snapshot, options.summary)) return;
    if (!options?.summary && entry.snapshot.status !== 'running') return;
    if (entry.snapshot.status === 'running' && Date.now() - entry.cachedAt < RUNNING_PREFETCH_FRESH_MS) return;
  }

  void loadSubagentTaskCached(cleanId, { workspace: options?.workspace }).catch(() => {});
}

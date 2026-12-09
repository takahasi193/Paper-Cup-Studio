/**
 * Subagent task inspection, messaging, queueing, compaction, and role-model config endpoints.
 */

import { apiRequest } from './client.js';
import type {
  ChatImageAttachment,
  CompactSubagentResponse,
  MessageWindowOptions,
  PendingQueueState,
  QueuedMessageItem,
  QueuedMessageMode,
  RestoredDraftPayload,
  SubagentModelsConfigState,
  SubagentModelsConfigUpdatePayload,
  SubagentTaskSnapshot,
} from './types.js';

export function fetchSubagentTaskDetail(
  taskId: string,
  signal?: AbortSignal,
  options?: MessageWindowOptions
): Promise<SubagentTaskSnapshot> {
  const params = new URLSearchParams();
  if (typeof options?.limit === 'number' && Number.isFinite(options.limit) && options.limit >= 0) {
    params.set('limit', String(Math.floor(options.limit)));
  }
  if (typeof options?.before === 'number' && Number.isFinite(options.before) && options.before >= 0) {
    params.set('before', String(Math.floor(options.before)));
  }
  const qs = params.toString();
  return apiRequest(
    `/api/subagents/tasks/${encodeURIComponent(taskId)}${qs ? `?${qs}` : ''}`,
    'Failed to load subagent task detail',
    { signal }
  );
}

export function sendSubagentMessage(
  taskId: string,
  message: string,
  images?: ChatImageAttachment[]
): Promise<{ ok: boolean; taskId: string; threadId: string; status: 'started' }> {
  return apiRequest(`/api/subagents/tasks/${encodeURIComponent(taskId)}/message`, '发送子代理消息失败', {
    method: 'POST',
    body: { message, ...(images && images.length > 0 ? { images } : {}) },
  });
}

export function abortSubagentTask(
  taskId: string
): Promise<{ ok: boolean; aborted: boolean; restoredDraft?: RestoredDraftPayload | null }> {
  return apiRequest(`/api/subagents/tasks/${encodeURIComponent(taskId)}/abort`, '中止子代理任务失败', {
    method: 'POST',
  });
}

export function enqueueSubagentMessage(
  taskId: string,
  message: string,
  mode: QueuedMessageMode,
  images?: ChatImageAttachment[]
): Promise<{ ok: boolean; taskId: string; threadId: string; item: QueuedMessageItem; queue: PendingQueueState }> {
  return apiRequest(`/api/subagents/tasks/${encodeURIComponent(taskId)}/queue`, '加入子代理待投递队列失败', {
    method: 'POST',
    body: { message, mode, ...(images && images.length > 0 ? { images } : {}) },
  });
}

export function switchSubagentQueueItemMode(
  taskId: string,
  itemId: string,
  mode: QueuedMessageMode
): Promise<{ ok: boolean; found: boolean; item?: QueuedMessageItem | null; queue: PendingQueueState }> {
  return apiRequest(
    `/api/subagents/tasks/${encodeURIComponent(taskId)}/queue/${encodeURIComponent(itemId)}`,
    '切换子代理队列模式失败',
    { method: 'PATCH', body: { mode } }
  );
}

export function removeSubagentQueueItem(
  taskId: string,
  itemId: string
): Promise<{
  ok: boolean;
  found: boolean;
  removed?: QueuedMessageItem | null;
  removedImages?: ChatImageAttachment[];
  queue: PendingQueueState;
}> {
  return apiRequest(
    `/api/subagents/tasks/${encodeURIComponent(taskId)}/queue/${encodeURIComponent(itemId)}`,
    '移除子代理队列消息失败',
    { method: 'DELETE' }
  );
}

export function clearSubagentQueue(taskId: string): Promise<{
  ok: boolean;
  taskId: string;
  threadId: string;
  cleared: PendingQueueState;
  restoredDraft: RestoredDraftPayload | null;
  queue: PendingQueueState;
}> {
  return apiRequest(`/api/subagents/tasks/${encodeURIComponent(taskId)}/queue`, '清空子代理队列失败', {
    method: 'DELETE',
  });
}

export function compactSubagent(
  taskId: string,
  focus?: string
): Promise<CompactSubagentResponse> {
  const trimmed = focus?.trim();
  return apiRequest(`/api/subagents/${encodeURIComponent(taskId)}/compact`, '压缩子代理上下文失败', {
    method: 'POST',
    body: trimmed ? { focus: trimmed } : {},
  });
}

export function fetchSubagentModelsConfig(signal?: AbortSignal): Promise<SubagentModelsConfigState> {
  return apiRequest('/api/config/subagents', '读取子 Agent 模型配置失败', { signal });
}

export function updateSubagentModelsConfig(
  patch: SubagentModelsConfigUpdatePayload
): Promise<SubagentModelsConfigState & { ok: boolean }> {
  return apiRequest('/api/config/subagents', '保存子 Agent 模型配置失败', {
    method: 'POST',
    body: patch,
  });
}

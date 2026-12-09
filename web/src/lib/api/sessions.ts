/**
 * Main agent turn execution, queue management, session history, compaction, and chat form endpoints.
 */

import { apiRequest } from './client.js';
import type {
  ChatFormRecord,
  ChatImageAttachment,
  CompactSessionResponse,
  MessageWindowOptions,
  PendingQueueState,
  QueuedMessageItem,
  QueuedMessageMode,
  RestoredDraftPayload,
  SessionHistoryState,
  SubmitChatFormItemPayload,
  SubmitChatFormResponse,
} from './types.js';

export function startTurn(
  prompt: string,
  model?: string,
  images?: ChatImageAttachment[]
): Promise<{ ok: boolean }> {
  return apiRequest('/api/turns/start', 'Failed to start turn', {
    method: 'POST',
    body: { prompt, model, ...(images && images.length > 0 ? { images } : {}) },
  });
}

export function abortTurn(): Promise<{
  ok: boolean;
  aborted: boolean;
  restoredDraft?: RestoredDraftPayload | null;
}> {
  return apiRequest('/api/turns/abort', 'Failed to abort turn', { method: 'POST' });
}

export function enqueueTurnMessage(
  prompt: string,
  mode: QueuedMessageMode,
  images?: ChatImageAttachment[]
): Promise<{ ok: boolean; item: QueuedMessageItem; queue: PendingQueueState }> {
  return apiRequest('/api/turns/queue', '加入待投递队列失败', {
    method: 'POST',
    body: { prompt, mode, ...(images && images.length > 0 ? { images } : {}) },
  });
}

export function switchTurnQueueItemMode(
  itemId: string,
  mode: QueuedMessageMode
): Promise<{ ok: boolean; found: boolean; item?: QueuedMessageItem | null; queue: PendingQueueState }> {
  return apiRequest(`/api/turns/queue/${encodeURIComponent(itemId)}`, '切换队列模式失败', {
    method: 'PATCH',
    body: { mode },
  });
}

export function removeTurnQueueItem(itemId: string): Promise<{
  ok: boolean;
  found: boolean;
  removed?: QueuedMessageItem | null;
  removedImages?: ChatImageAttachment[];
  queue: PendingQueueState;
}> {
  return apiRequest(`/api/turns/queue/${encodeURIComponent(itemId)}`, '移除队列消息失败', {
    method: 'DELETE',
  });
}

export function clearTurnQueue(): Promise<{
  ok: boolean;
  cleared: PendingQueueState;
  restoredDraft: RestoredDraftPayload | null;
  queue: PendingQueueState;
}> {
  return apiRequest('/api/turns/queue', '清空队列失败', { method: 'DELETE' });
}

export function fetchSessionHistory(
  signal?: AbortSignal,
  options?: MessageWindowOptions
): Promise<SessionHistoryState> {
  const params = new URLSearchParams();
  if (typeof options?.limit === 'number' && Number.isFinite(options.limit) && options.limit >= 0) {
    params.set('limit', String(Math.floor(options.limit)));
  }
  if (typeof options?.before === 'number' && Number.isFinite(options.before) && options.before >= 0) {
    params.set('before', String(Math.floor(options.before)));
  }
  const qs = params.toString();
  return apiRequest(`/api/session/history${qs ? `?${qs}` : ''}`, 'Failed to load session history', { signal });
}

export function resetSession(): Promise<SessionHistoryState & { ok: boolean }> {
  return apiRequest('/api/session/new', 'Failed to start new session', { method: 'POST' });
}

export function compactSession(focus?: string): Promise<CompactSessionResponse> {
  const trimmed = focus?.trim();
  return apiRequest('/api/session/compact', '压缩会话上下文失败', {
    method: 'POST',
    body: trimmed ? { focus: trimmed } : {},
  });
}

export function selectSession(
  sessionId: string,
  signal?: AbortSignal
): Promise<SessionHistoryState & { ok: boolean }> {
  return apiRequest('/api/sessions/select', 'Failed to switch session', {
    method: 'POST',
    body: { sessionId },
    signal,
  });
}

export function deleteSession(sessionId: string): Promise<SessionHistoryState & { ok: boolean }> {
  return apiRequest('/api/sessions/delete', 'Failed to delete session', {
    method: 'POST',
    body: { sessionId },
  });
}

export function submitChatForm(
  formId: string,
  payload: {
    items: SubmitChatFormItemPayload[];
    dismissedNames?: string[];
    autoContinue?: boolean;
    model?: string;
  }
): Promise<SubmitChatFormResponse> {
  return apiRequest(`/api/vn/forms/${encodeURIComponent(formId)}/submit`, '提交角色译名表单失败', {
    method: 'POST',
    body: payload,
  });
}

export function cancelChatFormRequest(
  formId: string
): Promise<{ ok: boolean; form: ChatFormRecord }> {
  return apiRequest(`/api/vn/forms/${encodeURIComponent(formId)}/cancel`, '取消角色确认表单失败', {
    method: 'POST',
  });
}

import * as React from 'react';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import {
  ApiRequestError,
  type ChatImageAttachment,
  type PendingQueueState,
  type QueuedMessageItem,
  type QueuedMessageMode,
  type RestoredDraftPayload,
} from '@/lib/api.js';

export const EMPTY_PENDING_QUEUE: PendingQueueState = { steering: [], followUp: [] };

const supportsFieldSizing = () =>
  typeof window !== 'undefined' && Boolean(window.CSS?.supports?.('field-sizing', 'content'));

export function syncTextareaHeight(el: HTMLTextAreaElement | null, maxHeightPx = 208): void {
  if (!el || supportsFieldSizing()) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, maxHeightPx)}px`;
}

export function resetTextareaHeight(el: HTMLTextAreaElement | null): void {
  if (el && !supportsFieldSizing()) el.style.height = 'auto';
}

export function focusTextareaEnd(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  el.focus();
  const end = el.value.length;
  try {
    el.setSelectionRange(end, end);
  } catch {
    // Ignore selection errors on unsupported inputs
  }
}

export interface UsePendingQueueControllerOptions {
  setQueue: (queue: PendingQueueState) => void;
  switchMode: (itemId: string, nextMode: QueuedMessageMode) => Promise<{ queue: PendingQueueState }>;
  removeItem: (
    itemId: string
  ) => Promise<{
    queue: PendingQueueState;
    removed?: { text?: string } | null;
    removedImages?: ChatImageAttachment[];
  }>;
  clearAll: () => Promise<{ queue: PendingQueueState; restoredDraft?: RestoredDraftPayload | null }>;
  onRestoreText: (restoreId: string, text: string, images?: ChatImageAttachment[]) => void;
  onShowToast?: (toast: Omit<ToastItem, 'id'>) => void;
  onError: (title: string, message: string) => void;
  onBeforeAction?: () => void;
}

export function usePendingQueueController({
  setQueue,
  switchMode,
  removeItem,
  clearAll,
  onRestoreText,
  onShowToast,
  onError,
  onBeforeAction,
}: UsePendingQueueControllerOptions) {
  const [busyItemId, setBusyItemId] = React.useState<string | null>(null);
  const [clearing, setClearing] = React.useState(false);
  const [announcement, setAnnouncement] = React.useState('');
  const handledRestoreIdsRef = React.useRef<Set<string>>(new Set());

  const applyRestoredDraft = React.useCallback(
    (
      restored: RestoredDraftPayload | null | undefined,
      reason: 'aborted' | 'error' | 'cleared' = 'aborted'
    ) => {
      if (!restored?.text?.trim()) return;
      if (handledRestoreIdsRef.current.has(restored.restoreId)) return;
      handledRestoreIdsRef.current.add(restored.restoreId);
      if (handledRestoreIdsRef.current.size > 40) {
        const first = handledRestoreIdsRef.current.values().next().value;
        if (first) handledRestoreIdsRef.current.delete(first);
      }
      onRestoreText(restored.restoreId, restored.text);
      const dropHint =
        restored.droppedFollowUpCount > 0
          ? `（已舍弃其余 ${restored.droppedFollowUpCount} 条后续排队）`
          : '';
      const message =
        reason === 'cleared'
          ? `已清空队列并将消息恢复到输入框${dropHint}`
          : `已将未送达消息恢复到输入框${dropHint}`;
      setAnnouncement(message);
      onShowToast?.({
        tone: 'info',
        title: '未送达指令已回填输入框',
        message,
        durationMs: 5200,
      });
    },
    [onRestoreText, onShowToast]
  );

  const runItemAction = async (
    itemId: string,
    errorTitle: string,
    action: () => Promise<void>,
    alreadyDeliveredNotice?: string
  ) => {
    setBusyItemId(itemId);
    onBeforeAction?.();
    try {
      await action();
    } catch (err: unknown) {
      if (err instanceof ApiRequestError && err.queue) setQueue(err.queue);
      if (err instanceof ApiRequestError && err.code === 'ALREADY_DELIVERED') {
        if (alreadyDeliveredNotice) setAnnouncement(alreadyDeliveredNotice);
      } else {
        onError(errorTitle, err instanceof Error ? err.message : errorTitle);
      }
    } finally {
      setBusyItemId(null);
    }
  };

  const handleSwitchMode = (item: QueuedMessageItem, nextMode: QueuedMessageMode) =>
    runItemAction(
      item.id,
      '切换队列模式失败',
      async () => {
        const res = await switchMode(item.id, nextMode);
        setQueue(res.queue);
        setAnnouncement(nextMode === 'steer' ? '已升为插话' : '已转为排队');
      },
      '该消息已送达模型'
    );

  const handleRecallItem = (item: QueuedMessageItem) =>
    runItemAction(
      item.id,
      '撤回队列消息失败',
      async () => {
        const res = await removeItem(item.id);
        setQueue(res.queue);
        const recalledText = res.removed?.text || item.text;
        const recalledImages = res.removedImages;
        if (recalledText || (recalledImages && recalledImages.length > 0)) {
          onRestoreText(`recall-${item.id}-${Date.now()}`, recalledText, recalledImages);
          setAnnouncement('已撤回至输入框编辑');
        }
      },
      '该消息已送达模型，无法撤回'
    );

  const handleDeleteItem = (item: QueuedMessageItem) =>
    runItemAction(item.id, '删除队列消息失败', async () => {
      const res = await removeItem(item.id);
      setQueue(res.queue);
      setAnnouncement('已删除待投递消息');
    });

  const handleClearAll = async () => {
    setClearing(true);
    onBeforeAction?.();
    try {
      const res = await clearAll();
      setQueue(res.queue);
      if (res.restoredDraft?.text) {
        applyRestoredDraft(res.restoredDraft, 'cleared');
      } else {
        setAnnouncement('已清空全部待投递消息');
      }
    } catch (err: unknown) {
      onError('清空队列失败', err instanceof Error ? err.message : '清空队列失败');
    } finally {
      setClearing(false);
    }
  };

  const resetQueueUi = React.useCallback(() => {
    setBusyItemId(null);
    setClearing(false);
  }, []);

  return {
    busyItemId,
    clearing,
    announcement,
    setAnnouncement,
    applyRestoredDraft,
    handleSwitchMode,
    handleRecallItem,
    handleDeleteItem,
    handleClearAll,
    resetQueueUi,
  };
}

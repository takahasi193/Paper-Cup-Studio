import * as React from 'react';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import {
  fetchEngineeringStatus,
  fetchWorkbenchState,
  type BatchProgressEvent,
  type EngineeringStatus,
  type LivePostQaProgress,
  type WorkbenchState,
  type WorkbenchTranslateJobState,
} from '@/lib/api.js';
import { isAbortError } from '@/lib/utils.js';

export interface UseWorkbenchSyncOptions {
  pushToast: (toast: Omit<ToastItem, 'id'>) => void;
}

const BATCH_PROGRESS_THROTTLE_MS = 600;

export function useWorkbenchSync({ pushToast }: UseWorkbenchSyncOptions) {
  const [engineeringStatus, setEngineeringStatus] = React.useState<EngineeringStatus | null>(null);
  const [workbenchState, setWorkbenchState] = React.useState<WorkbenchState | null>(null);
  const [corpusVersion, setCorpusVersion] = React.useState(0);
  const [livePostQaProgress, setLivePostQaProgress] = React.useState<LivePostQaProgress | null>(null);

  const workspaceFetchEpochRef = React.useRef(0);
  const workspaceFetchAbortRef = React.useRef<AbortController | null>(null);
  const engineeringReqSeqRef = React.useRef(0);
  const batchProgressTimerRef = React.useRef<number | null>(null);
  const lastBatchRefreshAtRef = React.useRef(0);

  const clearBatchProgressTimer = React.useCallback(() => {
    if (batchProgressTimerRef.current !== null) {
      window.clearTimeout(batchProgressTimerRef.current);
      batchProgressTimerRef.current = null;
    }
  }, []);

  const bumpCorpusVersion = React.useCallback(() => {
    setCorpusVersion((v) => v + 1);
  }, []);

  const applyWorkbenchSnapshot = React.useCallback((wb: WorkbenchState) => {
    setWorkbenchState(wb);
    if (wb.engineeringStatus) setEngineeringStatus(wb.engineeringStatus);
  }, []);

  const beginWorkspaceFetchBatch = React.useCallback(() => {
    clearBatchProgressTimer();
    workspaceFetchAbortRef.current?.abort();
    const controller = new AbortController();
    workspaceFetchAbortRef.current = controller;
    const epoch = ++workspaceFetchEpochRef.current;
    engineeringReqSeqRef.current += 1;
    setLivePostQaProgress(null);
    return { epoch, signal: controller.signal };
  }, [clearBatchProgressTimer]);

  React.useEffect(
    () => () => {
      clearBatchProgressTimer();
      workspaceFetchAbortRef.current?.abort();
    },
    [clearBatchProgressTimer]
  );

  const clearWorkbenchState = React.useCallback(() => {
    clearBatchProgressTimer();
    setEngineeringStatus(null);
    setWorkbenchState(null);
    setLivePostQaProgress(null);
    bumpCorpusVersion();
  }, [bumpCorpusVersion, clearBatchProgressTimer]);

  const fetchWorkbenchForEpoch = React.useCallback(
    (epoch: number, signal: AbortSignal, forceRefresh = false) => {
      if (workspaceFetchEpochRef.current !== epoch || signal.aborted) return;
      fetchWorkbenchState(forceRefresh, signal)
        .then((wb) => {
          if (workspaceFetchEpochRef.current === epoch) {
            applyWorkbenchSnapshot(wb);
            bumpCorpusVersion();
          }
        })
        .catch((err) => {
          if (!isAbortError(err)) console.error('Failed to load workbench state:', err);
        });
    },
    [applyWorkbenchSnapshot, bumpCorpusVersion]
  );

  const refreshEngineeringStatus = React.useCallback(
    (forceRefresh = false) => {
      const epoch = workspaceFetchEpochRef.current;
      const reqSeq = ++engineeringReqSeqRef.current;
      const isCurrent = () =>
        workspaceFetchEpochRef.current === epoch && engineeringReqSeqRef.current === reqSeq;
      return fetchWorkbenchState(forceRefresh)
        .then((wb) => {
          if (isCurrent()) {
            applyWorkbenchSnapshot(wb);
            bumpCorpusVersion();
          }
        })
        .catch((err) => {
          if (isAbortError(err)) return;
          console.error('Failed to load workbench state:', err);
          void fetchEngineeringStatus(forceRefresh)
            .then((status) => {
              if (isCurrent()) setEngineeringStatus(status);
            })
            .catch(() => {});
        });
    },
    [applyWorkbenchSnapshot, bumpCorpusVersion]
  );

  const clearLivePostQaProgress = React.useCallback(() => {
    setLivePostQaProgress(null);
  }, []);

  const handleBatchProgress = React.useCallback(
    (event?: BatchProgressEvent | null) => {
      if (event?.type === 'post_qa') {
        if (
          event.status === 'running' &&
          typeof event.total === 'number' &&
          Number.isFinite(event.total) &&
          event.total > 0
        ) {
          setLivePostQaProgress({
            completed: typeof event.completed === 'number' && Number.isFinite(event.completed) ? event.completed : 0,
            total: event.total,
            ...(typeof event.summary === 'string' && event.summary ? { summary: event.summary } : {}),
          });
        } else {
          setLivePostQaProgress(null);
        }
      }

      bumpCorpusVersion();

      const isTerminalPostQa = event?.type === 'post_qa' && event.status !== 'running';
      const now = Date.now();
      const elapsed = now - lastBatchRefreshAtRef.current;
      if (isTerminalPostQa || elapsed >= BATCH_PROGRESS_THROTTLE_MS) {
        clearBatchProgressTimer();
        lastBatchRefreshAtRef.current = now;
        void refreshEngineeringStatus(isTerminalPostQa);
        return;
      }

      if (batchProgressTimerRef.current === null) {
        const delay = Math.max(50, BATCH_PROGRESS_THROTTLE_MS - elapsed);
        batchProgressTimerRef.current = window.setTimeout(() => {
          batchProgressTimerRef.current = null;
          lastBatchRefreshAtRef.current = Date.now();
          void refreshEngineeringStatus(false);
        }, delay);
      }
    },
    [bumpCorpusVersion, clearBatchProgressTimer, refreshEngineeringStatus]
  );

  const handleWorkbenchTranslateState = React.useCallback(
    (job: WorkbenchTranslateJobState) => {
      setWorkbenchState((prev) => (prev ? { ...prev, translateJob: job } : prev));
      if (job.status === 'running') return;
      clearBatchProgressTimer();
      void refreshEngineeringStatus(true);
      if (job.status === 'completed') {
        pushToast({
          tone: 'success',
          title: 'LLM 批译完成',
          message: `成功 ${job.summary?.succeeded ?? 0} 批，跳过 ${job.summary?.skipped ?? 0} 批`,
        });
      } else if (job.status === 'error') {
        pushToast({
          tone: 'warning',
          title: '批译已暂停/部分失败',
          message: job.error || '请检查翻译模型配置或查看错误提示',
        });
      }
    },
    [clearBatchProgressTimer, pushToast, refreshEngineeringStatus]
  );

  const handleSkillsUpdated = React.useCallback(
    (skills: string[]) => {
      setEngineeringStatus((prev) => (prev ? { ...prev, skills } : prev));
      void refreshEngineeringStatus(true);
    },
    [refreshEngineeringStatus]
  );

  const handleSmokeConfigUpdated = React.useCallback(
    () => void refreshEngineeringStatus(true),
    [refreshEngineeringStatus]
  );

  return {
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
  };
}

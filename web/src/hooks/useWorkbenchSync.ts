import * as React from 'react';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import {
  fetchEngineeringStatus,
  fetchWorkbenchState,
  type EngineeringStatus,
  type WorkbenchState,
  type WorkbenchTranslateJobState,
} from '@/lib/api.js';
import { isAbortError } from '@/lib/utils.js';

export interface UseWorkbenchSyncOptions {
  pushToast: (toast: Omit<ToastItem, 'id'>) => void;
}

export function useWorkbenchSync({ pushToast }: UseWorkbenchSyncOptions) {
  const [engineeringStatus, setEngineeringStatus] = React.useState<EngineeringStatus | null>(null);
  const [workbenchState, setWorkbenchState] = React.useState<WorkbenchState | null>(null);

  const workspaceFetchEpochRef = React.useRef(0);
  const workspaceFetchAbortRef = React.useRef<AbortController | null>(null);
  const engineeringReqSeqRef = React.useRef(0);

  const applyWorkbenchSnapshot = React.useCallback((wb: WorkbenchState) => {
    setWorkbenchState(wb);
    if (wb.engineeringStatus) setEngineeringStatus(wb.engineeringStatus);
  }, []);

  const beginWorkspaceFetchBatch = React.useCallback(() => {
    workspaceFetchAbortRef.current?.abort();
    const controller = new AbortController();
    workspaceFetchAbortRef.current = controller;
    const epoch = ++workspaceFetchEpochRef.current;
    engineeringReqSeqRef.current += 1;
    return { epoch, signal: controller.signal };
  }, []);

  React.useEffect(() => () => workspaceFetchAbortRef.current?.abort(), []);

  const clearWorkbenchState = React.useCallback(() => {
    setEngineeringStatus(null);
    setWorkbenchState(null);
  }, []);

  const fetchWorkbenchForEpoch = React.useCallback(
    (epoch: number, signal: AbortSignal, forceRefresh = false) => {
      if (workspaceFetchEpochRef.current !== epoch || signal.aborted) return;
      fetchWorkbenchState(forceRefresh, signal)
        .then((wb) => {
          if (workspaceFetchEpochRef.current === epoch) applyWorkbenchSnapshot(wb);
        })
        .catch((err) => {
          if (!isAbortError(err)) console.error('Failed to load workbench state:', err);
        });
    },
    [applyWorkbenchSnapshot]
  );

  const refreshEngineeringStatus = React.useCallback(
    (forceRefresh = false) => {
      const epoch = workspaceFetchEpochRef.current;
      const reqSeq = ++engineeringReqSeqRef.current;
      const isCurrent = () =>
        workspaceFetchEpochRef.current === epoch && engineeringReqSeqRef.current === reqSeq;
      return fetchWorkbenchState(forceRefresh)
        .then((wb) => {
          if (isCurrent()) applyWorkbenchSnapshot(wb);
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
    [applyWorkbenchSnapshot]
  );

  const handleBatchProgress = React.useCallback(
    () => void refreshEngineeringStatus(false),
    [refreshEngineeringStatus]
  );

  const handleWorkbenchTranslateState = React.useCallback(
    (job: WorkbenchTranslateJobState) => {
      setWorkbenchState((prev) => (prev ? { ...prev, translateJob: job } : prev));
      if (job.status === 'running') return;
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
    [pushToast, refreshEngineeringStatus]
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
    workspaceFetchEpochRef,
    beginWorkspaceFetchBatch,
    clearWorkbenchState,
    fetchWorkbenchForEpoch,
    refreshEngineeringStatus,
    handleBatchProgress,
    handleWorkbenchTranslateState,
    handleSkillsUpdated,
    handleSmokeConfigUpdated,
  };
}

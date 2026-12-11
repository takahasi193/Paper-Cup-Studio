import * as React from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Languages,
  RefreshCw,
  Search,
} from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog.js';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import {
  WorkbenchCorpusResponse,
  WorkbenchCorpusRow,
  fetchWorkbenchCorpus,
  updateWorkbenchCorpusRow,
} from '@/lib/api.js';
import { cn } from '@/lib/utils.js';

interface CorpusEditorDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onCorpusUpdated?: () => void;
  onShowToast?: (toast: Omit<ToastItem, 'id'>) => void;
  syncVersion?: number;
  isBackgroundUpdating?: boolean;
}

const PAGE_SIZE = 30;
const SILENT_SYNC_THROTTLE_MS = 800;
const TRACK_OPTIONS = [['all', '全部轨道'], ['scenario', '剧情轨'], ['ui', '界面轨']] as const;
const FILTER_OPTIONS = [['all', '全部'], ['untranslated', '未译'], ['translated', '已译'], ['qa_issue', 'QA 告警']] as const;
const PAGE_BTN_CLS = 'inline-flex items-center gap-1 rounded-lg border border-line bg-sheet px-2.5 py-1 disabled:opacity-45 cursor-pointer';

const rowKey = (row: WorkbenchCorpusRow): string => `${row.track}:${row.id}`;

export function CorpusEditorDialog({
  isOpen,
  onClose,
  onCorpusUpdated,
  onShowToast,
  syncVersion = 0,
  isBackgroundUpdating = false,
}: CorpusEditorDialogProps) {
  const [track, setTrack] = React.useState<'all' | 'scenario' | 'ui'>('all');
  const [filter, setFilter] = React.useState<'all' | 'untranslated' | 'translated' | 'qa_issue'>('all');
  const [search, setSearch] = React.useState('');
  const [debouncedSearch, setDebouncedSearch] = React.useState('');
  const [page, setPage] = React.useState(1);
  const [corpus, setCorpus] = React.useState<WorkbenchCorpusResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [syncing, setSyncing] = React.useState(false);
  const [loadError, setLoadError] = React.useState('');
  const [draftTargets, setDraftTargets] = React.useState<Record<string, string>>({});
  const [savingRowKey, setSavingRowKey] = React.useState<string | null>(null);
  const reqSeqRef = React.useRef(0);
  const savingRowKeyRef = React.useRef<string | null>(null);
  savingRowKeyRef.current = savingRowKey;
  const silentSyncTimerRef = React.useRef<number | null>(null);
  const lastSilentSyncAtRef = React.useRef(0);
  const lastHandledSyncVersionRef = React.useRef(syncVersion);
  const deferredSyncRef = React.useRef(false);
  const searchInputId = React.useId();

  const clearSilentSyncTimer = React.useCallback(() => {
    if (silentSyncTimerRef.current !== null) {
      window.clearTimeout(silentSyncTimerRef.current);
      silentSyncTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => clearSilentSyncTimer, [clearSilentSyncTimer]);

  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const fetchCurrentPage = React.useCallback(
    () => fetchWorkbenchCorpus({ track, filter, search: debouncedSearch, page, pageSize: PAGE_SIZE }),
    [debouncedSearch, filter, page, track]
  );

  const loadCorpus = React.useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!isOpen) return;
      const silent = Boolean(opts?.silent);
      const seq = ++reqSeqRef.current;
      if (silent) {
        setSyncing(true);
      } else {
        setLoading(true);
        setLoadError('');
      }
      try {
        const data = await fetchCurrentPage();
        if (reqSeqRef.current === seq) {
          setCorpus(data);
          setLoadError('');
        }
      } catch (err: unknown) {
        if (reqSeqRef.current === seq && !silent) {
          setLoadError(err instanceof Error ? err.message : '加载双语语料失败');
        }
      } finally {
        if (reqSeqRef.current === seq) {
          if (silent) setSyncing(false);
          else setLoading(false);
        }
      }
    },
    [fetchCurrentPage, isOpen]
  );

  const scheduleSilentRefresh = React.useCallback(() => {
    if (!isOpen) return;
    if (savingRowKeyRef.current !== null) {
      deferredSyncRef.current = true;
      return;
    }
    const now = Date.now();
    const elapsed = now - lastSilentSyncAtRef.current;
    if (elapsed >= SILENT_SYNC_THROTTLE_MS) {
      clearSilentSyncTimer();
      lastSilentSyncAtRef.current = now;
      void loadCorpus({ silent: true });
      return;
    }
    if (silentSyncTimerRef.current === null) {
      const delay = Math.max(50, SILENT_SYNC_THROTTLE_MS - elapsed);
      silentSyncTimerRef.current = window.setTimeout(() => {
        silentSyncTimerRef.current = null;
        if (savingRowKeyRef.current !== null) {
          deferredSyncRef.current = true;
          return;
        }
        lastSilentSyncAtRef.current = Date.now();
        void loadCorpus({ silent: true });
      }, delay);
    }
  }, [clearSilentSyncTimer, isOpen, loadCorpus]);

  React.useEffect(() => {
    if (!isOpen) {
      clearSilentSyncTimer();
      deferredSyncRef.current = false;
      return;
    }
    lastHandledSyncVersionRef.current = syncVersion;
    void loadCorpus({ silent: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, loadCorpus]);

  React.useEffect(() => {
    if (!isOpen) return;
    if (syncVersion === lastHandledSyncVersionRef.current) return;
    lastHandledSyncVersionRef.current = syncVersion;
    scheduleSilentRefresh();
  }, [isOpen, syncVersion, scheduleSilentRefresh]);

  const handleSaveRow = async (row: WorkbenchCorpusRow) => {
    const key = rowKey(row);
    const nextTarget = draftTargets[key] ?? row.target;
    setSavingRowKey(key);
    setLoadError('');
    try {
      const res = await updateWorkbenchCorpusRow({ id: row.id, track: row.track, target: nextTarget });
      setCorpus((prev) =>
        prev ? { ...prev, rows: prev.rows.map((item) => (rowKey(item) === key ? res.row : item)) } : prev
      );
      setDraftTargets((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      onCorpusUpdated?.();
      void fetchCurrentPage()
        .then((refreshed) => {
          setCorpus((prev) => {
            if (!prev || refreshed.rows.some((r) => rowKey(r) === key)) return refreshed;
            return { ...refreshed, rows: prev.rows.map((item) => (rowKey(item) === key ? res.row : item)) };
          });
        })
        .catch(() => undefined);

      onShowToast?.({
        tone: res.row.qaIssues.length > 0 ? 'warning' : 'success',
        title: res.row.qaIssues.length > 0 ? '已保存（存在 QA 提示）' : '已保存译文修改',
        message: `${row.track}:${row.id}`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '保存译文失败';
      setLoadError(msg);
      onShowToast?.({ tone: 'error', title: '保存译文失败', message: msg });
    } finally {
      savingRowKeyRef.current = null;
      setSavingRowKey(null);
      if (deferredSyncRef.current) {
        deferredSyncRef.current = false;
        scheduleSilentRefresh();
      }
    }
  };

  const totalPages = corpus ? Math.max(1, Math.ceil(corpus.filteredTotal / corpus.pageSize)) : 1;

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title="精修双语语料"
      icon={<Languages className="size-4 text-string" aria-hidden="true" />}
      maxWidthClass="[--dialog-max-w:68rem]"
    >
      <div className="space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {TRACK_OPTIONS.map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => {
                  setTrack(val);
                  setPage(1);
                }}
                className={cn(
                  'rounded-lg px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
                  track === val ? 'bg-string text-on-string' : 'bg-well text-ink-2 hover:text-ink'
                )}
              >
                {label}
              </button>
            ))}

            <span className="mx-1 h-4 w-px bg-line" aria-hidden="true" />

            {FILTER_OPTIONS.map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => {
                  setFilter(val);
                  setPage(1);
                }}
                className={cn(
                  'rounded-lg border px-2.5 py-1 text-xs transition-colors cursor-pointer',
                  filter === val
                    ? 'border-string bg-string-soft font-medium text-string-ink'
                    : 'border-line bg-sheet text-ink-2 hover:text-ink'
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <search className="relative min-w-[210px]">
              <label htmlFor={searchInputId} className="visually-hidden">搜索原文、译文、说话人或文件</label>
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" aria-hidden="true" />
              <input
                id={searchInputId}
                type="search"
                data-autofocus=""
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索原文 / 译文 / 说话人 / 文件…"
                className="w-full rounded-xl border border-line-strong bg-well py-1.5 pr-3 pl-8 text-xs text-ink placeholder:text-ink-3 focus:border-string focus:outline-none"
              />
            </search>
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadCorpus()}
              title="刷新双语语料与 QA 状态"
              className="inline-flex items-center gap-1 rounded-xl border border-line-strong bg-sheet px-2.5 py-1.5 text-xs font-medium text-ink-2 transition-colors hover:border-string hover:text-ink disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={cn('size-3.5', (loading || syncing) && 'animate-spin')} aria-hidden="true" />
              <span>刷新</span>
            </button>
          </div>
        </div>

        {corpus?.stats && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-sheet px-3.5 py-2 text-xs text-ink-2">
            <span className="flex flex-wrap items-center gap-2">
              <span>
                已译 <strong className="font-mono text-ink">{corpus.stats.translated}</strong> /{' '}
                <span className="font-mono">{corpus.stats.total}</span> · 未译{' '}
                <span className="font-mono text-ink">{corpus.stats.untranslated}</span>
              </span>
              {(isBackgroundUpdating || syncing) && (
                <span className="inline-flex items-center gap-1 rounded-full border border-string/35 bg-string-soft px-2 py-0.5 text-[10.5px] font-medium text-string-ink">
                  <span className="size-1.5 rounded-full bg-string animate-pulse" aria-hidden="true" />
                  <span>{syncing ? '同步中' : '实时同步'}</span>
                </span>
              )}
            </span>
            <span>
              QA 告警{' '}
              <strong className={cn('font-mono', corpus.stats.qaIssues > 0 ? 'text-warn' : 'text-ok')}>
                {corpus.stats.qaIssues}
              </strong>
            </span>
          </div>
        )}

        {loadError && (
          <div role="alert" className="flex items-start gap-2 rounded-xl border border-danger/35 bg-danger-soft px-3 py-2 text-xs text-danger">
            <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{loadError}</span>
          </div>
        )}

        {loading && !corpus ? (
          <div className="py-10 text-center text-xs text-ink-3">正在加载双语对照语料…</div>
        ) : !corpus || corpus.rows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line-strong bg-well/40 px-4 py-10 text-center text-xs text-ink-3">
            当前筛选条件下没有匹配的语料行。
          </div>
        ) : (
          <>
            <div className="overflow-x-auto rounded-xl border border-line bg-sheet">
              <table className="w-full text-left text-xs">
                <thead className="bg-well/70 text-ink-2">
                  <tr>
                    <th className="w-40 px-3 py-2 font-medium">位置 / 说话人</th>
                    <th className="px-3 py-2 font-medium">日文原文</th>
                    <th className="px-3 py-2 font-medium">中文译文（可原地编辑）</th>
                    <th className="w-24 px-3 py-2 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {corpus.rows.map((row) => {
                    const key = rowKey(row);
                    const draft = draftTargets[key];
                    const currentVal = draft !== undefined ? draft : row.target;
                    const isDirty = draft !== undefined && draft.trim() !== row.target.trim();
                    const isSaving = savingRowKey === key;

                    return (
                      <tr key={key} className="align-top hover:bg-well/25">
                        <td className="px-3 py-2.5">
                          <div className="flex items-center gap-1">
                            <span className="rounded bg-well px-1.5 py-0.5 font-mono text-[10px] text-ink-2">{row.track}</span>
                            <span className="truncate font-mono text-[10.5px] text-ink-3" title={row.id}>
                              {row.line ? `L${row.line}` : row.id}
                            </span>
                          </div>
                          {row.speaker && <div className="mt-1 font-medium text-ink">{row.speaker}</div>}
                          <div className="mt-0.5 truncate font-mono text-[10px] text-ink-3" title={row.file}>{row.file}</div>
                        </td>
                        <td className="px-3 py-2.5 leading-relaxed text-ink" style={{ fontFamily: 'var(--font-editorial-jp)' }}>
                          {row.source}
                        </td>
                        <td className="px-3 py-2">
                          <textarea
                            rows={2}
                            value={currentVal}
                            disabled={isSaving}
                            onChange={(e) => setDraftTargets((prev) => ({ ...prev, [key]: e.target.value }))}
                            placeholder="（未翻译，可在此直接填写译文）"
                            className={cn(
                              'w-full resize-y rounded-lg border bg-surface-raised px-2.5 py-1.5 text-xs text-ink focus:border-string focus:outline-none disabled:opacity-60',
                              isDirty ? 'border-string' : 'border-line-strong'
                            )}
                          />
                          {row.qaIssues.length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {row.qaIssues.map((iss, idx) => (
                                <span
                                  key={`${iss.rule}-${idx}`}
                                  className={cn(
                                    'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px]',
                                    iss.severity === 'error'
                                      ? 'border-danger/40 bg-danger-soft text-danger'
                                      : 'border-warn/40 bg-warn-soft text-warn'
                                  )}
                                >
                                  <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
                                  <span>{iss.message}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <button
                            type="button"
                            disabled={!isDirty || isSaving}
                            onClick={() => void handleSaveRow(row)}
                            className={cn(
                              'inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors',
                              isDirty
                                ? 'bg-string text-on-string cursor-pointer hover:opacity-90'
                                : 'border border-line bg-surface-raised text-ink-3 opacity-65 cursor-default'
                            )}
                          >
                            {isDirty ? (
                              <>
                                <Check className="size-3" aria-hidden="true" />
                                <span>{isSaving ? '保存中' : '保存'}</span>
                              </>
                            ) : row.translated ? (
                              <>
                                <CheckCircle2 className="size-3 text-ok" aria-hidden="true" />
                                <span>已译</span>
                              </>
                            ) : (
                              <span>未译</span>
                            )}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex items-center justify-between text-xs text-ink-2">
              <span>第 {corpus.page} / {totalPages} 页 · 共 {corpus.filteredTotal} 条匹配</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={corpus.page <= 1 || loading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className={PAGE_BTN_CLS}
                >
                  <ChevronLeft className="size-3.5" aria-hidden="true" />
                  <span>上一页</span>
                </button>
                <button
                  type="button"
                  disabled={corpus.page >= totalPages || loading}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className={PAGE_BTN_CLS}
                >
                  <span>下一页</span>
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

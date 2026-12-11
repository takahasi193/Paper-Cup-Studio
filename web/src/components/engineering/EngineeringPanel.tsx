import * as React from 'react';
import {
  Archive,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clock,
  Compass,
  Cpu,
  FolderArchive,
  FolderOpen,
  Gauge,
  GitBranch,
  Image as ImageIcon,
  Languages,
  Layers,
  ListChecks,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { CorpusEditorDialog } from '@/components/dialogs/CorpusEditorDialog.js';
import { Dialog } from '@/components/ui/Dialog.js';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import {
  EngineeringBatchProgress,
  EngineeringPostQaSummary,
  EngineeringStatus,
  EngineeringTranslatorInfo,
  LivePostQaProgress,
  WorkbenchState,
  buildWorkbenchReleaseZip,
  fetchWorkbenchState,
  openWorkbenchFolder,
  resolveEngineDisplay,
} from '@/lib/api.js';
import { gsap, prefersReducedMotion, useGsapDetails, useStaggerReveal } from '@/lib/gsap.js';
import { cn } from '@/lib/utils.js';

interface EngineeringPanelProps {
  status: EngineeringStatus | null;
  workbenchState?: WorkbenchState | null;
  corpusVersion?: number;
  livePostQaProgress?: LivePostQaProgress | null;
  onRefresh: () => void | Promise<void>;
  onClose: () => void;
  closeDataAutofocus?: boolean;
  onSendPrompt?: (prompt: string) => void;
  onShowToast?: (toast: Omit<ToastItem, 'id'>) => void;
  busy?: boolean;
  inDrawer?: boolean;
}

const QUICK_WORKFLOWS = [
  { label: '解包识别', prompt: '解包当前游戏目录并识别引擎' },
  { label: '检查状态', prompt: '检查当前工作区的本地化状态' },
  { label: '运行 QA', prompt: '对当前译文运行确定性 QA 并汇总问题' },
  { label: '生成验收', prompt: '生成本地化验收与发布报告' },
] as const;

type StageState = 'done' | 'pending' | 'info';

function computeQaStage(
  postQa: EngineeringPostQaSummary | null,
  batchProgress: EngineeringBatchProgress | null,
  livePostQaProgress?: LivePostQaProgress | null
): { state: StageState; label: string } {
  if (livePostQaProgress && livePostQaProgress.total > 0) {
    return {
      state: 'info',
      label: `审校中 ${livePostQaProgress.completed}/${livePostQaProgress.total} 片`,
    };
  }
  if (postQa) {
    const label = postQa.ok
      ? `已通过 ${postQa.deterministicPassed} 段`
      : postQa.deterministicFailed > 0
        ? `阻塞 ${postQa.deterministicFailed} 段`
        : postQa.interrupted
          ? `QA 中断（已复核 ${postQa.roleCheckerChunksReviewed}${postQa.roleCheckerChunksTotal ? `/${postQa.roleCheckerChunksTotal}` : ''}）`
          : (postQa.roleCheckerPendingChunks ?? 0) > 0 || (postQa.roleCheckerErrors ?? 0) > 0
            ? `语义待续检 ${postQa.roleCheckerPendingChunks ?? postQa.roleCheckerErrors ?? 0} 片`
            : '语义 QA 未完成';
    return { state: postQa.ok ? 'done' : 'info', label };
  }
  const allBatchesPassed = Boolean(
    batchProgress &&
      batchProgress.qaPassed > 0 &&
      batchProgress.pendingBatches === 0 &&
      batchProgress.savedPendingQa === 0 &&
      batchProgress.qaFailed === 0
  );
  return {
    state: allBatchesPassed ? 'done' : 'info',
    label: batchProgress && batchProgress.savedPendingQa > 0 ? `${batchProgress.savedPendingQa} 批待检` : '写回前执行',
  };
}

function buildTranslatorTooltip(t: EngineeringTranslatorInfo): string {
  if (t.mode !== 'local_mt') return '云端 Subagent';
  const suffix =
    t.ollamaRunning === true
      ? ` · Ollama 后台运行中${t.ollamaVersion ? ` v${t.ollamaVersion}` : ''}${t.ollamaManaged ? '（Paper Cup 托管）' : ''}${t.concurrency ? ` · 并发 ${t.concurrency}` : ''}`
      : t.ollamaRunning === false
        ? ' · 本机 Ollama 未运行'
        : '';
  return `${t.model || '未选模型'} · ${t.baseUrl}${suffix}`;
}

function StageBead({
  icon: Icon,
  title,
  state,
  label,
  tooltip,
  last = false,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  state: StageState;
  label: string;
  tooltip?: string;
  last?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <li className="relative pb-3.5 last:pb-0" title={tooltip}>
      {!last && <span className="absolute top-8 bottom-0 left-[15px] w-px bg-line-strong" aria-hidden="true" />}
      <div className="flex items-center gap-3">
        <div
          className={cn(
            'relative flex size-8 shrink-0 items-center justify-center rounded-full border bg-sheet',
            state === 'done' && 'border-ok/50 bg-ok-soft text-ok',
            state === 'pending' && 'border-line-strong bg-canvas text-ink-3',
            state === 'info' && 'border-string/50 bg-string-soft text-string-ink'
          )}
        >
          <Icon className="size-4" aria-hidden="true" />
        </div>
        <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
          <span className="text-[0.8125rem] font-medium leading-snug text-ink">{title}</span>
          <span
            className={cn(
              'inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium',
              state === 'done' && 'border-ok/35 bg-ok-soft text-ok',
              state === 'pending' && 'border-line bg-canvas text-ink-3',
              state === 'info' && 'border-string/35 bg-string-soft text-string-ink'
            )}
          >
            {state === 'done' && <Check className="size-3" aria-hidden="true" />}
            {state === 'pending' && <Clock className="size-3" aria-hidden="true" />}
            <span>{label}</span>
          </span>
        </div>
      </div>
      {children}
    </li>
  );
}

const TOOL_ROW_BTN_CLS =
  'flex w-full items-center justify-between gap-2 rounded-xl border border-line bg-sheet px-3 py-2 text-left text-xs font-medium text-ink transition-colors hover:border-string/45 hover:bg-string-soft/35 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer';
const TOOL_HALF_BTN_CLS =
  'inline-flex items-center justify-center gap-1.5 rounded-xl border border-line bg-sheet px-2.5 py-1.5 text-xs font-medium text-ink transition-colors hover:border-string/45 hover:bg-string-soft/35 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer';

export function EngineeringPanel({
  status,
  workbenchState,
  corpusVersion = 0,
  livePostQaProgress = null,
  onRefresh,
  onClose,
  closeDataAutofocus = false,
  onSendPrompt,
  onShowToast,
  busy = false,
  inDrawer = false,
}: EngineeringPanelProps) {
  const [refreshing, setRefreshing] = React.useState(false);
  const [localWb, setLocalWb] = React.useState<WorkbenchState | null>(null);
  const [corpusDialogOpen, setCorpusDialogOpen] = React.useState(false);
  const [screenshotDialogOpen, setScreenshotDialogOpen] = React.useState(false);
  const [activeShotIndex, setActiveShotIndex] = React.useState(0);
  const [zipping, setZipping] = React.useState(false);
  const [openingFolder, setOpeningFolder] = React.useState(false);

  const wb = workbenchState !== undefined ? workbenchState : localWb;

  React.useEffect(() => {
    if (workbenchState !== undefined) return undefined;
    const controller = new AbortController();
    fetchWorkbenchState(false, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setLocalWb(data);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [workbenchState]);

  const pipelineRef = React.useRef<HTMLOListElement>(null);
  const refreshIconRef = React.useRef<SVGSVGElement>(null);
  const segPassedRef = React.useRef<HTMLDivElement>(null);
  const segPendingRef = React.useRef<HTMLDivElement>(null);
  const segFailedRef = React.useRef<HTMLDivElement>(null);
  const { detailsRef, bodyRef, chevronRef, handleSummaryClick, handleToggle } = useGsapDetails();

  const { rawEngine, known: engineKnown, displayLabel: engineDisplay } = resolveEngineDisplay(status);
  const learnedSkills = status?.skills ?? [];
  const batchProgress = status?.batchProgress ?? null;
  const plan = status?.plan ?? null;
  const checkpoints = status?.checkpoints ?? null;
  const postQa = status?.postQa ?? null;
  const qaStage = computeQaStage(postQa, batchProgress, livePostQaProgress);

  useStaggerReveal(pipelineRef, { y: 7, duration: 0.3, stagger: 0.055 });

  React.useLayoutEffect(() => {
    const icon = refreshIconRef.current;
    if (!icon) return undefined;
    if (!refreshing) {
      gsap.killTweensOf(icon);
      gsap.set(icon, { rotation: 0 });
      return undefined;
    }
    const mm = gsap.matchMedia();
    mm.add('(prefers-reduced-motion: no-preference)', () => {
      gsap.to(icon, { rotation: 360, duration: 0.8, repeat: -1, ease: 'none' });
    });
    return () => mm.revert();
  }, [refreshing]);

  React.useLayoutEffect(() => {
    if (!batchProgress || batchProgress.totalBatches <= 0) return;
    const total = batchProgress.totalBatches;
    const duration = prefersReducedMotion() ? 0 : 0.36;
    const pairs: Array<[HTMLDivElement | null, number]> = [
      [segPassedRef.current, batchProgress.qaPassed],
      [segPendingRef.current, batchProgress.savedPendingQa],
      [segFailedRef.current, batchProgress.qaFailed],
    ];
    for (const [el, count] of pairs) {
      if (el) gsap.to(el, { width: `${(count / total) * 100}%`, duration, ease: 'power2.out' });
    }
  }, [batchProgress?.qaPassed, batchProgress?.savedPendingQa, batchProgress?.qaFailed, batchProgress?.totalBatches]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
      if (workbenchState === undefined) {
        try {
          setLocalWb(await fetchWorkbenchState(true));
        } catch {
          // Ignore transient refresh error
        }
      }
    } finally {
      setRefreshing(false);
    }
  };

  const corpusStats = wb?.corpusStats ?? null;
  const extractedCount = wb ? wb.summaryCounts.scenarioTotal + wb.summaryCounts.uiTotal : 0;
  const hasCorpus = Boolean((corpusStats && corpusStats.total > 0) || extractedCount > 0);
  const smokeReport = wb?.smokeReport ?? null;
  const screenshots = smokeReport?.screenshotUrls ?? [];
  const hasScreenshots = screenshots.length > 0;
  const releaseSummary = wb?.releaseSummary ?? null;
  const hasPatchArtifacts = Boolean(
    releaseSummary && (releaseSummary.patchManifestExists || releaseSummary.artifacts.length > 0)
  );
  const clampedShotIndex = hasScreenshots ? Math.max(0, Math.min(activeShotIndex, screenshots.length - 1)) : 0;
  const activeShot = hasScreenshots ? screenshots[clampedShotIndex] : null;

  const runPatchArtifactAction = async (
    setPending: React.Dispatch<React.SetStateAction<boolean>>,
    errorTitle: string,
    fallbackMsg: string,
    action: () => Promise<void>
  ) => {
    setPending(true);
    try {
      await action();
    } catch (err: unknown) {
      onShowToast?.({ tone: 'error', title: errorTitle, message: err instanceof Error ? err.message : fallbackMsg });
    } finally {
      setPending(false);
    }
  };

  const handleBuildZip = () => {
    if (zipping || busy || !hasPatchArtifacts) return;
    void runPatchArtifactAction(setZipping, 'ZIP 打包失败', '打包失败', async () => {
      const res = await buildWorkbenchReleaseZip();
      onShowToast?.({ tone: 'success', title: '补丁 ZIP 打包完成', message: `${res.zipRel}（共 ${res.fileCount} 个文件）` });
      await handleRefresh();
    });
  };

  const handleOpenPatchFolder = () => {
    if (openingFolder || !hasPatchArtifacts) return;
    void runPatchArtifactAction(setOpeningFolder, '打开补丁目录失败', '打开目录失败', async () => {
      const res = await openWorkbenchFolder('patch');
      onShowToast?.({ tone: 'info', title: '已打开补丁目录', message: res.path });
    });
  };

  const completionPct =
    batchProgress && batchProgress.totalRows > 0
      ? Math.min(100, Math.max(0, Math.round((batchProgress.checkedInRows / batchProgress.totalRows) * 100)))
      : 0;

  return (
    <div className={cn('flex h-full flex-col text-ink', inDrawer ? 'bg-sheet' : 'bg-transparent')}>
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-line pr-3 pl-4">
        <div className="flex items-center gap-2">
          <Cpu className="size-4 text-string" aria-hidden="true" />
          <h2 className="text-[0.8125rem] font-semibold text-ink">工程画像</h2>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
            aria-label="刷新状态"
            title="刷新状态"
            className="inline-flex size-8 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-well hover:text-ink disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw ref={refreshIconRef} className="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            {...(closeDataAutofocus ? { 'data-autofocus': '' } : {})}
            onClick={onClose}
            aria-label="关闭面板"
            title="关闭面板"
            className="inline-flex size-8 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-well hover:text-ink cursor-pointer"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="pc-scroller flex-1 space-y-3.5 overflow-y-auto p-3.5">
        <section
          aria-label="识别引擎"
          className="rounded-2xl border border-line-strong bg-surface-raised shadow-[var(--shadow-card)]"
        >
          <div className="px-4 pt-3.5 pb-3">
            <div className="text-[11px] font-medium text-ink-3">识别引擎</div>
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <span className="truncate font-mono text-base font-semibold tracking-tight text-ink" title={rawEngine || undefined}>
                {engineDisplay}
              </span>
              <span
                className={cn(
                  'inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium',
                  engineKnown ? 'border-ok/40 bg-ok-soft text-ok' : 'border-line-strong bg-well text-ink-2'
                )}
              >
                {engineKnown ? <Check className="size-3" aria-hidden="true" /> : <Compass className="size-3" aria-hidden="true" />}
                <span>{engineKnown ? '已识别' : '待探针'}</span>
              </span>
            </div>
          </div>
          <div className="pc-ticket-divider flex items-center justify-between gap-2 px-4 py-2 text-[11px] text-ink-3">
            <span>工作区检测</span>
            <div className="flex min-w-0 items-center gap-1.5 font-mono">
              <span>{status?.hasUnpacked ? 'UNPACKED' : 'ARCHIVE'}</span>
              {status?.translator && (
                <span
                  title={buildTranslatorTooltip(status.translator)}
                  className={cn(
                    'inline-flex items-center gap-1.5 truncate max-w-[11.5rem] rounded-full border px-2 py-0.5 text-[10px]',
                    status.translator.mode === 'local_mt'
                      ? 'border-string/35 bg-string-soft text-string-ink'
                      : 'border-line bg-sheet text-ink-2'
                  )}
                >
                  {status.translator.mode === 'local_mt' && status.translator.ollamaRunning !== undefined && (
                    <span
                      className={cn('size-1.5 shrink-0 rounded-full', status.translator.ollamaRunning ? 'bg-ok' : 'bg-warn')}
                      aria-hidden="true"
                    />
                  )}
                  <span className="truncate">
                    {status.translator.mode === 'local_mt'
                      ? `本地 MT${status.translator.model ? ` · ${status.translator.model}` : ''}`
                      : '云端 Subagent'}
                  </span>
                </span>
              )}
            </div>
          </div>
        </section>

        {onSendPrompt && (
          <section aria-labelledby="quick-workflows-heading" className="rounded-2xl border border-line bg-surface-raised/85 p-3.5">
            <h3 id="quick-workflows-heading" className="mb-2 text-[11px] font-semibold text-ink-3">快捷工作流</h3>
            <div className="grid grid-cols-2 gap-1.5">
              {QUICK_WORKFLOWS.map((wf) => (
                <button
                  key={wf.label}
                  type="button"
                  disabled={busy}
                  onClick={() => onSendPrompt(wf.prompt)}
                  className="inline-flex items-center justify-center rounded-xl border border-line bg-sheet px-2.5 py-1.5 text-xs font-medium text-ink-2 transition-colors hover:border-string/45 hover:bg-string-soft/45 hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                >
                  {wf.label}
                </button>
              ))}
            </div>
          </section>
        )}

        <section aria-labelledby="workspace-tools-heading" className="space-y-2 rounded-2xl border border-line bg-surface-raised/85 p-3.5">
          <h3 id="workspace-tools-heading" className="text-[11px] font-semibold text-ink-3">工作区工具与产物</h3>
          <div className="space-y-1.5">
            <button type="button" disabled={!hasCorpus} onClick={() => setCorpusDialogOpen(true)} className={TOOL_ROW_BTN_CLS}>
              <span className="flex min-w-0 items-center gap-2">
                <Languages className="size-3.5 shrink-0 text-string" aria-hidden="true" />
                <span className="truncate">精修双语语料</span>
              </span>
              {corpusStats && corpusStats.total > 0 ? (
                <span className="flex shrink-0 items-center gap-1">
                  <span className="rounded-full border border-line bg-well px-1.5 py-0.5 font-mono text-[10px] text-ink-2">
                    {corpusStats.translated}/{corpusStats.total}
                  </span>
                  {corpusStats.qaIssues > 0 && (
                    <span className="rounded-full border border-warn/40 bg-warn-soft px-1.5 py-0.5 font-mono text-[10px] text-warn">
                      QA {corpusStats.qaIssues}
                    </span>
                  )}
                </span>
              ) : (
                <span className="shrink-0 text-[10.5px] text-ink-3">{hasCorpus ? `${extractedCount} 条` : '暂无语料'}</span>
              )}
            </button>

            <button
              type="button"
              disabled={!hasScreenshots}
              onClick={() => {
                setActiveShotIndex(0);
                setScreenshotDialogOpen(true);
              }}
              className={TOOL_ROW_BTN_CLS}
            >
              <span className="flex min-w-0 items-center gap-2">
                <ImageIcon className="size-3.5 shrink-0 text-string" aria-hidden="true" />
                <span className="truncate">查看冒烟截图</span>
              </span>
              {hasScreenshots ? (
                <span
                  className={cn(
                    'shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[10px]',
                    smokeReport?.ok ? 'border-ok/35 bg-ok-soft text-ok' : 'border-warn/40 bg-warn-soft text-warn'
                  )}
                >
                  {screenshots.length} 张
                </span>
              ) : (
                <span className="shrink-0 text-[10.5px] text-ink-3">暂无截图</span>
              )}
            </button>

            <div className="grid grid-cols-2 gap-1.5">
              <button type="button" disabled={!hasPatchArtifacts || zipping || busy} onClick={handleBuildZip} className={TOOL_HALF_BTN_CLS}>
                <Archive className="size-3.5 shrink-0 text-string" aria-hidden="true" />
                <span className="truncate">{zipping ? '打包中…' : '打包发布 ZIP'}</span>
              </button>
              <button type="button" disabled={!hasPatchArtifacts || openingFolder} onClick={handleOpenPatchFolder} className={TOOL_HALF_BTN_CLS}>
                <FolderOpen className="size-3.5 shrink-0 text-string" aria-hidden="true" />
                <span className="truncate">{openingFolder ? '打开中…' : '打开补丁目录'}</span>
              </button>
            </div>
          </div>
        </section>

        {batchProgress && batchProgress.totalBatches > 0 && (
          <section
            aria-labelledby="batch-progress-heading"
            className="space-y-3 rounded-2xl border border-line-strong bg-surface-raised p-4 shadow-[var(--shadow-card)]"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 id="batch-progress-heading" className="flex items-center gap-1.5 text-[11px] font-semibold text-ink-3">
                <ListChecks className="size-3.5 text-string" aria-hidden="true" />
                <span>批次与校验进度</span>
              </h3>
              <span className="font-mono text-[11px] text-ink-2 tabular-nums">
                {batchProgress.checkedInRows}/{batchProgress.totalRows} 段
              </span>
            </div>

            <div className="flex items-center gap-3.5">
              <div
                className="pc-ring-meter"
                style={{ '--p': `${completionPct}%` } as React.CSSProperties}
                role="img"
                aria-label={`行入库完成率 ${completionPct}%`}
              >
                <span className="relative z-10 font-mono text-[11px] font-semibold text-ink tabular-nums">
                  {completionPct}%
                </span>
              </div>

              <dl className="grid flex-1 grid-cols-3 gap-1.5 text-center">
                {(
                  [
                    ['总批次', batchProgress.totalBatches, 'text-ink-3', 'text-ink'],
                    ['通过', batchProgress.qaPassed, 'text-ok', 'text-ok'],
                    ['待完成', batchProgress.pendingBatches + batchProgress.savedPendingQa, 'text-ink-3', 'text-ink'],
                  ] as const
                ).map(([dt, dd, dtCls, ddCls]) => (
                  <div key={dt} className="rounded-xl border border-line bg-sheet px-1.5 py-1.5">
                    <dt className={cn('text-[10px]', dtCls)}>{dt}</dt>
                    <dd className={cn('font-mono text-xs font-semibold tabular-nums', ddCls)}>{dd}</dd>
                  </div>
                ))}
              </dl>
            </div>

            {batchProgress.totalRows > 0 && (
              <progress
                className="pc-progress"
                max={batchProgress.totalRows}
                value={batchProgress.checkedInRows}
                aria-label={`行入库进度：${batchProgress.checkedInRows} / ${batchProgress.totalRows} 段`}
              />
            )}

            <div className="space-y-1.5">
              <div className="text-[11px] text-ink-3">批次校验分布</div>
              <div className="flex h-2 w-full overflow-hidden rounded-full bg-line">
                {batchProgress.qaPassed > 0 && <div ref={segPassedRef} className="h-full bg-ok" />}
                {batchProgress.savedPendingQa > 0 && <div ref={segPendingRef} className="h-full bg-string" />}
                {batchProgress.qaFailed > 0 && <div ref={segFailedRef} className="h-full bg-danger" />}
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5 text-[11px]">
              <span className="inline-flex items-center gap-1 rounded-full border border-ok/35 bg-ok-soft px-2 py-0.5 font-medium text-ok">
                <Check className="size-3" aria-hidden="true" />
                QA 通过 {batchProgress.qaPassed}
              </span>
              <span className="inline-flex items-center gap-1 rounded-full border border-string/35 bg-string-soft px-2 py-0.5 font-medium text-string-ink">
                <Clock className="size-3" aria-hidden="true" />
                待校验 {batchProgress.savedPendingQa}
              </span>
              {batchProgress.qaFailed > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full border border-danger/35 bg-danger-soft px-2 py-0.5 font-medium text-danger">
                  <CircleAlert className="size-3" aria-hidden="true" />
                  QA 阻塞 {batchProgress.qaFailed}
                </span>
              )}
              <span className="inline-flex items-center gap-1 rounded-full border border-line bg-sheet px-2 py-0.5 text-ink-3">
                待译 {batchProgress.pendingBatches}
              </span>
            </div>

            {batchProgress.routeStats &&
              batchProgress.routeStats.localMt + batchProgress.routeStats.tmCache + batchProgress.routeStats.cloudEscalated > 0 && (
                <div className="flex flex-wrap gap-1.5 border-t border-line pt-2 text-[10.5px] text-ink-3">
                  {(
                    [
                      ['本地 MT', batchProgress.routeStats.localMt, 'border-line bg-sheet'],
                      ['TM 缓存', batchProgress.routeStats.tmCache, 'border-line bg-sheet'],
                      ['云端升舱', batchProgress.routeStats.cloudEscalated, 'border-string/35 bg-string-soft text-string-ink'],
                      ['云端 Subagent', batchProgress.routeStats.cloudSubagent, 'border-line bg-sheet'],
                    ] as const
                  )
                    .filter(([, count]) => count > 0)
                    .map(([label, count, cls]) => (
                      <span key={label} className={cn('rounded-md border px-1.5 py-0.5 font-mono', cls)}>
                        {label} {count}
                      </span>
                    ))}
                </div>
              )}
          </section>
        )}

        <section aria-labelledby="pipeline-heading" className="rounded-2xl border border-line bg-surface-raised/85 p-4">
          <h3 id="pipeline-heading" className="mb-3 text-[11px] font-semibold text-ink-3">流水线阶段</h3>
          <ol ref={pipelineRef}>
            <StageBead
              icon={FolderArchive}
              title="解包"
              state={status?.hasUnpacked ? 'done' : 'pending'}
              label={status?.hasUnpacked ? '就绪' : '未生成'}
            />
            <StageBead
              icon={Layers}
              title="分轨产物"
              state={status?.hasBuild ? 'done' : 'pending'}
              label={status?.hasBuild ? '就绪' : '未分轨'}
            />
            <StageBead
              icon={ShieldCheck}
              title="确定性 QA 与并检"
              state={qaStage.state}
              label={qaStage.label}
              last={learnedSkills.length === 0}
            />
            {learnedSkills.length > 0 && (
              <StageBead
                icon={Sparkles}
                title="已学习引擎技能"
                tooltip={learnedSkills.join(', ')}
                state="done"
                label={`${learnedSkills.length} 项`}
                last
              >
                <ul className="mt-2 ml-11 flex flex-wrap gap-1.5">
                  {learnedSkills.map((skillName) => (
                    <li
                      key={skillName}
                      className="rounded-md border border-line bg-sheet px-2 py-0.5 font-mono text-[11px] text-ink-2"
                    >
                      {skillName}
                    </li>
                  ))}
                </ul>
              </StageBead>
            )}
          </ol>
        </section>

        {plan && (
          <section aria-labelledby="plan-config-heading" className="space-y-2.5 rounded-2xl border border-line bg-surface-raised/85 p-4">
            <div className="flex items-center justify-between gap-2">
              <h3 id="plan-config-heading" className="flex items-center gap-1.5 text-[11px] font-semibold text-ink-3">
                <Gauge className="size-3.5 text-string" aria-hidden="true" />
                <span>翻译规划配额</span>
              </h3>
              <span className="rounded-full border border-line bg-sheet px-2 py-0.5 font-mono text-[11px] text-ink-2">
                {plan.modelFamily}
              </span>
            </div>
            <dl className="space-y-1.5 text-xs">
              {[
                ['单批上限', `${plan.batchMaxLines} 行 / ${plan.batchMaxSourceTokens} tok`],
                ['会话上限', `${plan.sessionMaxSourceTokens} tok`],
                ['并发通道', `${plan.concurrency} 路`],
                ...(typeof plan.estimatedSourceTokens === 'number'
                  ? [['估算源文', `${plan.estimatedSourceTokens} tok`]]
                  : []),
              ].map(([dt, dd]) => (
                <div key={dt} className="flex items-center justify-between gap-2 text-ink-2">
                  <dt className="shrink-0">{dt}</dt>
                  <dd className="font-mono text-ink">{dd}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}

        {checkpoints && checkpoints.count > 0 && (
          <section aria-labelledby="checkpoints-heading" className="space-y-2 rounded-2xl border border-line bg-surface-raised/85 p-4">
            <div className="flex items-center justify-between gap-2">
              <h3 id="checkpoints-heading" className="flex items-center gap-1.5 text-[11px] font-semibold text-ink-3">
                <GitBranch className="size-3.5 text-string" aria-hidden="true" />
                <span>本地 Git 检查点</span>
              </h3>
              <span className="rounded-full border border-line bg-sheet px-2 py-0.5 text-[11px] text-ink-2">
                {checkpoints.count} 次提交
              </span>
            </div>
            {checkpoints.latest && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-sheet px-2.5 py-2 text-xs">
                <div className="min-w-0">
                  <div className="truncate font-mono text-ink">
                    {checkpoints.latest.commit} · {checkpoints.latest.stage}
                  </div>
                  {checkpoints.latest.summary && (
                    <div className="truncate text-[11px] text-ink-3">{checkpoints.latest.summary}</div>
                  )}
                </div>
                <span
                  className={cn(
                    'shrink-0 rounded-full border px-2 py-0.5 font-mono text-[10.5px] font-medium',
                    checkpoints.latest.qaVerified
                      ? 'border-ok/35 bg-ok-soft text-ok'
                      : 'border-string/35 bg-string-soft text-string-ink'
                  )}
                >
                  {checkpoints.latest.qaVerified ? 'qa-verified' : 'saved/pending-qa'}
                </span>
              </div>
            )}
            <p className="text-[11px] leading-4 text-ink-3">
              仅作本地文本回溯快照（含媒体/封包排除），提交次数不代表翻译或 QA 完成度。
            </p>
          </section>
        )}

        <details ref={detailsRef} onToggle={handleToggle} className="pc-details rounded-2xl border border-line bg-surface-raised/85">
          <summary
            onClick={handleSummaryClick}
            className="flex items-center gap-2 px-4 py-3 text-xs font-semibold text-ink-2 transition-colors hover:text-ink"
          >
            <ChevronRight ref={chevronRef} className="pc-chevron size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
            <span>原始诊断</span>
          </summary>
          <div ref={bodyRef} className="border-t border-line p-3">
            <pre
              role="region"
              aria-label="原始诊断"
              tabIndex={0}
              className="pc-scroller max-h-72 overflow-auto rounded-lg border border-line bg-well p-3 font-mono text-[11.5px] leading-5 text-ink-2 whitespace-pre-wrap"
            >
              <code>{status?.rawStatus || '正在加载状态…'}</code>
            </pre>
          </div>
        </details>
      </div>

      <CorpusEditorDialog
        isOpen={corpusDialogOpen}
        onClose={() => setCorpusDialogOpen(false)}
        onCorpusUpdated={() => void handleRefresh()}
        onShowToast={onShowToast}
        syncVersion={corpusVersion}
        isBackgroundUpdating={Boolean(busy || wb?.translateJob.status === 'running' || livePostQaProgress)}
      />

      <Dialog
        isOpen={screenshotDialogOpen}
        onClose={() => setScreenshotDialogOpen(false)}
        title={activeShot ? `冒烟截图 · ${activeShot.label} (step ${activeShot.step})` : '冒烟实机截图'}
        icon={<ImageIcon className="size-4 text-string" aria-hidden="true" />}
        maxWidthClass="[--dialog-max-w:68rem]"
      >
        <div className="space-y-4 p-5">
          {smokeReport && (
            <div
              className={cn(
                'flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-xs',
                smokeReport.ok ? 'border-ok/35 bg-ok-soft text-ok' : 'border-warn/40 bg-warn-soft text-warn'
              )}
            >
              <span className="font-medium text-ink">{smokeReport.summary}</span>
              <span className="font-mono text-[11px] text-ink-2">
                {smokeReport.targetExe} ({smokeReport.targetArch}) · 推进 {smokeReport.stepsAdvanced} 步
              </span>
            </div>
          )}

          {activeShot ? (
            <div className="space-y-3">
              <div className="relative flex items-center justify-center rounded-xl border border-line bg-well/50 p-3">
                <img
                  src={activeShot.url}
                  alt={`${activeShot.label} step ${activeShot.step}`}
                  className="max-h-[60dvh] max-w-full rounded-lg object-contain shadow-[var(--shadow-card)]"
                />
              </div>

              <div className="flex items-center justify-between gap-2 text-xs text-ink-2">
                <span className="font-mono">
                  {clampedShotIndex + 1} / {screenshots.length} · {activeShot.filename}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={screenshots.length <= 1}
                    onClick={() => setActiveShotIndex((i) => (i - 1 + screenshots.length) % screenshots.length)}
                    className="inline-flex items-center gap-1 rounded-lg border border-line bg-sheet px-2.5 py-1 text-xs text-ink disabled:opacity-45 cursor-pointer"
                  >
                    <ChevronLeft className="size-3.5" aria-hidden="true" />
                    <span>上一张</span>
                  </button>
                  <button
                    type="button"
                    disabled={screenshots.length <= 1}
                    onClick={() => setActiveShotIndex((i) => (i + 1) % screenshots.length)}
                    className="inline-flex items-center gap-1 rounded-lg border border-line bg-sheet px-2.5 py-1 text-xs text-ink disabled:opacity-45 cursor-pointer"
                  >
                    <span>下一张</span>
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>

              {screenshots.length > 1 && (
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
                  {screenshots.map((shot, idx) => (
                    <button
                      key={`${shot.kind}:${shot.filename}`}
                      type="button"
                      onClick={() => setActiveShotIndex(idx)}
                      className={cn(
                        'overflow-hidden rounded-xl border bg-sheet text-left transition-colors cursor-pointer',
                        idx === clampedShotIndex ? 'border-string ring-1 ring-string/40' : 'border-line hover:border-line-strong'
                      )}
                    >
                      <div className="aspect-video w-full overflow-hidden bg-well">
                        <img src={shot.url} alt={`${shot.label} step ${shot.step}`} className="h-full w-full object-cover" />
                      </div>
                      <div className="truncate px-2 py-1 text-[10.5px] text-ink-2">
                        {shot.label} · {shot.step}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-line-strong bg-well/40 px-4 py-8 text-center text-xs text-ink-3">
              暂无冒烟实机截图。
            </div>
          )}
        </div>
      </Dialog>
    </div>
  );
}

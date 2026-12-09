import * as React from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Camera,
  CircleAlert,
  CornerDownLeft,
  MonitorPlay,
  Play,
  RefreshCw,
  ShieldCheck,
  Space,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { PixelCupLoader } from '@/components/brand/PixelCupLoader.js';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import {
  ChatImageAttachment,
  LiveSmokeInputAction,
  LiveSmokeKeyName,
  LiveSmokeSourceMode,
  LiveSmokeState,
  captureLiveSmokeImageAttachment,
  fetchLiveSmokeState,
  getLiveSmokeStreamUrl,
  sendLiveSmokeInput,
  setLiveSmokeMuted,
  startLiveSmoke,
  stopLiveSmoke,
} from '@/lib/api.js';
import { cn } from '@/lib/utils.js';

interface SmokeViewportPanelProps {
  activeWorkspace: string;
  liveState: LiveSmokeState | null;
  onStateChange: (next: LiveSmokeState) => void;
  onClose: () => void;
  onAttachScreenshot?: (attachment: ChatImageAttachment, suggestedPrompt?: string) => void;
  onShowToast?: (toast: Omit<ToastItem, 'id'>) => void;
  closeDataAutofocus?: boolean;
  inDrawer?: boolean;
}

const MODE_LABELS: Record<LiveSmokeSourceMode, string> = {
  auto: '自动（优先补丁）',
  patched: '补丁版',
  raw: '原版沙箱',
};

const QUICK_KEYS: ReadonlyArray<{ key: LiveSmokeKeyName; label: string; title: string }> = [
  { key: 'enter', label: 'Enter', title: '确认 / 推进对话 (Enter)' },
  { key: 'space', label: 'Space', title: '推进对话 (Space)' },
  { key: 'escape', label: 'Esc', title: '菜单 / 返回 (Esc)' },
  { key: 'ctrl', label: 'Ctrl', title: '快进 (Ctrl)' },
];

const ARROW_KEYS = [
  { key: 'up', Icon: ArrowUp, label: '上' },
  { key: 'down', Icon: ArrowDown, label: '下' },
  { key: 'left', Icon: ArrowLeft, label: '左' },
  { key: 'right', Icon: ArrowRight, label: '右' },
] as const;

const KEYBOARD_MAP: Record<string, LiveSmokeKeyName> = {
  Enter: 'enter',
  ' ': 'space',
  Escape: 'escape',
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Tab: 'tab',
  Backspace: 'backspace',
};

const STATUS_PILLS = {
  running: { label: '运行中', className: 'border-ok/35 bg-ok-soft text-ok' },
  starting: { label: '启动中', className: 'border-string/35 bg-string-soft text-string-ink' },
  error: { label: '异常', className: 'border-danger/35 bg-danger-soft text-danger' },
  exited: { label: '已退出', className: 'border-warn/35 bg-warn-soft text-warn' },
  idle: { label: '未启动', className: 'border-line bg-well text-ink-3' },
} as const;

export function SmokeViewportPanel({
  activeWorkspace,
  liveState,
  onStateChange,
  onClose,
  onAttachScreenshot,
  onShowToast,
  closeDataAutofocus = false,
  inDrawer = false,
}: SmokeViewportPanelProps) {
  const [sourceMode, setSourceMode] = React.useState<LiveSmokeSourceMode>('auto');
  const [foregroundInput, setForegroundInput] = React.useState(false);
  const [busyAction, setBusyAction] = React.useState<'start' | 'stop' | 'snap' | 'mute' | null>(null);
  const [localError, setLocalError] = React.useState<string | null>(null);
  const [streamNonce, setStreamNonce] = React.useState(0);
  const [clickRipple, setClickRipple] = React.useState<{ id: number; xPct: number; yPct: number } | null>(null);
  const imgRef = React.useRef<HTMLImageElement>(null);
  const rippleSeqRef = React.useRef(0);

  React.useEffect(() => {
    let cancelled = false;
    setLocalError(null);
    void fetchLiveSmokeState()
      .then((res) => {
        if (!cancelled && res.state) onStateChange(res.state);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeWorkspace, onStateChange]);

  const status = liveState?.status ?? 'idle';
  const isRunning = status === 'running';
  const isStarting = status === 'starting' || busyAction === 'start';
  const isMuted = liveState?.muted ?? true;

  const streamUrl = React.useMemo(
    () => (isRunning && liveState?.sessionId ? getLiveSmokeStreamUrl(activeWorkspace, `${liveState.sessionId}-${streamNonce}`) : ''),
    [activeWorkspace, isRunning, liveState?.sessionId, streamNonce]
  );

  const runBusyAction = async (
    action: 'start' | 'stop' | 'snap' | 'mute',
    fallbackError: string,
    fn: () => Promise<void>,
    toastTitle?: string
  ) => {
    setLocalError(null);
    setBusyAction(action);
    try {
      await fn();
    } catch (err: any) {
      const msg = String(err?.message || fallbackError);
      setLocalError(msg);
      if (toastTitle) onShowToast?.({ tone: 'error', title: toastTitle, message: msg });
    } finally {
      setBusyAction(null);
    }
  };

  const dispatchInput = async (payload: LiveSmokeInputAction, fallbackError: string) => {
    try {
      const res = await sendLiveSmokeInput(payload);
      onStateChange(res.state);
    } catch (err: any) {
      setLocalError(String(err?.message || fallbackError));
    }
  };

  const handleStart = () =>
    runBusyAction(
      'start',
      '启动实时游戏窗口失败',
      async () => {
        const res = await startLiveSmoke({ mode: sourceMode });
        onStateChange(res.state);
        setStreamNonce((n) => n + 1);
      },
      '无法启动游戏视口'
    );

  const handleStop = () =>
    runBusyAction('stop', '停止游戏窗口失败', async () => {
      onStateChange((await stopLiveSmoke()).state);
    });

  const handleToggleMute = async () => {
    if (!isRunning || busyAction !== null) return;
    const nextMuted = !isMuted;
    await runBusyAction(
      'mute',
      nextMuted ? '静音游戏窗口失败' : '取消静音游戏窗口失败',
      async () => {
        onStateChange((await setLiveSmokeMuted(nextMuted, activeWorkspace)).state);
      },
      nextMuted ? '静音失败' : '取消静音失败'
    );
  };

  const dispatchPointerClick = async (e: React.MouseEvent<HTMLImageElement>, button: 'left' | 'right') => {
    if (!isRunning || !imgRef.current) return;
    const rect = imgRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const xNorm = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const yNorm = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const id = ++rippleSeqRef.current;
    setClickRipple({ id, xPct: xNorm * 100, yPct: yNorm * 100 });
    window.setTimeout(() => setClickRipple((cur) => (cur && cur.id === id ? null : cur)), 420);
    await dispatchInput({ type: 'click', xNorm, yNorm, button, foreground: foregroundInput }, '发送点击失败');
  };

  const handleSendKey = async (key: LiveSmokeKeyName) => {
    if (!isRunning) return;
    setLocalError(null);
    await dispatchInput({ type: 'key', key, foreground: foregroundInput }, '发送按键失败');
  };

  const handleViewportKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const mapped = isRunning ? KEYBOARD_MAP[e.key] : undefined;
    if (!mapped) return;
    e.preventDefault();
    void handleSendKey(mapped);
  };

  const handleAttachToAgent = () => {
    if (!isRunning || !onAttachScreenshot) return;
    return runBusyAction(
      'snap',
      '抓取游戏截图失败',
      async () => {
        const snap = await captureLiveSmokeImageAttachment();
        onAttachScreenshot(snap.attachment, '请查看这张实时游戏窗口截图，帮我检查文字显示、字体和排版是否正常：');
        onShowToast?.({
          tone: 'success',
          title: '已抓取实时画面',
          message: `${snap.width}×${snap.height} (${snap.captureMethod}) 已附加到输入框`,
        });
      },
      '抓图失败'
    );
  };

  const displayError = localError || liveState?.error || null;
  const statusPill = isRunning ? STATUS_PILLS.running : isStarting ? STATUS_PILLS.starting : STATUS_PILLS[status] ?? STATUS_PILLS.idle;

  return (
    <div className={cn('flex h-full min-h-0 flex-col bg-sheet text-ink', inDrawer ? 'w-full' : '')}>
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <MonitorPlay className="size-4 shrink-0 text-string" aria-hidden="true" />
          <h2 className="truncate text-sm font-semibold text-ink">实时游戏视口</h2>
          <span className={cn('inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium', statusPill.className)}>
            {isRunning && <span className="size-1.5 rounded-full bg-ok animate-pulse" aria-hidden="true" />}
            <span>{statusPill.label}</span>
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {isRunning && (
            <button
              type="button"
              onClick={() => setStreamNonce((n) => n + 1)}
              aria-label="刷新实时画面流"
              title="重连实时画面流"
              className="inline-flex size-7 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-well hover:text-ink cursor-pointer"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            data-autofocus={closeDataAutofocus ? '' : undefined}
            aria-label="收起实时游戏视口"
            title="收起面板（游戏继续在后台运行，Agent 仍可直接截图）"
            className="inline-flex size-7 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-well hover:text-ink cursor-pointer"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="pc-scroller flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex min-w-0 items-center gap-1.5 text-xs text-ink-2">
            <span className="sr-only">启动模式</span>
            <select
              value={sourceMode}
              disabled={isRunning || isStarting}
              onChange={(e) => setSourceMode(e.target.value as LiveSmokeSourceMode)}
              className="pc-select rounded-lg border border-line bg-surface-raised px-2 py-1 text-xs font-medium text-ink disabled:opacity-50 cursor-pointer"
            >
              {(['auto', 'patched', 'raw'] as const).map((m) => (
                <option key={m} value={m}>{MODE_LABELS[m]}</option>
              ))}
            </select>
          </label>

          <div className="flex items-center gap-1.5">
            {isRunning ? (
              <>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  aria-pressed={isMuted}
                  aria-label={isMuted ? '取消静音' : '静音'}
                  title={
                    isMuted
                      ? '当前已静音（仅作用于当前游戏进程树），点击取消静音'
                      : '点击静音当前游戏窗口（不影响系统其他应用）'
                  }
                  onClick={() => void handleToggleMute()}
                  className={cn(
                    'inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition-colors disabled:opacity-50 cursor-pointer',
                    isMuted
                      ? 'border-line-strong bg-well text-ink-2 hover:border-string hover:text-ink'
                      : 'border-ok/35 bg-ok-soft text-ok hover:bg-ok/15'
                  )}
                >
                  {isMuted ? <VolumeX className="size-3.5" aria-hidden="true" /> : <Volume2 className="size-3.5" aria-hidden="true" />}
                  <span>{busyAction === 'mute' ? '切换中…' : isMuted ? '取消静音' : '静音'}</span>
                </button>
                {onAttachScreenshot && (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleAttachToAgent()}
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-string/40 bg-string-soft px-2.5 text-xs font-medium text-string-ink transition-colors hover:border-string disabled:opacity-50 cursor-pointer"
                  >
                    <Camera className="size-3.5" aria-hidden="true" />
                    <span>{busyAction === 'snap' ? '抓图中…' : '截屏给 Agent'}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleStop()}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-danger/35 bg-danger-soft px-2.5 text-xs font-medium text-danger transition-colors hover:bg-danger/15 disabled:opacity-50 cursor-pointer"
                >
                  <Square className="size-3 fill-current" aria-hidden="true" />
                  <span>停止</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={isStarting}
                onClick={() => void handleStart()}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-string px-3 text-xs font-medium text-on-string shadow-xs transition-opacity hover:opacity-90 disabled:opacity-55 cursor-pointer"
              >
                {isStarting ? <PixelCupLoader className="text-on-string" /> : <Play className="size-3 fill-current" aria-hidden="true" />}
                <span>{isStarting ? '启动沙箱中…' : '启动游戏窗口'}</span>
              </button>
            )}
          </div>
        </div>

        <div
          tabIndex={isRunning ? 0 : -1}
          onKeyDown={handleViewportKeyDown}
          aria-label="实时游戏画面（点击画布可直接操作，聚焦后支持键盘 Enter/Space/方向键）"
          className="relative flex aspect-[16/10] w-full items-center justify-center overflow-hidden rounded-2xl border border-line-strong bg-canvas/95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-string"
        >
          {isRunning && streamUrl ? (
            <>
              <img
                ref={imgRef}
                src={streamUrl}
                alt={liveState?.windowTitle || '实时游戏画面'}
                draggable={false}
                onClick={(e) => void dispatchPointerClick(e, 'left')}
                onContextMenu={(e) => {
                  e.preventDefault();
                  void dispatchPointerClick(e, 'right');
                }}
                className="max-h-full max-w-full select-none object-contain cursor-crosshair"
              />
              {clickRipple && (
                <span
                  key={clickRipple.id}
                  style={{ left: `${clickRipple.xPct}%`, top: `${clickRipple.yPct}%` }}
                  className="pointer-events-none absolute size-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-string bg-string/25 animate-ping"
                  aria-hidden="true"
                />
              )}
            </>
          ) : isStarting ? (
            <div className="flex flex-col items-center gap-2.5 px-6 text-center text-xs text-ink-2">
              <PixelCupLoader className="text-string" />
              <p className="font-medium text-ink">正在隔离硬链接沙箱中启动游戏…</p>
              <p className="text-[11px] text-ink-3">原始游戏目录与存档不会被修改</p>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 px-6 text-center">
              <MonitorPlay className="size-7 text-ink-3/65" aria-hidden="true" />
              <p className="text-xs font-medium text-ink-2">在 App 内实时预览与操作冒烟游戏窗口</p>
              <p className="text-[11px] leading-5 text-ink-3">
                沙箱独立运行不改原目录；点击画面推进剧情，收起面板后 Agent 依然可直接抓取原分辨率截图。
              </p>
            </div>
          )}
        </div>

        {isRunning && liveState && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-well/55 px-2.5 py-1.5 text-[11px] text-ink-3">
            <span className="min-w-0 truncate font-medium text-ink-2" title={liveState.windowTitle || liveState.exeRel || ''}>
              {liveState.windowTitle || liveState.exeRel || '游戏窗口'}
            </span>
            <span className="shrink-0 font-mono tabular-nums">
              {liveState.width > 0 && liveState.height > 0 ? `${liveState.width}×${liveState.height}` : ''}
              {liveState.captureMethod ? ` · ${liveState.captureMethod}` : ''}
              {liveState.mode ? ` · ${liveState.mode === 'patched' ? '补丁' : '原版'}` : ''}
              {isMuted ? ' · 静音' : ''}
            </span>
          </div>
        )}

        {isRunning && (
          <div className="space-y-2 rounded-xl border border-line bg-well/40 p-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {QUICK_KEYS.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => void handleSendKey(item.key)}
                  title={item.title}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-surface-raised px-2 font-mono text-[11px] font-medium text-ink-2 transition-colors hover:border-line-strong hover:text-ink cursor-pointer"
                >
                  {item.key === 'enter' && <CornerDownLeft className="size-3" aria-hidden="true" />}
                  {item.key === 'space' && <Space className="size-3" aria-hidden="true" />}
                  <span>{item.label}</span>
                </button>
              ))}
              <div className="ml-auto flex items-center gap-1">
                {ARROW_KEYS.map(({ key, Icon, label }) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => void handleSendKey(key)}
                    aria-label={`方向键 ${label}`}
                    title={`方向键 ${label}`}
                    className="inline-flex size-7 items-center justify-center rounded-lg border border-line bg-surface-raised text-ink-2 transition-colors hover:border-line-strong hover:text-ink cursor-pointer"
                  >
                    <Icon className="size-3.5" aria-hidden="true" />
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 pt-0.5 text-[11px] text-ink-3">
              <span>左键点击 · 右键菜单</span>
              <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={foregroundInput}
                  onChange={(e) => setForegroundInput(e.target.checked)}
                  className="rounded accent-string"
                />
                <span>前台兼容输入</span>
              </label>
            </div>
          </div>
        )}

        {displayError && (
          <div role="alert" className="flex items-start gap-2 rounded-xl border border-danger/35 bg-danger-soft px-3 py-2 text-xs leading-5 text-danger">
            <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span className="break-words">{displayError}</span>
          </div>
        )}

        <div className="mt-auto flex items-start gap-2 rounded-xl border border-line/80 bg-well/45 px-3 py-2 text-[11px] leading-5 text-ink-3">
          <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-ok" aria-hidden="true" />
          <span>
            {isRunning
              ? '收起面板仅暂停预览拉流，游戏仍在后台沙箱运行，Agent 可随时通过 vn_smoke_live 直接截取原分辨率画面。'
              : '运行于独立硬链接沙箱，退出或关闭服务时通过 Windows Job Object 自动清理进程。'}
          </span>
        </div>
      </div>
    </div>
  );
}

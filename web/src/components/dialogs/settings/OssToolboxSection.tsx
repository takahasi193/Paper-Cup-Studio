import * as React from 'react';
import { AlertTriangle, Download, FolderCog, Package, RefreshCw, Unlink } from 'lucide-react';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import {
  bindWorkbenchLocalTool,
  fetchWorkbenchState,
  installWorkbenchTool,
  pickWorkbenchToolDir,
  unbindWorkbenchLocalTool,
  type WorkbenchToolProvider,
} from '@/lib/api.js';
import { cn } from '@/lib/utils.js';
import { SettingsFeedbackBanner, SettingsSectionHeader } from './SettingsShared.js';

const OSS_TOOL_IDS = ['garbro-cli', 'freemote-psb', 'vntextpatch', 'unrpyc'] as const;
const OSS_ACTION_BTN =
  'inline-flex items-center gap-1.5 rounded-xl border bg-surface-raised px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-45 cursor-pointer';
const OSS_PRIMARY_BTN = `${OSS_ACTION_BTN} border-line-strong text-ink hover:border-string`;

export interface OssToolboxSectionProps {
  isOpen: boolean;
  busy?: boolean;
  onToolsUpdated?: () => void;
  onShowToast?: (toast: Omit<ToastItem, 'id'>) => void;
}

export function OssToolboxSection({
  isOpen,
  busy = false,
  onToolsUpdated,
  onShowToast,
}: OssToolboxSectionProps) {
  const ossHeadingId = React.useId();
  const [ossProviders, setOssProviders] = React.useState<WorkbenchToolProvider[]>([]);
  const [ossLoading, setOssLoading] = React.useState(false);
  const [ossMutatingId, setOssMutatingId] = React.useState<string | null>(null);
  const [ossMessage, setOssMessage] = React.useState('');
  const [ossError, setOssError] = React.useState('');

  const loadOssProviders = React.useCallback(async (signal?: AbortSignal) => {
    setOssLoading(true);
    try {
      const wb = await fetchWorkbenchState(false, signal);
      if (signal?.aborted) return;
      setOssProviders(
        OSS_TOOL_IDS.map((id) => wb.toolProviders.find((p) => p.id === id)).filter(
          (p): p is WorkbenchToolProvider => Boolean(p)
        )
      );
      setOssError('');
    } catch (err: unknown) {
      if (signal?.aborted) return;
      setOssError(err instanceof Error ? err.message : '加载开源工具状态失败');
    } finally {
      if (!signal?.aborted) setOssLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (!isOpen) return;
    const controller = new AbortController();
    setOssMessage('');
    setOssError('');
    void loadOssProviders(controller.signal);
    return () => controller.abort();
  }, [isOpen, loadOssProviders]);

  const runOssAction = async (
    provider: WorkbenchToolProvider,
    errorTitle: string,
    action: () => Promise<{ message: string; toast: Omit<ToastItem, 'id'> } | null>
  ) => {
    if (ossMutatingId !== null || busy) return;
    setOssMutatingId(provider.id);
    setOssError('');
    setOssMessage('');
    try {
      const result = await action();
      if (!result) return;
      await loadOssProviders();
      onToolsUpdated?.();
      setOssMessage(result.message);
      onShowToast?.(result.toast);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : errorTitle;
      setOssError(msg);
      onShowToast?.({ tone: 'error', title: errorTitle, message: msg });
    } finally {
      setOssMutatingId(null);
    }
  };

  const handleInstallOssTool = (provider: WorkbenchToolProvider) =>
    runOssAction(provider, '安装开源工具失败', async () => {
      await installWorkbenchTool(provider.curatedToolId || provider.id);
      const message = `已安装并校验 ${provider.name}`;
      return { message, toast: { tone: 'success', title: '开源工具安装完成', message } };
    });

  const handleBindOssTool = (provider: WorkbenchToolProvider) =>
    runOssAction(provider, '绑定本机工具目录失败', async () => {
      const picked = await pickWorkbenchToolDir(provider.customBoundDir || undefined);
      if (picked.canceled || !picked.path) return null;
      const res = await bindWorkbenchLocalTool(provider.id, picked.path);
      return {
        message: `已绑定 ${provider.name} 到 ${res.boundDir}（识别：${res.detectedExecutables.join(', ')}）`,
        toast: {
          tone: 'success',
          title: '本机工具目录已绑定',
          message: `${res.boundDir}（${res.detectedExecutables.join(', ')}）`,
        },
      };
    });

  const handleUnbindOssTool = (provider: WorkbenchToolProvider) =>
    runOssAction(provider, '解绑本机工具目录失败', async () => {
      const res = await unbindWorkbenchLocalTool(provider.id);
      return {
        message: `已解除 ${provider.name} 的本机目录绑定（${res.bindingGroup}）`,
        toast: { tone: 'info', title: '已解除本机工具目录绑定', message: res.bindingGroup },
      };
    });

  return (
    <section aria-labelledby={ossHeadingId} className="space-y-4 border-t border-line pt-5">
      <SettingsSectionHeader
        headingId={ossHeadingId}
        icon={<Package className="size-4 text-string" aria-hidden="true" />}
        title="开源解包与脚本工具（OSS 工具箱）"
        description="管理 Agent 自动调用的静默解包与脚本反编译工具；支持一键下载到全局工具缓存，或绑定本机已安装的目录。"
        right={
          <button
            type="button"
            disabled={ossLoading || ossMutatingId !== null || busy}
            onClick={() => void loadOssProviders()}
            aria-label="刷新工具状态"
            title="刷新工具状态"
            className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-line-strong bg-sheet px-2.5 py-1.5 text-xs text-ink-2 transition-colors hover:border-string hover:text-ink disabled:opacity-45 cursor-pointer"
          >
            <RefreshCw className={cn('size-3.5', ossLoading && 'animate-spin')} aria-hidden="true" />
            <span>刷新</span>
          </button>
        }
      />

      <SettingsFeedbackBanner error={ossError} message={ossMessage} />

      {ossLoading && ossProviders.length === 0 ? (
        <div className="rounded-xl border border-line bg-well/40 px-4 py-6 text-center text-xs text-ink-3">
          正在读取开源工具状态…
        </div>
      ) : ossProviders.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line-strong bg-well/40 px-4 py-6 text-center text-xs text-ink-3">
          暂无可用的开源工具记录。
        </div>
      ) : (
        <div className="space-y-2.5">
          {ossProviders.map((provider) => {
            const isMutatingThis = ossMutatingId === provider.id;
            const anyOssBusy = ossMutatingId !== null || busy;
            const statusBadgeLabel = !provider.installed
              ? '未安装'
              : provider.source === 'custom_dir'
                ? '已绑定本机目录'
                : '已缓存';

            return (
              <div key={provider.id} className="space-y-2.5 rounded-2xl border border-line bg-sheet/65 p-3.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[0.8125rem] font-semibold text-ink">{provider.name}</span>
                      <span
                        className={cn(
                          'rounded-full border px-2 py-0.5 text-[11px] font-medium',
                          provider.installed
                            ? 'border-ok/35 bg-ok-soft text-ok'
                            : 'border-line bg-well text-ink-3'
                        )}
                      >
                        {statusBadgeLabel}
                      </span>
                    </div>
                    <p className="text-xs leading-relaxed text-ink-2">{provider.description}</p>
                  </div>
                </div>

                {(provider.customBoundDir || provider.executablePath) && (
                  <div className="space-y-1 rounded-xl border border-line bg-well/60 px-2.5 py-2 text-[11px] text-ink-2">
                    {provider.customBoundDir && (
                      <div className="truncate font-mono" title={provider.customBoundDir}>
                        本机绑定目录：{provider.customBoundDir}
                      </div>
                    )}
                    {provider.executablePath && (
                      <div className="truncate font-mono text-ink-3" title={provider.executablePath}>
                        可执行路径：{provider.executablePath}
                      </div>
                    )}
                  </div>
                )}

                {provider.installWarning && (
                  <div className="flex items-start gap-1.5 rounded-xl border border-warn/40 bg-warn-soft px-2.5 py-2 text-[11px] text-warn">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                    <span className="text-ink">{provider.installWarning}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  {provider.installable && !provider.installed && (
                    <button
                      type="button"
                      disabled={anyOssBusy}
                      onClick={() => void handleInstallOssTool(provider)}
                      className={OSS_PRIMARY_BTN}
                    >
                      <Download className="size-3.5 text-string" aria-hidden="true" />
                      <span>{isMutatingThis ? '处理中…' : '一键安装'}</span>
                    </button>
                  )}

                  {provider.bindable !== false && (
                    <button
                      type="button"
                      disabled={anyOssBusy}
                      onClick={() => void handleBindOssTool(provider)}
                      className={OSS_PRIMARY_BTN}
                    >
                      <FolderCog className="size-3.5" aria-hidden="true" />
                      <span>{provider.customBoundDir ? '重新绑定' : '绑定本机目录'}</span>
                    </button>
                  )}

                  {provider.customBoundDir && (
                    <button
                      type="button"
                      disabled={anyOssBusy}
                      onClick={() => void handleUnbindOssTool(provider)}
                      className={`${OSS_ACTION_BTN} border-line text-ink-2 hover:border-danger/45 hover:text-danger`}
                    >
                      <Unlink className="size-3.5" aria-hidden="true" />
                      <span>解绑</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

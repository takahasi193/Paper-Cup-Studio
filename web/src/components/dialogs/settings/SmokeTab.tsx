import * as React from 'react';
import { FolderOpen, ShieldCheck } from 'lucide-react';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import { fetchSmokeConfig, pickSmokeToolBinary, updateSmokeConfig, type SmokeConfigState } from '@/lib/api.js';
import { cn } from '@/lib/utils.js';
import {
  SettingsCheckboxRow,
  SettingsFeedbackBanner,
  SettingsSaveButton,
  SettingsSectionHeader,
  WorkspaceOverrideBanner,
} from './SettingsShared.js';

export interface SmokeTabProps {
  isOpen: boolean;
  latestSmokeConfig?: SmokeConfigState | null;
  busy?: boolean;
  onShowToast?: (toast: Omit<ToastItem, 'id'>) => void;
}

const INPUT_CLS =
  'w-full rounded-xl border border-field bg-well px-3 py-1.5 text-xs text-ink outline-none focus:border-string';

export function SmokeTab({
  isOpen,
  latestSmokeConfig = null,
  busy = false,
  onShowToast,
}: SmokeTabProps) {
  const uid = React.useId();
  const [smokeState, setSmokeState] = React.useState<SmokeConfigState | null>(null);
  const [smokeEnabled, setSmokeEnabled] = React.useState(false);
  const [smokeVisionEnabled, setSmokeVisionEnabled] = React.useState(true);
  const [smokeMuteAudio, setSmokeMuteAudio] = React.useState(true);
  const [smokeTrPath, setSmokeTrPath] = React.useState('');
  const [smokeLePath, setSmokeLePath] = React.useState('');
  const [smokeTimeoutText, setSmokeTimeoutText] = React.useState('90');
  const [smokeStepsText, setSmokeStepsText] = React.useState('25');
  const [pickingSmokeTool, setPickingSmokeTool] = React.useState<'textractor' | 'locale_emulator' | null>(null);
  const [savingSmoke, setSavingSmoke] = React.useState(false);
  const [smokeMessage, setSmokeMessage] = React.useState('');
  const [smokeError, setSmokeError] = React.useState('');

  React.useEffect(() => {
    if (!isOpen) return;
    let active = true;
    fetchSmokeConfig()
      .then((cfg) => {
        if (!active) return;
        setSmokeState(cfg);
        setSmokeEnabled(cfg.global.enabled);
        setSmokeVisionEnabled(cfg.global.visionEnabled);
        setSmokeMuteAudio(cfg.global.muteAudio ?? true);
        setSmokeTrPath(cfg.global.textractorPath);
        setSmokeLePath(cfg.global.localeEmulatorPath);
        setSmokeTimeoutText(String(cfg.global.timeoutSec));
        setSmokeStepsText(String(cfg.global.advanceSteps));
        setSmokeError('');
        setSmokeMessage('');
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [isOpen]);

  React.useEffect(() => {
    if (!isOpen || !latestSmokeConfig) return;
    setSmokeState((prev) =>
      prev
        ? { ...prev, workspaceOverride: latestSmokeConfig.workspaceOverride, effective: latestSmokeConfig.effective, tools: latestSmokeConfig.tools }
        : latestSmokeConfig
    );
  }, [isOpen, latestSmokeConfig]);

  const handlePickSmokeTool = async (tool: 'textractor' | 'locale_emulator') => {
    if (pickingSmokeTool || savingSmoke || busy) return;
    setPickingSmokeTool(tool);
    setSmokeError('');
    try {
      const res = await pickSmokeToolBinary(tool, (tool === 'textractor' ? smokeTrPath : smokeLePath) || undefined);
      if (!res.canceled && res.path) {
        if (tool === 'textractor') setSmokeTrPath(res.path);
        else setSmokeLePath(res.path);
      }
    } catch (err: any) {
      setSmokeError(err?.message || '选择文件失败');
    } finally {
      setPickingSmokeTool(null);
    }
  };

  const handleSaveSmoke = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingSmoke || busy) return;
    const timeoutSec = Number(smokeTimeoutText.trim());
    const advanceSteps = Number(smokeStepsText.trim());
    if (!Number.isFinite(timeoutSec) || timeoutSec < 15 || timeoutSec > 300) {
      setSmokeError('单次超时需在 15–300 秒之间。');
      return;
    }
    if (!Number.isFinite(advanceSteps) || advanceSteps < 3 || advanceSteps > 100) {
      setSmokeError('剧情推进步数需在 3–100 步之间。');
      return;
    }
    setSavingSmoke(true);
    setSmokeError('');
    setSmokeMessage('');
    try {
      const next = await updateSmokeConfig({
        enabled: smokeEnabled,
        visionEnabled: smokeVisionEnabled,
        muteAudio: smokeMuteAudio,
        textractorPath: smokeTrPath.trim(),
        localeEmulatorPath: smokeLePath.trim(),
        timeoutSec: Math.round(timeoutSec),
        advanceSteps: Math.round(advanceSteps),
      });
      setSmokeState(next);
      setSmokeMuteAudio(next.global.muteAudio ?? true);
      setSmokeTrPath(next.global.textractorPath);
      setSmokeLePath(next.global.localeEmulatorPath);
      const msg = next.effective.enabled
        ? '已保存并启用运行时冒烟测试门禁（vn_accept 将校验冒烟报告）。'
        : '已保存运行时冒烟测试配置（门禁当前关闭，仍可通过 vn_smoke_live / vn_smoke_test 手动冒烟）。';
      setSmokeMessage(msg);
      onShowToast?.({ tone: 'success', title: '冒烟测试配置已保存', message: msg, durationMs: 6500 });
    } catch (err: any) {
      setSmokeError(err?.message || '保存冒烟测试配置失败');
    } finally {
      setSavingSmoke(false);
    }
  };

  const disabled = savingSmoke || busy;
  const toolFields = [
    {
      key: 'textractor' as const,
      id: `${uid}-tr`,
      label: 'Textractor CLI 路径（可选，填目录可自动匹配 x86/x64）',
      value: smokeTrPath,
      setValue: setSmokeTrPath,
      placeholder: '例如：D:\\Tools\\Textractor 或 ...\\x86\\TextractorCLI.exe',
      status: smokeState?.tools.textractor,
    },
    {
      key: 'locale_emulator' as const,
      id: `${uid}-le`,
      label: 'Locale Emulator（LEProc.exe，可选）',
      value: smokeLePath,
      setValue: setSmokeLePath,
      placeholder: '例如：D:\\Tools\\LocaleEmulator\\LEProc.exe',
      status: smokeState?.tools.localeEmulator,
    },
  ];

  return (
    <form onSubmit={handleSaveSmoke} noValidate aria-labelledby={`${uid}-hd`} className="space-y-4 border-t border-line pt-5">
      <SettingsSectionHeader
        headingId={`${uid}-hd`}
        icon={<ShieldCheck className="size-4 text-string" aria-hidden="true" />}
        title="运行时冒烟测试（Smoke Test）"
        description="在隔离硬链接沙箱中按双轨（boot 启动 / direct_scene 直跳正片）验证补丁后的游戏，检测崩溃、卡死、字体缺字与多模态截图缺陷（最多 2 轮自动定位修复）。"
      />

      {smokeState?.workspaceOverride && <WorkspaceOverrideBanner section="vn.smoke" />}

      <div className="space-y-2.5">
        <SettingsCheckboxRow
          name="smokeEnabled"
          checked={smokeEnabled}
          disabled={disabled}
          onChange={setSmokeEnabled}
          label={
            <>
              启用冒烟测试硬门禁（启用后 <code className="font-mono">vn_accept</code> 须冒烟无 error 才放行；支持显式跳过逃生舱）
            </>
          }
        />
        <SettingsCheckboxRow
          name="smokeVisionEnabled"
          checked={smokeVisionEnabled}
          disabled={disabled}
          onChange={setSmokeVisionEnabled}
          label="启用云端多模态视觉检查（单次最多抽样 6 帧，用于检测启动画面、缺字/乱码、排版溢出与 UI 渲染缺陷；纯文本模型或内容审核拒答时自动降级为 warning）"
        />
        <SettingsCheckboxRow
          name="smokeMuteAudio"
          checked={smokeMuteAudio}
          disabled={disabled}
          onChange={setSmokeMuteAudio}
          label="冒烟窗口默认静音（仅按进程树静音冒烟游戏音频，不影响系统其他应用，同时适用于实时视口与自动冒烟测试）"
        />
      </div>

      <div className="space-y-3">
        {toolFields.map((field) => (
          <div key={field.key} className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={field.id} className="text-xs font-medium text-ink">{field.label}</label>
              {field.status && (
                <span
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]',
                    field.status.available ? 'bg-ok-soft text-ok' : field.status.configured ? 'bg-danger-soft text-danger' : 'bg-well text-ink-3'
                  )}
                >
                  {field.status.available ? '已就绪' : field.status.configured ? '未找到' : '未配置'}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <input
                id={field.id}
                type="text"
                value={field.value}
                disabled={disabled}
                onChange={(e) => field.setValue(e.target.value)}
                placeholder={field.placeholder}
                className={cn(INPUT_CLS, 'font-mono')}
              />
              <button
                type="button"
                disabled={pickingSmokeTool !== null || disabled}
                onClick={() => handlePickSmokeTool(field.key)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-line-strong bg-sheet px-3 py-1.5 text-xs text-ink hover:border-string hover:text-string-ink disabled:opacity-45 cursor-pointer"
              >
                <FolderOpen className="size-3.5" aria-hidden="true" />
                <span>{pickingSmokeTool === field.key ? '选择中…' : '浏览'}</span>
              </button>
            </div>
            {field.status && <p className="text-[11px] text-ink-3">{field.status.note}</p>}
          </div>
        ))}

        <div className="grid grid-cols-2 gap-3">
          {(
            [
              [`${uid}-to`, '单次硬超时（秒，15–300）', 15, 300, smokeTimeoutText, setSmokeTimeoutText],
              [`${uid}-st`, '直跳正片自动推进步数（3–100）', 3, 100, smokeStepsText, setSmokeStepsText],
            ] as const
          ).map(([id, label, min, max, val, setter]) => (
            <div key={id} className="space-y-1">
              <label htmlFor={id} className="text-xs font-medium text-ink">{label}</label>
              <input
                id={id}
                type="number"
                min={min}
                max={max}
                value={val}
                disabled={disabled}
                onChange={(e) => setter(e.target.value)}
                className={INPUT_CLS}
              />
            </div>
          ))}
        </div>
      </div>

      <SettingsFeedbackBanner error={smokeError} message={smokeMessage} />

      <div className="flex justify-end">
        <SettingsSaveButton saving={savingSmoke} disabled={disabled || pickingSmokeTool !== null} label="保存冒烟配置" />
      </div>
    </form>
  );
}

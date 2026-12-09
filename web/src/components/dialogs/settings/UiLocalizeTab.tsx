import * as React from 'react';
import { SlidersHorizontal } from 'lucide-react';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import {
  fetchUiLocalizeConfig,
  updateUiLocalizeConfig,
  type UiLocalizeConfigState,
  type UiLocalizeFontStyle,
} from '@/lib/api.js';
import {
  SettingsCheckboxRow,
  SettingsFeedbackBanner,
  SettingsSaveButton,
  SettingsSectionHeader,
  SettingsStatusBadges,
  WorkspaceOverrideBanner,
} from './SettingsShared.js';

export interface UiLocalizeTabProps {
  isOpen: boolean;
  busy?: boolean;
  onShowToast?: (toast: Omit<ToastItem, 'id'>) => void;
}

export function UiLocalizeTab({ isOpen, busy = false, onShowToast }: UiLocalizeTabProps) {
  const uid = React.useId();
  const [state, setState] = React.useState<UiLocalizeConfigState | null>(null);
  const [enabled, setEnabled] = React.useState(false);
  const [verifyInSmoke, setVerifyInSmoke] = React.useState(true);
  const [include, setInclude] = React.useState('title,conf,config');
  const [fontStyle, setFontStyle] = React.useState<UiLocalizeFontStyle>('sans');
  const [saving, setSaving] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const [error, setError] = React.useState('');

  const applyConfig = React.useCallback((cfg: UiLocalizeConfigState) => {
    setState(cfg);
    setEnabled(cfg.global.enabled);
    setVerifyInSmoke(cfg.global.verifyInSmoke);
    setInclude(cfg.global.include);
    setFontStyle(cfg.global.fontStyle);
  }, []);

  React.useEffect(() => {
    if (!isOpen) return;
    let active = true;
    const controller = new AbortController();
    fetchUiLocalizeConfig(controller.signal)
      .then((cfg) => {
        if (!active) return;
        applyConfig(cfg);
        setError('');
        setMessage('');
      })
      .catch(() => {});
    return () => {
      active = false;
      controller.abort();
    };
  }, [applyConfig, isOpen]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || busy) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const next = await updateUiLocalizeConfig({ enabled, verifyInSmoke, include: include.trim(), fontStyle });
      applyConfig(next);
      const msg = next.effective.enabled
        ? '已启用 UI 美术资源汉化（将在逆向解包后、冒烟前自动执行，并合并入补丁与冒烟核验）。'
        : '已保存 UI 美术资源汉化配置（当前为默认关闭状态，不影响常规纯文本汉化流程）。';
      setMessage(msg);
      onShowToast?.({ tone: 'success', title: 'UI 美术汉化配置已保存', message: msg, durationMs: 6500 });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '保存 UI 美术汉化配置失败');
    } finally {
      setSaving(false);
    }
  };

  const disabled = saving || busy;

  return (
    <form onSubmit={(e) => void handleSave(e)} noValidate aria-labelledby={`${uid}-hd`} className="space-y-4 border-t border-line pt-5">
      <SettingsSectionHeader
        headingId={`${uid}-hd`}
        icon={<SlidersHorizontal className="size-4 text-string" aria-hidden="true" />}
        title="UI 美术资源汉化（标题 / 设置界面）(beta 仍在测试中，谨慎使用)"
        description={
          <>
            在逆向解包之后、冒烟测试之前，可选调用内置 <code className="font-mono">vn-ui-localize</code> 技能对按钮与设置面板图片做 Set-of-Mark 扫描与 4× 重绘，并在冒烟时自动核验 Title 与 Config 界面汉化效果。
          </>
        }
        right={
          <SettingsStatusBadges
            hasOverride={Boolean(state?.workspaceOverride)}
            statusLabel={state?.effective ? (state.effective.enabled ? '已启用' : '默认关闭') : undefined}
          />
        }
      />

      {state?.workspaceOverride && <WorkspaceOverrideBanner section="vn.ui_localize" />}

      <div className="space-y-2.5">
        <SettingsCheckboxRow
          name="uiLocalizeEnabled"
          checked={enabled}
          disabled={disabled}
          onChange={setEnabled}
          boldLabel
          label="启用 UI 美术资源自动汉化（逆向后、冒烟前执行）"
          description="默认关闭（用户可选）；需使用支持图像输入的多模态模型，成品会自动随补丁打包且绝不改写原游戏文件。"
        />
        <SettingsCheckboxRow
          name="uiLocalizeVerifyInSmoke"
          checked={verifyInSmoke}
          disabled={disabled}
          onChange={setVerifyInSmoke}
          boldLabel
          label="冒烟测试同步检查 Title 与 Config 界面汉化"
          description={
            <>
              开启后，<code>boot</code> 冒烟在标题画面稳定后将自动定位并点击设置按钮截取 Config 界面，由视觉模型同时核验标题与设置页是否仍有未汉化日文 UI。
            </>
          }
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <label htmlFor={`${uid}-inc`} className="block text-xs font-medium text-ink">默认扫描目录关键词</label>
          <input
            id={`${uid}-inc`}
            name="uiLocalizeInclude"
            type="text"
            value={include}
            disabled={disabled}
            onChange={(e) => setInclude(e.target.value)}
            placeholder="title,conf,config"
            className="w-full rounded-xl border border-field bg-well px-3 py-1.5 font-mono text-xs text-ink outline-none focus:border-string"
          />
          <p className="text-[11px] leading-4 text-ink-3">
            逗号分隔（如 <code className="font-mono">title,conf,config</code>）；留空则扫描全部 UI 子目录。
          </p>
        </div>

        <div className="space-y-1">
          <label htmlFor={`${uid}-font`} className="block text-xs font-medium text-ink">默认重绘字体风格</label>
          <select
            id={`${uid}-font`}
            name="uiLocalizeFontStyle"
            value={fontStyle}
            disabled={disabled}
            onChange={(e) => setFontStyle(e.target.value as UiLocalizeFontStyle)}
            className="w-full rounded-xl border border-field bg-well px-3 py-1.5 text-xs text-ink outline-none focus:border-string"
          >
            <option value="sans">黑体 / 无衬线（sans，通用现代 UI）</option>
            <option value="serif">宋体 / 衬线（serif，古典/和风 UI）</option>
            <option value="round">圆体（round，可爱/柔和 UI）</option>
          </select>
        </div>
      </div>

      <SettingsFeedbackBanner error={error} message={message} />

      <div className="flex justify-end">
        <SettingsSaveButton saving={saving} disabled={disabled} label="保存 UI 汉化配置" />
      </div>
    </form>
  );
}

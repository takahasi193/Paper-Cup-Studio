import * as React from 'react';
import { Sparkles } from 'lucide-react';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import {
  fetchQaEnhanceConfig,
  updateQaEnhanceConfig,
  type ModelOption,
  type QaEnhanceConfigState,
} from '@/lib/api.js';
import { cn } from '@/lib/utils.js';
import {
  SettingsCheckboxRow,
  SettingsFeedbackBanner,
  SettingsSaveButton,
  SettingsSectionHeader,
  SettingsStatusBadges,
  WorkspaceOverrideBanner,
} from './SettingsShared.js';

export interface QaEnhanceTabProps {
  isOpen: boolean;
  availableModels: ModelOption[];
  busy?: boolean;
  onShowToast?: (toast: Omit<ToastItem, 'id'>) => void;
}

export function QaEnhanceTab({
  isOpen,
  availableModels,
  busy = false,
  onShowToast,
}: QaEnhanceTabProps) {
  const uid = React.useId();
  const [state, setState] = React.useState<QaEnhanceConfigState | null>(null);
  const [enabled, setEnabled] = React.useState(false);
  const [model, setModel] = React.useState('');
  const [autoApplyFixes, setAutoApplyFixes] = React.useState(true);
  const [maxChunkLinesText, setMaxChunkLinesText] = React.useState('520');
  const [saving, setSaving] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const [error, setError] = React.useState('');

  const applyConfig = React.useCallback((cfg: QaEnhanceConfigState) => {
    setState(cfg);
    setEnabled(cfg.global.enabled);
    setModel(cfg.global.model);
    setAutoApplyFixes(cfg.global.autoApplyFixes);
    setMaxChunkLinesText(String(cfg.global.maxMapChunkLines));
  }, []);

  React.useEffect(() => {
    if (!isOpen) return;
    let active = true;
    const controller = new AbortController();
    fetchQaEnhanceConfig(controller.signal)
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
    const trimmedLines = maxChunkLinesText.trim();
    const parsedLines = trimmedLines === '' ? 520 : Number(trimmedLines);
    if (!Number.isFinite(parsedLines) || parsedLines < 80 || parsedLines > 800) {
      setError('大场景切片行数上限需在 80–800 之间。');
      return;
    }
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const next = await updateQaEnhanceConfig({
        enabled,
        model: model.trim(),
        autoApplyFixes,
        maxMapChunkLines: Math.round(parsedLines),
      });
      applyConfig(next);
      const msg = next.effective.enabled
        ? '已保存并启用翻译后剧情树与人物画像 QA 增强（将在批译后、QA 前自动运行）。'
        : '已保存翻译质量增强配置（当前为关闭状态，不额外消耗摘要与分析 Token）。';
      setMessage(msg);
      onShowToast?.({ tone: 'success', title: '翻译质量增强配置已保存', message: msg, durationMs: 6500 });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '保存翻译质量增强配置失败');
    } finally {
      setSaving(false);
    }
  };

  const disabled = saving || busy;

  return (
    <form onSubmit={(e) => void handleSave(e)} noValidate aria-labelledby={`${uid}-hd`} className="space-y-4 border-t border-line pt-5">
      <SettingsSectionHeader
        headingId={`${uid}-hd`}
        icon={<Sparkles className="size-4 text-string" aria-hidden="true" />}
        title="翻译质量增强（剧情树与人物画像 QA）(仍在测试中，谨慎使用)"
        description="在批译完成之后、QA 复核之前，基于纯原文自动构建剧情树与分层角色画像，为角色语态与分支一致性的语义复核提供完整上下文。"
        right={
          <SettingsStatusBadges
            hasOverride={Boolean(state?.workspaceOverride)}
            statusLabel={state?.effective ? (state.effective.enabled ? '已启用' : '默认关闭') : undefined}
          />
        }
      />

      {state?.workspaceOverride && <WorkspaceOverrideBanner section="vn.qa_enhance" />}

      <div className="space-y-2.5">
        <SettingsCheckboxRow
          name="qaEnhanceEnabled"
          checked={enabled}
          disabled={disabled}
          onChange={setEnabled}
          boldLabel
          label="启用翻译后剧情树与人物画像 QA 增强"
          description="默认关闭；开启后将在批译完成后、进入 QA 复核前执行剧情摘要与人物画像构建，会额外消耗云端模型 Token。"
        />
        <SettingsCheckboxRow
          name="qaEnhanceAutoApplyFixes"
          checked={autoApplyFixes}
          disabled={disabled}
          onChange={setAutoApplyFixes}
          boldLabel
          label="高置信度语义修订自动回写"
          description={
            <>
              仅将 <code className="font-mono">high</code> 级别且 100% 通过确定性 QA（控制符、假名残留与锁定译名校验）的语义修订自动写回批译产出；未通过校验或 <code className="font-mono">medium</code> 建议仅保留在报告中。
            </>
          }
        />
      </div>

      <div className="space-y-3">
        <div className="space-y-1.5">
          <label htmlFor={`${uid}-mod`} className="block text-xs font-medium text-ink">摘要与分析模型（可选）</label>
          <div className="flex items-center gap-2">
            <input
              id={`${uid}-mod`}
              name="qaEnhanceModel"
              type="text"
              list={`${uid}-dl`}
              value={model}
              disabled={disabled}
              onChange={(e) => setModel(e.target.value)}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="留空默认复用当前主会话模型"
              className="w-full rounded-xl border border-field bg-well px-3 py-1.5 font-mono text-xs text-ink placeholder:text-ink-3 outline-none focus:border-string"
            />
            {model.trim() && (
              <button
                type="button"
                disabled={disabled}
                onClick={() => setModel('')}
                className="inline-flex shrink-0 items-center rounded-xl border border-line-strong bg-sheet px-2.5 py-1.5 text-xs text-ink-2 transition-colors hover:border-string hover:text-ink disabled:opacity-45 cursor-pointer"
              >
                复用主模型
              </button>
            )}
          </div>
          <datalist id={`${uid}-dl`}>
            {availableModels.map((m) => (
              <option key={m.key} value={m.key}>{m.name}</option>
            ))}
          </datalist>
          {availableModels.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {availableModels.slice(0, 6).map((m) => (
                <button
                  key={m.key}
                  type="button"
                  disabled={disabled}
                  onClick={() => setModel(m.key)}
                  title={m.key}
                  className={cn(
                    'rounded-lg border px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer disabled:opacity-45',
                    model.trim() === m.key
                      ? 'border-string bg-string-soft text-string-ink'
                      : 'border-line bg-well text-ink-2 hover:border-line-strong hover:text-ink'
                  )}
                >
                  {m.name || m.id}
                </button>
              ))}
            </div>
          )}
          <p className="text-[11px] leading-4 text-ink-3">
            可从已配置模型中选择或手动输入模型键（如 <code className="font-mono">provider/model</code>）；留空则自动复用当前主会话模型。
          </p>
        </div>

        <div className="space-y-1">
          <label htmlFor={`${uid}-chunk`} className="block text-xs font-medium text-ink">大场景切片行数上限（80–800）</label>
          <input
            id={`${uid}-chunk`}
            name="qaEnhanceMaxMapChunkLines"
            type="number"
            min={80}
            max={800}
            value={maxChunkLinesText}
            disabled={disabled}
            onChange={(e) => {
              setMaxChunkLinesText(e.target.value);
              if (error) setError('');
            }}
            placeholder="520"
            className="w-full rounded-xl border border-field bg-well px-3 py-1.5 font-mono text-xs text-ink outline-none focus:border-string sm:max-w-[12rem]"
          />
          <p className="text-[11px] leading-4 text-ink-3">
            默认 520；超过该行数的长场景文件将自动按自然段落切分并附带上下文重叠行用于摘要。
          </p>
        </div>
      </div>

      <SettingsFeedbackBanner error={error} message={message} />

      <div className="flex justify-end">
        <SettingsSaveButton saving={saving} disabled={disabled} label="保存增强配置" />
      </div>
    </form>
  );
}

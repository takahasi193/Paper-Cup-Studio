import * as React from 'react';
import { Bot, RotateCcw } from 'lucide-react';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import {
  fetchSubagentModelsConfig,
  SUBAGENT_ROLE_CONFIG_KEYS,
  updateSubagentModelsConfig,
  type ModelOption,
  type SubagentModelsConfigState,
  type SubagentRoleConfigKey,
  type SubagentRoleModelConfig,
  type SubagentThinkingPreference,
  type ThinkingLevel,
  type TranslatorConfigState,
} from '@/lib/api.js';
import {
  SettingsFeedbackBanner,
  SettingsSaveButton,
  SettingsSectionHeader,
  SettingsStatusBadges,
  WorkspaceOverrideBanner,
} from './SettingsShared.js';

interface SubagentRoleMeta {
  key: SubagentRoleConfigKey;
  title: string;
  description: string;
  fallbackDefaultThinking: ThinkingLevel | null;
  fallbackModelSource: 'main' | 'qa_enhance_or_main';
}

const SUBAGENT_ROLE_META_LIST: readonly SubagentRoleMeta[] = [
  { key: 'translator', title: '翻译子 Agent', description: '批量剧本与界面翻译；默认跟随主模型，思考强度 off；本地 MT 模式下仍走本地翻译设置', fallbackDefaultThinking: 'off', fallbackModelSource: 'main' },
  { key: 'role-checker', title: '人设质检', description: '译后一致性 / 术语 / 人设审查；默认跟随质检增强或主模型，思考强度 off（如需深度推理可手动调为 low/medium）', fallbackDefaultThinking: 'off', fallbackModelSource: 'qa_enhance_or_main' },
  { key: 'scene-summarizer', title: '剧情摘要', description: '故事树分片摘要；默认跟随质检增强或主模型，思考强度 off', fallbackDefaultThinking: 'off', fallbackModelSource: 'qa_enhance_or_main' },
  { key: 'story-analyst', title: '剧情分析与人设构建', description: '故事树综合与人设卡生成；默认跟随质检增强或主模型，思考强度 off', fallbackDefaultThinking: 'off', fallbackModelSource: 'qa_enhance_or_main' },
  { key: 'custom', title: '自定义 / 其他子 Agent', description: '通用委派与动态创建的子 Agent；默认跟随主模型，思考强度 off（创建角色时若显式指定则优先使用角色配置）', fallbackDefaultThinking: 'off', fallbackModelSource: 'main' },
];

const SUBAGENT_THINKING_OPTIONS: ReadonlyArray<{
  value: Exclude<SubagentThinkingPreference, 'default'>;
  label: string;
}> = [
  { value: 'off', label: '关闭 (off)' },
  { value: 'minimal', label: '极低 (minimal)' },
  { value: 'low', label: '低 (low)' },
  { value: 'medium', label: '中 (medium)' },
  { value: 'high', label: '高 (high)' },
  { value: 'xhigh', label: '超高 (xhigh)' },
  { value: 'max', label: '最高 (max)' },
];

const SELECT_CLS =
  'w-full rounded-xl border border-field bg-well px-2.5 py-1.5 text-xs text-ink outline-none focus:border-string disabled:cursor-not-allowed disabled:opacity-60';

function createDefaultSubagentRolesDraft(): Record<SubagentRoleConfigKey, SubagentRoleModelConfig> {
  return Object.fromEntries(
    SUBAGENT_ROLE_CONFIG_KEYS.map((key) => [key, { model: '', thinkingLevel: 'default' as const }])
  ) as Record<SubagentRoleConfigKey, SubagentRoleModelConfig>;
}

function cloneSubagentRolesConfig(
  roles?: Partial<Record<SubagentRoleConfigKey, Partial<SubagentRoleModelConfig>>>
): Record<SubagentRoleConfigKey, SubagentRoleModelConfig> {
  const next = createDefaultSubagentRolesDraft();
  if (!roles) return next;
  for (const key of SUBAGENT_ROLE_CONFIG_KEYS) {
    const item = roles[key];
    if (item) next[key] = { model: typeof item.model === 'string' ? item.model : '', thinkingLevel: item.thinkingLevel ?? 'default' };
  }
  return next;
}

const countCustomizedSubagentRoles = (
  roles?: Record<SubagentRoleConfigKey, SubagentRoleModelConfig> | null
): number =>
  roles
    ? SUBAGENT_ROLE_CONFIG_KEYS.filter((k) => {
        const item = roles[k];
        return Boolean(item && (item.model.trim() !== '' || item.thinkingLevel !== 'default'));
      }).length
    : 0;

export interface SubagentsTabProps {
  isOpen: boolean;
  availableModels: ModelOption[];
  translatorConfig: TranslatorConfigState | null;
  busy?: boolean;
  onShowToast?: (toast: Omit<ToastItem, 'id'>) => void;
}

export function SubagentsTab({
  isOpen,
  availableModels,
  translatorConfig,
  busy = false,
  onShowToast,
}: SubagentsTabProps) {
  const uid = React.useId();
  const headingId = `${uid}-hd`;

  const [state, setState] = React.useState<SubagentModelsConfigState | null>(null);
  const [draft, setDraft] = React.useState<Record<SubagentRoleConfigKey, SubagentRoleModelConfig>>(
    createDefaultSubagentRolesDraft
  );
  const [saving, setSaving] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const [error, setError] = React.useState('');

  React.useEffect(() => {
    if (!isOpen) return;
    let active = true;
    const controller = new AbortController();
    setMessage('');
    setError('');
    fetchSubagentModelsConfig(controller.signal)
      .then((cfg) => {
        if (!active) return;
        setState(cfg);
        setDraft(cloneSubagentRolesConfig(cfg.global?.roles));
        setError('');
        setMessage('');
      })
      .catch(() => {});
    return () => {
      active = false;
      controller.abort();
    };
  }, [isOpen]);

  const groupedAvailableModels = React.useMemo(() => {
    const groups = new Map<string, ModelOption[]>();
    for (const m of availableModels) {
      const providerKey = (m.provider || 'other').trim() || 'other';
      const list = groups.get(providerKey);
      if (list) list.push(m);
      else groups.set(providerKey, [m]);
    }
    return Array.from(groups.entries()).map(([provider, models]) => ({ provider, models }));
  }, [availableModels]);

  const availableModelKeySet = React.useMemo(() => new Set(availableModels.map((m) => m.key)), [availableModels]);

  const overrideEntries = React.useMemo(() => {
    const ws = state?.workspaceOverride;
    if (!ws) return [] as SubagentRoleConfigKey[];
    return SUBAGENT_ROLE_CONFIG_KEYS.filter((role) => {
      const item = ws[role];
      return Boolean(item && (item.model !== undefined || item.thinkingLevel !== undefined));
    });
  }, [state]);

  const handleRoleChange = (role: SubagentRoleConfigKey, patch: Partial<SubagentRoleModelConfig>) => {
    setDraft((prev) => ({ ...prev, [role]: { ...prev[role], ...patch } }));
    if (error) setError('');
    if (message) setMessage('');
  };

  const persistRoles = async (
    roles: Record<SubagentRoleConfigKey, SubagentRoleModelConfig>,
    opts: {
      fallbackError: string;
      toastTone: 'success' | 'info';
      toastTitle: string;
      toastDurationMs: number;
      buildMessage: (next: SubagentModelsConfigState) => string;
    }
  ) => {
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const next = await updateSubagentModelsConfig({ roles });
      setState(next);
      setDraft(cloneSubagentRolesConfig(next.global?.roles));
      const msg = opts.buildMessage(next);
      setMessage(msg);
      onShowToast?.({ tone: opts.toastTone, title: opts.toastTitle, message: msg, durationMs: opts.toastDurationMs });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : opts.fallbackError);
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || busy) return;
    const normalized = cloneSubagentRolesConfig(draft);
    for (const key of SUBAGENT_ROLE_CONFIG_KEYS) {
      normalized[key] = { model: normalized[key].model.trim(), thinkingLevel: normalized[key].thinkingLevel };
    }
    await persistRoles(normalized, {
      fallbackError: '保存子 Agent 配置失败',
      toastTone: 'success',
      toastTitle: '子 Agent 配置已保存',
      toastDurationMs: 6000,
      buildMessage: (next) => {
        const customCount = countCustomizedSubagentRoles(next.global?.roles);
        return customCount > 0
          ? `已保存子 Agent 配置（共 ${customCount} 个角色启用了自定义模型或思考强度）。`
          : '已保存子 Agent 配置（全部角色均跟随默认策略）。';
      },
    });
  };

  const handleReset = async () => {
    if (saving || busy) return;
    const defaults = createDefaultSubagentRolesDraft();
    setDraft(defaults);
    await persistRoles(defaults, {
      fallbackError: '恢复子 Agent 默认配置失败',
      toastTone: 'info',
      toastTitle: '已恢复子 Agent 默认配置',
      toastDurationMs: 5500,
      buildMessage: () => '已恢复全部子 Agent 为默认模型与默认思考强度。',
    });
  };

  const effectiveCustomCount = countCustomizedSubagentRoles(state?.effective?.roles ?? draft);
  const disabled = saving || busy;

  return (
    <form
      onSubmit={(e) => void handleSave(e)}
      noValidate
      aria-labelledby={headingId}
      className="space-y-4 border-t border-line pt-5"
    >
      <SettingsSectionHeader
        headingId={headingId}
        icon={<Bot className="size-4 text-string" aria-hidden="true" />}
        title="子 Agent 模型与思考强度"
        description="按角色自由指定云端模型与思考强度；选择「跟随默认」时将完全保持原有策略。"
        right={
          <SettingsStatusBadges
            hasOverride={overrideEntries.length > 0}
            statusLabel={effectiveCustomCount > 0 ? `已自定义 ${effectiveCustomCount} 项` : '全部默认'}
          />
        }
      />

      {overrideEntries.length > 0 && (
        <WorkspaceOverrideBanner>
          当前工作区在 <code className="font-mono text-ink">papercup.toml [vn.subagents.&lt;role&gt;]</code> 中为{' '}
          <span className="font-mono text-ink">{overrideEntries.join(', ')}</span> 配置了覆写项，将优先于下方全局设置生效。
        </WorkspaceOverrideBanner>
      )}

      <div className="space-y-2.5">
        {SUBAGENT_ROLE_META_LIST.map((roleMeta) => {
          const role = roleMeta.key;
          const draftRole = draft[role];
          const roleDefaultInfo = state?.roleDefaults?.[role];
          const defaultThinking =
            roleDefaultInfo !== undefined ? roleDefaultInfo.defaultThinkingLevel : roleMeta.fallbackDefaultThinking;
          const fallbackModelSource = roleDefaultInfo?.fallbackModelSource ?? roleMeta.fallbackModelSource;
          const wsOverride = state?.workspaceOverride?.[role];
          const hasWsOverride = Boolean(wsOverride && (wsOverride.model !== undefined || wsOverride.thinkingLevel !== undefined));
          const modelSelectId = `${uid}-${role}-model`;
          const thinkingSelectId = `${uid}-${role}-thinking`;
          const savedCustomModel =
            draftRole.model.trim() !== '' && !availableModelKeySet.has(draftRole.model) ? draftRole.model : null;

          return (
            <div key={role} className="space-y-2.5 rounded-2xl border border-line bg-sheet/65 p-3">
              <div className="space-y-0.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-ink">{roleMeta.title}</span>
                    <code className="rounded bg-well px-1.5 py-0.5 font-mono text-[10.5px] text-ink-3">{role}</code>
                    {role === 'translator' && translatorConfig?.effective.mode === 'local_mt' && (
                      <span className="rounded-full border border-line bg-well px-2 py-0.5 text-[10.5px] text-ink-2">
                        当前本地 MT 生效
                      </span>
                    )}
                  </div>
                  {hasWsOverride && (
                    <span
                      className="rounded-full border border-string/35 bg-string-soft px-2 py-0.5 text-[10.5px] font-medium text-string-ink"
                      title={`由 papercup.toml [vn.subagents.${role}] 覆写`}
                    >
                      papercup.toml 覆写
                    </span>
                  )}
                </div>
                <p className="text-[11px] leading-4 text-ink-3">{roleMeta.description}</p>
              </div>

              <div className="grid gap-2.5 sm:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
                <div className="space-y-1">
                  <label htmlFor={modelSelectId} className="block text-[11px] font-medium text-ink-2">模型</label>
                  <select
                    id={modelSelectId}
                    name={`subagentModel_${role}`}
                    value={draftRole.model}
                    disabled={disabled}
                    aria-label={`${roleMeta.title}模型`}
                    onChange={(e) => handleRoleChange(role, { model: e.target.value })}
                    className={SELECT_CLS}
                  >
                    <option value="">
                      {fallbackModelSource === 'qa_enhance_or_main' ? '跟随默认（质检增强 / 主模型）' : '跟随默认（主模型）'}
                    </option>
                    {savedCustomModel && <option value={savedCustomModel}>当前已保存：{savedCustomModel}</option>}
                    {groupedAvailableModels.map((group) => (
                      <optgroup key={group.provider} label={group.provider}>
                        {group.models.map((m) => (
                          <option key={m.key} value={m.key}>
                            {m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label htmlFor={thinkingSelectId} className="block text-[11px] font-medium text-ink-2">思考强度</label>
                  <select
                    id={thinkingSelectId}
                    name={`subagentThinking_${role}`}
                    value={draftRole.thinkingLevel}
                    disabled={disabled}
                    aria-label={`${roleMeta.title}思考强度`}
                    onChange={(e) => handleRoleChange(role, { thinkingLevel: e.target.value as SubagentThinkingPreference })}
                    className={SELECT_CLS}
                  >
                    <option value="default">
                      {defaultThinking ? `跟随默认（当前：${defaultThinking}）` : '跟随默认（当前：角色默认）'}
                    </option>
                    {SUBAGENT_THINKING_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              {hasWsOverride && wsOverride && (
                <p className="rounded-lg border border-line bg-well/65 px-2.5 py-1.5 font-mono text-[11px] text-ink-2">
                  工作区生效值：{wsOverride.model !== undefined ? `模型 ${wsOverride.model || '默认'}` : '模型未覆写'}
                  {' · '}
                  {wsOverride.thinkingLevel !== undefined ? `思考 ${wsOverride.thinkingLevel}` : '思考未覆写'}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {availableModels.length === 0 && (
        <p className="text-[11px] leading-4 text-ink-3">
          尚未检测到可用云端模型列表；配置 API Key 后即可在此自由挑选各角色模型，思考强度仍可随时单独设置。
        </p>
      )}

      <SettingsFeedbackBanner error={error} message={message} />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          disabled={disabled || (countCustomizedSubagentRoles(draft) === 0 && countCustomizedSubagentRoles(state?.global?.roles) === 0)}
          onClick={() => void handleReset()}
          className="inline-flex items-center gap-1.5 rounded-xl border border-line-strong bg-sheet px-3 py-2 text-xs font-medium text-ink-2 transition-colors hover:border-string hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
          <span>恢复全部默认</span>
        </button>
        <SettingsSaveButton saving={saving} disabled={disabled} label="保存子 Agent 配置" />
      </div>
    </form>
  );
}

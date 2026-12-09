import * as React from 'react';
import { KeyRound } from 'lucide-react';
import type { ColorSchemePreference, ResolvedColorScheme } from '@/hooks/useColorScheme.js';

export interface ModelsTabProps {
  preference: ColorSchemePreference;
  systemScheme: ResolvedColorScheme;
  onSelectScheme: (pref: ColorSchemePreference, origin?: { x: number; y: number }) => void;
  ambientEnabled: boolean;
  onToggleAmbient: (enabled: boolean) => void;
  onClose: () => void;
  onOpenApiKey: () => void;
  busy?: boolean;
}

export function ModelsTab({
  preference,
  systemScheme,
  onSelectScheme,
  ambientEnabled,
  onToggleAmbient,
  onClose,
  onOpenApiKey,
  busy = false,
}: ModelsTabProps) {
  const lastPointerRef = React.useRef<{ x: number; y: number } | undefined>(undefined);
  const schemeOptions: ReadonlyArray<{
    value: ColorSchemePreference;
    title: string;
    desc: string;
    autofocus?: boolean;
  }> = [
    {
      value: 'system',
      title: `跟随系统（当前：${systemScheme === 'dark' ? '深色' : '浅色'}）`,
      desc: '随操作系统浅色与深色自动切换',
      autofocus: true,
    },
    { value: 'light', title: '浅色「纸」', desc: '暖象牙纸底配朱红细线' },
    { value: 'dark', title: '深色「夜」', desc: '夜蓝墨底配亮朱红弦' },
  ];

  return (
    <>
      <fieldset className="space-y-2.5">
        <legend className="text-xs font-semibold text-ink-2">外观</legend>
        <div
          className="space-y-2"
          onPointerDown={(e) => {
            lastPointerRef.current = { x: e.clientX, y: e.clientY };
          }}
        >
          {schemeOptions.map((opt) => (
            <label key={opt.value} className="pc-radio-card">
              <input
                type="radio"
                name="color-scheme"
                value={opt.value}
                checked={preference === opt.value}
                {...(opt.autofocus ? { 'data-autofocus': '' } : {})}
                onChange={() => onSelectScheme(opt.value, lastPointerRef.current)}
                className="size-4 shrink-0"
              />
              <span className="flex flex-1 flex-col">
                <span className="text-[0.8125rem] font-medium text-ink">{opt.title}</span>
                <span className="text-xs text-ink-3">{opt.desc}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="space-y-1 border-t border-line pt-4">
        <legend className="sr-only">动效偏好</legend>
        <label className="pc-checkbox-label">
          <input
            type="checkbox"
            name="ambient-motion"
            checked={ambientEnabled}
            onChange={(e) => onToggleAmbient(e.target.checked)}
            className="size-4 shrink-0"
          />
          <span className="text-[0.8125rem] font-medium text-ink">环境动效</span>
        </label>
        <p className="pl-6 text-xs text-ink-3">
          控制空状态红线波动与界面过渡动效；系统开启减弱动态效果时将自动静止。
        </p>
      </fieldset>

      <div className="flex items-center justify-between gap-3 border-t border-line pt-4">
        <div className="min-w-0">
          <div className="text-[0.8125rem] font-medium text-ink">云端模型凭据</div>
          <p className="text-xs text-ink-3">配置主控 Agent、逆向与语义校对使用的云端 API Key（本地持久化，重启自动恢复）</p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            onClose();
            onOpenApiKey();
          }}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-line-strong bg-well px-3.5 py-2 text-xs font-medium text-ink transition-colors hover:border-string hover:text-string-ink disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
        >
          <KeyRound className="size-3.5" aria-hidden="true" />
          <span>管理 API Key</span>
        </button>
      </div>
    </>
  );
}

import * as React from 'react';
import { Check, CircleAlert } from 'lucide-react';

export function SettingsSectionHeader({
  headingId,
  icon,
  title,
  description,
  right,
}: {
  headingId: string;
  icon: React.ReactNode;
  title: string;
  description: React.ReactNode;
  right?: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div>
        <h3 id={headingId} className="flex items-center gap-1.5 text-sm font-medium text-ink">
          {icon}
          <span>{title}</span>
        </h3>
        <p className="mt-0.5 text-xs text-ink-3">{description}</p>
      </div>
      {right}
    </div>
  );
}

export function WorkspaceOverrideBanner({
  section,
  children,
}: {
  section?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-line-strong bg-well px-3 py-2 text-xs text-ink-2">
      {children ?? (
        <>
          当前工作区在 <code className="font-mono text-ink">papercup.toml [{section}]</code> 中配置了覆写项，将优先于下方全局设置生效。
        </>
      )}
    </div>
  );
}

export function SettingsFeedbackBanner({
  error,
  message,
}: {
  error: string;
  message: string;
}) {
  return (
    <>
      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-danger/35 bg-danger-soft px-3 py-2 text-xs text-danger"
        >
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
      {message && !error && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-start gap-2 rounded-xl border border-ok/35 bg-ok-soft px-3 py-2 text-xs text-ok"
        >
          <Check className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{message}</span>
        </div>
      )}
    </>
  );
}

export function SettingsStatusBadges({
  hasOverride,
  statusLabel,
}: {
  hasOverride?: boolean;
  statusLabel?: string;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {hasOverride && (
        <span className="rounded-full border border-string/35 bg-string-soft px-2 py-0.5 text-[11px] font-medium text-string-ink">
          工作区覆写
        </span>
      )}
      {statusLabel && (
        <span className="rounded-full border border-line bg-well px-2 py-0.5 font-mono text-[11px] text-ink-2">
          {statusLabel}
        </span>
      )}
    </div>
  );
}

export function SettingsCheckboxRow({
  name,
  checked,
  disabled,
  onChange,
  label,
  description,
  boldLabel = false,
}: {
  name: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  label: React.ReactNode;
  description?: React.ReactNode;
  boldLabel?: boolean;
}) {
  const control = (
    <label className="pc-checkbox-label flex w-full">
      <input
        type="checkbox"
        name={name}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="size-4 shrink-0"
      />
      <span className={boldLabel ? 'text-xs font-medium text-ink' : 'text-xs text-ink'}>{label}</span>
    </label>
  );
  if (!description) return control;
  return (
    <div className="space-y-1">
      {control}
      <p className="pl-6 text-[11px] leading-4 text-ink-3">{description}</p>
    </div>
  );
}

export function SettingsSaveButton({
  saving,
  disabled,
  label,
  savingLabel = '保存中…',
}: {
  saving: boolean;
  disabled: boolean;
  label: string;
  savingLabel?: string;
}) {
  return (
    <button
      type="submit"
      disabled={disabled}
      className="inline-flex items-center gap-1.5 rounded-xl bg-string px-4 py-2 text-xs font-medium text-on-string transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
    >
      {saving && <progress className="pc-spinner text-on-string" aria-hidden="true" />}
      <span>{saving ? savingLabel : label}</span>
    </button>
  );
}

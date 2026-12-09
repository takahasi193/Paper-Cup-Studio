import * as React from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog.js';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import type { ColorSchemePreference, ResolvedColorScheme } from '@/hooks/useColorScheme.js';
import {
  fetchModels,
  type ModelOption,
  type SmokeConfigState,
  type TranslatorConfigState,
  type TranslatorConfigUpdateResponse,
} from '@/lib/api.js';
import { ModelsTab } from './settings/ModelsTab.js';
import { OssToolboxSection } from './settings/OssToolboxSection.js';
import { QaEnhanceTab } from './settings/QaEnhanceTab.js';
import { SmokeTab } from './settings/SmokeTab.js';
import { SubagentsTab } from './settings/SubagentsTab.js';
import {
  TranslatorTab,
  isDefaultLocalOllamaUrl,
  isLoopbackHttpUrl,
} from './settings/TranslatorTab.js';
import { UiLocalizeTab } from './settings/UiLocalizeTab.js';

export { isDefaultLocalOllamaUrl, isLoopbackHttpUrl };

interface SettingsDialogProps {
  isOpen: boolean;
  onClose: () => void;
  preference: ColorSchemePreference;
  systemScheme: ResolvedColorScheme;
  onSelectScheme: (pref: ColorSchemePreference, origin?: { x: number; y: number }) => void;
  ambientEnabled: boolean;
  onToggleAmbient: (enabled: boolean) => void;
  onOpenApiKey: () => void;
  translatorConfig: TranslatorConfigState | null;
  latestSmokeConfig?: SmokeConfigState | null;
  onTranslatorConfigUpdated: (state: TranslatorConfigUpdateResponse) => void;
  onToolsUpdated?: () => void;
  onOllamaSyncSeq?: (seq: number) => void;
  onShowToast?: (toast: Omit<ToastItem, 'id'>) => void;
  busy?: boolean;
}

export function SettingsDialog({
  isOpen,
  onClose,
  preference,
  systemScheme,
  onSelectScheme,
  ambientEnabled,
  onToggleAmbient,
  onOpenApiKey,
  translatorConfig,
  latestSmokeConfig = null,
  onTranslatorConfigUpdated,
  onToolsUpdated,
  onOllamaSyncSeq,
  onShowToast,
  busy = false,
}: SettingsDialogProps) {
  const [availableModels, setAvailableModels] = React.useState<ModelOption[]>([]);

  React.useEffect(() => {
    if (!isOpen) return;
    let active = true;
    const controller = new AbortController();
    fetchModels(controller.signal)
      .then((state) => {
        if (!active) return;
        setAvailableModels(Array.isArray(state.models) ? state.models : []);
      })
      .catch(() => {
        // Ignore transient model list fetch errors on open
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [isOpen]);

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title="设置"
      maxWidthClass="max-w-[34rem]"
      icon={<SlidersHorizontal className="size-4 text-string" aria-hidden="true" />}
    >
      <div className="space-y-6 p-5">
        <ModelsTab
          preference={preference}
          systemScheme={systemScheme}
          onSelectScheme={onSelectScheme}
          ambientEnabled={ambientEnabled}
          onToggleAmbient={onToggleAmbient}
          onClose={onClose}
          onOpenApiKey={onOpenApiKey}
          busy={busy}
        />

        <TranslatorTab
          isOpen={isOpen}
          onClose={onClose}
          translatorConfig={translatorConfig}
          onTranslatorConfigUpdated={onTranslatorConfigUpdated}
          onOllamaSyncSeq={onOllamaSyncSeq}
          onShowToast={onShowToast}
          busy={busy}
        />

        <SubagentsTab
          isOpen={isOpen}
          availableModels={availableModels}
          translatorConfig={translatorConfig}
          busy={busy}
          onShowToast={onShowToast}
        />

        <QaEnhanceTab
          isOpen={isOpen}
          availableModels={availableModels}
          busy={busy}
          onShowToast={onShowToast}
        />

        <UiLocalizeTab isOpen={isOpen} busy={busy} onShowToast={onShowToast} />

        <SmokeTab
          isOpen={isOpen}
          latestSmokeConfig={latestSmokeConfig}
          busy={busy}
          onShowToast={onShowToast}
        />

        <OssToolboxSection
          isOpen={isOpen}
          busy={busy}
          onToolsUpdated={onToolsUpdated}
          onShowToast={onShowToast}
        />
      </div>
    </Dialog>
  );
}

import * as React from 'react';
import type { ToastItem } from '@/components/ui/ToastRegion.js';
import { useMediaQuery } from '@/hooks/useMediaQuery.js';
import type { SessionSummary } from '@/lib/api.js';

const ENGINEERING_PANEL_KEY = 'papercup:engineering-panel';
const SIDEBAR_PINNED_KEY = 'papercup:sidebar-pinned';

function readPinnedFlag(key: string): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(key) !== 'closed';
  } catch {
    return true;
  }
}

function writePinnedFlag(key: string, open: boolean): void {
  try {
    window.localStorage.setItem(key, open ? 'open' : 'closed');
  } catch {
    // Ignore storage error
  }
}

export function useDialogRegistry() {
  const [isEngineeringPinned, setIsEngineeringPinned] = React.useState(() => readPinnedFlag(ENGINEERING_PANEL_KEY));
  const [isSmokeViewportOpen, setIsSmokeViewportOpen] = React.useState(false);
  const [isEngineeringDrawerOpen, setIsEngineeringDrawerOpen] = React.useState(false);
  const [isSidebarPinned, setIsSidebarPinned] = React.useState(() => readPinnedFlag(SIDEBAR_PINNED_KEY));
  const [isSidebarDrawerOpen, setIsSidebarDrawerOpen] = React.useState(false);
  const [isSwitcherOpen, setIsSwitcherOpen] = React.useState(false);
  const [isApiKeyModalOpen, setIsApiKeyModalOpen] = React.useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = React.useState(false);
  const [pendingDeleteSession, setPendingDeleteSession] = React.useState<SessionSummary | null>(null);
  const [toasts, setToasts] = React.useState<ToastItem[]>([]);
  const toastSeqRef = React.useRef(0);

  const pushToast = React.useCallback((toast: Omit<ToastItem, 'id'>) => {
    const id = `toast-${Date.now()}-${++toastSeqRef.current}`;
    setToasts((prev) => [...prev.slice(-2), { ...toast, id }]);
  }, []);

  const dismissToast = React.useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const isAnyModalOpen =
    isSettingsOpen || isSwitcherOpen || isApiKeyModalOpen || Boolean(pendingDeleteSession);

  const isDesktopSidebar = useMediaQuery('(min-width: 64rem)');
  const isDesktopEngineering = useMediaQuery('(min-width: 80rem)');
  const isSidebarVisible = isDesktopSidebar ? isSidebarPinned : isSidebarDrawerOpen;
  const isEngineeringOpen = isDesktopEngineering ? isEngineeringPinned : isEngineeringDrawerOpen;

  const idPrefix = React.useId();
  const sidebarDrawerId = `${idPrefix}-sidebar`;
  const engineeringDrawerId = `${idPrefix}-engineering`;
  const smokeDrawerId = `${idPrefix}-smoke`;

  React.useEffect(() => {
    if (isDesktopSidebar && isSidebarDrawerOpen) setIsSidebarDrawerOpen(false);
  }, [isDesktopSidebar, isSidebarDrawerOpen]);

  React.useEffect(() => {
    if (isDesktopEngineering && isEngineeringDrawerOpen) setIsEngineeringDrawerOpen(false);
  }, [isDesktopEngineering, isEngineeringDrawerOpen]);

  const closePinnedEngineeringPanel = React.useCallback(() => {
    setIsEngineeringPinned(false);
    writePinnedFlag(ENGINEERING_PANEL_KEY, false);
  }, []);

  const toggleEngineeringPanel = React.useCallback(() => {
    const setTarget = isDesktopEngineering ? setIsEngineeringPinned : setIsEngineeringDrawerOpen;
    setTarget((prev) => {
      const next = !prev;
      if (next) setIsSmokeViewportOpen(false);
      if (isDesktopEngineering) writePinnedFlag(ENGINEERING_PANEL_KEY, next);
      return next;
    });
  }, [isDesktopEngineering]);

  const toggleSmokeViewport = React.useCallback(() => {
    setIsSmokeViewportOpen((prev) => {
      const next = !prev;
      if (next) {
        if (isDesktopEngineering) closePinnedEngineeringPanel();
        else setIsEngineeringDrawerOpen(false);
      }
      return next;
    });
  }, [closePinnedEngineeringPanel, isDesktopEngineering]);

  const toggleSidebar = React.useCallback(() => {
    const setTarget = isDesktopSidebar ? setIsSidebarPinned : setIsSidebarDrawerOpen;
    setTarget((prev) => {
      const next = !prev;
      if (isDesktopSidebar) writePinnedFlag(SIDEBAR_PINNED_KEY, next);
      return next;
    });
  }, [isDesktopSidebar]);

  return {
    isEngineeringPinned,
    isSmokeViewportOpen,
    setIsSmokeViewportOpen,
    isEngineeringDrawerOpen,
    setIsEngineeringDrawerOpen,
    isSidebarPinned,
    isSidebarDrawerOpen,
    setIsSidebarDrawerOpen,
    isSwitcherOpen,
    setIsSwitcherOpen,
    isApiKeyModalOpen,
    setIsApiKeyModalOpen,
    isSettingsOpen,
    setIsSettingsOpen,
    pendingDeleteSession,
    setPendingDeleteSession,
    toasts,
    pushToast,
    dismissToast,
    isAnyModalOpen,
    isDesktopSidebar,
    isDesktopEngineering,
    isSidebarVisible,
    isEngineeringOpen,
    sidebarDrawerId,
    engineeringDrawerId,
    smokeDrawerId,
    toggleEngineeringPanel,
    closePinnedEngineeringPanel,
    toggleSmokeViewport,
    toggleSidebar,
  };
}

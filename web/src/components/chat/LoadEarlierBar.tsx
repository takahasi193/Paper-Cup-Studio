import React from 'react';
import { ChevronUp, Loader2 } from 'lucide-react';

interface LoadEarlierBarProps {
  remainingCount: number;
  loading: boolean;
  onLoadEarlier: () => void;
}

export const LoadEarlierBar: React.FC<LoadEarlierBarProps> = ({
  remainingCount,
  loading,
  onLoadEarlier,
}) => {
  if (remainingCount <= 0) return null;
  return (
    <div className="mb-4 flex justify-center">
      <button
        type="button"
        disabled={loading}
        onClick={onLoadEarlier}
        className="inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-surface-raised/90 px-3.5 py-1.5 text-xs font-medium text-ink-2 shadow-xs transition-colors hover:border-string hover:text-ink disabled:opacity-60 cursor-pointer"
      >
        {loading ? (
          <>
            <Loader2 className="size-3.5 animate-spin text-string" aria-hidden="true" />
            <span>正在加载更早消息…</span>
          </>
        ) : (
          <>
            <ChevronUp className="size-3.5 text-ink-3" aria-hidden="true" />
            <span>加载更早消息（还有 {remainingCount} 条）</span>
          </>
        )}
      </button>
    </div>
  );
};

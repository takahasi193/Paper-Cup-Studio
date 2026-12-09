import { Minimize2 } from 'lucide-react';
import { PixelCupLoader } from '@/components/brand/PixelCupLoader.js';
import type { QueuedCompactionInfo } from '@/lib/api.js';

export function CompactionStatusBanner({
  isCompacting,
  queuedCompaction,
}: {
  isCompacting: boolean;
  queuedCompaction: QueuedCompactionInfo | null;
}) {
  return (
    <>
      {isCompacting && (
        <div
          role="status"
          aria-live="polite"
          className="mb-2 flex items-center gap-2 rounded-xl border border-line bg-well/75 px-3 py-1.5 text-[11px] text-ink-2"
        >
          <PixelCupLoader className="text-string" />
          <span className="font-medium text-ink">正在压缩上下文…</span>
        </div>
      )}

      {queuedCompaction && !isCompacting && (
        <div
          role="status"
          aria-live="polite"
          className="mb-2 flex items-center gap-2 rounded-xl border border-line bg-well/75 px-3 py-1.5 text-[11px] text-ink-2"
        >
          <Minimize2 className="size-3.5 shrink-0 text-string" aria-hidden="true" />
          <span className="font-medium text-ink">本轮结束后将自动执行 /compact</span>
          {queuedCompaction.focus && (
            <span className="min-w-0 truncate text-ink-3" title={queuedCompaction.focus}>
              · {queuedCompaction.focus}
            </span>
          )}
        </div>
      )}
    </>
  );
}

import * as React from 'react';
import { ChevronRight, SquareTerminal, Wrench } from 'lucide-react';
import { PixelCupLoader } from '@/components/brand/PixelCupLoader.js';
import { ToolCallItem } from '@/hooks/useAgentStream.js';
import { SubagentTaskSummary } from '@/lib/api.js';
import { useGsapDetails } from '@/lib/gsap.js';
import { cn } from '@/lib/utils.js';
import { formatToolDuration, ToolCallBlock } from './ToolCallBlock.js';

interface ToolCallGroupProps {
  tools: ToolCallItem[];
  subagentTasks?: SubagentTaskSummary[];
  onOpenSubagentTask?: (taskId: string, role?: string) => void;
}

const isToolFinished = (t: ToolCallItem): boolean => t.result !== undefined && t.result !== null;

function isToolFailed(t: ToolCallItem): boolean {
  if (t.isError) return true;
  if (!t.result || typeof t.result !== 'object') return false;
  const r = t.result as Record<string, any>;
  return Boolean(r.isError || r.details?.status === 'interrupted' || r.details?.status === 'aborted');
}

function getToolDurationMs(t: ToolCallItem): number {
  const ms = t.result && typeof t.result === 'object' ? (t.result as Record<string, any>)?.details?.metrics?.durationMs : undefined;
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : 0;
}

function findLinkedTask(
  tool: ToolCallItem,
  subagentTasks: SubagentTaskSummary[]
): SubagentTaskSummary | undefined {
  if (subagentTasks.length === 0) return undefined;
  const targetId =
    tool.subagentTaskId ||
    (tool.subagentTaskIds && tool.subagentTaskIds.length > 0
      ? tool.subagentTaskIds[tool.subagentTaskIds.length - 1]
      : undefined);
  if (targetId) {
    const exact = subagentTasks.find((s) => s.taskId === targetId);
    if (exact) return exact;
  }
  return tool.callId ? subagentTasks.find((s) => s.parentCallId === tool.callId) : undefined;
}

/**
 * 工具调用分组：一行可折叠摘要，展开后为无边框紧凑行列表；折叠时仍实时露出正在执行的调用。
 */
export const ToolCallGroup = React.memo(function ToolCallGroup({
  tools,
  subagentTasks = [],
  onOpenSubagentTask,
}: ToolCallGroupProps) {
  const [open, setOpen] = React.useState(false);
  const { detailsRef, bodyRef, chevronRef, handleSummaryClick, handleToggle, isContentMounted } =
    useGsapDetails({ lazy: true, onOpenChange: setOpen });

  if (tools.length === 0) return null;

  const renderRow = (t: ToolCallItem, index: number) => (
    <ToolCallBlock
      key={t.callId || index}
      tool={t.tool}
      args={t.args}
      result={t.result}
      isError={t.isError}
      liveDeltaChars={t.liveDeltaChars}
      subagentTaskId={t.subagentTaskId}
      subagentTaskIds={t.subagentTaskIds}
      subagentRole={t.subagentRole}
      linkedSubagentTask={findLinkedTask(t, subagentTasks)}
      onOpenSubagentTask={onOpenSubagentTask}
    />
  );

  if (tools.length === 1) {
    return <div className="-mx-1.5">{renderRow(tools[0], 0)}</div>;
  }

  let completedCount = 0;
  let errorCount = 0;
  let totalDurationMs = 0;
  let allBash = true;
  const runningEntries: Array<{ tool: ToolCallItem; index: number }> = [];
  tools.forEach((tool, index) => {
    if (tool.tool !== 'bash') allBash = false;
    if (!isToolFinished(tool)) runningEntries.push({ tool, index });
    else if (isToolFailed(tool)) errorCount += 1;
    else completedCount += 1;
    totalDurationMs += getToolDurationMs(tool);
  });

  const isRunning = runningEntries.length > 0;
  const title = isRunning
    ? `正在执行 · ${tools.length - runningEntries.length}/${tools.length}`
    : allBash
      ? `运行了 ${tools.length} 条命令`
      : `调用了 ${tools.length} 个工具`;
  const SummaryIcon = allBash ? SquareTerminal : Wrench;

  return (
    <div>
      <details ref={detailsRef} onToggle={handleToggle} className="pc-details group/toolgrp w-full">
        <summary
          onClick={handleSummaryClick}
          className="inline-flex max-w-full items-center gap-2 rounded-lg py-1 pr-2 pl-0.5 text-[0.8125rem] leading-5 text-ink-3 transition-colors hover:text-ink cursor-pointer"
        >
          {isRunning ? (
            <PixelCupLoader className="text-string" />
          ) : (
            <SummaryIcon className="size-3.5 shrink-0 text-ink-3/80 transition-colors group-hover/toolgrp:text-ink-2" aria-hidden="true" />
          )}
          <span className={cn('truncate', isRunning ? 'text-ink-2' : 'text-ink-3 group-hover/toolgrp:text-ink-2')}>
            {title}
          </span>
          {errorCount > 0 && <span className="shrink-0 text-danger">· 失败 {errorCount}</span>}
          {!isRunning && completedCount > 0 && errorCount > 0 && (
            <span className="shrink-0">· 成功 {completedCount}</span>
          )}
          {totalDurationMs > 0 && (
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-3/75">
              · {formatToolDuration(totalDurationMs)}
            </span>
          )}
          <ChevronRight
            ref={chevronRef}
            className="pc-chevron size-3.5 shrink-0 text-ink-3/75 transition-colors group-hover/toolgrp:text-ink-2"
            aria-hidden="true"
          />
        </summary>
        <div ref={bodyRef} className="relative mt-0.5 ml-[5px] border-l border-line pl-2.5">
          {isContentMounted ? tools.map(renderRow) : null}
        </div>
      </details>

      {!open && runningEntries.length > 0 && (
        <div className="mt-0.5 ml-[5px] border-l border-string/40 pl-2.5">
          {runningEntries.map(({ tool, index }) => renderRow(tool, index))}
        </div>
      )}
    </div>
  );
});

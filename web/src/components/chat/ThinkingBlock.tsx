import * as React from 'react';
import { ChevronRight } from 'lucide-react';
import { StreamingText } from './StreamingText.js';
import { useCursorPulse, useGsapDetails } from '@/lib/gsap.js';
import { cn } from '@/lib/utils.js';

interface ThinkingBlockProps {
  thinking: string;
  isStreaming?: boolean;
}

const MAX_HEADLINE_CHARS = 120;
const MIN_LIVE_SEGMENT_CHARS = 6;
const MAX_COMPLETED_SCAN_CHARS = 12_000;
const MAX_STREAMING_SCAN_CHARS = 4_096;

const cleanThinkingSegment = (raw: string): string =>
  raw
    .replace(/^\s*(?:[#>*•·\-–—]+|\d+[.)、])\s*/g, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();

function splitThinkingSegments(thinking: string, stopOnFirstHeading: boolean): { segments: string[]; headings: string[] } {
  const headings: string[] = [];
  const segments: string[] = [];

  for (const rawLine of thinking.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const headingRaw = /^\*\*([^*\n]{3,80})\*\*[:：]?$/.exec(trimmed)?.[1] ?? /^#{1,4}\s+(.{3,80})$/.exec(trimmed)?.[1];
    if (headingRaw) {
      const clean = cleanThinkingSegment(headingRaw);
      if (clean) {
        headings.push(clean);
        if (stopOnFirstHeading) {
          if (segments.length === 0) segments.push(clean);
          return { segments, headings };
        }
      }
    }

    const normalized = trimmed.replace(/([。！？!?]|\.(?=\s|$))\s*/g, '$1\n');
    for (const part of normalized.split('\n')) {
      const clean = cleanThinkingSegment(part);
      if (clean) segments.push(clean);
    }
  }

  return { segments, headings };
}

const clipHeadline = (text: string): string =>
  text.length <= MAX_HEADLINE_CHARS ? text : `${text.slice(0, MAX_HEADLINE_CHARS - 1).trimEnd()}…`;

export function extractThinkingHeadline(thinking: string, isStreaming: boolean): string {
  const fallback = isStreaming ? '正在思考…' : '已深度思考';
  if (!thinking || !thinking.trim()) return fallback;
  const sample = isStreaming
    ? thinking.length > MAX_STREAMING_SCAN_CHARS
      ? thinking.slice(-MAX_STREAMING_SCAN_CHARS)
      : thinking
    : thinking.length > MAX_COMPLETED_SCAN_CHARS
      ? thinking.slice(0, MAX_COMPLETED_SCAN_CHARS)
      : thinking;
  const { segments, headings } = splitThinkingSegments(sample, !isStreaming);
  if (segments.length === 0) return fallback;

  if (isStreaming) {
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (segments[i].length >= MIN_LIVE_SEGMENT_CHARS) return clipHeadline(segments[i]);
    }
    return clipHeadline(segments[segments.length - 1]);
  }

  if (headings.length > 0) return clipHeadline(headings[0]);
  return clipHeadline(segments.find((s) => s.length >= MIN_LIVE_SEGMENT_CHARS) ?? segments[0]);
}

function formatThinkingSeconds(ms: number): string {
  const sec = ms / 1000;
  return sec < 1 ? '' : sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
}

export const ThinkingBlock = React.memo(function ThinkingBlock({
  thinking,
  isStreaming = false,
}: ThinkingBlockProps) {
  const cursorRef = React.useRef<HTMLSpanElement>(null);
  const startedAtRef = React.useRef<number | null>(isStreaming ? Date.now() : null);
  const [elapsedMs, setElapsedMs] = React.useState<number | null>(null);
  const [isOpen, setIsOpen] = React.useState(false);

  const { detailsRef, bodyRef, chevronRef, handleSummaryClick, handleToggle, isContentMounted } = useGsapDetails({
    lazy: true,
    onOpenChange: setIsOpen,
  });

  React.useEffect(() => {
    if (isStreaming) {
      if (startedAtRef.current === null) startedAtRef.current = Date.now();
    } else if (startedAtRef.current !== null) {
      setElapsedMs(Math.max(0, Date.now() - startedAtRef.current));
      startedAtRef.current = null;
    }
  }, [isStreaming]);

  React.useEffect(() => {
    if (!isStreaming || !isOpen || !bodyRef.current) return;
    const el = bodyRef.current;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 48) el.scrollTop = el.scrollHeight;
  }, [thinking, isStreaming, isOpen, bodyRef]);

  useCursorPulse(cursorRef, isStreaming && isOpen);

  const headline = React.useMemo(() => extractThinkingHeadline(thinking, isStreaming), [thinking, isStreaming]);

  if (!thinking) return null;

  const durationLabel = !isStreaming && elapsedMs !== null ? formatThinkingSeconds(elapsedMs) : '';

  return (
    <details ref={detailsRef} onToggle={handleToggle} className="pc-details group/think w-full">
      <summary
        onClick={handleSummaryClick}
        title={isStreaming ? '点击展开实时思考过程' : `点击查看完整思考过程（${thinking.length} 字）`}
        className="inline-flex max-w-full items-center gap-2 rounded-lg py-1 pr-2 pl-0.5 text-[0.8125rem] leading-5 text-ink-3 transition-colors hover:text-ink cursor-pointer"
      >
        {isStreaming ? (
          <span className="pc-think-dots" aria-hidden="true">
            <span />
            <span />
          </span>
        ) : (
          <span
            className="inline-block size-1.5 shrink-0 rounded-full bg-ink-3/55 transition-colors group-hover/think:bg-ink-2"
            aria-hidden="true"
          />
        )}
        <span className={cn('min-w-0 truncate transition-colors', isStreaming ? 'text-ink-2' : 'text-ink-3 group-hover/think:text-ink-2')}>
          {headline}
        </span>
        {durationLabel && (
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-3/70">{durationLabel}</span>
        )}
        <ChevronRight
          ref={chevronRef}
          className="pc-chevron size-3.5 shrink-0 text-ink-3/75 transition-colors group-hover/think:text-ink-2"
          aria-hidden="true"
        />
      </summary>
      <div
        ref={bodyRef}
        className={cn(
          'pc-scroller relative mt-1 mb-2 ml-[5px] max-h-80 overflow-y-auto border-l py-1 pr-2 pl-3.5 text-[0.8125rem] leading-6 text-ink-3 whitespace-pre-wrap break-words',
          isStreaming ? 'border-string/55' : 'border-line-strong/80'
        )}
      >
        {isContentMounted ? (
          isStreaming ? (
            <>
              <StreamingText text={thinking} />
              <span ref={cursorRef} className="pc-stream-cursor" aria-hidden="true" />
            </>
          ) : (
            thinking
          )
        ) : null}
      </div>
    </details>
  );
});

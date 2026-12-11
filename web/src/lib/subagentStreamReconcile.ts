export interface OffsetDeltaChunk {
  seq?: number;
  offset?: number;
  endOffset?: number;
  delta: string;
}

export interface LiveFieldOverlay {
  text: string;
  offset: number;
}

export interface LiveMessageOverlay {
  thinking: LiveFieldOverlay;
  content: LiveFieldOverlay;
  firstSeenSeq?: number;
}

export interface PreBaselineMessageBuffer {
  thinking: OffsetDeltaChunk[];
  content: OffsetDeltaChunk[];
}

export interface DeltaApplyResult {
  next: LiveFieldOverlay;
  changed: boolean;
  gapDetected: boolean;
}

const isNonNegativeFinite = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0;

const resolveBaseOffset = (snapText: string, snapOffset: number | undefined): number =>
  isNonNegativeFinite(snapOffset) ? snapOffset : snapText.length;

/**
 * Deterministically apply a single stream delta chunk onto an offset-tracked
 * field state. Never guesses character overlap by suffix/prefix matching.
 */
export function applyOffsetDeltaChunk(
  current: LiveFieldOverlay,
  chunk: OffsetDeltaChunk,
  options?: { allowLegacyAppend?: boolean }
): DeltaApplyResult {
  const unchanged = (gapDetected = false): DeltaApplyResult => ({
    next: current,
    changed: false,
    gapDetected,
  });
  if (!chunk.delta) return unchanged();

  if (isNonNegativeFinite(chunk.offset)) {
    const startOffset = chunk.offset;
    const endOffset =
      isNonNegativeFinite(chunk.endOffset) && chunk.endOffset >= startOffset
        ? chunk.endOffset
        : startOffset + chunk.delta.length;

    if (endOffset <= current.offset) return unchanged();
    if (startOffset > current.offset) return unchanged(true);

    const addition = chunk.delta.slice(Math.max(0, current.offset - startOffset));
    if (!addition) return unchanged();
    return {
      next: { text: current.text + addition, offset: Math.max(endOffset, current.offset + addition.length) },
      changed: true,
      gapDetected: false,
    };
  }

  if (options?.allowLegacyAppend) {
    return {
      next: { text: current.text + chunk.delta, offset: current.offset + chunk.delta.length },
      changed: true,
      gapDetected: false,
    };
  }

  return unchanged();
}

/**
 * Reconcile an ordered list of buffered pre-baseline chunks against a fresh HTTP snapshot field.
 */
export function reconcileBufferedChunks(
  snapText: string,
  snapOffset: number | undefined,
  chunks: readonly OffsetDeltaChunk[] | undefined
): { field: LiveFieldOverlay; aheadOfSnapshot: boolean; gapDetected: boolean } {
  const baseOffset = resolveBaseOffset(snapText, snapOffset);
  let state: LiveFieldOverlay = { text: snapText, offset: baseOffset };
  if (!chunks || chunks.length === 0) {
    return { field: state, aheadOfSnapshot: false, gapDetected: false };
  }

  const ordered = [...chunks].sort((a, b) => {
    const aOff = typeof a.offset === 'number' ? a.offset : Number.POSITIVE_INFINITY;
    const bOff = typeof b.offset === 'number' ? b.offset : Number.POSITIVE_INFINITY;
    if (aOff !== bOff) return aOff - bOff;
    return (
      (typeof a.seq === 'number' ? a.seq : Number.POSITIVE_INFINITY) -
      (typeof b.seq === 'number' ? b.seq : Number.POSITIVE_INFINITY)
    );
  });

  let gapDetected = false;
  for (const chunk of ordered) {
    const res = applyOffsetDeltaChunk(state, chunk, { allowLegacyAppend: false });
    state = res.next;
    if (res.gapDetected) gapDetected = true;
  }

  return { field: state, aheadOfSnapshot: state.offset > baseOffset, gapDetected };
}

/**
 * Reconcile an existing post-baseline live overlay field against a newer HTTP snapshot.
 * If the snapshot caught up to or surpassed the overlay's verified offset, drop the overlay.
 */
export function reconcileOverlayWithSnapshot(
  snapText: string,
  snapOffset: number | undefined,
  existing: LiveFieldOverlay | undefined
): { field: LiveFieldOverlay; aheadOfSnapshot: boolean } {
  const baseOffset = resolveBaseOffset(snapText, snapOffset);
  if (existing && existing.offset > baseOffset) {
    return { field: existing, aheadOfSnapshot: true };
  }
  return { field: { text: snapText, offset: baseOffset }, aheadOfSnapshot: false };
}

/**
 * Collect streaming assistant overlays whose messageId has not yet landed in
 * `snapshot.messages`, ordered deterministically by `firstSeenSeq` (then id),
 * so newly started messages render immediately without waiting for snapshot reload.
 */
export function collectUnseenLiveOverlays(
  taskId: string,
  status: string,
  seenMessageIds: ReadonlySet<string>,
  overlays: Readonly<Record<string, LiveMessageOverlay>>
): Array<{ id: string; thinking: string; content: string }> {
  if (status !== 'running' || !taskId) return [];
  const taskPrefix = `${taskId}-`;
  const unseen: Array<{ id: string; seq: number; thinking: string; content: string }> = [];
  for (const [msgId, live] of Object.entries(overlays)) {
    if (seenMessageIds.has(msgId)) continue;
    if (!msgId.startsWith(taskPrefix)) continue;
    const thinking = live.thinking.text;
    const content = live.content.text;
    if (!thinking && !content) continue;
    unseen.push({
      id: msgId,
      seq:
        typeof live.firstSeenSeq === 'number' && Number.isFinite(live.firstSeenSeq)
          ? live.firstSeenSeq
          : Number.POSITIVE_INFINITY,
      thinking,
      content,
    });
  }
  unseen.sort((a, b) => (a.seq !== b.seq ? a.seq - b.seq : a.id.localeCompare(b.id)));
  return unseen.map(({ id, thinking, content }) => ({ id, thinking, content }));
}

export interface AutoFollowTaskLike {
  taskId: string;
  role: string;
  status: string;
  sessionId?: string | null;
  startedAt: string;
}

/**
 * Determine which taskId a role-following subagent view should display next.
 * - Never switches when `followRole` is false or `roleFilter` is missing.
 * - Stays pinned while the currently displayed task is still `running` (avoids
 *   jumping back and forth across concurrent chunks).
 * - Switches to a running task of the same role once the current task finishes
 *   (or none is selected), or to a newer task if one started after the current one.
 */
export function resolveAutoFollowSubagentTaskId(params: {
  tasks: readonly AutoFollowTaskLike[];
  roleFilter?: string | null;
  currentTaskId: string | null;
  followRole?: boolean;
  activeSessionId?: string | null;
}): string | null {
  const { tasks, roleFilter, currentTaskId, followRole, activeSessionId } = params;
  if (!followRole || !roleFilter) return currentTaskId;

  const roleMatches = tasks.filter((t) => t.role === roleFilter);
  if (roleMatches.length === 0) return currentTaskId;

  const sessionScoped = activeSessionId
    ? roleMatches.filter((t) => !t.sessionId || t.sessionId === activeSessionId)
    : roleMatches;
  const pool = sessionScoped.length > 0 ? sessionScoped : roleMatches;
  const sorted = [...pool].sort((a, b) => b.startedAt.localeCompare(a.startedAt));

  const current = currentTaskId ? sorted.find((t) => t.taskId === currentTaskId) : undefined;
  if (current && current.status === 'running') {
    return current.taskId;
  }

  const runningCandidate = sorted.find((t) => t.status === 'running');
  if (runningCandidate) {
    return runningCandidate.taskId;
  }

  if (!currentTaskId) {
    return sorted[0]?.taskId ?? null;
  }

  const newest = sorted[0];
  if (current && newest && newest.taskId !== current.taskId && newest.startedAt > current.startedAt) {
    return newest.taskId;
  }

  return currentTaskId;
}

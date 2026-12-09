import crypto from 'node:crypto';
import type { ImageContent } from '@earendil-works/pi-ai';
import {
  type ChatImageAttachment,
  DEFAULT_IMAGE_ONLY_PROMPT,
  toPiImageContents,
} from './image-attachments.js';

export type QueuedMessageMode = 'steer' | 'followUp';

export interface QueuedMessageItem {
  id: string;
  mode: QueuedMessageMode;
  text: string;
  createdAt: string;
  imageCount?: number;
  tag?: string;
}

export interface PendingQueueState {
  steering: QueuedMessageItem[];
  followUp: QueuedMessageItem[];
}

export interface RestoredDraftPayload {
  restoreId: string;
  text: string;
  steeringCount: number;
  restoredFollowUpCount: number;
  droppedFollowUpCount: number;
}

export interface DeliveredQueueMatch {
  id: string;
  mode: QueuedMessageMode;
  text: string;
}

export interface QueueMutationResult {
  found: boolean;
  alreadyDelivered?: boolean;
  removed?: QueuedMessageItem | null;
  removedImages?: ChatImageAttachment[];
  item?: QueuedMessageItem | null;
  queue: PendingQueueState;
}

interface InternalQueueEntry {
  id: string;
  mode: QueuedMessageMode;
  text: string;
  wireText: string;
  createdAt: string;
  images?: ChatImageAttachment[];
  tag?: string;
}

export interface QueueCapableSession {
  steer?: (text: string, images?: ImageContent[]) => Promise<unknown>;
  followUp?: (text: string, images?: ImageContent[]) => Promise<unknown>;
  clearQueue?: () => { steering: string[]; followUp: string[] };
  getSteeringMessages?: () => readonly string[];
  getFollowUpMessages?: () => readonly string[];
  setSteeringMode?: (mode: 'all' | 'one-at-a-time') => void;
  setFollowUpMode?: (mode: 'all' | 'one-at-a-time') => void;
}

export function createEmptyQueueState(): PendingQueueState {
  return { steering: [], followUp: [] };
}

export function cloneQueueState(state: PendingQueueState): PendingQueueState {
  return {
    steering: state.steering.map((item) => ({ ...item })),
    followUp: state.followUp.map((item) => ({ ...item })),
  };
}

export function countQueuedMessages(state?: PendingQueueState | null): number {
  if (!state) return 0;
  return state.steering.length + state.followUp.length;
}

/**
 * 构建中止 / 异常中断时的无损回填草稿：
 * - 保留全部未送达的 Steer（因为 Steer 为合并投递语义 `all`）；
 * - 若队列中有多条 Follow-up，仅保留最早那一条（followUp[0]），其余丢弃并计数。
 */
export function buildRestoredDraft(
  steeringTexts: readonly string[],
  followUpTexts: readonly string[]
): RestoredDraftPayload | null {
  const cleanSteer = steeringTexts.map((s) => String(s || '').trim()).filter(Boolean);
  const cleanFollowUp = followUpTexts.map((s) => String(s || '').trim()).filter(Boolean);
  const keptFollowUp = cleanFollowUp.length > 0 ? [cleanFollowUp[0]] : [];
  const droppedFollowUpCount = Math.max(0, cleanFollowUp.length - keptFollowUp.length);
  const parts = [...cleanSteer, ...keptFollowUp];
  if (parts.length === 0) {
    return null;
  }
  return {
    restoreId: `restore-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    text: parts.join('\n\n'),
    steeringCount: cleanSteer.length,
    restoredFollowUpCount: keptFollowUp.length,
    droppedFollowUpCount,
  };
}

function generateQueueItemId(mode: QueuedMessageMode): string {
  return `q-${mode}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function toPublicItem(entry: InternalQueueEntry): QueuedMessageItem {
  return {
    id: entry.id,
    mode: entry.mode,
    text: entry.text,
    createdAt: entry.createdAt,
    ...(entry.images?.length ? { imageCount: entry.images.length } : {}),
    ...(entry.tag ? { tag: entry.tag } : {}),
  };
}

function alignEntriesWithRawTexts(
  entries: InternalQueueEntry[],
  rawTexts: readonly string[],
  mode: QueuedMessageMode
): { aligned: InternalQueueEntry[]; dropped: InternalQueueEntry[] } {
  const pool = [...entries];
  const aligned: InternalQueueEntry[] = [];
  for (const raw of rawTexts) {
    const rawStr = String(raw ?? '');
    let idx = pool.findIndex((e) => e.wireText === rawStr);
    if (idx === -1) {
      idx = pool.findIndex((e) => e.text === rawStr);
    }
    if (idx !== -1) {
      const [matched] = pool.splice(idx, 1);
      matched.mode = mode;
      matched.wireText = rawStr;
      aligned.push(matched);
    } else if (rawStr.trim()) {
      aligned.push({
        id: generateQueueItemId(mode),
        mode,
        text: rawStr,
        wireText: rawStr,
        createdAt: new Date().toISOString(),
      });
    }
  }
  return { aligned, dropped: pool };
}

/**
 * 封装单个 Pi AgentSession 的 Steer / Follow-up 队列管理：
 * - 维护稳定 itemId，支持单条撤回、删除、模式切换与一键清空；
 * - 通过同步原子的 `session.clearQueue()` 对齐防止把已投递消息重复入队；
 * - 追踪 Pi 先于 `message_start(user)` 触发 `queue_update` 而出队的条目，确保 `consumeDelivered()` 100% 命中投递模式。
 */
export class SessionQueueController {
  private steering: InternalQueueEntry[] = [];
  private followUp: InternalQueueEntry[] = [];
  private awaitingDelivery: InternalQueueEntry[] = [];
  private knownItemIds = new Set<string>();
  private deliveredItemIds = new Set<string>();
  private queueEpoch = 0;
  private rebuilding = false;
  private opChain: Promise<void> = Promise.resolve();

  get isRebuilding(): boolean {
    return this.rebuilding;
  }

  getState(): PendingQueueState {
    return {
      steering: this.steering.map(toPublicItem),
      followUp: this.followUp.map(toPublicItem),
    };
  }

  hasPending(): boolean {
    return this.steering.length > 0 || this.followUp.length > 0;
  }

  hasPendingWithSession(session?: QueueCapableSession | null): boolean {
    return (
      this.hasPending() ||
      (session?.getSteeringMessages?.().length ?? 0) + (session?.getFollowUpMessages?.().length ?? 0) > 0
    );
  }

  reset(): void {
    this.queueEpoch += 1;
    this.steering = [];
    this.followUp = [];
    this.awaitingDelivery = [];
    this.knownItemIds.clear();
    this.deliveredItemIds.clear();
    this.rebuilding = false;
  }

  private rememberBoundedId(set: Set<string>, id: string, limit = 256): void {
    if (!id) return;
    set.add(id);
    while (set.size > limit) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  private recordKnownEntries(entries: readonly InternalQueueEntry[]): void {
    for (const entry of entries) {
      this.rememberBoundedId(this.knownItemIds, entry.id);
    }
  }

  private isKnownDeliveredId(itemId: string): boolean {
    return (
      this.deliveredItemIds.has(itemId) ||
      this.awaitingDelivery.some((entry) => entry.id === itemId)
    );
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn);
    this.opChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private recordAwaitingDelivery(dropped: InternalQueueEntry[]): void {
    if (dropped.length === 0) return;
    for (const entry of dropped) {
      this.rememberBoundedId(this.knownItemIds, entry.id);
      this.rememberBoundedId(this.deliveredItemIds, entry.id);
    }
    this.awaitingDelivery.push(...dropped);
    if (this.awaitingDelivery.length > 32) {
      this.awaitingDelivery.splice(0, this.awaitingDelivery.length - 32);
    }
  }

  reconcileWithSession(session?: QueueCapableSession | null): PendingQueueState {
    if (!session || this.rebuilding) {
      return this.getState();
    }
    const rawSteer = session.getSteeringMessages?.();
    const rawFollow = session.getFollowUpMessages?.();
    if (Array.isArray(rawSteer)) {
      const res = alignEntriesWithRawTexts(this.steering, rawSteer, 'steer');
      this.steering = res.aligned;
      this.recordKnownEntries(res.aligned);
      this.recordAwaitingDelivery(res.dropped);
    }
    if (Array.isArray(rawFollow)) {
      const res = alignEntriesWithRawTexts(this.followUp, rawFollow, 'followUp');
      this.followUp = res.aligned;
      this.recordKnownEntries(res.aligned);
      this.recordAwaitingDelivery(res.dropped);
    }
    return this.getState();
  }

  async enqueue(
    session: QueueCapableSession,
    text: string,
    mode: QueuedMessageMode,
    images?: readonly ChatImageAttachment[],
    tag?: string
  ): Promise<{ item: QueuedMessageItem; queue: PendingQueueState }> {
    const normalizedImages =
      Array.isArray(images) && images.length > 0 ? images.map((img) => ({ ...img })) : undefined;
    const trimmed = String(text || '').trim() || (normalizedImages?.length ? DEFAULT_IMAGE_ONLY_PROMPT : '');
    const cleanTag = typeof tag === 'string' && tag.trim() ? tag.trim() : undefined;
    if (!trimmed) {
      throw new Error('消息内容不能为空。');
    }
    return this.runSerialized(async () => {
      const myEpoch = this.queueEpoch;
      const entry: InternalQueueEntry = {
        id: generateQueueItemId(mode),
        mode,
        text: trimmed,
        wireText: trimmed,
        createdAt: new Date().toISOString(),
        ...(normalizedImages ? { images: normalizedImages } : {}),
        ...(cleanTag ? { tag: cleanTag } : {}),
      };
      this.rememberBoundedId(this.knownItemIds, entry.id);
      const targetList = mode === 'steer' ? this.steering : this.followUp;
      const beforeLen =
        mode === 'steer'
          ? (session.getSteeringMessages?.().length ?? 0)
          : (session.getFollowUpMessages?.().length ?? 0);

      // 预插入本地列表，确保即使在极端微任务窗口内立刻被消费也能在 message_start 命中
      targetList.push(entry);
      this.rebuilding = true;
      try {
        await this.deliverEntryToSession(session, mode, trimmed, normalizedImages);
        if (this.queueEpoch !== myEpoch) {
          this.safeClearSessionQueue(session);
          return { item: toPublicItem(entry), queue: this.getState() };
        }
        const afterRaw =
          mode === 'steer'
            ? (session.getSteeringMessages?.() ?? [])
            : (session.getFollowUpMessages?.() ?? []);
        if (afterRaw.length > beforeLen) {
          const latestWire = afterRaw[afterRaw.length - 1];
          if (typeof latestWire === 'string' && latestWire.length > 0) {
            entry.wireText = latestWire;
          }
        }
      } catch (err) {
        if (this.queueEpoch === myEpoch) {
          const rollbackIdx = targetList.findIndex((e) => e.id === entry.id);
          if (rollbackIdx !== -1) targetList.splice(rollbackIdx, 1);
        }
        this.knownItemIds.delete(entry.id);
        throw err;
      } finally {
        if (this.queueEpoch === myEpoch) this.rebuilding = false;
      }

      this.reconcileWithSession(session);
      return { item: toPublicItem(entry), queue: this.getState() };
    });
  }

  /**
   * 按稳定 `tag` 原子更新或追加待投递消息：
   * - 若队列中已存在同 `tag` 且尚未投递的条目，原地替换其文本/图片并保持模式与位置；
   * - 若不存在且 `insertIfMissing !== false`，按指定 `mode` 追加新条目；
   * - 若不存在且 `insertIfMissing === false`，不做插入，直接返回 `item: null`。
   */
  async upsertByTag(
    session: QueueCapableSession,
    tag: string,
    text: string,
    mode: QueuedMessageMode,
    images?: readonly ChatImageAttachment[],
    options?: { insertIfMissing?: boolean }
  ): Promise<{ item: QueuedMessageItem | null; replaced: boolean; queue: PendingQueueState }> {
    const cleanTag = String(tag || '').trim();
    if (!cleanTag) {
      throw new Error('队列条目标签不能为空。');
    }
    const normalizedImages =
      Array.isArray(images) && images.length > 0 ? images.map((img) => ({ ...img })) : undefined;
    const trimmed = String(text || '').trim() || (normalizedImages?.length ? DEFAULT_IMAGE_ONLY_PROMPT : '');
    if (!trimmed) {
      throw new Error('消息内容不能为空。');
    }
    const insertIfMissing = options?.insertIfMissing !== false;

    return this.runSerialized(async () => {
      const myEpoch = this.queueEpoch;
      this.rebuilding = true;
      try {
        const cleared = session.clearQueue?.() ?? {
          steering: this.steering.map((e) => e.wireText),
          followUp: this.followUp.map((e) => e.wireText),
        };
        const steerAlign = alignEntriesWithRawTexts(this.steering, cleared.steering, 'steer');
        const followAlign = alignEntriesWithRawTexts(this.followUp, cleared.followUp, 'followUp');
        this.recordKnownEntries(steerAlign.aligned);
        this.recordKnownEntries(followAlign.aligned);
        this.recordAwaitingDelivery(steerAlign.dropped);
        this.recordAwaitingDelivery(followAlign.dropped);

        let target: InternalQueueEntry | null =
          steerAlign.aligned.find((e) => e.tag === cleanTag) ??
          followAlign.aligned.find((e) => e.tag === cleanTag) ??
          null;
        let replaced = false;

        if (target) {
          target.text = trimmed;
          target.wireText = trimmed;
          target.createdAt = new Date().toISOString();
          if (normalizedImages) target.images = normalizedImages;
          else delete target.images;
          replaced = true;
        } else if (insertIfMissing) {
          target = {
            id: generateQueueItemId(mode),
            mode,
            text: trimmed,
            wireText: trimmed,
            createdAt: new Date().toISOString(),
            ...(normalizedImages ? { images: normalizedImages } : {}),
            tag: cleanTag,
          };
          this.rememberBoundedId(this.knownItemIds, target.id);
          if (mode === 'steer') steerAlign.aligned.push(target);
          else followAlign.aligned.push(target);
        }

        const replayed = await this.replayToSession(session, steerAlign.aligned, followAlign.aligned, myEpoch);
        if (!replayed) {
          return { item: null, replaced: false, queue: this.getState() };
        }
        return {
          item: target ? toPublicItem(target) : null,
          replaced,
          queue: this.getState(),
        };
      } finally {
        if (this.queueEpoch === myEpoch) this.rebuilding = false;
      }
    });
  }

  private safeClearSessionQueue(session: QueueCapableSession): void {
    try {
      session.clearQueue?.();
    } catch {
      // Ignore cleanup failure after epoch invalidation
    }
  }

  private async deliverEntryToSession(
    session: QueueCapableSession,
    mode: QueuedMessageMode,
    text: string,
    images?: readonly ChatImageAttachment[],
    strict = true
  ): Promise<void> {
    const fn = mode === 'steer' ? session.steer : session.followUp;
    if (typeof fn !== 'function') {
      if (strict) {
        throw new Error(mode === 'steer' ? '当前会话不支持 Steer 插话。' : '当前会话不支持 Follow-up 排队。');
      }
      return;
    }
    const piImages = images?.length ? toPiImageContents(images) : undefined;
    if (piImages) {
      await fn.call(session, text, piImages);
    } else {
      await fn.call(session, text);
    }
  }

  private finalizeDeliveredMatch(
    matched: InternalQueueEntry,
    mode: QueuedMessageMode,
    session?: QueueCapableSession | null
  ): DeliveredQueueMatch {
    this.rememberBoundedId(this.deliveredItemIds, matched.id);
    this.reconcileWithSession(session);
    return { id: matched.id, mode, text: matched.text };
  }

  /**
   * 当 Pi 触发 `message_start(role === 'user')` 时识别该消息来自 steer 还是 followUp，
   * 并同步推进本地队列状态。
   */
  consumeDelivered(
    deliveredText: string,
    session?: QueueCapableSession | null
  ): DeliveredQueueMatch | null {
    const raw = String(deliveredText ?? '');
    const exactSources: Array<[InternalQueueEntry[], QueuedMessageMode | null]> = [
      [this.awaitingDelivery, null],
      [this.steering, 'steer'],
      [this.followUp, 'followUp'],
    ];
    for (const [list, forcedMode] of exactSources) {
      const idx = list.findIndex((e) => e.wireText === raw || e.text === raw);
      if (idx !== -1) {
        const [matched] = list.splice(idx, 1);
        return this.finalizeDeliveredMatch(matched, forcedMode ?? matched.mode, session);
      }
    }

    // 兜底：若文本被规范化未能精确匹配，优先消费 awaitingDelivery 队首，再按队列长度差判断
    if (this.awaitingDelivery.length > 0) {
      const matched = this.awaitingDelivery.shift()!;
      return this.finalizeDeliveredMatch(matched, matched.mode, session);
    }
    if (session && !this.rebuilding) {
      const piSteerLen = session.getSteeringMessages?.().length;
      if (typeof piSteerLen === 'number' && this.steering.length > piSteerLen) {
        return this.finalizeDeliveredMatch(this.steering.shift()!, 'steer', session);
      }
      const piFollowLen = session.getFollowUpMessages?.().length;
      if (typeof piFollowLen === 'number' && this.followUp.length > piFollowLen) {
        return this.finalizeDeliveredMatch(this.followUp.shift()!, 'followUp', session);
      }
    }
    return null;
  }

  private async replayToSession(
    session: QueueCapableSession,
    nextSteering: InternalQueueEntry[],
    nextFollowUp: InternalQueueEntry[],
    expectedEpoch: number
  ): Promise<boolean> {
    if (this.queueEpoch !== expectedEpoch) return false;
    this.steering = nextSteering;
    this.followUp = nextFollowUp;
    for (const [mode, entries] of [
      ['steer', nextSteering],
      ['followUp', nextFollowUp],
    ] as const) {
      for (const entry of entries) {
        if (this.queueEpoch !== expectedEpoch) {
          this.safeClearSessionQueue(session);
          return false;
        }
        await this.deliverEntryToSession(session, mode, entry.wireText, entry.images, false);
        if (this.queueEpoch !== expectedEpoch) {
          this.safeClearSessionQueue(session);
          return false;
        }
      }
    }
    return this.queueEpoch === expectedEpoch;
  }

  private async runQueueMutation(
    session: QueueCapableSession,
    cleanId: string,
    notFoundField: 'removed' | 'item',
    mutate: (liveSteer: InternalQueueEntry[], liveFollow: InternalQueueEntry[]) => InternalQueueEntry | null,
    onFound: (entry: InternalQueueEntry) => QueueMutationResult
  ): Promise<QueueMutationResult> {
    if (!cleanId) {
      return { found: false, alreadyDelivered: false, [notFoundField]: null, queue: this.getState() };
    }
    return this.runSerialized(async () => {
      const myEpoch = this.queueEpoch;
      this.rebuilding = true;
      try {
        const cleared = session.clearQueue?.() ?? {
          steering: this.steering.map((e) => e.wireText),
          followUp: this.followUp.map((e) => e.wireText),
        };
        const steerAlign = alignEntriesWithRawTexts(this.steering, cleared.steering, 'steer');
        const followAlign = alignEntriesWithRawTexts(this.followUp, cleared.followUp, 'followUp');
        this.recordKnownEntries(steerAlign.aligned);
        this.recordKnownEntries(followAlign.aligned);
        this.recordAwaitingDelivery(steerAlign.dropped);
        this.recordAwaitingDelivery(followAlign.dropped);

        const target = mutate(steerAlign.aligned, followAlign.aligned);
        const replayed = await this.replayToSession(session, steerAlign.aligned, followAlign.aligned, myEpoch);
        if (!replayed) {
          return { found: false, alreadyDelivered: false, [notFoundField]: null, queue: this.getState() };
        }
        if (!target) {
          return {
            found: false,
            alreadyDelivered: this.isKnownDeliveredId(cleanId),
            [notFoundField]: null,
            queue: this.getState(),
          };
        }
        return onFound(target);
      } finally {
        if (this.queueEpoch === myEpoch) this.rebuilding = false;
      }
    });
  }

  async removeItem(session: QueueCapableSession, itemId: string): Promise<QueueMutationResult> {
    const cleanId = itemId.trim();
    return this.runQueueMutation(
      session,
      cleanId,
      'removed',
      (liveSteer, liveFollow) => {
        const steerIdx = liveSteer.findIndex((e) => e.id === cleanId);
        if (steerIdx !== -1) return liveSteer.splice(steerIdx, 1)[0];
        const followIdx = liveFollow.findIndex((e) => e.id === cleanId);
        return followIdx !== -1 ? liveFollow.splice(followIdx, 1)[0] : null;
      },
      (removed) => {
        this.knownItemIds.delete(cleanId);
        this.deliveredItemIds.delete(cleanId);
        return {
          found: true,
          removed: toPublicItem(removed),
          ...(removed.images?.length ? { removedImages: removed.images.map((img) => ({ ...img })) } : {}),
          queue: this.getState(),
        };
      }
    );
  }

  async switchItemMode(
    session: QueueCapableSession,
    itemId: string,
    targetMode: QueuedMessageMode
  ): Promise<QueueMutationResult> {
    const cleanId = itemId.trim();
    return this.runQueueMutation(
      session,
      cleanId,
      'item',
      (liveSteer, liveFollow) => {
        const steerIdx = liveSteer.findIndex((e) => e.id === cleanId);
        if (steerIdx !== -1) {
          if (targetMode === 'steer') return liveSteer[steerIdx];
          const moved = liveSteer.splice(steerIdx, 1)[0];
          moved.mode = 'followUp';
          liveFollow.push(moved);
          return moved;
        }
        const followIdx = liveFollow.findIndex((e) => e.id === cleanId);
        if (followIdx !== -1) {
          if (targetMode === 'followUp') return liveFollow[followIdx];
          const moved = liveFollow.splice(followIdx, 1)[0];
          moved.mode = 'steer';
          liveSteer.push(moved);
          return moved;
        }
        return null;
      },
      (moved) => ({ found: true, item: toPublicItem(moved), queue: this.getState() })
    );
  }

  async clearAll(session?: QueueCapableSession | null): Promise<{
    cleared: PendingQueueState;
    restoredDraft: RestoredDraftPayload | null;
    queue: PendingQueueState;
  }> {
    return this.runSerialized(async () => {
      const { cleared, restoredDraft } = this.clearSyncInternal(session);
      return {
        cleared,
        restoredDraft,
        queue: this.getState(),
      };
    });
  }

  /**
   * 同步原子清空队列并生成中止/异常回填草稿（可直接用于 abort / finalize 路径，不阻塞于微任务链）。
   */
  clearForRestore(session?: QueueCapableSession | null): RestoredDraftPayload | null {
    return this.clearSyncInternal(session).restoredDraft;
  }

  private clearSyncInternal(session?: QueueCapableSession | null): {
    cleared: PendingQueueState;
    restoredDraft: RestoredDraftPayload | null;
  } {
    this.queueEpoch += 1;
    this.rebuilding = true;
    try {
      const rawCleared = session?.clearQueue?.();
      const liveSteer = rawCleared
        ? alignEntriesWithRawTexts(this.steering, rawCleared.steering, 'steer').aligned
        : [...this.steering];
      const liveFollow = rawCleared
        ? alignEntriesWithRawTexts(this.followUp, rawCleared.followUp, 'followUp').aligned
        : [...this.followUp];

      const cleared: PendingQueueState = {
        steering: liveSteer.map(toPublicItem),
        followUp: liveFollow.map(toPublicItem),
      };
      this.steering = [];
      this.followUp = [];
      this.awaitingDelivery = [];

      const restoredDraft = buildRestoredDraft(
        liveSteer.map((e) => e.text),
        liveFollow.map((e) => e.text)
      );
      return { cleared, restoredDraft };
    } finally {
      this.rebuilding = false;
    }
  }
}

/**
 * 统一把 Pi AgentSession / SettingsManager 的队列投递策略配置为：
 * steeringMode = "all"，followUpMode = "one-at-a-time"。
 */
export function applyPaperCupQueueModes(
  settingsManager?: {
    setSteeringMode?: (mode: 'all' | 'one-at-a-time') => void;
    setFollowUpMode?: (mode: 'all' | 'one-at-a-time') => void;
  } | null,
  session?: QueueCapableSession | null
): void {
  try {
    settingsManager?.setSteeringMode?.('all');
    settingsManager?.setFollowUpMode?.('one-at-a-time');
  } catch {
    // Ignore settings manager compatibility errors
  }
  try {
    session?.setSteeringMode?.('all');
    session?.setFollowUpMode?.('one-at-a-time');
  } catch {
    // Ignore session compatibility errors
  }
}

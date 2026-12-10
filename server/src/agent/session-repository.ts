/**
 * Shared session storage, LRU SessionManager cache, directory index persistence,
 * fast header/stream scanner, message history projection, and redaction hook.
 */

import fs from 'node:fs';
import path from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { resolvePapercupConfigDir } from '../config.js';
import { atomicWriteFile, readJsonSafe, sha256Hex } from '../vn/fs-safe.js';
import { realpathSafe } from '../vn/profile.js';
import { redactUnknownValue } from '../security/secrets.js';
import { extractCompactionSummaryInfo, type CompactionReason } from '../runtime/compaction.js';
import {
  extractImagesFromContent,
  summarizeUserMessagePreview,
  type ChatImageAttachment,
} from '../runtime/image-attachments.js';
import type { QueuedMessageMode } from '../runtime/message-queue.js';
import { AppError, type SessionMode } from './global-config-store.js';

export const DELIVERY_MODE_CUSTOM_TYPE = 'papercup_user_delivery_mode';
const MAX_HISTORY_TOOL_RESULT_TEXT_CHARS = 4096;

const HISTORY_TOOL_DETAIL_KEYS = [
  'status',
  'exitCode',
  'isError',
  'taskId',
  'subagentTaskIds',
  'role',
  'metrics',
  'savedOutputPath',
  'artifacts',
  'interruptKind',
  'ok',
  'rejected',
  'engine',
  'chatFormId',
  'chatFormKind',
] as const;

export interface PersistedToolCall {
  callId?: string;
  tool: string;
  args?: any;
  result?: any;
  isError?: boolean;
  liveDeltaChars?: number;
  subagentTaskId?: string;
  subagentTaskIds?: string[];
  subagentRole?: string;
}

export interface PersistedChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'compaction';
  content: string;
  images?: ChatImageAttachment[];
  thinking?: string;
  tools?: PersistedToolCall[];
  timestamp: string;
  error?: boolean;
  deliveryMode?: QueuedMessageMode;
  compaction?: {
    reason: CompactionReason;
    tokensBefore: number;
    tokensAfter: number;
    focus?: string;
    checkpointPath?: string;
  };
}

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface MemorySessionRecord {
  manager: SessionManager;
  updatedAtMs: number;
  seq: number;
}

export interface CachedSessionFileMeta {
  mtimeMs: number;
  size: number;
  filePath: string;
  cwdMatches: boolean;
  modifiedMs: number;
  summary: SessionSummary;
}

export interface CachedSessionManagerEntry {
  mtimeMs: number;
  size: number;
  manager: SessionManager;
  filePath: string;
}

export function workspaceKey(workspace: string): string {
  const resolved = path.resolve(workspace);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export const sessionCacheKey = workspaceKey;

export function resolveSubagentRoleForTool(toolName: unknown, args: any): string | undefined {
  if (toolName === 'delegate_task' && typeof args?.role === 'string') return args.role;
  if (toolName === 'vn_translate_batches') return 'translator';
  if (toolName === 'vn_build_persona') return 'story-analyst';
  if (toolName === 'vn_post_qa_parallel') return 'role-checker';
  return undefined;
}

export function buildCompactionChatMessage(info: {
  id: string;
  summary: string;
  timestamp: string;
  reason: CompactionReason;
  tokensBefore: number;
  tokensAfter: number;
  focus?: string;
  checkpointPath?: string;
}): PersistedChatMessage {
  return {
    id: info.id,
    role: 'compaction',
    content: info.summary,
    timestamp: formatTimestamp(info.timestamp) || info.timestamp,
    compaction: {
      reason: info.reason,
      tokensBefore: info.tokensBefore,
      tokensAfter: info.tokensAfter,
      ...(info.focus ? { focus: info.focus } : {}),
      ...(info.checkpointPath ? { checkpointPath: info.checkpointPath } : {}),
    },
  };
}

export function readWorkspaceJsonSafe(workspace: string, relPath: string): any | null {
  return readJsonSafe(path.join(workspace, relPath));
}

export function extractText(content: any): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

export function formatTimestamp(ts: unknown): string {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return new Date(ts).toLocaleTimeString();
  }
  if (typeof ts === 'string' && ts.trim()) {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toLocaleTimeString();
    }
  }
  return '';
}

export function truncateToolResultForHistory(
  rawContent: unknown,
  rawDetails: unknown
): { content: any[]; details: Record<string, unknown> | undefined } {
  const detailsObj =
    rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
      ? (rawDetails as Record<string, unknown>)
      : undefined;
  const savedOutputPath =
    typeof detailsObj?.savedOutputPath === 'string' && detailsObj.savedOutputPath
      ? detailsObj.savedOutputPath
      : undefined;

  let prunedDetails: Record<string, unknown> | undefined;
  if (detailsObj) {
    const kept: Record<string, unknown> = {};
    for (const key of HISTORY_TOOL_DETAIL_KEYS) {
      if (detailsObj[key] !== undefined) {
        kept[key] = detailsObj[key];
      }
    }
    if (Object.keys(kept).length > 0) {
      prunedDetails = kept;
    }
  }

  const contentList = Array.isArray(rawContent) ? rawContent : [];
  const truncatedContent = contentList.map((part) => {
    if (!part || typeof part !== 'object') {
      return part;
    }
    if (part.type === 'image' && typeof part.data === 'string' && part.data.length > 0) {
      const approxBytes = Math.floor((part.data.length * 3) / 4);
      return {
        type: 'image',
        mimeType: typeof part.mimeType === 'string' && part.mimeType ? part.mimeType : 'image/png',
        omittedInHistory: true,
        approxBytes,
      };
    }
    if (part.type !== 'text' || typeof part.text !== 'string') {
      return part;
    }
    if (part.text.length <= MAX_HISTORY_TOOL_RESULT_TEXT_CHARS) {
      return part;
    }
    const origLen = part.text.length;
    const suffix = `\n…（历史预览已截断，原长 ${origLen} 字符${savedOutputPath ? `；完整输出位于 ${savedOutputPath}` : ''}）`;
    return {
      ...part,
      text: `${part.text.slice(0, MAX_HISTORY_TOOL_RESULT_TEXT_CHARS)}${suffix}`,
    };
  });

  return { content: truncatedContent, details: prunedDetails };
}

export function collectPersistedDeliveryModes(
  sessionEntries?: readonly any[]
): Map<string, QueuedMessageMode> {
  const out = new Map<string, QueuedMessageMode>();
  if (!Array.isArray(sessionEntries)) return out;
  for (const entry of sessionEntries) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      entry.type !== 'custom' ||
      entry.customType !== DELIVERY_MODE_CUSTOM_TYPE
    ) {
      continue;
    }
    const data = entry.data as { timestamp?: unknown; text?: unknown; mode?: unknown } | undefined;
    if (!data || (data.mode !== 'steer' && data.mode !== 'followUp')) continue;
    const text = typeof data.text === 'string' ? data.text : '';
    if (!text.trim()) continue;
    const tsPart =
      typeof data.timestamp === 'number' && Number.isFinite(data.timestamp)
        ? String(data.timestamp)
        : typeof data.timestamp === 'string' && data.timestamp.trim()
          ? data.timestamp.trim()
          : '0';
    out.set(`${tsPart}:${text}`, data.mode);
  }
  return out;
}

export function projectMessages(
  branchOrMessages: readonly any[],
  options?: {
    markUnresolvedToolsInterrupted?: boolean;
    sessionId?: string | null;
    sessionEntries?: readonly any[];
    fromBranchEntries?: boolean;
    lookupDeliveredUserMode?: (
      sessionId: string | null | undefined,
      timestamp: unknown,
      text: string,
      persistedModes?: ReadonlyMap<string, QueuedMessageMode>
    ) => QueuedMessageMode | undefined;
  }
): PersistedChatMessage[] {
  const markInterrupted = options?.markUnresolvedToolsInterrupted ?? true;
  const sessionId = options?.sessionId ?? null;
  const fromBranch = options?.fromBranchEntries === true;
  const persistedModes = collectPersistedDeliveryModes(
    options?.sessionEntries ?? (fromBranch ? branchOrMessages : undefined)
  );
  const lookupMode =
    options?.lookupDeliveredUserMode ??
    ((_sid, timestamp, text, persisted) => {
      if (!text.trim() || !persisted) return undefined;
      const tsPart = typeof timestamp === 'number' && Number.isFinite(timestamp) ? String(timestamp) : '0';
      return persisted.get(`${tsPart}:${text}`) ?? persisted.get(`0:${text}`);
    });

  const omittedEntryIds = new Set<string>();
  if (fromBranch) {
    const latestEditByTarget = new Map<string, any>();
    for (const entry of branchOrMessages) {
      if (entry && typeof entry === 'object' && entry.type === 'context_edit' && typeof entry.targetId === 'string') {
        latestEditByTarget.set(entry.targetId, entry);
      }
    }
    for (const [targetId, editEntry] of latestEditByTarget) {
      if (editEntry.replacement === null) {
        omittedEntryIds.add(targetId);
      }
    }
  }
  const projected: PersistedChatMessage[] = [];
  let activeAssistant: PersistedChatMessage | null = null;
  const toolByCallId = new Map<string, PersistedToolCall>();
  let seq = 0;

  const flushAssistant = (isFinalSegment: boolean) => {
    if (!activeAssistant) return;
    if (
      !activeAssistant.content &&
      !activeAssistant.thinking &&
      !(activeAssistant.tools && activeAssistant.tools.length)
    ) {
      activeAssistant = null;
      toolByCallId.clear();
      return;
    }
    let hadInterruptedTool = false;
    if (markInterrupted && activeAssistant.tools && activeAssistant.tools.length > 0) {
      for (const call of activeAssistant.tools) {
        if (call.result === undefined || call.result === null) {
          hadInterruptedTool = true;
          call.isError = true;
          call.result = {
            content: [{ type: 'text', text: '任务已中断（服务重启或意外中止，未收到工具返回）。' }],
            details: { status: 'interrupted' },
            isError: true,
          };
        }
      }
    }
    if (!activeAssistant.content && !activeAssistant.error) {
      if (hadInterruptedTool) {
        activeAssistant.error = true;
        activeAssistant.content = '任务已中断（服务重启或未收到工具返回）。';
      } else if (isFinalSegment) {
        activeAssistant.content = '已完成任务。';
      }
    }
    projected.push(activeAssistant);
    activeAssistant = null;
    toolByCallId.clear();
  };

  for (const item of branchOrMessages) {
    if (!item || typeof item !== 'object') continue;
    if (fromBranch) {
      if (item.type === 'compaction') {
        flushAssistant(false);
        projected.push(buildCompactionChatMessage(extractCompactionSummaryInfo(item)));
        continue;
      }
      if (item.type !== 'message') continue;
      if (typeof item.id === 'string' && omittedEntryIds.has(item.id)) continue;
    }
    const msg = fromBranch ? item.message : item;
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'user') {
      flushAssistant(false);
      const text = extractText(msg.content);
      const images = extractImagesFromContent(msg.content);
      if (!text.trim() && images.length === 0) continue;
      const deliveryMode = lookupMode(sessionId, msg.timestamp, text, persistedModes);
      projected.push({
        id: `hist-${++seq}`,
        role: 'user',
        content: text,
        ...(images.length > 0 ? { images } : {}),
        timestamp: formatTimestamp(msg.timestamp),
        ...(deliveryMode ? { deliveryMode } : {}),
      });
    } else if (msg.role === 'assistant') {
      if (!activeAssistant) {
        activeAssistant = {
          id: `hist-${++seq}`,
          role: 'assistant',
          content: '',
          timestamp: formatTimestamp(msg.timestamp),
        };
      } else if (msg.timestamp) {
        activeAssistant.timestamp = formatTimestamp(msg.timestamp);
      }
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
          activeAssistant.thinking = activeAssistant.thinking
            ? `${activeAssistant.thinking}\n${block.thinking}`
            : block.thinking;
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          activeAssistant.content += block.text;
        } else if (block.type === 'toolCall' && typeof block.name === 'string') {
          const subRole = resolveSubagentRoleForTool(block.name, block.arguments);
          const call: PersistedToolCall = {
            ...(typeof block.id === 'string' && block.id ? { callId: block.id } : {}),
            tool: block.name,
            ...(block.arguments !== undefined ? { args: block.arguments } : {}),
            ...(subRole ? { subagentRole: subRole } : {}),
          };
          if (!activeAssistant.tools) activeAssistant.tools = [];
          activeAssistant.tools.push(call);
          if (typeof block.id === 'string' && block.id) {
            toolByCallId.set(block.id, call);
          }
        }
      }
      if (msg.stopReason === 'error') {
        activeAssistant.error = true;
        const errText = msg.errorMessage || '模型请求返回错误。';
        if (!activeAssistant.content.includes(errText)) {
          activeAssistant.content = activeAssistant.content
            ? `${activeAssistant.content}\n\n执行出错: ${errText}`
            : `执行出错: ${errText}`;
        }
      } else if (msg.stopReason === 'aborted') {
        activeAssistant.content = activeAssistant.content
          ? `${activeAssistant.content}\n\n*(已手动中止)*`
          : '已中止任务。';
      }
    } else if (msg.role === 'toolResult') {
      if (!activeAssistant) continue;
      const call =
        (typeof msg.toolCallId === 'string' ? toolByCallId.get(msg.toolCallId) : undefined) ??
        activeAssistant.tools?.find((t) => t.tool === msg.toolName && t.result === undefined);
      if (call) {
        const { content, details } = truncateToolResultForHistory(msg.content, msg.details);
        call.result = {
          content,
          details,
        };
        call.isError = msg.isError === true;
        if (typeof msg.details?.taskId === 'string' && msg.details.taskId) {
          call.subagentTaskId = msg.details.taskId;
        }
        if (Array.isArray(msg.details?.subagentTaskIds) && msg.details.subagentTaskIds.length > 0) {
          const taskIds = msg.details.subagentTaskIds.map(String);
          call.subagentTaskIds = taskIds;
          if (!call.subagentTaskId) {
            call.subagentTaskId = taskIds[taskIds.length - 1];
          }
        }
        if (typeof msg.details?.role === 'string' && msg.details.role) {
          call.subagentRole = msg.details.role;
        }
      }
    }
  }
  flushAssistant(true);
  return projected;
}

export interface SessionRepositoryOptions {
  sessionMode: SessionMode;
  resolveConfigDir?: () => string;
}

export class SessionRepository {
  static readonly SESSION_INDEX_FILENAME = '.session-index.v1.json';
  static readonly MAX_CACHED_SESSION_MANAGERS = 12;

  readonly sessionMode: SessionMode;
  private readonly resolveConfigDirFn: () => string;

  readonly memorySessions = new Map<string, Map<string, MemorySessionRecord>>();
  readonly wrappedSessionManagers = new WeakSet<SessionManager>();
  readonly sessionFileMetaCache = new Map<string, CachedSessionFileMeta>();
  readonly sessionManagerCache = new Map<string, CachedSessionManagerEntry>();
  readonly loadedSessionIndexDirs = new Set<string>();
  memorySeq = 0;

  constructor(options: SessionRepositoryOptions) {
    this.sessionMode = options.sessionMode;
    this.resolveConfigDirFn = options.resolveConfigDir ?? resolvePapercupConfigDir;
  }

  resolveSessionDir(workspace: string): string {
    const canonical = realpathSafe(workspace);
    const normalizedForHash = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    const digest = sha256Hex(normalizedForHash).slice(0, 8);
    const slug =
      path
        .basename(canonical)
        .replace(/[^A-Za-z0-9._-]+/g, '_')
        .replace(/^[._-]+|[._-]+$/g, '') || 'project';
    return path.join(this.resolveConfigDirFn(), 'projects', `${slug}_${digest}`, 'sessions');
  }

  getWorkspaceMemoryMap(workspace: string): Map<string, MemorySessionRecord> {
    const key = workspaceKey(workspace);
    let map = this.memorySessions.get(key);
    if (!map) {
      map = new Map();
      this.memorySessions.set(key, map);
    }
    return map;
  }

  cacheOpenSessionManager(manager: SessionManager | null | undefined): void {
    if (!manager || this.sessionMode !== 'persist') return;
    const filePath = manager.getSessionFile?.();
    if (!filePath || typeof filePath !== 'string') return;
    try {
      const stats = fs.statSync(filePath);
      if (!stats.isFile()) return;
      const key = sessionCacheKey(filePath);
      this.sessionManagerCache.delete(key);
      this.sessionManagerCache.set(key, {
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        manager,
        filePath,
      });
      while (this.sessionManagerCache.size > SessionRepository.MAX_CACHED_SESSION_MANAGERS) {
        const oldestKey = this.sessionManagerCache.keys().next().value;
        if (!oldestKey) break;
        this.sessionManagerCache.delete(oldestKey);
      }
    } catch {
      // Ignore stat error on transient/unflushed session file
    }
  }

  openSessionManagerCached(
    filePath: string,
    sessionDir: string,
    workspacePath: string,
    isManagerInUseElsewhere?: (manager: SessionManager) => boolean
  ): SessionManager {
    const key = sessionCacheKey(filePath);
    let stats: fs.Stats | null = null;
    try {
      stats = fs.statSync(filePath);
    } catch {
      stats = null;
    }
    const cached = this.sessionManagerCache.get(key);
    if (cached && stats && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      const inUseElsewhere = Boolean(isManagerInUseElsewhere?.(cached.manager));
      if (!inUseElsewhere) {
        this.sessionManagerCache.delete(key);
        this.sessionManagerCache.set(key, cached);
        return cached.manager;
      }
    }
    const opened = SessionManager.open(filePath, sessionDir, workspacePath);
    this.cacheOpenSessionManager(opened);
    return opened;
  }

  hydrateSessionIndexDir(sessionDir: string): void {
    const dirKey = sessionCacheKey(sessionDir);
    if (this.loadedSessionIndexDirs.has(dirKey)) return;
    this.loadedSessionIndexDirs.add(dirKey);
    const indexPath = path.join(sessionDir, SessionRepository.SESSION_INDEX_FILENAME);
    try {
      if (!fs.existsSync(indexPath)) return;
      const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
        schema?: number;
        files?: Record<string, CachedSessionFileMeta>;
      };
      if (!raw || raw.schema !== 1 || !raw.files || typeof raw.files !== 'object') return;
      for (const [fileName, entry] of Object.entries(raw.files)) {
        if (!entry || typeof entry !== 'object' || !entry.summary?.id) continue;
        const fullPath = path.join(sessionDir, fileName);
        const key = sessionCacheKey(fullPath);
        if (!this.sessionFileMetaCache.has(key)) {
          this.sessionFileMetaCache.set(key, {
            ...entry,
            filePath: fullPath,
          });
        }
      }
    } catch {
      // Corrupt or unreadable index is safely ignored and rebuilt on demand
    }
  }

  persistSessionIndexDir(sessionDir: string): void {
    try {
      if (!fs.existsSync(sessionDir)) return;
      const dirPrefix = `${sessionCacheKey(sessionDir)}${path.sep}`;
      const files: Record<string, CachedSessionFileMeta> = {};
      for (const [key, meta] of this.sessionFileMetaCache.entries()) {
        if (!key.startsWith(dirPrefix)) continue;
        const base = path.basename(meta.filePath);
        if (base.endsWith('.jsonl')) files[base] = meta;
      }
      atomicWriteFile(
        path.join(sessionDir, SessionRepository.SESSION_INDEX_FILENAME),
        JSON.stringify({ schema: 1, files })
      );
    } catch {
      // Non-fatal best-effort cache persistence
    }
  }

  readSessionHeaderIdFast(filePath: string): { id?: string; cwd?: string } | null {
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      if (bytesRead <= 0) return null;
      const chunk = buf.toString('utf8', 0, bytesRead);
      const nl = chunk.indexOf('\n');
      const firstLine = (nl >= 0 ? chunk.slice(0, nl) : chunk).trim();
      if (!firstLine) return null;
      const parsed = JSON.parse(firstLine);
      if (parsed && typeof parsed === 'object' && parsed.type === 'session' && typeof parsed.id === 'string') {
        return { id: parsed.id, cwd: typeof parsed.cwd === 'string' ? parsed.cwd : undefined };
      }
      return null;
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  sessionHeaderCwdMatches(headerCwd: unknown, workspacePath: string): boolean {
    if (typeof headerCwd !== 'string' || !headerCwd.trim()) {
      return true;
    }
    const targetKey = workspaceKey(workspacePath);
    if (workspaceKey(headerCwd) === targetKey) {
      return true;
    }
    try {
      const targetReal = realpathSafe(workspacePath);
      const headerReal = realpathSafe(headerCwd);
      return process.platform === 'win32'
        ? targetReal.toLowerCase() === headerReal.toLowerCase()
        : targetReal === headerReal;
    } catch {
      return false;
    }
  }

  findSessionFileByIdFast(
    workspacePath: string,
    sessionId: string,
    sessionDir: string
  ): string | undefined {
    this.hydrateSessionIndexDir(sessionDir);
    const dirPrefix = `${sessionCacheKey(sessionDir)}${path.sep}`;
    // 1) O(1) lookup via hydrated metadata cache
    for (const [key, meta] of this.sessionFileMetaCache.entries()) {
      if (
        key.startsWith(dirPrefix) &&
        meta.cwdMatches &&
        meta.summary.id === sessionId &&
        fs.existsSync(meta.filePath)
      ) {
        return meta.filePath;
      }
    }
    // 2) Fast filename suffix probe (`<timestamp>_<id>.jsonl` or `<id>.jsonl`)
    try {
      if (fs.existsSync(sessionDir)) {
        const suffix = `_${sessionId}.jsonl`;
        const exact = `${sessionId}.jsonl`;
        for (const file of fs.readdirSync(sessionDir)) {
          if (file === exact || file.endsWith(suffix)) {
            const candidate = path.join(sessionDir, file);
            const hdr = this.readSessionHeaderIdFast(candidate);
            if (hdr?.id === sessionId && this.sessionHeaderCwdMatches(hdr.cwd, workspacePath)) {
              return candidate;
            }
          }
        }
      }
    } catch {
      // Fall through to SessionManager.findById
    }
    // 3) Fallback for arbitrary legacy filenames
    return SessionManager.findById(workspacePath, sessionId, sessionDir);
  }

  bumpSessionFileMtime(filePath: string, sessionDir: string): void {
    let maxMtimeMs = 0;
    try {
      for (const file of fs.readdirSync(sessionDir)) {
        if (!file.endsWith('.jsonl')) continue;
        try {
          const stat = fs.statSync(path.join(sessionDir, file));
          if (stat.mtimeMs > maxMtimeMs) maxMtimeMs = stat.mtimeMs;
        } catch {
          // Ignore transient stat error
        }
      }
    } catch {
      // Ignore directory scan error
    }
    const nextDate = new Date(Math.max(Date.now() + 20, maxMtimeMs + 20));
    try {
      fs.utimesSync(filePath, nextDate, nextDate);
      const updatedMtimeMs = fs.statSync(filePath).mtimeMs;
      const cacheKey = sessionCacheKey(filePath);
      const cachedMeta = this.sessionFileMetaCache.get(cacheKey);
      if (cachedMeta) {
        cachedMeta.mtimeMs = updatedMtimeMs;
        this.persistSessionIndexDir(sessionDir);
      }
      const cachedMgr = this.sessionManagerCache.get(cacheKey);
      if (cachedMgr) {
        cachedMgr.mtimeMs = updatedMtimeMs;
      }
    } catch {
      // Ignore filesystem timestamp update errors
    }
  }

  invalidateFileMetaCache(filePath: string | null | undefined): void {
    if (!filePath) return;
    this.sessionFileMetaCache.delete(sessionCacheKey(filePath));
  }

  installSessionRedaction(
    manager: SessionManager,
    opts: {
      getKnownSecrets: () => Iterable<string>;
      isCurrentManager: (mgr: SessionManager) => boolean;
      onTokenUsageChanged: () => void;
    }
  ): void {
    if (this.wrappedSessionManagers.has(manager)) {
      return;
    }
    this.wrappedSessionManagers.add(manager);
    const origAppend = manager.appendMessage.bind(manager);
    manager.appendMessage = ((message: any) => {
      const sanitized = redactUnknownValue(message, opts.getKnownSecrets());
      const entryId = origAppend(sanitized);
      if (
        opts.isCurrentManager(manager) &&
        (sanitized?.role === 'assistant' || (sanitized?.role === 'toolResult' && sanitized?.usage))
      ) {
        opts.onTokenUsageChanged();
      }
      return entryId;
    }) as typeof manager.appendMessage;
  }

  formatSessionTitle(rawTitle: string | undefined): string {
    const cleaned = (rawTitle ?? '').replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned === '(no messages)') {
      return '新对话';
    }
    return cleaned.length > 40 ? `${cleaned.slice(0, 40)}…` : cleaned;
  }

  private getManagerMessages(manager: SessionManager | null | undefined): any[] {
    const branchEntries = manager?.getBranch?.();
    return Array.isArray(branchEntries)
      ? branchEntries.filter((e: any) => e && e.type === 'message' && e.message).map((e: any) => e.message)
      : (manager?.buildSessionContext?.().messages ?? []);
  }

  summarizeSessionManager(manager: SessionManager, updatedAtMs?: number): SessionSummary {
    const header = manager.getHeader?.();
    const createdAt =
      typeof header?.timestamp === 'string' && header.timestamp
        ? header.timestamp
        : new Date().toISOString();
    const rawMsgs = this.getManagerMessages(manager);
    let firstUserText = '';
    let messageCount = 0;
    let lastTs = Date.parse(createdAt) || Date.now();
    for (const msg of rawMsgs) {
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role === 'user' || msg.role === 'assistant') {
        messageCount++;
        if (typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)) {
          lastTs = Math.max(lastTs, msg.timestamp);
        }
        if (!firstUserText && msg.role === 'user') {
          firstUserText = summarizeUserMessagePreview(msg.content, extractText(msg.content));
        }
      }
    }
    const resolvedUpdatedMs = updatedAtMs ?? lastTs;
    return {
      id: manager.getSessionId(),
      title: this.formatSessionTitle(manager.getSessionName?.() || firstUserText),
      createdAt,
      updatedAt: new Date(resolvedUpdatedMs).toISOString(),
      messageCount,
    };
  }

  async readSessionFileMetaCached(
    filePath: string,
    workspacePath: string,
    stats: fs.Stats
  ): Promise<CachedSessionFileMeta | null> {
    const cacheKey = sessionCacheKey(filePath);
    const cached = this.sessionFileMetaCache.get(cacheKey);
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      return cached;
    }

    let header: any = null;
    let messageCount = 0;
    let firstMessage = '';
    let name: string | undefined;
    let lastActivityTime: number | undefined;

    const recordTs = (tsMs: number) => {
      if (Number.isFinite(tsMs) && tsMs > 0) {
        lastActivityTime = Math.max(lastActivityTime ?? 0, tsMs);
      }
    };

    const HEAD_CAP = 640;
    const TAIL_CAP = 256;
    const FULL_CAP_STANDARD = 32 * 1024;
    const FULL_CAP_FIRST_USER = 512 * 1024;
    const READ_CHUNK = 256 * 1024;

    const processScannedLine = (
      headBuf: Buffer,
      headLen: number,
      tailBuf: Buffer,
      tailLen: number,
      fullChunks: Buffer[] | null
    ): boolean => {
      if (headLen === 0) return true;
      const head = headBuf.toString('utf8', 0, headLen);
      const trimmedHead = head.trimStart();
      if (!trimmedHead) return true;

      if (!header) {
        const rawLine = fullChunks ? Buffer.concat(fullChunks).toString('utf8') : head;
        let entry: any;
        try {
          entry = JSON.parse(rawLine);
        } catch {
          return true;
        }
        if (!entry || typeof entry !== 'object') return true;
        if (entry.type !== 'session') {
          return false;
        }
        header = entry;
        return true;
      }

      // Fast-path pre-filter on head/tail bytes: never decodes or JSON.parses multi-MB base64 lines
      const typeMatch = head.match(/"type"\s*:\s*"([^"]+)"/);
      const entryType = typeMatch ? typeMatch[1] : null;

      if (entryType === 'session_info') {
        if (fullChunks) {
          try {
            const entry = JSON.parse(Buffer.concat(fullChunks).toString('utf8'));
            name = typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : undefined;
          } catch {
            // ignore malformed line
          }
        }
        return true;
      }

      if (entryType && entryType !== 'message') {
        return true;
      }

      const tail = tailLen > 0 ? tailBuf.toString('utf8', 0, tailLen) : head;

      const recordFastTs = (h: string, t: string) => {
        const numTs = t.match(/"timestamp"\s*:\s*(\d{10,16})/);
        if (numTs) {
          recordTs(Number(numTs[1]));
        } else {
          const isoTs = h.match(/"timestamp"\s*:\s*"([^"]+)"/);
          if (isoTs) recordTs(Date.parse(isoTs[1]));
        }
      };

      if (entryType === 'message') {
        const roleMatch = head.match(/"role"\s*:\s*"(user|assistant|toolResult|system)"/);
        const role = roleMatch ? roleMatch[1] : null;

        if (role === 'toolResult' || role === 'system') {
          recordFastTs(head, tail);
          return true;
        }
        if (role === 'assistant' || (role === 'user' && firstMessage)) {
          messageCount++;
          recordFastTs(head, tail);
          return true;
        }

        // Giant first user message (e.g., > 512 KB because of inline image): recover text preview without full parse
        if (role === 'user' && !fullChunks) {
          messageCount++;
          recordFastTs(head, tail);
          const textMatch = head.match(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"/);
          if (textMatch) {
            try {
              const decoded = JSON.parse(`"${textMatch[1]}"`);
              const preview = summarizeUserMessagePreview(decoded, decoded);
              if (preview) firstMessage = preview;
            } catch {
              // ignore
            }
          }
          if (!firstMessage && head.includes('"type":"image"')) {
            firstMessage = '[图片]';
          }
          return true;
        }
      }

      if (!fullChunks) {
        return true;
      }

      // Full JSON.parse only needed for first user message preview or unusual line layouts
      let entry: any;
      try {
        entry = JSON.parse(Buffer.concat(fullChunks).toString('utf8'));
      } catch {
        return true;
      }
      if (!entry || typeof entry !== 'object') return true;
      if (entry.type === 'session_info') {
        name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : undefined;
        return true;
      }
      if (entry.type !== 'message') return true;
      const msg = entry.message;
      if (!msg || typeof msg !== 'object') return true;
      if (msg.role === 'user' || msg.role === 'assistant') {
        messageCount++;
      }
      const msgTs =
        typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)
          ? msg.timestamp
          : typeof entry.timestamp === 'string'
            ? Date.parse(entry.timestamp)
            : NaN;
      recordTs(msgTs);
      if (!firstMessage && msg.role === 'user') {
        const preview = summarizeUserMessagePreview(msg.content, extractText(msg.content));
        if (preview) firstMessage = preview;
      }
      return true;
    };

    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const chunkBuf = Buffer.allocUnsafe(READ_CHUNK);
      const headBuf = Buffer.allocUnsafe(HEAD_CAP);
      const tailBuf = Buffer.allocUnsafe(TAIL_CAP);
      let headLen = 0;
      let tailLen = 0;
      let lineBytes = 0;
      let fullChunks: Buffer[] | null = [];

      const appendSegment = (buf: Buffer, start: number, end: number) => {
        const segLen = end - start;
        if (segLen <= 0) return;
        if (headLen < HEAD_CAP) {
          const take = Math.min(HEAD_CAP - headLen, segLen);
          buf.copy(headBuf, headLen, start, start + take);
          headLen += take;
        }
        if (segLen >= TAIL_CAP) {
          buf.copy(tailBuf, 0, end - TAIL_CAP, end);
          tailLen = TAIL_CAP;
        } else {
          const overflow = Math.max(0, tailLen + segLen - TAIL_CAP);
          if (overflow > 0) {
            tailBuf.copy(tailBuf, 0, overflow, tailLen);
            tailLen -= overflow;
          }
          buf.copy(tailBuf, tailLen, start, end);
          tailLen += segLen;
        }
        lineBytes += segLen;
        if (fullChunks) {
          const cap = !header || !firstMessage ? FULL_CAP_FIRST_USER : FULL_CAP_STANDARD;
          if (lineBytes > cap) {
            fullChunks = null;
          } else {
            fullChunks.push(Buffer.from(buf.subarray(start, end)));
          }
        }
      };

      const resetLine = () => {
        headLen = 0;
        tailLen = 0;
        lineBytes = 0;
        fullChunks = [];
      };

      let bytesRead = 0;
      while ((bytesRead = fs.readSync(fd, chunkBuf, 0, READ_CHUNK, null)) > 0) {
        let pos = 0;
        while (pos < bytesRead) {
          const nlIdx = chunkBuf.indexOf(0x0a, pos);
          if (nlIdx === -1 || nlIdx >= bytesRead) {
            appendSegment(chunkBuf, pos, bytesRead);
            break;
          }
          const segEnd = nlIdx > pos && chunkBuf[nlIdx - 1] === 0x0d ? nlIdx - 1 : nlIdx;
          appendSegment(chunkBuf, pos, segEnd);
          const ok = processScannedLine(headBuf, headLen, tailBuf, tailLen, fullChunks);
          resetLine();
          if (!ok) {
            return null;
          }
          pos = nlIdx + 1;
        }
      }
      if (lineBytes > 0) {
        const ok = processScannedLine(headBuf, headLen, tailBuf, tailLen, fullChunks);
        if (!ok) {
          return null;
        }
      }
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }

    if (!header || typeof header.id !== 'string' || !header.id) {
      return null;
    }

    const headerTsMs = typeof header.timestamp === 'string' ? Date.parse(header.timestamp) : NaN;
    const createdMs = Number.isFinite(headerTsMs) ? headerTsMs : stats.mtimeMs;
    const modifiedMs =
      typeof lastActivityTime === 'number' && lastActivityTime > 0 ? lastActivityTime : createdMs;

    const meta: CachedSessionFileMeta = {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      filePath,
      cwdMatches: this.sessionHeaderCwdMatches(header.cwd, workspacePath),
      modifiedMs,
      summary: {
        id: header.id,
        title: this.formatSessionTitle(name || firstMessage),
        createdAt: new Date(createdMs).toISOString(),
        updatedAt: new Date(modifiedMs).toISOString(),
        messageCount,
      },
    };
    this.sessionFileMetaCache.set(cacheKey, meta);
    return meta;
  }

  sessionManagerHasMessages(manager: SessionManager | null | undefined): boolean {
    return this.getManagerMessages(manager).some(
      (msg: any) => msg && typeof msg === 'object' && (msg.role === 'user' || msg.role === 'assistant')
    );
  }

  commitMemorySessionRecord(workspace: string, manager: SessionManager | null | undefined): void {
    if (this.sessionMode !== 'memory' || !manager) return;
    const id = manager.getSessionId();
    const map = this.getWorkspaceMemoryMap(workspace);
    const existing = map.get(id);
    if (existing) {
      existing.updatedAtMs = Date.now();
      existing.seq = ++this.memorySeq;
      return;
    }
    map.set(id, {
      manager,
      updatedAtMs: Date.now(),
      seq: ++this.memorySeq,
    });
  }

  async findLatestArchivedSessionFile(
    workspacePath: string,
    sessionDir: string
  ): Promise<string | null> {
    if (!fs.existsSync(sessionDir)) return null;
    this.hydrateSessionIndexDir(sessionDir);
    let files: string[] = [];
    try {
      files = fs.readdirSync(sessionDir).filter((file) => file.endsWith('.jsonl'));
    } catch {
      return null;
    }
    const candidates: Array<{ filePath: string; stats: fs.Stats }> = [];
    for (const file of files) {
      const filePath = path.join(sessionDir, file);
      try {
        const stats = fs.statSync(filePath);
        if (stats.isFile()) {
          candidates.push({ filePath, stats });
        }
      } catch {
        // Ignore stat error on transient files
      }
    }
    candidates.sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs);
    for (const candidate of candidates) {
      const meta = await this.readSessionFileMetaCached(
        candidate.filePath,
        workspacePath,
        candidate.stats
      );
      if (meta && meta.cwdMatches && meta.summary.messageCount > 0) {
        return candidate.filePath;
      }
    }
    return null;
  }

  async listSessionsForWorkspace(workspacePath: string): Promise<SessionSummary[]> {
    if (this.sessionMode === 'memory') {
      const map = this.getWorkspaceMemoryMap(workspacePath);
      return Array.from(map.values())
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs || b.seq - a.seq)
        .map((rec) => this.summarizeSessionManager(rec.manager, rec.updatedAtMs))
        .filter((s) => s.messageCount > 0);
    }

    const sessionDir = this.resolveSessionDir(workspacePath);
    if (!fs.existsSync(sessionDir)) {
      return [];
    }
    this.hydrateSessionIndexDir(sessionDir);

    let entries: string[] = [];
    try {
      entries = fs.readdirSync(sessionDir).filter((file) => file.endsWith('.jsonl'));
    } catch {
      return [];
    }

    const dirPrefix = `${sessionCacheKey(sessionDir)}${path.sep}`;
    const activeFiles = new Set<string>();
    const metas: CachedSessionFileMeta[] = [];
    let indexDirty = false;

    const tasks = entries.map(async (file) => {
      const filePath = path.join(sessionDir, file);
      const cacheKey = sessionCacheKey(filePath);
      activeFiles.add(cacheKey);
      let stats: fs.Stats;
      try {
        stats = fs.statSync(filePath);
        if (!stats.isFile()) return;
      } catch {
        return;
      }
      const prevCached = this.sessionFileMetaCache.get(cacheKey);
      const wasHit = Boolean(prevCached && prevCached.mtimeMs === stats.mtimeMs && prevCached.size === stats.size);
      const meta = await this.readSessionFileMetaCached(filePath, workspacePath, stats);
      if (!wasHit && meta) {
        indexDirty = true;
      }
      if (meta && meta.cwdMatches && meta.summary.messageCount > 0) {
        metas.push(meta);
      }
    });
    await Promise.all(tasks);

    for (const key of Array.from(this.sessionFileMetaCache.keys())) {
      if (key.startsWith(dirPrefix) && !activeFiles.has(key)) {
        this.sessionFileMetaCache.delete(key);
        indexDirty = true;
      }
    }

    if (indexDirty) {
      this.persistSessionIndexDir(sessionDir);
    }

    metas.sort((a, b) => b.modifiedMs - a.modifiedMs);
    return metas.map((m) => ({ ...m.summary }));
  }

  async listWorkspaceSessions(
    workspacePath: string,
    activeManager: SessionManager | null | undefined
  ): Promise<SessionSummary[]> {
    const summaries = await this.listSessionsForWorkspace(workspacePath);
    const activeId = activeManager?.getSessionId?.();
    if (activeId && activeManager && !summaries.some((s) => s.id === activeId)) {
      const activeSummary = this.summarizeSessionManager(activeManager);
      if (activeSummary.messageCount > 0) {
        summaries.unshift(activeSummary);
      }
    }
    return summaries;
  }

  hasSessionId(workspacePath: string, sessionId: string): boolean {
    const targetId = sessionId.trim();
    if (!targetId) return false;
    if (this.sessionMode === 'memory') {
      return this.getWorkspaceMemoryMap(workspacePath).has(targetId);
    }
    const sessionDir = this.resolveSessionDir(workspacePath);
    return Boolean(this.findSessionFileByIdFast(workspacePath, targetId, sessionDir));
  }

  createFreshSessionManager(workspacePath: string): SessionManager {
    if (this.sessionMode === 'memory') {
      return SessionManager.inMemory(workspacePath);
    }
    const sessionDir = this.resolveSessionDir(workspacePath);
    return SessionManager.create(workspacePath, sessionDir);
  }

  async openOrResumeSessionManager(
    workspacePath: string,
    isManagerInUseElsewhere: (manager: SessionManager) => boolean,
    isStale: () => boolean
  ): Promise<SessionManager | null> {
    if (this.sessionMode === 'memory') {
      const map = this.getWorkspaceMemoryMap(workspacePath);
      const latest = Array.from(map.values())
        .filter((rec) => this.sessionManagerHasMessages(rec.manager))
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs || b.seq - a.seq)[0];
      return latest ? latest.manager : SessionManager.inMemory(workspacePath);
    }
    const sessionDir = this.resolveSessionDir(workspacePath);
    try {
      const latestArchived = await this.findLatestArchivedSessionFile(workspacePath, sessionDir);
      if (isStale()) return null;
      return latestArchived
        ? this.openSessionManagerCached(latestArchived, sessionDir, workspacePath, isManagerInUseElsewhere)
        : SessionManager.create(workspacePath, sessionDir);
    } catch (err) {
      console.warn(`Failed to resume session in ${sessionDir}, starting fresh:`, err);
      return SessionManager.create(workspacePath, sessionDir);
    }
  }

  deleteSessionFile(workspacePath: string, targetId: string): void {
    if (this.sessionMode === 'memory') {
      const map = this.getWorkspaceMemoryMap(workspacePath);
      if (!map.has(targetId)) {
        throw new AppError(`Session not found: ${targetId}`, 404, 'NOT_FOUND');
      }
      map.delete(targetId);
      return;
    }

    const sessionDir = this.resolveSessionDir(workspacePath);
    const filePath = this.findSessionFileByIdFast(workspacePath, targetId, sessionDir);
    if (!filePath) {
      throw new AppError(`Session not found: ${targetId}`, 404, 'NOT_FOUND');
    }
    const resolvedDir = path.resolve(sessionDir);
    const resolvedFile = path.resolve(filePath);
    const sameDir =
      process.platform === 'win32'
        ? path.dirname(resolvedFile).toLowerCase() === resolvedDir.toLowerCase()
        : path.dirname(resolvedFile) === resolvedDir;
    if (!sameDir || !resolvedFile.endsWith('.jsonl')) {
      throw new Error('Refusing to delete file outside workspace session directory.');
    }
    fs.unlinkSync(resolvedFile);
    const deletedKey = sessionCacheKey(resolvedFile);
    this.sessionFileMetaCache.delete(deletedKey);
    this.sessionManagerCache.delete(deletedKey);
    this.persistSessionIndexDir(sessionDir);
  }
}

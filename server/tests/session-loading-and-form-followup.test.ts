/**
 * Comprehensive unit & integration tests covering:
 * - Track 1: Main Conversation Lazy Init & Message Window Pagination
 * - Track 2: Subagent Persistent Summary Index (.subagent-index.v1.json) & Detail Pagination
 * - Track 3: Character Roster Form Streaming Auto-Continue via `followUp` Queue (`upsertByTag`)
 *
 * 100% offline (faux LLM cores, no network), deterministic, isolated in temp directories.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createFauxCore, fauxAssistantMessage } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { AgentService } from '../src/agent/agent-service.js';
import {
  DEFAULT_MESSAGE_WINDOW_LIMIT,
  MAX_MESSAGE_WINDOW_LIMIT,
  sliceMessageWindow,
} from '../src/agent/turn-orchestrator.js';
import { createApiRouter } from '../src/api/routes.js';
import { resolveSessionContextUsage } from '../src/runtime/compaction.js';
import {
  SessionQueueController,
  type QueueCapableSession,
} from '../src/runtime/message-queue.js';
import {
  SubagentTaskTracker,
  persistTaskSnapshotToDisk,
} from '../src/subagents/task-tracker.js';
import type { SubagentChatMessage, SubagentTaskSnapshot } from '../src/subagents/types.js';
import { createCharacterConfirmationForm } from '../src/vn/roster.js';
import { resolveWorkspacePaths } from '../src/vn/workspace-paths.js';

const PROVIDER_ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'ARK_API_KEY',
  'SILICONFLOW_API_KEY',
  'MINIMAX_API_KEY',
  'MOONSHOT_API_KEY',
  'DASHSCOPE_API_KEY',
  'OPENROUTER_API_KEY',
  'XAI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'PAPERCUP_HOME',
  'HOME',
  'USERPROFILE',
] as const;

async function withIsolatedEnv<T>(
  prefix: string,
  fn: (ctx: { root: string; home: string; ws: string; track: <S extends AgentService>(s: S) => S }) => Promise<T>
): Promise<T> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  const saved: Record<string, string | undefined> = {};
  for (const key of PROVIDER_ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PAPERCUP_HOME = path.join(home, '.papercup');

  const tracked: AgentService[] = [];
  const track = <S extends AgentService>(svc: S): S => {
    tracked.push(svc);
    return svc;
  };

  try {
    return await fn({ root, home, ws, track });
  } finally {
    for (const svc of tracked) {
      try {
        svc.disposeAllRuntimes();
      } catch {
        // Ignore cleanup errors
      }
    }
    for (const key of PROVIDER_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Ignore Windows transient locks
    }
  }
}

function makeSessionHeaderLine(id: string, cwd: string, timestamp = '2026-01-01T00:00:00.000Z'): string {
  return JSON.stringify({ type: 'session', version: 3, id, timestamp, cwd });
}

function makeUserMsgLine(id: string, parentId: string | null, text: string, ts: number): string {
  return JSON.stringify({
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
      timestamp: ts,
    },
  });
}

function makeAssistantMsgLine(
  id: string,
  parentId: string | null,
  text: string,
  ts: number,
  usage?: { input: number; output: number; totalTokens: number }
): string {
  return JSON.stringify({
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      api: 'openai-completions',
      provider: 'deepseek',
      model: 'deepseek-chat',
      usage: {
        input: usage?.input ?? 100,
        output: usage?.output ?? 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: usage?.totalTokens ?? 120,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: ts,
    },
  });
}

function makeSyntheticSubagentTask(overrides: Partial<SubagentTaskSnapshot> & { taskId: string }): SubagentTaskSnapshot {
  const messages: SubagentChatMessage[] = overrides.messages ?? [
    {
      id: `${overrides.taskId}-m0`,
      role: 'user',
      content: 'analyze',
      timestamp: '2026-01-01T00:00:00.000Z',
    },
    {
      id: `${overrides.taskId}-m1`,
      role: 'assistant',
      content: 'analysis complete',
      timestamp: '2026-01-01T00:00:01.000Z',
    },
  ];
  return {
    taskId: overrides.taskId,
    threadId: overrides.threadId ?? `thread-${overrides.taskId}`,
    sessionId: overrides.sessionId ?? 'sess-main-1',
    role: overrides.role ?? 'vn-reverser',
    interactive: overrides.interactive,
    status: overrides.status ?? 'completed',
    stage: overrides.stage ?? 'done',
    activityState: overrides.activityState ?? 'completed',
    isThinking: overrides.isThinking ?? false,
    startedAt: overrides.startedAt ?? '2026-01-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-01-01T00:00:02.000Z',
    endedAt: overrides.endedAt ?? '2026-01-01T00:00:02.000Z',
    durationMs: overrides.durationMs ?? 2000,
    model: overrides.model ?? 'faux/faux-1',
    toolCallCount: overrides.toolCallCount ?? 0,
    errorCount: overrides.errorCount ?? 0,
    artifactCount: overrides.artifactCount ?? 0,
    pivotWarningCount: overrides.pivotWarningCount ?? 0,
    consecutiveHypothesisFailures: overrides.consecutiveHypothesisFailures ?? 0,
    retryCount: overrides.retryCount ?? 0,
    usage: overrides.usage ?? { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
    taskPrompt: overrides.taskPrompt ?? 'inspect engine',
    maxConsecutiveFailures: overrides.maxConsecutiveFailures ?? 3,
    artifacts: overrides.artifacts ?? [],
    pivotWarnings: overrides.pivotWarnings ?? [],
    toolCalls: overrides.toolCalls ?? [],
    responsePreview: overrides.responsePreview ?? 'analysis complete',
    messages,
    ...(overrides.pendingQueueCount !== undefined ? { pendingQueueCount: overrides.pendingQueueCount } : {}),
    ...(overrides.pendingQueue !== undefined ? { pendingQueue: overrides.pendingQueue } : {}),
    ...(overrides.queuedCompaction !== undefined ? { queuedCompaction: overrides.queuedCompaction } : {}),
    ...(overrides.interruptKind !== undefined ? { interruptKind: overrides.interruptKind } : {}),
    ...(overrides.error !== undefined ? { error: overrides.error } : {}),
  };
}

function createFakeQueueSession(): {
  session: QueueCapableSession;
  steering: string[];
  followUp: string[];
  deliverNextFollowUp: () => string | undefined;
  deliverNextSteer: () => string | undefined;
} {
  const steering: string[] = [];
  const followUp: string[] = [];
  const session: QueueCapableSession = {
    async steer(text: string) {
      steering.push(text);
    },
    async followUp(text: string) {
      followUp.push(text);
    },
    clearQueue() {
      const snapshot = { steering: [...steering], followUp: [...followUp] };
      steering.length = 0;
      followUp.length = 0;
      return snapshot;
    },
    getSteeringMessages() {
      return [...steering];
    },
    getFollowUpMessages() {
      return [...followUp];
    },
  };
  return {
    session,
    steering,
    followUp,
    deliverNextFollowUp: () => followUp.shift(),
    deliverNextSteer: () => steering.shift(),
  };
}

/* ========================= Track 1: Main Lazy Init & Message Window Pagination ========================= */

describe('Track 1 — Main Conversation Lazy Init & Message Window Pagination', () => {
  it('sliceMessageWindow handles defaults, backward pagination, limit=0, MAX clamping, before=0, and minTailCount', () => {
    const items = Array.from({ length: 135 }, (_, i) => `m-${i}`);

    // Default limit = 60
    const page1 = sliceMessageWindow(items, { defaultLimit: DEFAULT_MESSAGE_WINDOW_LIMIT });
    assert.equal(page1.items.length, 60);
    assert.equal(page1.items[0], 'm-75');
    assert.equal(page1.items[59], 'm-134');
    assert.deepEqual(page1.window, { totalCount: 135, startIndex: 75, endIndex: 135, hasMore: true });

    // Backward page 2
    const page2 = sliceMessageWindow(items, {
      limit: 60,
      before: page1.window.startIndex,
      defaultLimit: DEFAULT_MESSAGE_WINDOW_LIMIT,
    });
    assert.equal(page2.items.length, 60);
    assert.equal(page2.items[0], 'm-15');
    assert.equal(page2.items[59], 'm-74');
    assert.deepEqual(page2.window, { totalCount: 135, startIndex: 15, endIndex: 75, hasMore: true });

    // Backward page 3 (reaches index 0)
    const page3 = sliceMessageWindow(items, {
      limit: 60,
      before: page2.window.startIndex,
      defaultLimit: DEFAULT_MESSAGE_WINDOW_LIMIT,
    });
    assert.equal(page3.items.length, 15);
    assert.equal(page3.items[0], 'm-0');
    assert.equal(page3.items[14], 'm-14');
    assert.deepEqual(page3.window, { totalCount: 135, startIndex: 0, endIndex: 15, hasMore: false });

    // Reassembled sequence equals original with zero gaps or duplicates
    assert.deepEqual([...page3.items, ...page2.items, ...page1.items], items);

    // limit = 0 -> full unlimited slice (zero-copy when whole list returned)
    const unlimited = sliceMessageWindow(items, { limit: 0, defaultLimit: DEFAULT_MESSAGE_WINDOW_LIMIT });
    assert.equal(unlimited.items, items, 'Zero-copy invariant: full window must return original array reference');
    assert.deepEqual(unlimited.window, { totalCount: 135, startIndex: 0, endIndex: 135, hasMore: false });

    // before = 0 -> empty result
    const beforeZero = sliceMessageWindow(items, { limit: 60, before: 0 });
    assert.deepEqual(beforeZero.items, []);
    assert.deepEqual(beforeZero.window, { totalCount: 135, startIndex: 0, endIndex: 0, hasMore: false });

    // limit > MAX_MESSAGE_WINDOW_LIMIT is clamped to 200
    const large = Array.from({ length: 250 }, (_, i) => `L-${i}`);
    const clamped = sliceMessageWindow(large, { limit: 999 });
    assert.equal(clamped.items.length, MAX_MESSAGE_WINDOW_LIMIT);
    assert.deepEqual(clamped.window, {
      totalCount: 250,
      startIndex: 50,
      endIndex: 250,
      hasMore: true,
    });

    // minTailCount extends tail window when `before` is omitted, but does not override explicit `before`
    const withTail = sliceMessageWindow(items, { limit: 2, minTailCount: 5 });
    assert.equal(withTail.items.length, 5);
    assert.deepEqual(withTail.window, { totalCount: 135, startIndex: 130, endIndex: 135, hasMore: true });

    const explicitBefore = sliceMessageWindow(items, { limit: 2, before: 50, minTailCount: 5 });
    assert.equal(explicitBefore.items.length, 2);
    assert.deepEqual(explicitBefore.window, { totalCount: 135, startIndex: 48, endIndex: 50, hasMore: true });
  });

  it('resolveSessionContextUsage supports fallbackContextWindow when currentSession is null (lazy init)', () => {
    const sm = SessionManager.inMemory('/tmp/ws-lazy');
    sm.appendMessage({
      role: 'user',
      content: [{ type: 'text', text: 'hello lazy context usage' }],
      timestamp: 1700000001000,
    } as any);
    sm.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'response from persisted history' }],
      api: 'openai-completions',
      provider: 'deepseek',
      model: 'deepseek-chat',
      usage: {
        input: 4200,
        output: 300,
        cacheRead: 500,
        cacheWrite: 0,
        totalTokens: 5000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 1700000002000,
    } as any);

    // Without session and without fallbackContextWindow -> null
    assert.equal(resolveSessionContextUsage(null, 'main', { sessionManager: sm }), null);

    // With fallbackContextWindow -> non-null contextUsage computed from sessionManager
    const resolved = resolveSessionContextUsage(null, 'main', {
      sessionManager: sm,
      modelId: 'deepseek-chat',
      fallbackContextWindow: 128_000,
    });
    assert.ok(resolved !== null, 'Expected non-null contextUsage via fallbackContextWindow');
    assert.equal(resolved!.contextWindow, 128_000);
    assert.ok(
      typeof resolved!.tokens === 'number' && resolved!.tokens >= 5000,
      `Expected tokens >= 5000 from latest assistant usage, got ${JSON.stringify(resolved)}`
    );
    assert.ok(typeof resolved!.percent === 'number' && resolved!.percent > 0);
  });

  it('read-only & switch HTTP endpoints keep currentSession === null, still expose contextUsage, and paginate history accurately', async () => {
    await withIsolatedEnv('papercup-track1-lazy-', async ({ ws, track }) => {
      const papercupHome = process.env.PAPERCUP_HOME!;
      fs.mkdirSync(papercupHome, { recursive: true });
      // Seed stored provider auth so displayModel has a known contextWindow on cold start
      fs.writeFileSync(
        path.join(papercupHome, 'auth.json'),
        JSON.stringify(
          {
            activeProvider: 'deepseek',
            preferredModel: 'deepseek/deepseek-chat',
            providers: {
              deepseek: {
                apiKey: 'sk-test-lazy-deepseek-placeholder-1234',
                liveModels: [
                  {
                    id: 'deepseek-chat',
                    name: 'DeepSeek Chat',
                    reasoning: false,
                    input: ['text'],
                    contextWindow: 128_000,
                    maxTokens: 8192,
                  },
                ],
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      const svc = track(new AgentService(ws, { sessionMode: 'persist' }));
      const sessionDir: string = (svc as any).resolveSessionDir(ws);
      fs.mkdirSync(sessionDir, { recursive: true });

      // Seed Session 1 with 140 messages (70 user/assistant pairs) & Session 2 with 2 messages
      const sid1 = 'lazy-sess-140';
      const sid2 = 'lazy-sess-2';
      const lines1: string[] = [makeSessionHeaderLine(sid1, ws, '2026-01-01T00:00:00.000Z')];
      let prevId: string | null = null;
      const baseTs = 1700010000000;
      for (let pair = 0; pair < 70; pair++) {
        const uId = `u-${pair}`;
        const aId = `a-${pair}`;
        lines1.push(makeUserMsgLine(uId, prevId, `user-msg-${pair * 2}`, baseTs + pair * 2000));
        lines1.push(
          makeAssistantMsgLine(aId, uId, `assistant-msg-${pair * 2 + 1}`, baseTs + pair * 2000 + 500, {
            input: 1000 + pair * 10,
            output: 50,
            totalTokens: 1050 + pair * 10,
          })
        );
        prevId = aId;
      }
      const lines2 = [
        makeSessionHeaderLine(sid2, ws, '2026-01-01T00:00:01.000Z'),
        makeUserMsgLine('u2-0', null, 'second session message', baseTs - 10_000),
        makeAssistantMsgLine('a2-0', 'u2-0', 'second session reply', baseTs - 9_000),
      ];
      const f2Path = path.join(sessionDir, `2026-01-01T00-00-01_${sid2}.jsonl`);
      const f1Path = path.join(sessionDir, `2026-01-01T00-00-02_${sid1}.jsonl`);
      fs.writeFileSync(f2Path, `${lines2.join('\n')}\n`, 'utf8');
      fs.writeFileSync(f1Path, `${lines1.join('\n')}\n`, 'utf8');
      const older = new Date(Date.now() - 10_000);
      const newer = new Date(Date.now() - 1_000);
      fs.utimesSync(f2Path, older, older);
      fs.utimesSync(f1Path, newer, newer);

      // Brand-new cold AgentService instance
      const coldSvc = track(new AgentService(ws, { sessionMode: 'persist' }));
      const app = createApiRouter(coldSvc);
      const rt = (coldSvc as any).getActiveRuntime();

      assert.equal(rt.currentSession, null, 'Fresh runtime must start with currentSession === null');

      // 1) GET /api/session/history (default limit=60) -> lazy (currentSession stays null) + non-null contextUsage
      const histPage1Res = await app.request('/api/session/history');
      assert.equal(histPage1Res.status, 200);
      const histPage1 = await histPage1Res.json();
      assert.equal(rt.currentSession, null, 'GET /api/session/history must NOT call initSession()');
      assert.equal(histPage1.sessionId, sid1);
      assert.equal(histPage1.messages.length, 60);
      assert.deepEqual(histPage1.messageWindow, {
        totalCount: 140,
        startIndex: 80,
        endIndex: 140,
        hasMore: true,
      });
      assert.equal(histPage1.messages[0].content, 'user-msg-80');
      assert.equal(histPage1.messages[59].content, 'assistant-msg-139');
      assert.ok(
        histPage1.tokenUsage?.contextUsage && histPage1.tokenUsage.contextUsage.contextWindow === 128_000,
        `Expected non-null lazy contextUsage with contextWindow=128000, got ${JSON.stringify(histPage1.tokenUsage?.contextUsage)}`
      );
      assert.ok(
        typeof histPage1.tokenUsage.contextUsage.tokens === 'number' && histPage1.tokenUsage.contextUsage.tokens > 0,
        `Expected computed tokens > 0 in lazy contextUsage, got ${JSON.stringify(histPage1.tokenUsage?.contextUsage)}`
      );

      // 2) Backward multi-page HTTP pagination
      const histPage2 = await (await app.request('/api/session/history?limit=50&before=80')).json();
      assert.equal(rt.currentSession, null);
      assert.equal(histPage2.messages.length, 50);
      assert.deepEqual(histPage2.messageWindow, { totalCount: 140, startIndex: 30, endIndex: 80, hasMore: true });
      assert.equal(histPage2.messages[0].content, 'user-msg-30');
      assert.equal(histPage2.messages[49].content, 'assistant-msg-79');

      const histPage3 = await (await app.request('/api/session/history?limit=50&before=30')).json();
      assert.equal(rt.currentSession, null);
      assert.equal(histPage3.messages.length, 30);
      assert.deepEqual(histPage3.messageWindow, { totalCount: 140, startIndex: 0, endIndex: 30, hasMore: false });
      assert.equal(histPage3.messages[0].content, 'user-msg-0');
      assert.equal(histPage3.messages[29].content, 'assistant-msg-29');

      // Concatenating all 3 pages equals full history with zero duplicates/gaps
      const combined = [...histPage3.messages, ...histPage2.messages, ...histPage1.messages];
      assert.equal(combined.length, 140);
      assert.equal(new Set(combined.map((m: any) => m.id)).size, 140);

      // 3) limit=0 returns full 140 messages while staying lazy
      const histFull = await (await app.request('/api/session/history?limit=0')).json();
      assert.equal(rt.currentSession, null);
      assert.equal(histFull.messages.length, 140);
      assert.deepEqual(histFull.messageWindow, { totalCount: 140, startIndex: 0, endIndex: 140, hasMore: false });

      // 4) Other read-only & switch endpoints MUST all keep currentSession === null
      const sessionsRes = await app.request('/api/sessions');
      assert.equal(sessionsRes.status, 200);
      assert.equal(rt.currentSession, null, 'GET /api/sessions must keep currentSession === null');

      const modelsRes = await app.request('/api/models');
      assert.equal(modelsRes.status, 200);
      assert.equal(rt.currentSession, null, 'GET /api/models must keep currentSession === null');

      const selectRes = await app.request('/api/sessions/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid2 }),
      });
      assert.equal(selectRes.status, 200);
      assert.equal((await selectRes.json()).sessionId, sid2);
      assert.equal(rt.currentSession, null, 'POST /api/sessions/select must keep currentSession === null');

      const openRes = await app.request('/api/workspaces/open-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: ws, sessionId: sid1 }),
      });
      assert.equal(openRes.status, 200);
      assert.equal((await openRes.json()).session?.sessionId, sid1);
      assert.equal(rt.currentSession, null, 'POST /api/workspaces/open-session must keep currentSession === null');

      const newRes = await app.request('/api/session/new', { method: 'POST' });
      assert.equal(newRes.status, 200);
      assert.equal(rt.currentSession, null, 'POST /api/session/new must keep currentSession === null');

      const delRes = await app.request('/api/sessions/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid2 }),
      });
      assert.equal(delRes.status, 200);
      assert.equal(rt.currentSession, null, 'POST /api/sessions/delete must keep currentSession === null');

      // 5) selectModel() lazily initializes currentSession
      const selModelRes = await app.request('/api/models/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek/deepseek-chat' }),
      });
      assert.equal(selModelRes.status, 200);
      assert.ok(rt.currentSession !== null, 'POST /api/models/select must lazily instantiate currentSession');
    });
  });

  it('startTurn() lazily initializes currentSession on first turn after cold read-only history load', async () => {
    await withIsolatedEnv('papercup-track1-turn-', async ({ ws, track }) => {
      const svc = track(new AgentService(ws, { sessionMode: 'memory' }));
      const rt = (svc as any).getActiveRuntime();

      const hist = await svc.getSessionHistory();
      assert.equal(hist.messages.length, 0);
      assert.equal(rt.currentSession, null, 'getSessionHistory must leave currentSession null');

      // Verify startTurn triggers lazy initSession (even before streaming finishes)
      const faux = createFauxCore({ tokensPerSecond: 100_000 });
      faux.setResponses([() => fauxAssistantMessage('lazy turn ok')]);
      const origInit = rt.initSession.bind(rt);
      let initCalls = 0;
      rt.initSession = async () => {
        initCalls += 1;
        await origInit();
        if (rt.currentSession) {
          rt.currentSession.agent.state.model = faux.getModel();
          rt.currentSession.agent.streamFunction = faux.streamSimple;
          rt.currentSession._modelRuntime.hasConfiguredAuth = () => true;
        }
      };

      await svc.executeTurn('first lazy turn');
      assert.ok(initCalls >= 1, 'First turn must trigger lazy initSession');
      assert.ok(rt.currentSession !== null, 'currentSession must be instantiated after first turn');
      const histAfter1 = await svc.getSessionHistory();
      assert.equal(histAfter1.messages.length, 2);
      assert.equal(histAfter1.messages[1].content, 'lazy turn ok');
      // Regression guard: repeated getSessionHistory() after turn finishes must NOT wipe tokenUsage.currentTurn
      assert.ok(
        histAfter1.tokenUsage.currentTurn.totalTokens > 0,
        `Expected currentTurn.totalTokens > 0 after turn, got ${JSON.stringify(histAfter1.tokenUsage.currentTurn)}`
      );
      const histAfter2 = await svc.getSessionHistory();
      assert.equal(
        histAfter2.tokenUsage.currentTurn.totalTokens,
        histAfter1.tokenUsage.currentTurn.totalTokens,
        'Repeated getSessionHistory() must preserve currentTurn token usage'
      );
    });
  });
});

/* ========================= Track 2: Subagent Summary Index & Detail Pagination ========================= */

describe('Track 2 — Subagent Persistent Summary Index & Detail Pagination', () => {
  it('builds .subagent-index.v1.json, hits cache on cold start with ZERO task JSON reads, normalizes dynamic state, and self-heals modified/deleted/corrupt entries', async () => {
    await withIsolatedEnv('papercup-track2-index-', async ({ ws }) => {
      const tasksDir = resolveWorkspacePaths(ws).subagentTasksDir;
      const indexPath = path.join(tasksDir, '.subagent-index.v1.json');

      const completedSnap = makeSyntheticSubagentTask({
        taskId: 'sub-done-1',
        role: 'vn-reverser',
        status: 'completed',
        stage: 'verified',
        startedAt: '2026-01-01T00:00:03.000Z',
        responsePreview: 'initial summary',
      });
      const staleRunningSnap = makeSyntheticSubagentTask({
        taskId: 'sub-stale-2',
        role: 'vn-reverser',
        status: 'running',
        stage: 'inspecting',
        activityState: 'compacting',
        pendingQueueCount: 2,
        startedAt: '2026-01-01T00:00:02.000Z',
        endedAt: undefined,
      });
      const translatorSnap = makeSyntheticSubagentTask({
        taskId: 'sub-trans-3',
        role: 'translator',
        interactive: undefined,
        status: 'completed',
        stage: 'translated',
        startedAt: '2026-01-01T00:00:01.000Z',
      });

      // 1) persistTaskSnapshotToDisk updates .subagent-index.v1.json for terminal tasks, not running ones
      persistTaskSnapshotToDisk(ws, completedSnap);
      persistTaskSnapshotToDisk(ws, staleRunningSnap);
      persistTaskSnapshotToDisk(ws, translatorSnap);

      assert.equal(fs.existsSync(indexPath), true, '.subagent-index.v1.json must be created on terminal persist');
      const idxAfterPersist = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      assert.equal(idxAfterPersist.version, 1);
      assert.ok(idxAfterPersist.entries['sub-done-1.json'], 'completed task must be indexed immediately');
      assert.ok(idxAfterPersist.entries['sub-trans-3.json'], 'completed translator task must be indexed immediately');
      assert.equal(
        idxAfterPersist.entries['sub-stale-2.json'],
        undefined,
        'in-progress running task must NOT be eagerly indexed during persistTaskSnapshotToDisk'
      );

      // 2) Cold listTasks() normalizes stale running -> error and indexes remaining disk files
      const resumableSet = new Set<string>(['sub-done-1']);
      const tracker1 = new SubagentTaskTracker();
      tracker1.setResumableCheck((id) => resumableSet.has(id));
      const list1 = tracker1.listTasks(ws);
      assert.equal(list1.length, 3);
      assert.deepEqual(
        list1.map((t) => t.taskId),
        ['sub-done-1', 'sub-stale-2', 'sub-trans-3']
      );

      const doneItem = list1.find((t) => t.taskId === 'sub-done-1')!;
      assert.equal(doneItem.status, 'completed');
      assert.equal(doneItem.resumable, true);
      assert.equal(doneItem.interactive, true);

      const staleItem = list1.find((t) => t.taskId === 'sub-stale-2')!;
      assert.equal(staleItem.status, 'error', 'Stale running task without active run must normalize to error');
      assert.equal(staleItem.interruptKind, 'aborted');
      assert.equal(staleItem.activityState, 'unknown');
      assert.equal(staleItem.pendingQueueCount, undefined);

      const transItem = list1.find((t) => t.taskId === 'sub-trans-3')!;
      assert.equal(transItem.interactive, false, 'Translator tasks default to interactive=false');

      const idxAfterList1 = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      assert.ok(idxAfterList1.entries['sub-stale-2.json'], 'listTasks must incrementally index unindexed disk files');

      // 3) Cold-start cache hit on a brand-new SubagentTaskTracker MUST NOT read any <taskId>.json files!
      resumableSet.clear();
      resumableSet.add('sub-stale-2');
      const coldTracker = new SubagentTaskTracker();
      coldTracker.setResumableCheck((id) => resumableSet.has(id));
      const readPaths: string[] = [];
      const origReadFileSync = fs.readFileSync;
      (fs as any).readFileSync = function spyReadFileSync(filePath: any, ...rest: any[]) {
        if (typeof filePath === 'string') readPaths.push(filePath);
        return (origReadFileSync as any).call(this, filePath, ...rest);
      };
      let coldList: ReturnType<SubagentTaskTracker['listTasks']>;
      try {
        coldList = coldTracker.listTasks(ws);
      } finally {
        (fs as any).readFileSync = origReadFileSync;
      }

      assert.equal(coldList.length, 3);
      const taskFileReads = readPaths.filter((p) => {
        const base = path.basename(p);
        return base.endsWith('.json') && base !== '.subagent-index.v1.json';
      });
      assert.deepEqual(
        taskFileReads,
        [],
        `Cold-start index hit MUST make zero reads of task JSON files, got reads: ${JSON.stringify(taskFileReads)}`
      );
      assert.ok(
        readPaths.some((p) => path.basename(p) === '.subagent-index.v1.json'),
        'Cold-start tracker must read .subagent-index.v1.json'
      );
      // Dynamic fields (resumable, stale running normalization) must still recompute accurately on index hit
      assert.equal(coldList.find((t) => t.taskId === 'sub-done-1')?.resumable, false);
      assert.equal(coldList.find((t) => t.taskId === 'sub-stale-2')?.resumable, true);
      assert.equal(coldList.find((t) => t.taskId === 'sub-stale-2')?.status, 'error');

      // 4) Self-healing: modified task file -> ONLY modified task is re-read, index updated
      const donePath = path.join(tasksDir, 'sub-done-1.json');
      const modifiedSnap = {
        ...completedSnap,
        stage: 're-verified-updated',
        responsePreview: 'updated summary with different byte length',
      };
      fs.writeFileSync(donePath, JSON.stringify(modifiedSnap), 'utf8');
      const futureTime = new Date(Date.now() + 5000);
      fs.utimesSync(donePath, futureTime, futureTime);

      const modTracker = new SubagentTaskTracker();
      const modReadPaths: string[] = [];
      (fs as any).readFileSync = function spyReadMod(filePath: any, ...rest: any[]) {
        if (typeof filePath === 'string') modReadPaths.push(filePath);
        return (origReadFileSync as any).call(this, filePath, ...rest);
      };
      let modList: ReturnType<SubagentTaskTracker['listTasks']>;
      try {
        modList = modTracker.listTasks(ws);
      } finally {
        (fs as any).readFileSync = origReadFileSync;
      }
      assert.equal(modList.find((t) => t.taskId === 'sub-done-1')?.stage, 're-verified-updated');
      const modTaskReads = modReadPaths
        .map((p) => path.basename(p))
        .filter((b) => b.endsWith('.json') && b !== '.subagent-index.v1.json');
      assert.deepEqual(
        modTaskReads,
        ['sub-done-1.json'],
        `Only modified task JSON should be re-read, got: ${JSON.stringify(modTaskReads)}`
      );

      // 5) Self-healing: deleted task file is removed from results & pruned from .subagent-index.v1.json
      fs.unlinkSync(path.join(tasksDir, 'sub-trans-3.json'));
      const afterDelList = modTracker.listTasks(ws);
      assert.equal(afterDelList.length, 2);
      assert.equal(afterDelList.some((t) => t.taskId === 'sub-trans-3'), false);
      const idxAfterDel = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      assert.equal(idxAfterDel.entries['sub-trans-3.json'], undefined, 'Deleted task must be pruned from index');

      // 6) Self-healing: corrupt index file + corrupt individual task JSON
      fs.writeFileSync(indexPath, '{corrupted json!!!', 'utf8');
      fs.writeFileSync(path.join(tasksDir, 'broken-task.json'), '{truncated', 'utf8');

      const healTracker = new SubagentTaskTracker();
      const healedList = healTracker.listTasks(ws);
      assert.equal(healedList.length, 2, 'Corrupt index & broken task JSON must heal gracefully to remaining 2 valid tasks');
      const healedIdx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      assert.equal(healedIdx.version, 1);
      assert.ok(healedIdx.entries['sub-done-1.json']);
      assert.ok(healedIdx.entries['sub-stale-2.json']);
      assert.equal(healedIdx.entries['broken-task.json'], undefined);
    });
  });

  it('paginates subagent detail messages via getTask and HTTP GET /api/subagents/tasks/:taskId without poisoning full internal reads', async () => {
    await withIsolatedEnv('papercup-track2-page-', async ({ ws, track }) => {
      const taskId = 'sub-paginated-85';
      const messages: SubagentChatMessage[] = Array.from({ length: 85 }, (_, i) => ({
        id: `sub-m-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `subagent-message-${i}`,
        timestamp: new Date(1700020000000 + i * 1000).toISOString(),
      }));
      const snap = makeSyntheticSubagentTask({ taskId, messages });
      persistTaskSnapshotToDisk(ws, snap);

      // Direct SubagentTaskTracker contract
      const tracker = new SubagentTaskTracker();
      const fullDirect = tracker.getTask(ws, taskId);
      assert.ok(fullDirect);
      assert.equal(fullDirect!.messages?.length, 85, 'Internal getTask without options must return all messages');
      assert.deepEqual(fullDirect!.messageWindow, {
        totalCount: 85,
        startIndex: 0,
        endIndex: 85,
        hasMore: false,
      });

      const win1 = tracker.getTask(ws, taskId, { limit: 25 });
      assert.equal(win1?.messages?.length, 25);
      assert.equal(win1?.messages?.[0].content, 'subagent-message-60');
      assert.equal(win1?.messages?.[24].content, 'subagent-message-84');
      assert.deepEqual(win1?.messageWindow, { totalCount: 85, startIndex: 60, endIndex: 85, hasMore: true });

      const win2 = tracker.getTask(ws, taskId, { limit: 25, before: 60 });
      assert.equal(win2?.messages?.length, 25);
      assert.equal(win2?.messages?.[0].content, 'subagent-message-35');
      assert.equal(win2?.messages?.[24].content, 'subagent-message-59');
      assert.deepEqual(win2?.messageWindow, { totalCount: 85, startIndex: 35, endIndex: 60, hasMore: true });

      const winFull = tracker.getTask(ws, taskId, { limit: 0 });
      assert.equal(winFull?.messages?.length, 85);
      assert.deepEqual(winFull?.messageWindow, { totalCount: 85, startIndex: 0, endIndex: 85, hasMore: false });

      // HTTP endpoint contract: default limit=60, backward pagination, limit=0, and internal full read safety
      const svc = track(new AgentService(ws, { sessionMode: 'persist' }));
      const app = createApiRouter(svc);

      const httpDefaultRes = await app.request(`/api/subagents/tasks/${encodeURIComponent(taskId)}`);
      assert.equal(httpDefaultRes.status, 200);
      const httpDefault = await httpDefaultRes.json();
      assert.equal(httpDefault.messages.length, DEFAULT_MESSAGE_WINDOW_LIMIT);
      assert.equal(httpDefault.messages[0].content, 'subagent-message-25');
      assert.equal(httpDefault.messages[59].content, 'subagent-message-84');
      assert.deepEqual(httpDefault.messageWindow, {
        totalCount: 85,
        startIndex: 25,
        endIndex: 85,
        hasMore: true,
      });

      const httpEarlierRes = await app.request(`/api/subagents/tasks/${encodeURIComponent(taskId)}?limit=30&before=25`);
      assert.equal(httpEarlierRes.status, 200);
      const httpEarlier = await httpEarlierRes.json();
      assert.equal(httpEarlier.messages.length, 25);
      assert.equal(httpEarlier.messages[0].content, 'subagent-message-0');
      assert.equal(httpEarlier.messages[24].content, 'subagent-message-24');
      assert.deepEqual(httpEarlier.messageWindow, {
        totalCount: 85,
        startIndex: 0,
        endIndex: 25,
        hasMore: false,
      });

      const httpFullRes = await app.request(`/api/subagents/tasks/${encodeURIComponent(taskId)}?limit=0`);
      assert.equal(httpFullRes.status, 200);
      const httpFull = await httpFullRes.json();
      assert.equal(httpFull.messages.length, 85);
      assert.deepEqual(httpFull.messageWindow, { totalCount: 85, startIndex: 0, endIndex: 85, hasMore: false });

      // Windowed HTTP queries MUST NOT poison internal full-message getSubagentTask()
      const rt = (svc as any).getActiveRuntime();
      const internalAfterWindow = rt.getSubagentTask(taskId);
      assert.equal(internalAfterWindow?.messages?.length, 85);
    });
  });
});

/* ========================= Track 3: Character Roster Form Streaming Auto-Continue ========================= */

describe('Track 3 — SessionQueueController.upsertByTag & Character Form Streaming Auto-Continue', () => {
  it('SessionQueueController.upsertByTag inserts, replaces in-place preserving mode & position, honors insertIfMissing=false, and never mutates delivered items', async () => {
    const controller = new SessionQueueController();
    const fake = createFakeQueueSession();

    // Validation guards
    await assert.rejects(() => controller.upsertByTag(fake.session, '   ', 'hello', 'followUp'));
    await assert.rejects(() => controller.upsertByTag(fake.session, 'tag-1', '   ', 'followUp'));

    // insertIfMissing: false when absent -> noop
    const missNoInsert = await controller.upsertByTag(fake.session, 'chat_form:f1', 'v0', 'followUp', undefined, {
      insertIfMissing: false,
    });
    assert.equal(missNoInsert.item, null);
    assert.equal(missNoInsert.replaced, false);
    assert.equal(missNoInsert.queue.followUp.length, 0);

    // Insert new tagged followUp item
    const ins1 = await controller.upsertByTag(fake.session, 'chat_form:f1', 'v1', 'followUp');
    assert.equal(ins1.replaced, false);
    assert.ok(ins1.item);
    assert.equal(ins1.item!.tag, 'chat_form:f1');
    assert.equal(ins1.item!.mode, 'followUp');
    assert.equal(ins1.item!.text, 'v1');
    const originalId = ins1.item!.id;

    // Enqueue a second followUp after f1 AND a tagged steer item
    await controller.enqueue(fake.session, 'after-f1', 'followUp');
    const steerIns = await controller.enqueue(fake.session, 'steer-v1', 'steer', undefined, 'steer-tag');
    assert.equal(steerIns.item.tag, 'steer-tag');
    assert.deepEqual(fake.followUp, ['v1', 'after-f1']);
    assert.deepEqual(fake.steering, ['steer-v1']);

    // Replace chat_form:f1 in-place -> preserves id, mode, and index 0 before 'after-f1'
    const rep1 = await controller.upsertByTag(fake.session, 'chat_form:f1', 'v2', 'followUp');
    assert.equal(rep1.replaced, true);
    assert.equal(rep1.item?.id, originalId);
    assert.equal(rep1.item?.mode, 'followUp');
    assert.equal(rep1.item?.text, 'v2');
    assert.deepEqual(fake.followUp, ['v2', 'after-f1']);
    assert.deepEqual(
      rep1.queue.followUp.map((i) => i.text),
      ['v2', 'after-f1']
    );

    // Replace existing steer-tagged item (even if called with mode='followUp') -> preserves steer mode & list position
    const repSteer = await controller.upsertByTag(fake.session, 'steer-tag', 'steer-v2', 'followUp', undefined, {
      insertIfMissing: false,
    });
    assert.equal(repSteer.replaced, true);
    assert.equal(repSteer.item?.mode, 'steer');
    assert.equal(repSteer.item?.text, 'steer-v2');
    assert.deepEqual(fake.steering, ['steer-v2']);
    assert.deepEqual(fake.followUp, ['v2', 'after-f1']);

    // Simulate session delivering 'v2' (popped from underlying session queue)
    const delivered = fake.deliverNextFollowUp();
    assert.equal(delivered, 'v2');

    // upsertByTag with insertIfMissing=false MUST NOT touch the already-delivered item or re-insert
    const afterDeliveredNoInsert = await controller.upsertByTag(
      fake.session,
      'chat_form:f1',
      'v3-too-late',
      'followUp',
      undefined,
      { insertIfMissing: false }
    );
    assert.equal(afterDeliveredNoInsert.item, null);
    assert.equal(afterDeliveredNoInsert.replaced, false);
    assert.deepEqual(fake.followUp, ['after-f1']);

    // upsertByTag with insertIfMissing=true appends a fresh entry after 'after-f1' instead of mutating delivered item
    const afterDeliveredInsert = await controller.upsertByTag(fake.session, 'chat_form:f1', 'v4-fresh', 'followUp', undefined, {
      insertIfMissing: true,
    });
    assert.equal(afterDeliveredInsert.replaced, false);
    assert.ok(afterDeliveredInsert.item && afterDeliveredInsert.item.id !== originalId);
    assert.deepEqual(fake.followUp, ['after-f1', 'v4-fresh']);
  });

  it('submitCharacterForm handles idle immediate start, active-turn followUp queueing + in-place deduped updates, autoContinue=false no-queue, and non-main-busy deferredReason without 409', async () => {
    await withIsolatedEnv('papercup-track3-forms-', async ({ ws, track }) => {
      const svc = track(new AgentService(ws, { sessionMode: 'memory' }));
      await svc.initSession();
      const rt = (svc as any).getActiveRuntime();
      const sess = (svc as any).currentSession;

      const faux = createFauxCore({ tokensPerSecond: 100_000 });
      sess.agent.state.model = faux.getModel();
      sess.agent.streamFunction = faux.streamSimple;
      sess._modelRuntime.hasConfiguredAuth = () => true;

      const waitUntil = async (cond: () => boolean, label: string, timeoutMs = 8000) => {
        const start = Date.now();
        while (!cond()) {
          if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${label}`);
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      const extractUserText = (ctx: any): string => {
        const lastUser = [...ctx.messages].reverse().find((m: any) => m.role === 'user');
        if (!lastUser) return '';
        if (typeof lastUser.content === 'string') return lastUser.content;
        if (Array.isArray(lastUser.content)) {
          return lastUser.content.map((p: any) => String(p?.text || '')).join('\n');
        }
        return '';
      };

      // (a) Idle state + autoContinue: true -> starts turn immediately (startedTurn: true)
      const idleForm = createCharacterConfirmationForm(ws, {
        title: '空闲提交测试',
        characters: [{ sourceName: 'アリス', defaultTarget: '爱丽丝', gender: 'female' }],
      });
      let idleTurnPrompt = '';
      faux.setResponses([
        (ctx) => {
          idleTurnPrompt = extractUserText(ctx);
          return fauxAssistantMessage('空闲自动续传完成');
        },
      ]);

      const idleSubmit = await svc.submitCharacterForm(idleForm.formId, {
        autoContinue: true,
        items: [{ sourceName: 'アリス', targetName: '艾莉丝' }],
      });
      assert.equal(idleSubmit.startedTurn, true);
      assert.equal(Boolean(idleSubmit.queuedTurn), false);
      assert.equal(Boolean(idleSubmit.replacedQueuedItem), false);
      assert.equal(idleSubmit.deferredReason, undefined);
      assert.equal(idleSubmit.form.status, 'submitted');
      assert.equal(idleSubmit.roster.status, 'locked');

      await waitUntil(() => !svc.isBusy() && idleTurnPrompt.length > 0, 'idle auto-continue turn');
      assert.ok(idleTurnPrompt.includes('アリス → 艾莉丝'), idleTurnPrompt);

      // (b) Active main turn + autoContinue: true -> queues followUp tagged chat_form:<formId>,
      //     repeated submit & autoContinue: false re-edit update in-place (replacedQueuedItem: true),
      //     and ONLY ONE follow-up turn executes automatically with the latest names!
      const streamForm = createCharacterConfirmationForm(ws, {
        title: '流式提交测试',
        characters: [{ sourceName: 'ミユ', defaultTarget: '美优', gender: 'female' }],
      });
      const queueEvents: any[] = [];
      svc.on('agent_event', (ev: any) => {
        if (ev?.type === 'turn_queue_updated') queueEvents.push(ev.data);
      });

      let notifyRunning!: () => void;
      const runningStarted = new Promise<void>((r) => (notifyRunning = r));
      let releaseRunning!: () => void;
      const runningGate = new Promise<void>((r) => (releaseRunning = r));
      const followUpPrompts: string[] = [];

      faux.setResponses([
        async () => {
          notifyRunning();
          await runningGate;
          return fauxAssistantMessage('主对话流式回答结束');
        },
        (ctx) => {
          followUpPrompts.push(extractUserText(ctx));
          return fauxAssistantMessage('已按最新锁定译名自动继续翻译');
        },
      ]);

      const activeTurnPromise = svc.executeTurn('正在流式回复中');
      await runningStarted;

      // 1st submit (autoContinue: true) -> queues followUp
      const q1 = await svc.submitCharacterForm(streamForm.formId, {
        autoContinue: true,
        items: [{ sourceName: 'ミユ', targetName: '美优初版' }],
      });
      assert.equal(q1.startedTurn, false);
      assert.equal(q1.queuedTurn, true);
      assert.equal(Boolean(q1.replacedQueuedItem), false);
      assert.equal(q1.form.status, 'submitted');
      assert.equal(q1.roster.status, 'locked');
      assert.equal(rt.turnOrchestrator.getMainQueueState().followUp.length, 1);
      assert.equal(rt.turnOrchestrator.getMainQueueState().followUp[0].tag, `chat_form:${streamForm.formId}`);

      // 2nd submit (repeated autoContinue: true) -> replaces in-place without duplicating
      const q2 = await svc.submitCharacterForm(streamForm.formId, {
        autoContinue: true,
        items: [{ sourceName: 'ミユ', targetName: '美优二版' }],
      });
      assert.equal(q2.startedTurn, false);
      assert.equal(q2.queuedTurn, true);
      assert.equal(q2.replacedQueuedItem, true);
      assert.equal(rt.turnOrchestrator.getMainQueueState().followUp.length, 1);

      // 3rd submit (autoContinue: false re-edit while queued) -> refreshes queued prompt in-place
      const q3 = await svc.submitCharacterForm(streamForm.formId, {
        autoContinue: false,
        items: [{ sourceName: 'ミユ', targetName: '美优终版' }],
      });
      assert.equal(q3.startedTurn, false);
      assert.equal(q3.queuedTurn, true);
      assert.equal(q3.replacedQueuedItem, true);
      assert.equal(rt.turnOrchestrator.getMainQueueState().followUp.length, 1);
      assert.ok(queueEvents.length >= 3, 'Expected turn_queue_updated events on insert & in-place updates');

      // Release main turn -> single follow-up turn runs automatically with '美优终版'
      releaseRunning();
      await activeTurnPromise;

      assert.equal(followUpPrompts.length, 1, `Expected exactly 1 follow-up turn, got ${followUpPrompts.length}`);
      assert.ok(followUpPrompts[0].includes('ミユ → 美优终版'), followUpPrompts[0]);
      assert.equal(followUpPrompts[0].includes('美优初版'), false, 'Stale initial name must be replaced');
      assert.equal(followUpPrompts[0].includes('美优二版'), false, 'Stale second name must be replaced');

      // (c) Active main turn + autoContinue: false when form is NOT in queue -> saves without enqueuing
      const saveOnlyForm = createCharacterConfirmationForm(ws, {
        title: '流式仅保存测试',
        characters: [{ sourceName: 'ケン', defaultTarget: '健', gender: 'male' }],
      });
      let notifyRunning2!: () => void;
      const runningStarted2 = new Promise<void>((r) => (notifyRunning2 = r));
      let releaseRunning2!: () => void;
      const runningGate2 = new Promise<void>((r) => (releaseRunning2 = r));
      faux.setResponses([
        async () => {
          notifyRunning2();
          await runningGate2;
          return fauxAssistantMessage('仅保存测试主轮结束');
        },
      ]);
      const turn2Promise = svc.executeTurn('流式仅保存测试');
      await runningStarted2;

      const saveOnlyRes = await svc.submitCharacterForm(saveOnlyForm.formId, {
        autoContinue: false,
        items: [{ sourceName: 'ケン', targetName: '阿健' }],
      });
      assert.equal(saveOnlyRes.startedTurn, false);
      assert.equal(Boolean(saveOnlyRes.queuedTurn), false);
      assert.equal(Boolean(saveOnlyRes.replacedQueuedItem), false);
      assert.equal(saveOnlyRes.form.status, 'submitted');
      assert.equal(rt.turnOrchestrator.getMainQueueState().followUp.length, 0);

      releaseRunning2();
      await turn2Promise;

      // (d) Other busy states (isCompacting, activeDirectSubagentTaskId) -> saves & locks without 409, returns deferredReason
      const compactForm = createCharacterConfirmationForm(ws, {
        title: '压缩期间提交测试',
        characters: [{ sourceName: 'ユイ', defaultTarget: '由衣', gender: 'female' }],
      });
      rt.turnOrchestrator.isCompacting = true;
      try {
        const compactRes = await svc.submitCharacterForm(compactForm.formId, {
          autoContinue: true,
          items: [{ sourceName: 'ユイ', targetName: '结衣' }],
        });
        assert.equal(compactRes.startedTurn, false);
        assert.equal(Boolean(compactRes.queuedTurn), false);
        assert.equal(compactRes.form.status, 'submitted');
        assert.equal(compactRes.roster.status, 'locked');
        assert.ok(
          typeof compactRes.deferredReason === 'string' && compactRes.deferredReason.includes('压缩'),
          `Expected compaction deferredReason, got ${JSON.stringify(compactRes)}`
        );
      } finally {
        rt.turnOrchestrator.isCompacting = false;
      }

      const subDirectForm = createCharacterConfirmationForm(ws, {
        title: '子代理直接对话期间提交测试',
        characters: [{ sourceName: 'ハル', defaultTarget: '春', gender: 'unknown' }],
      });
      rt.turnOrchestrator.activeDirectSubagentTaskId = 'subtask-direct-busy-1';
      try {
        const subBusyRes = await svc.submitCharacterForm(subDirectForm.formId, {
          autoContinue: true,
          items: [{ sourceName: 'ハル', targetName: '小春' }],
        });
        assert.equal(subBusyRes.startedTurn, false);
        assert.equal(Boolean(subBusyRes.queuedTurn), false);
        assert.equal(subBusyRes.form.status, 'submitted');
        assert.equal(subBusyRes.roster.status, 'locked');
        assert.ok(
          typeof subBusyRes.deferredReason === 'string' && subBusyRes.deferredReason.includes('子代理'),
          `Expected subagent deferredReason, got ${JSON.stringify(subBusyRes)}`
        );
      } finally {
        rt.turnOrchestrator.activeDirectSubagentTaskId = null;
      }
    });
  });
});

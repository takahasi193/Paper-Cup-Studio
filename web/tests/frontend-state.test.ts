import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ToolCallBlock } from '@/components/chat/ToolCallBlock.js';

import {
  applyOffsetDeltaChunk,
  collectUnseenLiveOverlays,
  reconcileBufferedChunks,
  reconcileOverlayWithSnapshot,
  resolveAutoFollowSubagentTaskId,
  type AutoFollowTaskLike,
  type LiveMessageOverlay,
} from '@/lib/subagentStreamReconcile.js';
import {
  isExternalUrl,
  safeUrlTransform,
  splitStableMarkdownBlocks,
} from '@/components/chat/MarkdownContent.js';
import { getActiveSubagentRoles, getToolDisplayLabel } from '@/lib/toolLabels.js';
import {
  bindWorkbenchLocalTool,
  buildWorkbenchReleaseZip,
  ChatFormRecord,
  compactSession,
  compactSubagent,
  EngineeringStatus,
  fetchEngineeringStatus,
  fetchQaEnhanceConfig,
  fetchSessionHistory,
  fetchSubagentModelsConfig,
  fetchSubagentTaskDetail,
  fetchUiLocalizeConfig,
  fetchWorkbenchCorpus,
  getClientWorkspace,
  getLiveSmokeStreamUrl,
  getWorkspaceStreamUrl,
  indexWorkspaceRuntimes,
  installWorkbenchTool,
  normalizeWorkspaceKey,
  openWorkbenchFolder,
  openWorkspaceSession,
  parseSlashCompactCommand,
  pickWorkbenchToolDir,
  resolveEngineDisplay,
  selectWorkspace,
  SessionHistoryState,
  setClientWorkspace,
  setLiveSmokeMuted,
  submitChatForm,
  unbindWorkbenchLocalTool,
  updateProviderApiKey,
  updateQaEnhanceConfig,
  updateSubagentModelsConfig,
  updateUiLocalizeConfig,
  updateWorkbenchCorpusRow,
  WorkspaceRuntimeStatus,
} from '@/lib/api.js';
import { formatWorkspaceRuntimeBadge } from '@/components/layout/Sidebar.js';
import {
  appendCompactionMessageIfMissing,
  ChatMessage,
  computeSessionHistoryFingerprint,
  MAX_SUBAGENT_TASKS,
  parseSseJson,
  shouldSkipEmptyTurnFinish,
  toCompactionChatMessage,
  upsertSubagentTaskList,
} from '@/hooks/useAgentStream.js';
import {
  formatCompactionTokens,
  getCompactionReasonMeta,
} from '@/components/chat/CompactionDividerCard.js';
import {
  isDefaultLocalOllamaUrl,
  isLoopbackHttpUrl,
} from '@/components/dialogs/SettingsDialog.js';
import {
  estimateDecodedBase64Bytes,
  isSupportedImageMimeType,
  toImageDataUrl,
} from '../src/lib/imageAttachments.js';
import { extractThinkingHeadline, ThinkingBlock } from '../src/components/chat/ThinkingBlock.js';
import { ToolCallGroup } from '@/components/chat/ToolCallGroup.js';
import { SmokeTab } from '@/components/dialogs/settings/SmokeTab.js';
import { SubagentsTab } from '@/components/dialogs/settings/SubagentsTab.js';
import { SmokeViewportPanel } from '@/components/smoke/SmokeViewportPanel.js';
import { LoadEarlierBar } from '@/components/chat/LoadEarlierBar.js';
import { CharacterRosterFormCard } from '@/components/chat/CharacterRosterFormCard.js';
import { EngineeringPanel } from '@/components/engineering/EngineeringPanel.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_SRC_DIR = path.resolve(__dirname, '..', 'src');

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

describe('subagentStreamReconcile — deterministic offset-based delta reconciliation [WEB-P0-02]', () => {
  it('never swallows legitimate repeated characters (hex offsets and markdown fences)', () => {
    const hex = applyOffsetDeltaChunk(
      { text: '0x0010', offset: 6 },
      { offset: 6, endOffset: 8, delta: '00' }
    );
    assert.equal(hex.changed, true);
    assert.equal(hex.gapDetected, false);
    assert.equal(hex.next.text, '0x001000');
    assert.equal(hex.next.offset, 8);

    const fenceOpen = applyOffsetDeltaChunk(
      { text: '``', offset: 2 },
      { offset: 2, endOffset: 3, delta: '`' }
    );
    assert.equal(fenceOpen.next.text, '```');
    assert.equal(fenceOpen.next.offset, 3);

    const fenceClose = applyOffsetDeltaChunk(
      { text: '```ts\nconst a = 1;\n``', offset: 21 },
      { offset: 21, endOffset: 22, delta: '`' }
    );
    assert.equal(fenceClose.next.text, '```ts\nconst a = 1;\n```');
    assert.equal(fenceClose.next.offset, 22);
  });

  it('ignores stale historical mid-stream deltas instead of duplicating onto longer snapshots', () => {
    const res = applyOffsetDeltaChunk(
      { text: 'ABCD', offset: 4 },
      { offset: 1, endOffset: 3, delta: 'BC' }
    );
    assert.equal(res.changed, false);
    assert.equal(res.gapDetected, false);
    assert.equal(res.next.text, 'ABCD');
    assert.equal(res.next.offset, 4);
  });

  it('slices partial overlaps exactly and signals gapDetected when offset skips ahead', () => {
    const partial = applyOffsetDeltaChunk(
      { text: 'ABCD', offset: 4 },
      { offset: 2, endOffset: 6, delta: 'CDEF' }
    );
    assert.equal(partial.changed, true);
    assert.equal(partial.gapDetected, false);
    assert.equal(partial.next.text, 'ABCDEF');
    assert.equal(partial.next.offset, 6);

    const gap = applyOffsetDeltaChunk(
      { text: 'AB', offset: 2 },
      { offset: 4, endOffset: 6, delta: 'EF' }
    );
    assert.equal(gap.changed, false);
    assert.equal(gap.gapDetected, true);
    assert.equal(gap.next.text, 'AB');
    assert.equal(gap.next.offset, 2);
  });

  it('reconciles thinking and content independently and drops overlay once snapshot catches up', () => {
    const thinkingRec = reconcileBufferedChunks('Step 1', 6, [
      { seq: 2, offset: 6, endOffset: 11, delta: ' -> 2' },
      { seq: 1, offset: 0, endOffset: 4, delta: 'Step' },
    ]);
    assert.equal(thinkingRec.aheadOfSnapshot, true);
    assert.equal(thinkingRec.gapDetected, false);
    assert.equal(thinkingRec.field.text, 'Step 1 -> 2');
    assert.equal(thinkingRec.field.offset, 11);

    const contentRec = reconcileBufferedChunks('offset 0x0010', 13, [
      { seq: 3, offset: 13, endOffset: 15, delta: '00' },
      { seq: 4, offset: 18, endOffset: 20, delta: 'ZZ' }, // gap after 15
    ]);
    assert.equal(contentRec.aheadOfSnapshot, true);
    assert.equal(contentRec.gapDetected, true);
    assert.equal(contentRec.field.text, 'offset 0x001000');
    assert.equal(contentRec.field.offset, 15);

    // While snapshot is behind, verified overlay wins
    const stillAhead = reconcileOverlayWithSnapshot('Step 1', 6, thinkingRec.field);
    assert.equal(stillAhead.aheadOfSnapshot, true);
    assert.equal(stillAhead.field.text, 'Step 1 -> 2');

    // Once snapshot reaches/passes overlay offset, overlay drops cleanly
    const caughtUp = reconcileOverlayWithSnapshot('Step 1 -> 2 done', 16, thinkingRec.field);
    assert.equal(caughtUp.aheadOfSnapshot, false);
    assert.equal(caughtUp.field.text, 'Step 1 -> 2 done');
    assert.equal(caughtUp.field.offset, 16);
  });
});

describe('MarkdownContent — URL safety & streaming block splitter [WEB-P1-09]', () => {
  it('blocks protocol-relative, backslash, and script/data URLs while allowing safe links', () => {
    for (const dangerous of [
      '//evil.example',
      '//evil.example/phish?x=1',
      '  //evil.example/path',
      '/\\evil.example',
      '\\\\evil.example\\share',
      'javascript:alert(1)',
      'JAVASCRIPT:void(0)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///C:/Windows/win.ini',
    ]) {
      assert.equal(safeUrlTransform(dangerous), '', `Expected safeUrlTransform to block: ${dangerous}`);
    }

    assert.equal(safeUrlTransform('/local/path'), '/local/path');
    assert.equal(safeUrlTransform('#sec'), '#sec');
    assert.equal(safeUrlTransform('https://example.com/docs?q=1'), 'https://example.com/docs?q=1');
    assert.equal(safeUrlTransform('http://127.0.0.1:3100/health'), 'http://127.0.0.1:3100/health');
    assert.equal(safeUrlTransform('mailto:dev@example.com'), 'mailto:dev@example.com');

    assert.equal(isExternalUrl('https://example.com'), true);
    assert.equal(isExternalUrl('http://example.com'), true);
    assert.equal(isExternalUrl('//evil.example'), true);
    assert.equal(isExternalUrl('/local/path'), false);
    assert.equal(isExternalUrl('#sec'), false);
    assert.equal(isExternalUrl('mailto:dev@example.com'), false);
  });

  it('keeps loose lists, multi-paragraph blockquotes, and reference-link documents intact while splitting plain paragraphs', () => {
    const orderedList = '1. First item\n\n2. Second item\n\n3. Third item';
    const ordSplit = splitStableMarkdownBlocks(orderedList);
    assert.equal(ordSplit.stable.length, 0);
    assert.equal(ordSplit.tail, orderedList);

    const unorderedList = '- First\n\n  continuation paragraph\n\n- Second';
    const ulSplit = splitStableMarkdownBlocks(unorderedList);
    assert.equal(ulSplit.stable.length, 0);
    assert.equal(ulSplit.tail, unorderedList);

    const blockquote = '> Line one\n\n> Line two';
    const bqSplit = splitStableMarkdownBlocks(blockquote);
    assert.equal(bqSplit.stable.length, 0);
    assert.equal(bqSplit.tail, blockquote);

    const refLinks = 'Read the [guide][doc-ref] carefully.\n\nMore prose.\n\n[doc-ref]: https://example.com';
    const refSplit = splitStableMarkdownBlocks(refLinks);
    assert.equal(refSplit.stable.length, 0);
    assert.equal(refSplit.tail, refLinks);

    const plainProse = 'Paragraph one.\n\nParagraph two.\n\nStreaming tail';
    const proseSplit = splitStableMarkdownBlocks(plainProse);
    assert.deepEqual(proseSplit.stable, ['Paragraph one.', 'Paragraph two.']);
    assert.equal(proseSplit.tail, 'Streaming tail');
  });
});

describe('toolLabels, api.ts, useAgentStream & SettingsDialog helpers [WEB-P1-01/08/15/16/17, WEB-P2-01]', () => {
  it('only marks cloud subagent roles active when actually routed to them', () => {
    const localRoles = getActiveSubagentRoles(
      [
        { tool: 'vn_translate_batches', args: {} },
        { tool: 'vn_post_qa_parallel', args: { skipRoleChecker: true } },
      ],
      { translatorMode: 'local_mt' }
    );
    assert.equal(localRoles.has('translator'), false);
    assert.equal(localRoles.has('role-checker'), false);

    const snakeSkipRoles = getActiveSubagentRoles(
      [{ tool: 'vn_post_qa_parallel', args: { skip_role_checker: true } }],
      { translatorMode: 'cloud_subagent' }
    );
    assert.equal(snakeSkipRoles.has('role-checker'), false);

    const cloudRoles = getActiveSubagentRoles(
      [
        { tool: 'vn_translate_batches', args: {} },
        { tool: 'vn_post_qa_parallel', args: {} },
        { tool: 'delegate_task', args: { role: 'custom-analyst' } },
        { tool: 'delegate_task', args: { role: 'completed-role' }, result: { ok: true } },
      ],
      { translatorMode: 'cloud_subagent' }
    );
    assert.equal(cloudRoles.has('translator'), true);
    assert.equal(cloudRoles.has('role-checker'), true);
    assert.equal(cloudRoles.has('custom-analyst'), true);
    assert.equal(cloudRoles.has('completed-role'), false);
  });

  it('prefers structured engineName (preserving spaces like "Wolf RPG") and falls back cleanly on legacy payloads', () => {
    const base: Omit<EngineeringStatus, 'engine' | 'engineId' | 'engineName' | 'engineKnown'> = {
      workspace: 'E:\\Games\\Demo',
      rawStatus: '',
      hasUnpacked: false,
      hasBuild: false,
    };

    const structured = resolveEngineDisplay({
      ...base,
      engine: 'Wolf RPG  wolf  -  Data.wolf  unsupported',
      engineId: 'wolf_rpg',
      engineName: 'Wolf RPG',
      engineKnown: true,
    });
    assert.equal(structured.known, true);
    assert.equal(structured.shortLabel, 'Wolf RPG');
    assert.equal(structured.displayLabel, 'Wolf RPG');

    const unknownStructured = resolveEngineDisplay({
      ...base,
      engine: '未识别到封包。',
      engineId: null,
      engineName: null,
      engineKnown: false,
    });
    assert.equal(unknownStructured.known, false);
    assert.equal(unknownStructured.shortLabel, null);
    assert.equal(unknownStructured.displayLabel, '未识别');

    const legacySpaced = resolveEngineDisplay({
      ...base,
      engine: 'Wolf RPG  wolf  -  Data.wolf',
    });
    assert.equal(legacySpaced.known, true);
    assert.equal(legacySpaced.shortLabel, 'Wolf RPG');

    const loading = resolveEngineDisplay(null);
    assert.equal(loading.known, false);
    assert.equal(loading.displayLabel, '正在识别…');
  });

  it('preserves explicit empty-string baseUrl in updateProviderApiKey payload', async () => {
    const originalFetch = globalThis.fetch;
    const capturedBodies: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body || '{}')));
      return new Response(JSON.stringify({ ok: true, current: null, models: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      await updateProviderApiKey('magpie', '', undefined, { baseUrl: '' });
      await updateProviderApiKey('magpie', '', undefined, { baseUrl: 'http://127.0.0.1:3425/v1' });
      await updateProviderApiKey('openai', 'sk-test', undefined, {});
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(Object.prototype.hasOwnProperty.call(capturedBodies[0], 'baseUrl'), true);
    assert.equal(capturedBodies[0].baseUrl, '');
    assert.equal(capturedBodies[1].baseUrl, 'http://127.0.0.1:3425/v1');
    assert.equal(Object.prototype.hasOwnProperty.call(capturedBodies[2], 'baseUrl'), false);
  });

  it('forwards dismissedNames and empty 0-character items cleanly in submitChatForm payload', async () => {
    const originalFetch = globalThis.fetch;
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          ok: true,
          editedCount: 0,
          glossaryEntriesAdded: 0,
          startedTurn: false,
          form: {
            schema: 1,
            formId: 'roster-zero-1',
            kind: 'character_roster',
            status: 'submitted',
            title: '角色译名确认表',
            description: '',
            sessionId: null,
            classifyDigest: 'd1',
            createdAt: '2026-11-22T00:00:00Z',
            updatedAt: '2026-11-22T00:00:00Z',
            items: [],
            excludedItems: [{ sourceName: 'システム', reason: '非角色', occurrences: 2, samples: [] }],
            summary: { total: 0, editedCount: 0, glossaryEntriesAdded: 0, dismissedCount: 1 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const res = await submitChatForm('roster-zero-1', {
        items: [],
        dismissedNames: ['システム', 'SE'],
        autoContinue: false,
      });
      assert.equal(res.ok, true);
      assert.equal(res.form.summary?.dismissedCount, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(capturedUrl, '/api/vn/forms/roster-zero-1/submit');
    assert.deepEqual(capturedBody.items, []);
    assert.deepEqual(capturedBody.dismissedNames, ['システム', 'SE']);
    assert.equal(capturedBody.autoContinue, false);
  });

  it('parses SSE JSON safely, caps subagent task list to server limit (80), and distinguishes loopback vs default Ollama port', () => {
    assert.equal(parseSseJson('{broken'), null);
    assert.equal(parseSseJson(''), null);
    assert.deepEqual(parseSseJson('{"delta":"hi"}'), { delta: 'hi' });

    assert.equal(MAX_SUBAGENT_TASKS, 80);
    let list: Parameters<typeof upsertSubagentTaskList>[0] = [];
    for (let i = 0; i < 95; i += 1) {
      list = upsertSubagentTaskList(list, {
        taskId: `t-${i}`,
        sessionId: 's1',
        role: 'custom-analyst',
        model: null,
        thinkingLevel: 'low',
        status: 'completed',
        activityState: 'completed',
        stage: 'done',
        startedAt: `2026-11-22T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`,
        lastActivityAt: '2026-11-22T00:00:00Z',
        lastProgressAt: null,
        lastProgressSummary: null,
        durationMs: 10,
        toolCallCount: 0,
        errorCount: 0,
        artifactsCount: 0,
        consecutiveHypothesisFailures: 0,
        pivotWarningCount: 0,
        taskSummary: `task ${i}`,
      });
    }
    assert.equal(list.length, 80);
    assert.equal(list[0].taskId, 't-94');

    assert.equal(isDefaultLocalOllamaUrl('http://127.0.0.1:11434/v1'), true);
    assert.equal(isLoopbackHttpUrl('http://localhost:11435/v1'), true);
    assert.equal(isDefaultLocalOllamaUrl('http://localhost:11435/v1'), false);
    assert.equal(isLoopbackHttpUrl('https://api.example.com/v1'), false);
    assert.equal(isLoopbackHttpUrl('not-a-url'), false);
  });
});

describe('web/src static regression guards [WEB-P1-10, WEB-P2-07, WEB-P0-01/02/03, WEB-P1-07]', () => {
  it('contains zero undefined Tailwind color/shadow tokens and keeps topLayer.ts deleted', () => {
    assert.equal(
      fs.existsSync(path.join(WEB_SRC_DIR, 'lib', 'topLayer.ts')),
      false,
      'web/src/lib/topLayer.ts dead file must remain deleted'
    );

    const forbiddenPatterns: Array<{ name: string; re: RegExp }> = [
      { name: 'bg-stage', re: /\bbg-stage(?:\/|\b)/ },
      { name: 'bg-surface (without -raised)', re: /\bbg-surface(?![-\w])/ },
      { name: 'bg-surface-muted', re: /\bbg-surface-muted\b/ },
      { name: 'text-white', re: /\btext-white\b/ },
      { name: 'text-ink-soft', re: /\btext-ink-soft\b/ },
      { name: 'text-warn-ink', re: /\btext-warn-ink\b/ },
      { name: '--shadow-composer', re: /--shadow-composer(?:-focus)?\b/ },
      { name: 'topLayer import', re: /['"][^'"]*topLayer(?:\.[jt]s)?['"]/ },
    ];

    const files = walkFiles(WEB_SRC_DIR).filter((f) => /\.(?:ts|tsx|css)$/.test(f));
    const violations: string[] = [];

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(WEB_SRC_DIR, file).replace(/\\/g, '/');
      for (const pat of forbiddenPatterns) {
        if (pat.re.test(content)) {
          violations.push(`${rel}: matched forbidden ${pat.name}`);
        }
      }
    }

    assert.deepEqual(violations, []);
  });
});

describe('Three-layer compaction frontend contracts — slash parser, divider dedup & minimalist UI invariants', () => {
  it('parses /compact slash commands strictly with positive and negative boundary parity', () => {
    // Positive cases
    assert.deepEqual(parseSlashCompactCommand('/compact'), { isCompact: true });
    assert.deepEqual(parseSlashCompactCommand('  /compact   '), { isCompact: true });
    assert.deepEqual(parseSlashCompactCommand('/COMPACT'), { isCompact: true });
    assert.deepEqual(parseSlashCompactCommand('/compact focus on character roster'), {
      isCompact: true,
      focus: 'focus on character roster',
    });
    assert.deepEqual(parseSlashCompactCommand('  /Compact   保留角色译名与 QA 失败原因  '), {
      isCompact: true,
      focus: '保留角色译名与 QA 失败原因',
    });
    assert.deepEqual(parseSlashCompactCommand('/compact line1\nline2'), {
      isCompact: true,
      focus: 'line1\nline2',
    });

    // Negative boundary cases (must NOT match prefix lookalikes or mid-sentence text)
    for (const nonCompact of [
      '',
      '   ',
      '/compaction',
      '/compactify',
      '/compact-now',
      '/compact:focus',
      'please run /compact',
      'text /compact focus',
      'compact',
    ]) {
      assert.equal(
        parseSlashCompactCommand(nonCompact),
        null,
        `parseSlashCompactCommand must return null for: ${JSON.stringify(nonCompact)}`
      );
    }
  });

  it('deduplicates compaction divider messages by id while preserving message order and metadata', () => {
    const existing: ChatMessage[] = [
      { id: 'u1', role: 'user', content: '先解包 data.xp3', timestamp: '10:00:00' },
      { id: 'a1', role: 'assistant', content: '已完成解包。', timestamp: '10:00:05' },
    ];

    const summaryInfo = {
      id: 'cmp-entry-001',
      timestamp: '2026-11-23T12:00:00.000Z',
      reason: 'manual' as const,
      tokensBefore: 142_000,
      tokensAfter: 21_500,
      summary: '## Goal\nKeep locked roster and QA blockers.',
      focus: 'character roster',
      checkpointPath: '.papercup/tmp/diagnostics/compactions/2026-11-23-main-cmp1.md',
    };

    const appended = appendCompactionMessageIfMissing(existing, summaryInfo);
    assert.equal(appended.length, 3);
    assert.deepEqual(
      appended.map((m) => m.id),
      ['u1', 'a1', 'cmp-entry-001']
    );
    const divider = appended[2];
    assert.equal(divider.role, 'compaction');
    assert.equal(divider.content, summaryInfo.summary);
    assert.deepEqual(divider.compaction, {
      reason: 'manual',
      tokensBefore: 142_000,
      tokensAfter: 21_500,
      focus: 'character roster',
      checkpointPath: '.papercup/tmp/diagnostics/compactions/2026-11-23-main-cmp1.md',
    });

    // Re-applying same id (e.g. SSE compaction_end followed by sync/reload) MUST be a no-op
    const deduped = appendCompactionMessageIfMissing(appended, summaryInfo);
    assert.equal(deduped, appended, 'Duplicate compaction id must return original array reference without duplication');
    assert.equal(deduped.length, 3);

    // Distinct second compaction appends cleanly at tail
    const second = appendCompactionMessageIfMissing(deduped, {
      ...summaryInfo,
      id: 'cmp-entry-002',
      reason: 'threshold',
      focus: undefined,
      checkpointPath: undefined,
    });
    assert.deepEqual(
      second.map((m) => m.id),
      ['u1', 'a1', 'cmp-entry-001', 'cmp-entry-002']
    );
    assert.equal(second[3].compaction?.reason, 'threshold');
    assert.equal(second[3].compaction?.focus, undefined);
    assert.equal(second[3].compaction?.checkpointPath, undefined);

    // Empty/missing id is safely ignored
    const ignored = appendCompactionMessageIfMissing(second, { ...summaryInfo, id: '' });
    assert.equal(ignored, second);

    // Formatter & reason badge helpers
    const converted = toCompactionChatMessage(summaryInfo);
    assert.equal(converted.id, 'cmp-entry-001');
    assert.equal(formatCompactionTokens(142_000), '142K');
    assert.equal(formatCompactionTokens(21_500), '21.5K');
    assert.equal(formatCompactionTokens(512), '512');
    assert.equal(getCompactionReasonMeta('manual').label, '手动');
    assert.equal(getCompactionReasonMeta('threshold').label, '自动阈值');
    assert.equal(getCompactionReasonMeta('overflow').label, '溢出恢复');
  });

  it('sends expected REST payloads for compactSession and compactSubagent', async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; method?: string; body: Record<string, unknown> }> = [];

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method,
        body: JSON.parse(String(init?.body || '{}')),
      });
      if (String(input).includes('/subagents/')) {
        return new Response(
          JSON.stringify({ ok: true, status: 'queued', taskId: 'rev-1', focus: 'keep binary offsets' }),
          { status: 202, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ ok: true, status: 'noop', message: '当前对话较短，暂无可压缩的上下文。' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const mainNoFocus = await compactSession('   ');
      assert.equal(mainNoFocus.status, 'noop');
      await compactSession('  focus roster  ');
      const subRes = await compactSubagent('rev-1', ' keep binary offsets ');
      assert.equal(subRes.status, 'queued');
      assert.equal(subRes.taskId, 'rev-1');
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(calls[0].url, '/api/session/compact');
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(calls[0].body, {});
    assert.equal(calls[1].url, '/api/session/compact');
    assert.deepEqual(calls[1].body, { focus: 'focus roster' });
    assert.equal(calls[2].url, '/api/subagents/rev-1/compact');
    assert.equal(calls[2].method, 'POST');
    assert.deepEqual(calls[2].body, { focus: 'keep binary offsets' });
  });

  it('shouldSkipEmptyTurnFinish suppresses phantom fallback after post-turn compaction commit while preserving normal/aborted endings', () => {
    assert.equal(
      shouldSkipEmptyTurnFinish({
        aborted: false,
        hadCommittedSegment: true,
        thinking: '',
        response: '',
        toolsCount: 0,
      }),
      true
    );
    assert.equal(
      shouldSkipEmptyTurnFinish({
        aborted: false,
        hadCommittedSegment: false,
        thinking: '',
        response: '',
        toolsCount: 0,
      }),
      false
    );
    assert.equal(
      shouldSkipEmptyTurnFinish({
        aborted: true,
        hadCommittedSegment: true,
        thinking: '',
        response: '',
        toolsCount: 0,
      }),
      false
    );
    assert.equal(
      shouldSkipEmptyTurnFinish({
        aborted: false,
        hadCommittedSegment: true,
        thinking: '',
        response: 'follow-up answer',
        toolsCount: 0,
      }),
      false
    );
  });
});

describe('Translator streaming progress & minimalist UI invariants [SubagentTaskView, ToolCallBlock, useAgentStream]', () => {
  it('updates translator isThinking and lastProgressSummary cleanly through upsertSubagentTaskList without duplicating entries', () => {
    const base = {
      taskId: 'subtask-translator-1',
      sessionId: 'sess-1',
      role: 'translator',
      model: 'magpie/gpt-5-compat',
      thinkingLevel: 'off',
      status: 'running' as const,
      activityState: 'waiting_model' as const,
      stage: 'translate',
      startedAt: '2026-11-24T15:00:00.000Z',
      lastActivityAt: '2026-11-24T15:00:00.000Z',
      lastProgressAt: null,
      lastProgressSummary: null as string | null,
      durationMs: 100,
      toolCallCount: 0,
      errorCount: 0,
      artifactsCount: 0,
      consecutiveHypothesisFailures: 0,
      pivotWarningCount: 0,
      interactive: false,
      isThinking: false,
      taskSummary: '[translator batch prompt: 120 chars]',
    };

    let list = upsertSubagentTaskList([], base);
    assert.equal(list.length, 1);
    assert.equal(list[0].isThinking, false);
    assert.equal(list[0].lastProgressSummary, null);

    list = upsertSubagentTaskList(list, {
      ...base,
      isThinking: true,
      lastProgressAt: '2026-11-24T15:00:01.000Z',
      lastProgressSummary: 'batch_007 · 思考中（已生成 42 字符）',
    });
    assert.equal(list.length, 1);
    assert.equal(list[0].isThinking, true);
    assert.equal(list[0].lastProgressSummary, 'batch_007 · 思考中（已生成 42 字符）');

    list = upsertSubagentTaskList(list, {
      ...base,
      isThinking: false,
      lastProgressAt: '2026-11-24T15:00:02.000Z',
      lastProgressSummary: 'batch_007 · 生成译文中（已译 2/3 行 · 55 字符）',
    });
    assert.equal(list.length, 1);
    assert.equal(list[0].isThinking, false);
    assert.equal(list[0].lastProgressSummary, 'batch_007 · 生成译文中（已译 2/3 行 · 55 字符）');

    list = upsertSubagentTaskList(list, {
      ...base,
      status: 'completed',
      activityState: 'completed',
      isThinking: false,
      lastProgressAt: '2026-11-24T15:00:03.000Z',
      lastProgressSummary: 'batch_007 · 已返回译文（3/3 行 · 90 字符 · 思考 42 字）',
    });
    assert.equal(list.length, 1);
    assert.equal(list[0].status, 'completed');
    assert.equal(list[0].isThinking, false);
    assert.equal(list[0].lastProgressSummary, 'batch_007 · 已返回译文（3/3 行 · 90 字符 · 思考 42 字）');
  });
});

describe('Chat image attachments helper & multimodal UI contracts [imageAttachments, Composer, MessageItem, PendingQueueTray, ImageAttachmentStrip, ImageLightbox, SubagentTaskView]', () => {
  it('validates supported image MIME types, decoded base64 byte estimation & safe data URL serialization', () => {
    // isSupportedImageMimeType
    assert.equal(isSupportedImageMimeType('image/png'), true);
    assert.equal(isSupportedImageMimeType('image/jpeg'), true);
    assert.equal(isSupportedImageMimeType('image/gif'), true);
    assert.equal(isSupportedImageMimeType('image/webp'), true);
    assert.equal(isSupportedImageMimeType('IMAGE/PNG; charset=utf-8'), true);

    assert.equal(isSupportedImageMimeType('image/svg+xml'), false);
    assert.equal(isSupportedImageMimeType('text/html'), false);
    assert.equal(isSupportedImageMimeType('image/bmp'), false);
    assert.equal(isSupportedImageMimeType(''), false);
    assert.equal(isSupportedImageMimeType(null), false);
    assert.equal(isSupportedImageMimeType(undefined), false);
    assert.equal(isSupportedImageMimeType(42), false);

    // estimateDecodedBase64Bytes
    assert.equal(estimateDecodedBase64Bytes(''), 0);
    assert.equal(estimateDecodedBase64Bytes('AAAA'), 3);
    assert.equal(estimateDecodedBase64Bytes('AAA='), 2);
    assert.equal(estimateDecodedBase64Bytes('AA=='), 1);
    assert.equal(estimateDecodedBase64Bytes(Buffer.from('hello world').toString('base64')), 11);

    // toImageDataUrl
    const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
    const jpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64');
    const gifB64 = Buffer.from('GIF89a', 'ascii').toString('base64');
    const webpB64 = Buffer.from('RIFF1234WEBP', 'ascii').toString('base64');

    assert.equal(toImageDataUrl({ mimeType: 'image/png', data: pngB64 }), `data:image/png;base64,${pngB64}`);
    assert.equal(
      toImageDataUrl({ mimeType: 'image/jpeg', data: `${jpegB64.slice(0, 4)}\n${jpegB64.slice(4)}` }),
      `data:image/jpeg;base64,${jpegB64}`
    );
    assert.equal(toImageDataUrl({ mimeType: 'image/gif', data: gifB64 }), `data:image/gif;base64,${gifB64}`);
    assert.equal(toImageDataUrl({ mimeType: 'image/webp', data: webpB64 }), `data:image/webp;base64,${webpB64}`);

    // Rejects unsafe / unsupported MIME or invalid / empty base64
    assert.equal(toImageDataUrl({ mimeType: 'image/svg+xml' as any, data: pngB64 }), null);
    assert.equal(toImageDataUrl({ mimeType: 'text/html' as any, data: pngB64 }), null);
    assert.equal(toImageDataUrl({ mimeType: 'image/png', data: 'not-valid-base64!' }), null);
    assert.equal(toImageDataUrl({ mimeType: 'image/png', data: 'abc' }), null);
    assert.equal(toImageDataUrl({ mimeType: 'image/png', data: '' }), null);
    assert.equal(toImageDataUrl({ mimeType: 'image/png', data: '   ' }), null);
    assert.equal(toImageDataUrl(null), null);
    assert.equal(toImageDataUrl(undefined), null);
  });
});

describe('Single-track Agent convergence, Settings OSS Toolbox & EngineeringPanel/CorpusEditorDialog contracts', () => {

  it('verifies OSS Toolbox, corpus, and release api.ts runtime fetch contracts', async () => {
    // Runtime fetch payload verification for OSS, corpus, and release API helpers
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method, body: init?.body ? String(init.body) : undefined });
      return new Response(
        JSON.stringify({
          ok: true,
          canceled: false,
          path: 'D:/Tools/GARbro',
          bindingGroup: 'garbro',
          toolId: 'garbro-mod',
          total: 0,
          filteredTotal: 0,
          page: 1,
          pageSize: 30,
          stats: { total: 0, translated: 0, untranslated: 0, qaIssues: 0 },
          rows: [],
          row: {
            id: 's#1',
            track: 'scenario',
            file: 'ch01.ks',
            line: 1,
            scene: 'ch01',
            speaker: '',
            kind: 'say',
            source: 'テスト',
            target: '测试',
            translated: true,
            qaIssues: [],
          },
          zipPath: 'E:/ws/.papercup/data/release/ws-patch.zip',
          zipRel: '.papercup/data/release/ws-patch.zip',
          fileCount: 2,
          totalBytes: 128,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      await installWorkbenchTool('garbro-mod');
      await pickWorkbenchToolDir('D:/Tools');
      await bindWorkbenchLocalTool('garbro-cli', 'D:/Tools/GARbro');
      await unbindWorkbenchLocalTool('garbro-cli');
      await fetchWorkbenchCorpus({ track: 'scenario', filter: 'qa_issue', search: 'foo', page: 2, pageSize: 30 });
      await updateWorkbenchCorpusRow({ id: 's#1', track: 'scenario', target: '测试' });
      await buildWorkbenchReleaseZip();
      await openWorkbenchFolder('patch');
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.equal(calls[0].url, '/api/workbench/tools/garbro-mod/install');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[1].url, '/api/workbench/tools/pick-dir');
    assert.equal(calls[1].method, 'POST');
    assert.deepEqual(JSON.parse(calls[1].body || '{}'), { initialDir: 'D:/Tools' });
    assert.equal(calls[2].url, '/api/workbench/tools/garbro-cli/bind-local');
    assert.equal(calls[2].method, 'POST');
    assert.deepEqual(JSON.parse(calls[2].body || '{}'), { dirPath: 'D:/Tools/GARbro' });
    assert.equal(calls[3].url, '/api/workbench/tools/garbro-cli/bind-local');
    assert.equal(calls[3].method, 'DELETE');
    assert.equal(calls[4].url, '/api/workbench/corpus?track=scenario&filter=qa_issue&search=foo&page=2&pageSize=30');
    assert.equal(calls[5].url, '/api/workbench/corpus/row');
    assert.equal(calls[5].method, 'PATCH');
    assert.deepEqual(JSON.parse(calls[5].body || '{}'), { id: 's#1', track: 'scenario', target: '测试' });
    assert.equal(calls[6].url, '/api/workbench/release/zip');
    assert.equal(calls[6].method, 'POST');
    assert.equal(calls[7].url, '/api/workbench/open-folder');
    assert.equal(calls[7].method, 'POST');
    assert.deepEqual(JSON.parse(calls[7].body || '{}'), { target: 'patch' });
  });

  it('verifies api.ts fetchQaEnhanceConfig/updateQaEnhanceConfig runtime fetch contracts', async () => {
    // Runtime fetch contract verification for fetchQaEnhanceConfig & updateQaEnhanceConfig
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method, body: init?.body ? String(init.body) : undefined });
      return new Response(
        JSON.stringify({
          ok: true,
          global: { enabled: true, model: 'deepseek/deepseek-chat', autoApplyFixes: true, maxMapChunkLines: 300 },
          workspaceOverride: null,
          effective: { enabled: true, model: 'deepseek/deepseek-chat', autoApplyFixes: true, maxMapChunkLines: 300 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const cfg = await fetchQaEnhanceConfig();
      assert.equal(cfg.effective.maxMapChunkLines, 300);
      const updated = await updateQaEnhanceConfig({
        enabled: true,
        model: 'deepseek/deepseek-chat',
        autoApplyFixes: true,
        maxMapChunkLines: 300,
      });
      assert.equal(updated.ok, true);
      assert.equal(updated.global.enabled, true);
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.equal(calls[0].url, '/api/qa-enhance/config');
    assert.equal(calls[0].method, undefined);
    assert.equal(calls[1].url, '/api/qa-enhance/config');
    assert.equal(calls[1].method, 'POST');
    assert.deepEqual(JSON.parse(calls[1].body || '{}'), {
      enabled: true,
      model: 'deepseek/deepseek-chat',
      autoApplyFixes: true,
      maxMapChunkLines: 300,
    });
  });

  it('verifies api.ts fetchUiLocalizeConfig/updateUiLocalizeConfig workspace-header runtime contracts', async () => {
    // Runtime fetch contract verification with active X-PaperCup-Workspace header
    const origFetch = globalThis.fetch;
    const prevWs = getClientWorkspace();
    const calls: Array<{ url: string; method?: string; headers: Headers | null; body?: string }> = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method,
        headers: init?.headers ? new Headers(init.headers) : null,
        body: init?.body ? String(init.body) : undefined,
      });
      return new Response(
        JSON.stringify({
          ok: true,
          global: { enabled: true, include: 'title,conf,config', fontStyle: 'serif', verifyInSmoke: true },
          workspaceOverride: { fontStyle: 'round' },
          effective: { enabled: true, include: 'title,conf,config', fontStyle: 'round', verifyInSmoke: true },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const testWs = 'E:\\视觉小说\\UI汉化测试';
    try {
      setClientWorkspace(testWs);
      const cfg = await fetchUiLocalizeConfig();
      assert.equal(cfg.global.enabled, true);
      assert.equal(cfg.workspaceOverride?.fontStyle, 'round');
      assert.equal(cfg.effective.fontStyle, 'round');
      assert.equal(cfg.effective.verifyInSmoke, true);

      const updated = await updateUiLocalizeConfig({
        enabled: true,
        include: 'title,conf,config',
        fontStyle: 'serif',
        verifyInSmoke: true,
      });
      assert.equal(updated.ok, true);
      assert.equal(updated.global.fontStyle, 'serif');
      assert.equal(updated.effective.fontStyle, 'round');
    } finally {
      setClientWorkspace(prevWs);
      globalThis.fetch = origFetch;
    }

    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, '/api/ui-localize/config');
    assert.equal(calls[0].method, undefined);
    assert.equal(calls[0].headers?.get('X-PaperCup-Workspace'), encodeURIComponent(testWs));

    assert.equal(calls[1].url, '/api/ui-localize/config');
    assert.equal(calls[1].method, 'POST');
    assert.equal(calls[1].headers?.get('X-PaperCup-Workspace'), encodeURIComponent(testWs));
    assert.deepEqual(JSON.parse(calls[1].body || '{}'), {
      enabled: true,
      include: 'title,conf,config',
      fontStyle: 'serif',
      verifyInSmoke: true,
    });
  });
});

describe('Multi-workspace parallel sessions — helpers, X-PaperCup-Workspace routing & component contracts', () => {
  it('verifies normalizeWorkspaceKey, setClientWorkspace/getClientWorkspace, getWorkspaceStreamUrl, indexWorkspaceRuntimes & formatWorkspaceRuntimeBadge', async () => {
    // 1. normalizeWorkspaceKey: empty/nullish, trailing slashes/backslashes, case-insensitivity & non-ASCII
    assert.equal(normalizeWorkspaceKey(null), '');
    assert.equal(normalizeWorkspaceKey(undefined), '');
    assert.equal(normalizeWorkspaceKey('   '), '');
    assert.equal(normalizeWorkspaceKey('E:\\Games\\Demo\\'), 'e:\\games\\demo');
    assert.equal(normalizeWorkspaceKey('  E:\\Games\\Demo\\\\\\  '), 'e:\\games\\demo');
    assert.equal(normalizeWorkspaceKey('/opt/vn/Game///'), '/opt/vn/game');
    assert.equal(
      normalizeWorkspaceKey('E:\\视觉小说\\测试作品A\\'),
      normalizeWorkspaceKey('e:\\视觉小说\\测试作品a')
    );

    // 2. setClientWorkspace / getClientWorkspace & getWorkspaceStreamUrl & apiFetch X-PaperCup-Workspace header
    const origFetch = globalThis.fetch;
    const capturedUrls: string[] = [];
    const capturedHeaders: Array<Headers | null> = [];
    const capturedBodies: Array<Record<string, unknown> | null> = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      capturedUrls.push(String(input));
      capturedHeaders.push(init?.headers ? new Headers(init.headers) : null);
      capturedBodies.push(init?.body ? JSON.parse(String(init.body)) : null);
      return new Response(
        JSON.stringify({
          active: 'E:\\视觉小说\\游戏A',
          recent: ['E:\\视觉小说\\游戏A'],
          workspace: 'E:\\视觉小说\\游戏A',
          engine: '未识别',
          rawStatus: '',
          hasUnpacked: false,
          hasBuild: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      setClientWorkspace(null);
      assert.equal(getClientWorkspace(), null);
      assert.equal(getWorkspaceStreamUrl(), '/api/turns/stream');
      assert.equal(getWorkspaceStreamUrl(null), '/api/turns/stream');

      // Request without bound workspace must not attach X-PaperCup-Workspace
      await fetchEngineeringStatus(false);
      assert.equal(capturedHeaders[0]?.get('X-PaperCup-Workspace') ?? null, null);

      // Setting workspace trims whitespace and encodes non-ASCII path into both SSE URL and X-PaperCup-Workspace header
      const cjkWs = 'E:\\视觉小说\\游戏 A & B';
      setClientWorkspace(`  ${cjkWs}  `);
      assert.equal(getClientWorkspace(), cjkWs);
      assert.equal(
        getWorkspaceStreamUrl(),
        `/api/turns/stream?workspace=${encodeURIComponent(cjkWs)}`
      );
      assert.equal(
        getWorkspaceStreamUrl('E:\\Other\\Game'),
        `/api/turns/stream?workspace=${encodeURIComponent('E:\\Other\\Game')}`
      );
      assert.equal(getWorkspaceStreamUrl(''), '/api/turns/stream');

      await fetchEngineeringStatus(false);
      assert.equal(
        capturedHeaders[1]?.get('X-PaperCup-Workspace'),
        encodeURIComponent(cjkWs),
        'apiFetch must attach URI-encoded X-PaperCup-Workspace header when clientWorkspace is set'
      );

      // selectWorkspace forwards updateGlobalActive: false when requested (tab-local validation)
      await selectWorkspace('E:\\Other\\Game', { updateGlobalActive: false });
      assert.equal(capturedUrls[2], '/api/workspaces/select');
      assert.deepEqual(capturedBodies[2], {
        workspace: 'E:\\Other\\Game',
        updateGlobalActive: false,
      });

      // openWorkspaceSession always forwards updateGlobalActive: false so cross-tab global active is never clobbered
      await openWorkspaceSession('E:\\Other\\Game', 'sess-remote-1');
      assert.equal(capturedUrls[3], '/api/workspaces/open-session');
      assert.deepEqual(capturedBodies[3], {
        workspace: 'E:\\Other\\Game',
        sessionId: 'sess-remote-1',
        updateGlobalActive: false,
      });

      // Resetting with whitespace clears clientWorkspace cleanly
      setClientWorkspace('   ');
      assert.equal(getClientWorkspace(), null);
      assert.equal(getWorkspaceStreamUrl(), '/api/turns/stream');
    } finally {
      setClientWorkspace(null);
      globalThis.fetch = origFetch;
    }

    // 3. indexWorkspaceRuntimes: undefined, empty entries, normalized keys
    assert.deepEqual(indexWorkspaceRuntimes(undefined), {});
    assert.deepEqual(indexWorkspaceRuntimes([]), {});
    const mkRuntime = (
      overrides: Partial<WorkspaceRuntimeStatus> & { workspace: string }
    ): WorkspaceRuntimeStatus => ({
      busy: false,
      isStreaming: false,
      isCompacting: false,
      phase: 'idle',
      activeDirectSubagentTaskId: null,
      runningSubagentCount: 0,
      translating: false,
      sessionId: null,
      model: null,
      thinkingLevel: null,
      lastActivityAt: null,
      lastTerminalStatus: 'idle',
      lastTerminalAt: null,
      ...overrides,
    });

    const rtA = mkRuntime({ workspace: 'E:\\Games\\Alpha\\', busy: true, phase: 'thinking' });
    const rtB = mkRuntime({ workspace: 'E:\\Games\\Beta', busy: false, phase: 'idle' });
    const indexed = indexWorkspaceRuntimes([
      rtA,
      mkRuntime({ workspace: '' }),
      rtB,
    ]);
    assert.deepEqual(Object.keys(indexed).sort(), ['e:\\games\\alpha', 'e:\\games\\beta']);
    assert.equal(indexed[normalizeWorkspaceKey('e:\\games\\alpha')], rtA);
    assert.equal(indexed[normalizeWorkspaceKey('E:\\Games\\Beta\\')], rtB);

    // 4. formatWorkspaceRuntimeBadge: idle vs all busy phase badges
    assert.equal(formatWorkspaceRuntimeBadge(undefined), null);
    assert.equal(formatWorkspaceRuntimeBadge(mkRuntime({ workspace: 'E:\\A', busy: false, phase: 'thinking' })), null);

    const expectedBadges: Array<[WorkspaceRuntimeStatus['phase'], string]> = [
      ['compacting', '压缩中'],
      ['translating', '批译中'],
      ['subagent', '子代理'],
      ['tool', '工具'],
      ['thinking', '思考中'],
      ['retrying', '重试中'],
      ['idle', '运行中'],
      ['connecting', '运行中'],
      ['generating', '运行中'],
    ];
    for (const [phase, expected] of expectedBadges) {
      assert.equal(
        formatWorkspaceRuntimeBadge(mkRuntime({ workspace: 'E:\\A', busy: true, phase })),
        expected,
        `Unexpected badge for busy phase "${phase}"`
      );
    }
  });
});

describe('ThinkingBlock headline extraction & Claude Desktop conversation UI contracts', () => {
  it('returns calm fallback headlines for empty, whitespace, or markup-only thinking input', () => {
    assert.equal(extractThinkingHeadline('', true), '正在思考…');
    assert.equal(extractThinkingHeadline('   \r\n\t  ', true), '正在思考…');
    assert.equal(extractThinkingHeadline('**  **\n### ', true), '正在思考…');

    assert.equal(extractThinkingHeadline('', false), '已深度思考');
    assert.equal(extractThinkingHeadline('   \r\n\t  ', false), '已深度思考');
    assert.equal(extractThinkingHeadline('**  **\n### ', false), '已深度思考');
  });

  it('extracts the latest substantive Chinese/Japanese/English sentence while streaming and suppresses tiny trailing fragments', () => {
    assert.equal(
      extractThinkingHeadline('首先分析背景。正在判断所问人物及其立场的敏感性。', true),
      '正在判断所问人物及其立场的敏感性。'
    );
    assert.equal(
      extractThinkingHeadline('まず背景を確認する。次に対象スクリプトの文字コードを検証する！', true),
      '次に対象スクリプトの文字コードを検証する！'
    );
    assert.equal(
      extractThinkingHeadline(
        'First inspect the layout. Next verify v2.1 parser encoding rules.',
        true
      ),
      'Next verify v2.1 parser encoding rules.'
    );

    // Tiny trailing mid-word fragments (< 6 chars) must be ignored so the collapsed headline never flickers
    assert.equal(
      extractThinkingHeadline('首先分析背景。正在判断所问人物及其立场的敏感性。\n然', true),
      '正在判断所问人物及其立场的敏感性。'
    );
    assert.equal(
      extractThinkingHeadline(
        'First inspect the layout. Next verify the encoding rules.\nThe',
        true
      ),
      'Next verify the encoding rules.'
    );
    assert.equal(
      extractThinkingHeadline('まず背景を確認する。文字コードを検証する。\n次', true),
      '文字コードを検証する。'
    );

    // Fallback when every segment is shorter than 6 chars
    assert.equal(extractThinkingHeadline('先看\n再查', true), '再查');
  });

  it('prefers explicit bold/markdown headings when completed, strips markdown markers, and clips long headlines cleanly', () => {
    assert.equal(
      extractThinkingHeadline('先梳理背景。\n**检查上下文压缩**\n随后核对边界。', false),
      '检查上下文压缩'
    );
    assert.equal(
      extractThinkingHeadline('**检查上下文压缩**：\n随后核对边界。', false),
      '检查上下文压缩'
    );
    assert.equal(
      extractThinkingHeadline('先梳理背景。\n### 分析步骤\n1. 读取配置。', false),
      '分析步骤'
    );
    assert.equal(
      extractThinkingHeadline('**第一步：定位资源**\n详情\n**第二步：写回验证**', false),
      '第一步：定位资源'
    );

    // Without explicit headings, pick the first substantive sentence (skipping tiny filler) and strip markdown markers
    assert.equal(
      extractThinkingHeadline(
        '嗯。\n- 检查 **ThinkingBlock** 中的 `extractThinkingHeadline` 与 __折叠状态__。再验证布局。',
        false
      ),
      '检查 ThinkingBlock 中的 extractThinkingHeadline 与 折叠状态。'
    );

    // Exact 120-char boundary stays intact; > 120 chars clips with ellipsis at <= 120 chars
    const exact120 = '测'.repeat(120);
    assert.equal(extractThinkingHeadline(exact120, false), exact120);
    assert.equal(extractThinkingHeadline(exact120, true), exact120);

    const longText = '分析上下文压缩策略并校验边界条件与中文长句裁剪行为'.repeat(8);
    for (const streaming of [true, false]) {
      const clipped = extractThinkingHeadline(longText, streaming);
      assert.ok(
        clipped.length <= 120,
        `Expected clipped headline <= 120 chars (streaming=${streaming}), got ${clipped.length}`
      );
      assert.ok(
        clipped.endsWith('…'),
        `Expected clipped headline to end with ellipsis (streaming=${streaming})`
      );
      assert.ok(
        longText.startsWith(clipped.slice(0, -1)),
        `Expected clipped headline prefix to match source text (streaming=${streaming})`
      );
    }
  });
});

describe('Live Smoke Viewport helpers, tool label & UI integration contracts', () => {
  it('encodes workspace & cache-bust parameters in getLiveSmokeStreamUrl and maps vn_smoke_live tool display label', () => {
    assert.equal(getToolDisplayLabel('vn_smoke_live'), '实时游戏视口');

    const prevWs = getClientWorkspace();
    try {
      setClientWorkspace(null);
      assert.equal(getLiveSmokeStreamUrl(), '/api/workbench/smoke/live/stream');
      assert.equal(getLiveSmokeStreamUrl('', 's1-0'), '/api/workbench/smoke/live/stream?v=s1-0');

      const cjkWs = 'E:\\视觉小说\\测试 游戏 & 1';
      setClientWorkspace(cjkWs);
      const expectedFromClient = `/api/workbench/smoke/live/stream?${new URLSearchParams({ workspace: cjkWs }).toString()}`;
      assert.equal(getLiveSmokeStreamUrl(), expectedFromClient);

      const expectedWithCacheBust = `/api/workbench/smoke/live/stream?${new URLSearchParams({
        workspace: cjkWs,
        v: 'live-123-2',
      }).toString()}`;
      assert.equal(getLiveSmokeStreamUrl(cjkWs, 'live-123-2'), expectedWithCacheBust);

      const expectedExplicitWs = `/api/workbench/smoke/live/stream?${new URLSearchParams({
        workspace: 'D:/VN/Game B',
        v: '42',
      }).toString()}`;
      assert.equal(getLiveSmokeStreamUrl('  D:/VN/Game B  ', 42), expectedExplicitWs);
    } finally {
      setClientWorkspace(prevWs);
    }
  });
});

describe('History Image Output Summary (ToolCallBlock) & Workspace Session Cache Retention (App)', () => {
  it('renders human-readable one-line summaries for omittedInHistory image-only tool outputs instead of raw JSON', () => {
    // 1) Single omittedInHistory image block with mimeType & approxBytes
    const singleHtml = renderToStaticMarkup(
      React.createElement(ToolCallBlock, {
        tool: 'vn_smoke_live',
        args: { action: 'capture' },
        controlledOpen: true,
        result: {
          content: [
            {
              type: 'image',
              mimeType: 'image/png',
              omittedInHistory: true,
              approxBytes: 128 * 1024,
            },
          ],
        },
      })
    );
    assert.ok(
      singleHtml.includes('[图片输出 #1（image/png，约 128 KB，历史预览已省略原始像素数据）]'),
      `Expected human-readable image summary in ToolCallBlock HTML, got: ${singleHtml}`
    );
    assert.equal(
      singleHtml.includes('omittedInHistory'),
      false,
      'ToolCallBlock must NOT leak raw JSON keys for omittedInHistory image-only results'
    );
    assert.equal(
      singleHtml.includes('approxBytes'),
      false,
      'ToolCallBlock must NOT render raw approxBytes JSON for image-only results'
    );

    // 2) Multiple image blocks: sub-1KB clamps to 1 KB, missing mimeType defaults to image/png, missing approxBytes omits KB suffix
    const multiHtml = renderToStaticMarkup(
      React.createElement(ToolCallBlock, {
        tool: 'vn_smoke_test',
        controlledOpen: true,
        result: {
          content: [
            { type: 'text', text: '   \n\t  ' }, // whitespace-only text must still fall back to image summary
            { type: 'image', mimeType: 'image/jpeg', omittedInHistory: true, approxBytes: 300 },
            { type: 'image', omittedInHistory: true },
          ],
        },
      })
    );
    assert.ok(
      multiHtml.includes('[图片输出 #1（image/jpeg，约 1 KB，历史预览已省略原始像素数据）]'),
      `Expected 1 KB lower-bound jpeg summary, got: ${multiHtml}`
    );
    assert.ok(
      multiHtml.includes('[图片输出 #2（image/png，历史预览已省略原始像素数据）]'),
      `Expected default image/png summary without KB suffix, got: ${multiHtml}`
    );
    assert.equal(multiHtml.includes('omittedInHistory'), false);

    // 3) Mixed content with substantive text block: text output remains prioritized over image fallback
    const mixedHtml = renderToStaticMarkup(
      React.createElement(ToolCallBlock, {
        tool: 'vn_smoke_live',
        controlledOpen: true,
        result: {
          content: [
            { type: 'text', text: '首帧截图校验通过' },
            { type: 'image', mimeType: 'image/webp', omittedInHistory: true, approxBytes: 64 * 1024 },
          ],
        },
      })
    );
    assert.ok(mixedHtml.includes('首帧截图校验通过'));
    assert.equal(mixedHtml.includes('[图片输出 #1'), false);
  });
});

describe('Round-2 Session Switch Speedup, Anti-Race & Rendering Optimization Contracts', () => {
  it('computeSessionHistoryFingerprint deduplicates identical states, normalizes workspace casing/slashes, and reacts to every state dimension', () => {
    const makeBaseState = (): SessionHistoryState => ({
      workspace: 'E:\\VN\\DemoGame\\',
      sessionId: 'sess-alpha',
      sessions: [],
      messages: [
        { id: 'm1', role: 'user', content: '请检查封包结构', timestamp: '10:00:00' },
        {
          id: 'm2',
          role: 'assistant',
          content: '已识别为 XP3',
          thinking: '先扫描文件头魔数。',
          tools: [{ callId: 'c1', tool: 'vn_status', args: {}, result: undefined }],
          timestamp: '10:00:05',
        },
      ],
      isRunning: false,
      isCompacting: false,
      subagentTasks: [],
      chatForms: [],
      tokenUsage: {
        sessionId: 'sess-alpha',
        total: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          cost: 0,
        },
        breakdown: {
          main: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: 0 },
          translator: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
          roleChecker: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
          otherSubagents: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
        },
        contextUsage: {
          tokens: 150,
          contextWindow: 128000,
          percent: 0.1,
        },
      },
    });

    const base = makeBaseState();
    const fpBase = computeSessionHistoryFingerprint(base);
    assert.equal(fpBase, computeSessionHistoryFingerprint(makeBaseState()), 'Identical states must share fingerprint');

    // Workspace casing, outer whitespace & trailing separator normalization
    const normWs = makeBaseState();
    normWs.workspace = '  e:\\vn\\demogame  ';
    assert.equal(
      computeSessionHistoryFingerprint(normWs),
      fpBase,
      'Workspace path casing, whitespace, and trailing-slash differences must normalize to identical fingerprint'
    );

    // Every tracked dimension mutation MUST change the fingerprint
    const diffSession = makeBaseState();
    diffSession.sessionId = 'sess-beta';
    assert.notEqual(computeSessionHistoryFingerprint(diffSession), fpBase, 'sessionId change must alter fingerprint');

    const diffWorkspace = makeBaseState();
    diffWorkspace.workspace = 'E:\\VN\\OtherGame';
    assert.notEqual(computeSessionHistoryFingerprint(diffWorkspace), fpBase, 'workspace change must alter fingerprint');

    const diffMsgCount = makeBaseState();
    diffMsgCount.messages.push({ id: 'm3', role: 'user', content: '继续', timestamp: '10:00:10' });
    assert.notEqual(computeSessionHistoryFingerprint(diffMsgCount), fpBase, 'message count change must alter fingerprint');

    const diffFirstId = makeBaseState();
    diffFirstId.messages[0] = { ...diffFirstId.messages[0], id: 'm1-alt' };
    assert.notEqual(computeSessionHistoryFingerprint(diffFirstId), fpBase, 'first message id change must alter fingerprint');

    const diffContentLen = makeBaseState();
    diffContentLen.messages[1] = { ...diffContentLen.messages[1], content: '已识别为 XP3（已确认）' };
    assert.notEqual(computeSessionHistoryFingerprint(diffContentLen), fpBase, 'last content length change must alter fingerprint');

    const diffThinkingLen = makeBaseState();
    diffThinkingLen.messages[1] = { ...diffThinkingLen.messages[1], thinking: '先扫描文件头魔数并校验索引偏移。' };
    assert.notEqual(computeSessionHistoryFingerprint(diffThinkingLen), fpBase, 'last thinking length change must alter fingerprint');

    const diffToolResult = makeBaseState();
    diffToolResult.messages[1] = {
      ...diffToolResult.messages[1],
      tools: [{ callId: 'c1', tool: 'vn_status', args: {}, result: { ok: true } }],
    };
    assert.notEqual(computeSessionHistoryFingerprint(diffToolResult), fpBase, 'last tool result transition must alter fingerprint');

    const diffToolsLen = makeBaseState();
    diffToolsLen.messages[1] = {
      ...diffToolsLen.messages[1],
      tools: [
        { callId: 'c1', tool: 'vn_status', args: {}, result: undefined },
        { callId: 'c2', tool: 'vn_unpack', args: {}, result: undefined },
      ],
    };
    assert.notEqual(computeSessionHistoryFingerprint(diffToolsLen), fpBase, 'last tools length change must alter fingerprint');

    const diffRunning = makeBaseState();
    diffRunning.isRunning = true;
    assert.notEqual(computeSessionHistoryFingerprint(diffRunning), fpBase, 'isRunning change must alter fingerprint');

    const diffCompacting = makeBaseState();
    diffCompacting.isCompacting = true;
    assert.notEqual(computeSessionHistoryFingerprint(diffCompacting), fpBase, 'isCompacting change must alter fingerprint');

    const diffTokens = makeBaseState();
    diffTokens.tokenUsage!.total.totalTokens = 999;
    assert.notEqual(computeSessionHistoryFingerprint(diffTokens), fpBase, 'tokenUsage.total.totalTokens change must alter fingerprint');

    const diffTasks = makeBaseState();
    diffTasks.subagentTasks = [
      {
        taskId: 'sub-1',
        sessionId: 'sess-alpha',
        role: 'translator',
        model: null,
        thinkingLevel: 'low',
        status: 'running',
        activityState: 'running_tool',
        stage: 'translate',
        startedAt: '2026-12-05T00:00:00Z',
        lastActivityAt: '2026-12-05T00:00:01Z',
        lastProgressAt: null,
        lastProgressSummary: null,
        durationMs: 100,
        toolCallCount: 1,
        errorCount: 0,
        artifactsCount: 0,
        consecutiveHypothesisFailures: 0,
        pivotWarningCount: 0,
        taskSummary: 'batch 1',
      },
    ];
    assert.notEqual(computeSessionHistoryFingerprint(diffTasks), fpBase, 'subagentTasks length change must alter fingerprint');

    const diffForms = makeBaseState();
    diffForms.chatForms = [
      {
        schema: 1,
        formId: 'form-1',
        kind: 'character_roster',
        status: 'pending',
        title: '角色确认表',
        description: '',
        sessionId: 'sess-alpha',
        classifyDigest: 'd1',
        createdAt: '2026-12-05T00:00:00Z',
        updatedAt: '2026-12-05T00:00:00Z',
        items: [],
      },
    ];
    assert.notEqual(computeSessionHistoryFingerprint(diffForms), fpBase, 'chatForms length change must alter fingerprint');
  });

  it('extractThinkingHeadline handles 350KB completed & streaming reasoning fast, and collapsed <ThinkingBlock> omits 350KB body via lazy mount + React.memo', () => {
    const bodySentinel = '__UNIQUE_350KB_THINKING_BODY_SENTINEL_NEVER_MOUNT_WHEN_COLLAPSED__';
    const fillerChunk = '正在逐字节核验脚本头偏移与控制码映射表，保持原有换行与变量占位符不变。'.repeat(10) + '\n';
    const filler350KB = fillerChunk.repeat(Math.ceil(360_000 / fillerChunk.length));
    assert.ok(filler350KB.length >= 350_000, `Expected >= 350KB filler, got ${filler350KB.length}`);

    // 1) Completed 350KB with leading heading -> early stop on first heading
    const completedWithHeading = `**定位封包加密偏移**\n${filler350KB}\n${bodySentinel}\n**末尾标题不应触发扫描**\n`;
    const t0 = performance.now();
    const hHeading = extractThinkingHeadline(completedWithHeading, false);
    const dtHeading = performance.now() - t0;
    assert.equal(hHeading, '定位封包加密偏移');
    assert.ok(dtHeading < 100, `Completed heading extraction on 350KB took too long: ${dtHeading.toFixed(2)}ms`);

    // 2) Completed 350KB pure prose (no headings) -> bounded prefix window
    const completedPureProse = `先确认引擎主程序架构与字符集编码。随后对比原版样本。\n${filler350KB}\n${bodySentinel}`;
    const t1 = performance.now();
    const hProse = extractThinkingHeadline(completedPureProse, false);
    const dtProse = performance.now() - t1;
    assert.equal(hProse, '先确认引擎主程序架构与字符集编码。');
    assert.ok(dtProse < 100, `Completed prose extraction on 350KB took too long: ${dtProse.toFixed(2)}ms`);

    // 3) Streaming 350KB -> bounded trailing 4KB window
    const streaming350KB = `**远古开场标题**\n${filler350KB}\n${bodySentinel}\n正在验证第 42 条文本回读一致性。\n已确认 UTF-16LE 变长写回通过。`;
    const t2 = performance.now();
    const hStream = extractThinkingHeadline(streaming350KB, true);
    const dtStream = performance.now() - t2;
    assert.equal(hStream, '已确认 UTF-16LE 变长写回通过。');
    assert.ok(dtStream < 100, `Streaming tail extraction on 350KB took too long: ${dtStream.toFixed(2)}ms`);

    // 4) Collapsed <ThinkingBlock> SSR MUST NOT mount 350KB hidden body (lazy: true)
    const collapsedCompletedHtml = renderToStaticMarkup(
      React.createElement(ThinkingBlock, { thinking: completedWithHeading, isStreaming: false })
    );
    assert.ok(collapsedCompletedHtml.includes('定位封包加密偏移'), 'Collapsed ThinkingBlock must render extracted headline');
    assert.equal(
      collapsedCompletedHtml.includes(bodySentinel),
      false,
      'Collapsed ThinkingBlock must NOT mount 350KB thinking body into DOM while collapsed'
    );
    assert.ok(
      collapsedCompletedHtml.length < 4096,
      `Collapsed ThinkingBlock SSR markup should stay tiny (<4KB), got ${collapsedCompletedHtml.length} chars`
    );

    const collapsedStreamingHtml = renderToStaticMarkup(
      React.createElement(ThinkingBlock, { thinking: streaming350KB, isStreaming: true })
    );
    assert.ok(collapsedStreamingHtml.includes('已确认 UTF-16LE 变长写回通过。'));
    assert.equal(
      collapsedStreamingHtml.includes(bodySentinel),
      false,
      'Collapsed streaming ThinkingBlock must NOT mount 350KB thinking body while collapsed'
    );
    assert.ok(collapsedStreamingHtml.length < 4096);

    // 5) Both ThinkingBlock and ToolCallGroup are wrapped with React.memo
    assert.equal(
      (ThinkingBlock as unknown as { $$typeof?: symbol }).$$typeof,
      Symbol.for('react.memo'),
      'ThinkingBlock must be wrapped with React.memo'
    );
    assert.equal(
      (ToolCallGroup as unknown as { $$typeof?: symbol }).$$typeof,
      Symbol.for('react.memo'),
      'ToolCallGroup must be wrapped with React.memo'
    );
  });
});

describe('Per-Subagent-Role Model & Thinking Configuration — API parity & UI contracts', () => {
  it('calls GET/POST /api/config/subagents with exact payloads, reset values, AbortSignal & error propagation', async () => {
    const originalFetch = globalThis.fetch;
    const captured: Array<{ url: string; method?: string; body?: unknown; hasSignal: boolean }> = [];
    const sampleState = {
      global: {
        roles: {
          translator: { model: 'deepseek/deepseek-chat', thinkingLevel: 'low' },
          'role-checker': { model: '', thinkingLevel: 'default' },
          'scene-summarizer': { model: '', thinkingLevel: 'default' },
          'story-analyst': { model: '', thinkingLevel: 'default' },
          custom: { model: '', thinkingLevel: 'default' },
        },
      },
      workspaceOverride: null,
      effective: {
        roles: {
          translator: { model: 'deepseek/deepseek-chat', thinkingLevel: 'low' },
          'role-checker': { model: '', thinkingLevel: 'default' },
          'scene-summarizer': { model: '', thinkingLevel: 'default' },
          'story-analyst': { model: '', thinkingLevel: 'default' },
          custom: { model: '', thinkingLevel: 'default' },
        },
      },
      roleDefaults: {
        translator: { role: 'translator', defaultThinkingLevel: 'off', fallbackModelSource: 'main' },
        'role-checker': { role: 'role-checker', defaultThinkingLevel: 'off', fallbackModelSource: 'qa_enhance_or_main' },
        'scene-summarizer': { role: 'scene-summarizer', defaultThinkingLevel: 'off', fallbackModelSource: 'qa_enhance_or_main' },
        'story-analyst': { role: 'story-analyst', defaultThinkingLevel: 'off', fallbackModelSource: 'qa_enhance_or_main' },
        custom: { role: 'custom', defaultThinkingLevel: 'off', fallbackModelSource: 'main' },
      },
    };

    let failNext = false;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      captured.push({
        url: String(input),
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        hasSignal: Boolean(init?.signal),
      });
      if (failNext) {
        failNext = false;
        return new Response(JSON.stringify({ error: 'Unknown subagent role "bad"' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: true, ...sampleState }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(sampleState), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const ac = new AbortController();
      const loaded = await fetchSubagentModelsConfig(ac.signal);
      assert.equal(loaded.effective.roles.translator.model, 'deepseek/deepseek-chat');
      assert.equal(loaded.roleDefaults.translator.defaultThinkingLevel, 'off');
      assert.equal(loaded.roleDefaults['role-checker'].defaultThinkingLevel, 'off');
      assert.equal(loaded.roleDefaults['scene-summarizer'].defaultThinkingLevel, 'off');
      assert.equal(loaded.roleDefaults['story-analyst'].defaultThinkingLevel, 'off');
      assert.equal(loaded.roleDefaults.custom.defaultThinkingLevel, 'off');
      assert.equal(captured[0].url, '/api/config/subagents');
      assert.equal(captured[0].hasSignal, true);

      const saved = await updateSubagentModelsConfig({
        roles: {
          translator: { model: 'deepseek/deepseek-chat', thinkingLevel: 'low' },
          'role-checker': { model: null, thinkingLevel: 'default' },
        },
      });
      assert.equal(saved.ok, true);
      assert.equal(captured[1].url, '/api/config/subagents');
      assert.equal(captured[1].method, 'POST');
      assert.deepEqual(captured[1].body, {
        roles: {
          translator: { model: 'deepseek/deepseek-chat', thinkingLevel: 'low' },
          'role-checker': { model: null, thinkingLevel: 'default' },
        },
      });

      failNext = true;
      await assert.rejects(
        () => updateSubagentModelsConfig({ roles: { translator: { model: '' } } }),
        /Unknown subagent role "bad"/
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('SubagentsTab SSR renders default thinking level "off" for all 5 roles while keeping manual low/medium/high opt-in options', () => {
    const html = renderToStaticMarkup(
      React.createElement(SubagentsTab, {
        isOpen: true,
        availableModels: [],
        translatorConfig: null,
      })
    );

    const expectedDefaults: ReadonlyArray<{
      role: string;
      defaultThinking: 'off';
      descriptionFragment: string;
    }> = [
      { role: 'translator', defaultThinking: 'off', descriptionFragment: '思考强度 off' },
      {
        role: 'role-checker',
        defaultThinking: 'off',
        descriptionFragment: '思考强度 off（如需深度推理可手动调为 low/medium）',
      },
      { role: 'scene-summarizer', defaultThinking: 'off', descriptionFragment: '思考强度 off' },
      { role: 'story-analyst', defaultThinking: 'off', descriptionFragment: '思考强度 off' },
      { role: 'custom', defaultThinking: 'off', descriptionFragment: '思考强度 off' },
    ];

    for (const item of expectedDefaults) {
      const selectPattern = new RegExp(
        `<select[^>]*name="subagentThinking_${item.role}"[^>]*>([\\s\\S]*?)<\\/select>`
      );
      const match = selectPattern.exec(html);
      assert.ok(match, `Expected SSR <select name="subagentThinking_${item.role}"> in SubagentsTab`);
      const defaultOptPattern = /<option value="default"[^>]*>([^<]*)<\/option>/;
      const optMatch = defaultOptPattern.exec(match[1]);
      assert.ok(optMatch, `Expected default <option> for role "${item.role}"`);
      assert.equal(
        optMatch[1],
        `跟随默认（当前：${item.defaultThinking}）`,
        `Role "${item.role}" default thinking option text mismatch`
      );
      for (const optVal of ['low', 'medium', 'high']) {
        assert.ok(
          match[1].includes(`value="${optVal}"`),
          `Role "${item.role}" thinking select must keep manual "${optVal}" opt-in option`
        );
      }
      assert.ok(
        html.includes(`>${item.role}</code>`) && html.includes(item.descriptionFragment),
        `Expected role badge and "${item.descriptionFragment}" copy for "${item.role}"`
      );
    }

    const mediumOptionMatches = html.match(/跟随默认（当前：medium）/g) ?? [];
    const offOptionMatches = html.match(/跟随默认（当前：off）/g) ?? [];
    assert.equal(mediumOptionMatches.length, 0, 'No role should default to thinking level "medium"');
    assert.equal(offOptionMatches.length, 5, 'All 5 roles (translator, role-checker, scene-summarizer, story-analyst, custom) should show default thinking level "off"');
    assert.equal(
      html.includes('跟随默认（当前：角色默认）'),
      false,
      'SubagentsTab must not render fallback "角色默认" when all 5 roles have explicit default thinking levels'
    );
  });
});

describe('Smoke window per-process audio mute frontend contracts [SmokeTab, SmokeViewportPanel, api/smoke]', () => {
  it('setLiveSmokeMuted sends POST /api/workbench/smoke/live/mute with workspace header and boolean muted payload', async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{
      url: string;
      method?: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];
    let failNext = false;

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const headerObj: Record<string, string> = {};
      headers.forEach((v, k) => {
        headerObj[k.toLowerCase()] = v;
      });
      const parsedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      calls.push({
        url: String(input),
        method: init?.method,
        headers: headerObj,
        body: parsedBody,
      });
      if (failNext) {
        return new Response(JSON.stringify({ error: 'Mute toggle rejected' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          state: {
            sessionId: 'live-mute-1',
            status: 'running',
            mode: 'patched',
            exeRel: 'Game.exe',
            windowTitle: 'Mute VN',
            pid: 1234,
            width: 1280,
            height: 720,
            captureMethod: 'wgc',
            frameSeq: 1,
            lastFrameAt: '2026-12-08T00:00:00.000Z',
            startedAt: '2026-12-08T00:00:00.000Z',
            error: null,
            viewerCount: 1,
            pausedStream: false,
            muted: Boolean(parsedBody.muted),
            smokeMode: 'boot',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const unmuted = await setLiveSmokeMuted(false, 'E:/games/demo-vn');
      assert.equal(unmuted.ok, true);
      assert.equal(unmuted.state.muted, false);

      const muted = await setLiveSmokeMuted(true, 'E:/games/demo-vn');
      assert.equal(muted.ok, true);
      assert.equal(muted.state.muted, true);

      failNext = true;
      await assert.rejects(() => setLiveSmokeMuted(false, 'E:/games/demo-vn'), /Mute toggle rejected/);
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(calls[0].url, '/api/workbench/smoke/live/mute');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers['content-type'], 'application/json');
    assert.equal(calls[0].headers['x-papercup-workspace'], encodeURIComponent('E:/games/demo-vn'));
    assert.deepEqual(calls[0].body, { muted: false });

    assert.equal(calls[1].url, '/api/workbench/smoke/live/mute');
    assert.deepEqual(calls[1].body, { muted: true });
  });

  it('SmokeTab defaults muteAudio to true and SmokeViewportPanel renders stateful mute/unmute controls', () => {
    // SmokeTab SSR contract
    const smokeTabHtml = renderToStaticMarkup(React.createElement(SmokeTab, { isOpen: true }));
    assert.match(smokeTabHtml, /冒烟窗口默认静音/);
    assert.match(smokeTabHtml, /name="smokeMuteAudio"[^>]*checked=""|checked=""[^>]*name="smokeMuteAudio"/);

    // SmokeViewportPanel SSR contracts

    const baseRunningState = {
      sessionId: 'live-ui-1',
      status: 'running' as const,
      mode: 'patched' as const,
      exeRel: 'Game.exe',
      windowTitle: 'Demo VN',
      pid: 4321,
      width: 1280,
      height: 720,
      captureMethod: 'wgc',
      frameSeq: 2,
      lastFrameAt: '2026-12-08T00:00:00.000Z',
      startedAt: '2026-12-08T00:00:00.000Z',
      error: null,
      viewerCount: 1,
      pausedStream: false,
      muted: true,
      smokeMode: 'boot' as const,
    };

    const mutedHtml = renderToStaticMarkup(
      React.createElement(SmokeViewportPanel, {
        isOpen: true,
        activeWorkspace: 'E:/games/demo-vn',
        liveState: baseRunningState,
        onStateChange: () => {},
        onClose: () => {},
      })
    );
    assert.match(mutedHtml, /aria-pressed="true"/);
    assert.match(mutedHtml, /aria-label="取消静音"/);
    assert.match(mutedHtml, /· 静音/);

    const unmutedHtml = renderToStaticMarkup(
      React.createElement(SmokeViewportPanel, {
        isOpen: true,
        activeWorkspace: 'E:/games/demo-vn',
        liveState: { ...baseRunningState, muted: false },
        onStateChange: () => {},
        onClose: () => {},
      })
    );
    assert.match(unmutedHtml, /aria-pressed="false"/);
    assert.match(unmutedHtml, /aria-label="静音"/);
    assert.doesNotMatch(unmutedHtml, /· 静音/);

    const idleHtml = renderToStaticMarkup(
      React.createElement(SmokeViewportPanel, {
        isOpen: true,
        activeWorkspace: 'E:/games/demo-vn',
        liveState: { ...baseRunningState, status: 'idle', sessionId: null },
        onStateChange: () => {},
        onClose: () => {},
      })
    );
    assert.doesNotMatch(idleHtml, /aria-label="取消静音"|aria-label="静音"/);
  });
});

describe('Tracks 1–3 — messageWindow fingerprinting, pagination query builders, LoadEarlierBar, and streaming CharacterRosterFormCard', () => {
  it('computeSessionHistoryFingerprint incorporates messageWindow startIndex and totalCount', () => {
    const base: SessionHistoryState = {
      sessionId: 'sess-win-1',
      persisted: true,
      workspace: 'E:/games/demo',
      messages: [
        { id: 'm-1', role: 'user', content: 'hi', timestamp: '12:00' },
        { id: 'm-2', role: 'assistant', content: 'hello', timestamp: '12:01' },
      ],
      sessions: [],
      isRunning: false,
      isCompacting: false,
      subagentTasks: [],
      chatForms: [],
    };

    const fpNoWindow = computeSessionHistoryFingerprint(base);
    const fpPage1 = computeSessionHistoryFingerprint({
      ...base,
      messageWindow: { totalCount: 140, startIndex: 80, endIndex: 140, hasMore: true },
    });
    const fpPage1Same = computeSessionHistoryFingerprint({
      ...base,
      messageWindow: { totalCount: 140, startIndex: 80, endIndex: 140, hasMore: true },
    });
    const fpExpandedStart = computeSessionHistoryFingerprint({
      ...base,
      messageWindow: { totalCount: 140, startIndex: 20, endIndex: 140, hasMore: true },
    });
    const fpMoreTotal = computeSessionHistoryFingerprint({
      ...base,
      messageWindow: { totalCount: 142, startIndex: 80, endIndex: 142, hasMore: true },
    });

    assert.equal(fpPage1, fpPage1Same);
    assert.notEqual(fpNoWindow, fpPage1);
    assert.notEqual(fpPage1, fpExpandedStart, 'Shifting startIndex must change session history fingerprint');
    assert.notEqual(fpPage1, fpMoreTotal, 'Growing totalCount must change session history fingerprint');
  });

  it('fetchSessionHistory and fetchSubagentTaskDetail build exact pagination query URLs and ignore invalid negative/NaN values', async () => {
    const requestedUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      await fetchSessionHistory();
      await fetchSessionHistory(undefined, { limit: 60 });
      await fetchSessionHistory(undefined, { limit: 40, before: 80 });
      await fetchSessionHistory(undefined, { limit: 0 });
      await fetchSessionHistory(undefined, { limit: -5, before: Number.NaN });
      await fetchSessionHistory(undefined, { limit: 35.9, before: 12.7 });

      await fetchSubagentTaskDetail('task 1/a');
      await fetchSubagentTaskDetail('task-42', undefined, { limit: 60, before: 120 });
      await fetchSubagentTaskDetail('task-42', undefined, { limit: 0 });
      await fetchSubagentTaskDetail('task-42', undefined, { limit: -1, before: -10 });
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.deepEqual(requestedUrls, [
      '/api/session/history',
      '/api/session/history?limit=60',
      '/api/session/history?limit=40&before=80',
      '/api/session/history?limit=0',
      '/api/session/history',
      '/api/session/history?limit=35&before=12',
      '/api/subagents/tasks/task%201%2Fa',
      '/api/subagents/tasks/task-42?limit=60&before=120',
      '/api/subagents/tasks/task-42?limit=0',
      '/api/subagents/tasks/task-42',
    ]);
  });

  it('LoadEarlierBar renders remaining count, loading state, and hides when remainingCount <= 0', () => {
    const emptyHtml = renderToStaticMarkup(
      React.createElement(LoadEarlierBar, { remainingCount: 0, loading: false, onLoadEarlier: () => {} })
    );
    assert.equal(emptyHtml, '');

    const idleHtml = renderToStaticMarkup(
      React.createElement(LoadEarlierBar, { remainingCount: 47, loading: false, onLoadEarlier: () => {} })
    );
    assert.match(idleHtml, /加载更早消息（还有 47 条）/);
    assert.doesNotMatch(idleHtml, /disabled=""/);

    const loadingHtml = renderToStaticMarkup(
      React.createElement(LoadEarlierBar, { remainingCount: 47, loading: true, onLoadEarlier: () => {} })
    );
    assert.match(loadingHtml, /正在加载更早消息/);
    assert.match(loadingHtml, /disabled=""/);
  });

  it('CharacterRosterFormCard renders streaming auto-continue CTA labels when isTurnBusy is true', () => {
    const baseForm: ChatFormRecord = {
      formId: 'form-stream-ui-1',
      kind: 'character_roster',
      status: 'pending',
      title: '角色译名确认',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      items: [
        {
          id: 'char-1',
          sourceName: 'エル',
          defaultTarget: '艾露',
          targetName: '艾露',
          speakerIds: ['エル'],
          aliases: [],
          gender: 'female',
          occurrences: 5,
          samples: ['おはよう'],
        },
      ],
    };

    const busyWithCharsHtml = renderToStaticMarkup(
      React.createElement(CharacterRosterFormCard, {
        form: baseForm,
        isTurnBusy: true,
        onSubmitForm: async () => {},
      })
    );
    assert.match(busyWithCharsHtml, /确认译名（回复完后自动翻译）/);

    const busyZeroCharsHtml = renderToStaticMarkup(
      React.createElement(CharacterRosterFormCard, {
        form: { ...baseForm, items: [] },
        isTurnBusy: true,
        onSubmitForm: async () => {},
      })
    );
    assert.match(busyZeroCharsHtml, /确认无出场角色（回复完后自动翻译）/);

    const idleWithCharsHtml = renderToStaticMarkup(
      React.createElement(CharacterRosterFormCard, {
        form: baseForm,
        isTurnBusy: false,
        onSubmitForm: async () => {},
      })
    );
    assert.match(idleWithCharsHtml, /确认译名并开始翻译/);
  });
});

describe('Proofreading windows real-time sync — unseen live overlays, subagent auto-follow, and live post-QA SSR badge', () => {
  const mkOverlay = (
    thinking: string,
    content: string,
    firstSeenSeq?: number
  ): LiveMessageOverlay => ({
    thinking: { text: thinking, offset: thinking.length },
    content: { text: content, offset: content.length },
    ...(firstSeenSeq !== undefined ? { firstSeenSeq } : {}),
  });

  it('collectUnseenLiveOverlays returns unseen running overlays for taskId ordered by firstSeenSeq + id tie-break, filtering seen/other-task/empty and terminal states', () => {
    const overlays: Record<string, LiveMessageOverlay> = {
      // Unseen overlays for target task with out-of-order insertion & seq tie
      'task-1-msg-late': mkOverlay('', 'third', 30),
      'task-1-msg-tie-b': mkOverlay('think-b', 'tie-b', 10),
      'task-1-msg-tie-a': mkOverlay('think-a', '', 10),
      'task-1-msg-noseq-z': mkOverlay('', 'no-seq-z'),
      'task-1-msg-noseq-a': mkOverlay('no-seq-a', ''),
      // Already present in snapshot -> must be excluded (no duplication)
      'task-1-msg-seen': mkOverlay('seen-think', 'seen-content', 1),
      // Empty overlay (both thinking and content empty) -> must be excluded
      'task-1-msg-empty': mkOverlay('', '', 2),
      // Different taskIds (including tricky prefix lookalike task-10) -> must be excluded
      'task-10-msg-1': mkOverlay('other-think', 'other-content', 3),
      'task-2-msg-1': mkOverlay('other-2', 'other-2', 4),
    };
    const seen = new Set<string>(['task-1-msg-seen']);

    // a) & b) running status: deterministic ordering by firstSeenSeq then id, excluding seen/other/empty
    const collected = collectUnseenLiveOverlays('task-1', 'running', seen, overlays);
    assert.deepEqual(collected, [
      { id: 'task-1-msg-tie-a', thinking: 'think-a', content: '' },
      { id: 'task-1-msg-tie-b', thinking: 'think-b', content: 'tie-b' },
      { id: 'task-1-msg-late', thinking: '', content: 'third' },
      { id: 'task-1-msg-noseq-a', thinking: 'no-seq-a', content: '' },
      { id: 'task-1-msg-noseq-z', thinking: '', content: 'no-seq-z' },
    ]);

    // c) non-running terminal states & empty taskId -> must return [] (no terminal ghosting)
    for (const terminalStatus of ['completed', 'error', 'aborted', 'idle', '']) {
      assert.deepEqual(
        collectUnseenLiveOverlays('task-1', terminalStatus, seen, overlays),
        [],
        `Expected [] for status="${terminalStatus}"`
      );
    }
    assert.deepEqual(collectUnseenLiveOverlays('', 'running', seen, overlays), []);
  });

  it('resolveAutoFollowSubagentTaskId honors opt-in guard, anti-flicker pinning, terminal handoff, fast-chunk catchup, and session preference', () => {
    const mkTask = (
      taskId: string,
      status: string,
      startedAt: string,
      overrides?: Partial<AutoFollowTaskLike>
    ): AutoFollowTaskLike => ({
      taskId,
      role: 'role-checker',
      status,
      sessionId: 'sess-A',
      startedAt,
      ...overrides,
    });

    const concurrentRunning: AutoFollowTaskLike[] = [
      mkTask('rc-1', 'running', '2026-12-11T00:00:01.000Z'),
      mkTask('rc-2', 'running', '2026-12-11T00:00:02.000Z'),
      mkTask('tr-1', 'running', '2026-12-11T00:00:05.000Z', { role: 'translator' }),
    ];

    // a) Never switches when followRole is false/omitted or roleFilter is omitted/null/empty
    assert.equal(
      resolveAutoFollowSubagentTaskId({
        tasks: concurrentRunning,
        roleFilter: 'role-checker',
        currentTaskId: 'rc-old',
        followRole: false,
      }),
      'rc-old'
    );
    assert.equal(
      resolveAutoFollowSubagentTaskId({
        tasks: concurrentRunning,
        roleFilter: 'role-checker',
        currentTaskId: 'rc-old',
      }),
      'rc-old'
    );
    assert.equal(
      resolveAutoFollowSubagentTaskId({
        tasks: concurrentRunning,
        roleFilter: null,
        currentTaskId: 'rc-old',
        followRole: true,
      }),
      'rc-old'
    );
    assert.equal(
      resolveAutoFollowSubagentTaskId({
        tasks: concurrentRunning,
        roleFilter: '',
        currentTaskId: 'rc-old',
        followRole: true,
      }),
      'rc-old'
    );

    // b) Stays pinned on currentTaskId while still running, even when a newer concurrent same-role chunk is running
    assert.equal(
      resolveAutoFollowSubagentTaskId({
        tasks: concurrentRunning,
        roleFilter: 'role-checker',
        currentTaskId: 'rc-1',
        followRole: true,
        activeSessionId: 'sess-A',
      }),
      'rc-1'
    );

    // c) Switches immediately to next running same-role chunk once currentTaskId completes / errors / aborts
    for (const finishedStatus of ['completed', 'error', 'aborted']) {
      const tasksAfterFinish: AutoFollowTaskLike[] = [
        mkTask('rc-1', finishedStatus, '2026-12-11T00:00:01.000Z'),
        mkTask('rc-2', 'running', '2026-12-11T00:00:02.000Z'),
        mkTask('tr-1', 'running', '2026-12-11T00:00:05.000Z', { role: 'translator' }),
      ];
      assert.equal(
        resolveAutoFollowSubagentTaskId({
          tasks: tasksAfterFinish,
          roleFilter: 'role-checker',
          currentTaskId: 'rc-1',
          followRole: true,
          activeSessionId: 'sess-A',
        }),
        'rc-2',
        `Expected switch to next running chunk after status="${finishedStatus}"`
      );
    }

    // d) Switches to a newer completed task (startedAt > current.startedAt) if a fast chunk finished between renders
    const fastCompleted: AutoFollowTaskLike[] = [
      mkTask('rc-1', 'completed', '2026-12-11T00:00:01.000Z'),
      mkTask('rc-2', 'completed', '2026-12-11T00:00:03.000Z'),
      mkTask('tr-9', 'completed', '2026-12-11T00:00:09.000Z', { role: 'translator' }),
    ];
    assert.equal(
      resolveAutoFollowSubagentTaskId({
        tasks: fastCompleted,
        roleFilter: 'role-checker',
        currentTaskId: 'rc-1',
        followRole: true,
        activeSessionId: 'sess-A',
      }),
      'rc-2'
    );
    // Already on newest completed task -> remains pinned
    assert.equal(
      resolveAutoFollowSubagentTaskId({
        tasks: fastCompleted,
        roleFilter: 'role-checker',
        currentTaskId: 'rc-2',
        followRole: true,
        activeSessionId: 'sess-A',
      }),
      'rc-2'
    );

    // e) Prefers tasks matching activeSessionId and falls back cleanly when none match
    const multiSessionTasks: AutoFollowTaskLike[] = [
      mkTask('rc-sess-a', 'running', '2026-12-11T00:00:01.000Z', { sessionId: 'sess-A' }),
      mkTask('rc-sess-b', 'running', '2026-12-11T00:00:05.000Z', { sessionId: 'sess-B' }),
    ];
    assert.equal(
      resolveAutoFollowSubagentTaskId({
        tasks: multiSessionTasks,
        roleFilter: 'role-checker',
        currentTaskId: null,
        followRole: true,
        activeSessionId: 'sess-A',
      }),
      'rc-sess-a'
    );
    // Fallback when no task matches activeSessionId -> picks newest running from roleMatches
    assert.equal(
      resolveAutoFollowSubagentTaskId({
        tasks: multiSessionTasks,
        roleFilter: 'role-checker',
        currentTaskId: null,
        followRole: true,
        activeSessionId: 'sess-Z',
      }),
      'rc-sess-b'
    );
  });

  it('EngineeringPanel renders live semantic QA progress "审校中 2/5 片" via livePostQaProgress and falls back cleanly when null', () => {
    const baseStatus: EngineeringStatus = {
      workspace: 'E:\\Games\\Demo',
      engine: 'RenPy',
      engineId: 'renpy',
      engineName: 'RenPy',
      engineKnown: true,
      rawStatus: 'ok',
      hasUnpacked: true,
      hasBuild: true,
      postQa: {
        ok: true,
        deterministicPassed: 42,
        deterministicFailed: 0,
        roleCheckerChunksReviewed: 5,
        roleCheckerChunksTotal: 5,
        roleCheckerErrors: 0,
        semanticQaComplete: true,
      },
    };

    const liveHtml = renderToStaticMarkup(
      React.createElement(EngineeringPanel, {
        status: baseStatus,
        workbenchState: null,
        livePostQaProgress: { completed: 2, total: 5 },
        onRefresh: () => {},
        onClose: () => {},
      })
    );
    assert.match(liveHtml, /审校中 2\/5 片/);
    assert.doesNotMatch(liveHtml, /已通过 42 段/);

    const settledHtml = renderToStaticMarkup(
      React.createElement(EngineeringPanel, {
        status: baseStatus,
        workbenchState: null,
        livePostQaProgress: null,
        onRefresh: () => {},
        onClose: () => {},
      })
    );
    assert.doesNotMatch(settledHtml, /审校中 2\/5 片/);
    assert.match(settledHtml, /已通过 42 段/);
  });
});

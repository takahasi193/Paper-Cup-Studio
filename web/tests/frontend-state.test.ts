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
  reconcileBufferedChunks,
  reconcileOverlayWithSnapshot,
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
  compactSession,
  compactSubagent,
  EngineeringStatus,
  fetchEngineeringStatus,
  fetchQaEnhanceConfig,
  fetchSubagentModelsConfig,
  fetchUiLocalizeConfig,
  fetchWorkbenchCorpus,
  getClientWorkspace,
  getLiveSmokeStreamUrl,
  getWorkspaceStreamUrl,
  indexWorkspaceRuntimes,
  installWorkbenchTool,
  normalizeWorkspaceKey,
  openWorkbenchFolder,
  parseSlashCompactCommand,
  pickWorkbenchToolDir,
  resolveEngineDisplay,
  selectWorkspace,
  SessionHistoryState,
  setClientWorkspace,
  SUBAGENT_ROLE_CONFIG_KEYS,
  SUBAGENT_THINKING_PREFERENCES,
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
  it('maps vn_extract_roster and vn_request_character_confirmation to localized tool display labels', () => {
    assert.equal(getToolDisplayLabel('vn_extract_roster'), '提取角色名册');
    assert.equal(getToolDisplayLabel('vn_request_character_confirmation'), '发送角色译名确认表单');
  });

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

  it('retains fixed state-machine invariants in SubagentTaskView.tsx, Sidebar.tsx, Composer.tsx, api.ts and App.tsx', () => {
    const subagentSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'subagent', 'SubagentTaskView.tsx'),
      'utf8'
    );
    assert.equal(subagentSrc.includes('mergeOverlapText'), false);
    assert.ok(subagentSrc.includes('resolvedTaskIdRef.current !== targetId'));
    assert.equal(subagentSrc.includes("case 'reverser':"), false, 'SubagentTaskView must not special-case deleted built-in reverser');

    const sidebarSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'layout', 'Sidebar.tsx'),
      'utf8'
    );
    const builtinMatch = /const\s+BUILTIN_ROLES\s*=\s*\[([^\]]+)\]\s*as\s*const/.exec(sidebarSrc);
    assert.ok(builtinMatch, 'Sidebar.tsx must declare BUILTIN_ROLES as const');
    const parsedRoles = Array.from(builtinMatch[1].matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1]);
    assert.deepEqual(parsedRoles, ['translator', 'role-checker'], 'Sidebar.tsx BUILTIN_ROLES must list only translator and role-checker');

    const apiSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'lib', 'api.ts'), 'utf8');
    assert.equal(/reverser\s*:\s*TokenUsageBucket/.test(apiSrc), false, 'api.ts must not expose removed breakdown.reverser');
    const composerSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'chat', 'Composer.tsx'),
      'utf8'
    );
    assert.equal(composerSrc.includes('breakdown.reverser'), false, 'Composer.tsx must not reference removed breakdown.reverser');

    const appSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'App.tsx'), 'utf8');
    assert.equal(appSrc.includes('lastSettingsToastAtRef'), false);
    assert.equal(appSrc.includes('< 1500'), false);
    assert.equal(/<SettingsDialog[\s\S]*?busy=\{isStreaming\}/.test(appSrc), false);
    assert.equal(/<ConfirmDialog[\s\S]*?busy=\{isStreaming\}/.test(appSrc), false);
  });

  it('enforces structural, accessibility, IME and SSE contracts for CharacterRosterFormCard, MessageItem and useAgentStream', () => {
    const formCardSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'chat', 'CharacterRosterFormCard.tsx'),
      'utf8'
    );

    // Semantic <form> and <search> (with <search> placed outside/before <form> so Enter in filter never submits)
    const searchIdx = formCardSrc.indexOf('<search');
    const formIdx = formCardSrc.indexOf('<form');
    assert.ok(searchIdx !== -1, 'CharacterRosterFormCard must render a semantic <search> filter landmark');
    assert.ok(formIdx !== -1, 'CharacterRosterFormCard must render a semantic <form>');
    assert.ok(searchIdx < formIdx, '<search> landmark must stay outside/before <form> so Enter does not submit');
    assert.ok(/<form[\s\S]*?method="POST"/.test(formCardSrc), '<form> must declare method="POST"');
    assert.ok(/<form[\s\S]*?noValidate/.test(formCardSrc), '<form> must declare noValidate for custom inline validation');

    // Accessible inline error & live announcement attributes
    assert.ok(formCardSrc.includes('aria-invalid='), 'CharacterRosterFormCard inputs must bind aria-invalid');
    assert.ok(formCardSrc.includes('aria-describedby='), 'CharacterRosterFormCard inputs must bind aria-describedby');
    assert.ok(formCardSrc.includes('aria-live="polite"'), 'CharacterRosterFormCard must expose a polite status live region');
    assert.ok(formCardSrc.includes('role="alert"'), 'CharacterRosterFormCard must render submit errors with role="alert"');

    // CJK IME composition guard on Enter
    assert.ok(
      formCardSrc.includes('isComposing') && formCardSrc.includes('229'),
      'CharacterRosterFormCard must guard Enter keydown against CJK IME composition (isComposing / keyCode 229)'
    );

    // Every <button> must declare an explicit type attribute (prevent accidental form submission by non-submit controls)
    const buttonTags = Array.from(formCardSrc.matchAll(/<button\b([\s\S]*?)>/g)).map((m) => m[1]);
    assert.ok(buttonTags.length >= 6, `Expected multiple buttons in CharacterRosterFormCard, found ${buttonTags.length}`);
    let submitButtonCount = 0;
    for (const attrs of buttonTags) {
      const typeMatch = /\btype="(button|submit)"/.exec(attrs);
      assert.ok(
        typeMatch !== null,
        `Every <button> in CharacterRosterFormCard must explicitly specify type="button" or type="submit", found: <button${attrs}>`
      );
      if (typeMatch[1] === 'submit') submitButtonCount += 1;
    }
    assert.equal(submitButtonCount, 1, 'Exactly one primary submit button should have type="submit"');

    // SSE listener & sync_state hydration in useAgentStream.ts
    const streamSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'hooks', 'useAgentStream.ts'), 'utf8');
    assert.ok(
      streamSrc.includes("addEventListener('chat_form_updated'"),
      'useAgentStream must subscribe to chat_form_updated SSE events'
    );
    assert.ok(
      streamSrc.includes('Array.isArray(data.chatForms)'),
      'useAgentStream must hydrate chatForms from sync_state SSE events'
    );

    // MessageItem.tsx linkage to CharacterRosterFormCard via details.chatFormId
    const msgItemSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'chat', 'MessageItem.tsx'), 'utf8');
    assert.ok(msgItemSrc.includes('CharacterRosterFormCard'), 'MessageItem must render CharacterRosterFormCard');
    assert.ok(
      msgItemSrc.includes('details?.chatFormId') && msgItemSrc.includes('chatForms?.[formId]'),
      'MessageItem must link tool result chatFormId to live chatForms state'
    );

    // CharacterRosterFormCard.tsx & api.ts dismissedNames / excludedItems / 0-character confirm / one-click restore contracts
    assert.ok(
      formCardSrc.includes('form.excludedItems') && formCardSrc.includes('excludedRows'),
      'CharacterRosterFormCard must hydrate and manage form.excludedItems'
    );
    assert.ok(
      formCardSrc.includes('handleDismissOrRemoveRow') && formCardSrc.includes('handleRestoreExcluded'),
      'CharacterRosterFormCard must support dismissing rows into excluded list and one-click restoring them'
    );
    assert.ok(
      formCardSrc.includes('恢复为角色'),
      'CharacterRosterFormCard must expose a one-click "恢复为角色" restore action for excluded items'
    );
    assert.ok(
      formCardSrc.includes('rows.length === 0 && excludedRows.length === 0') &&
        formCardSrc.includes('确认无出场角色'),
      'CharacterRosterFormCard must allow 0-character confirmation when excludedRows is non-empty'
    );
    assert.ok(
      formCardSrc.includes('dismissedNames'),
      'CharacterRosterFormCard must forward dismissedNames in submit payload'
    );

    const apiSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'lib', 'api.ts'), 'utf8');
    assert.ok(
      apiSrc.includes('export interface ChatFormExcludedItem') &&
        apiSrc.includes('excludedItems?: ChatFormExcludedItem[]') &&
        apiSrc.includes('dismissedCount?: number') &&
        apiSrc.includes('dismissedNames?: string[]'),
      'web/src/lib/api.ts must type ChatFormExcludedItem, excludedItems, dismissedCount, and dismissedNames'
    );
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

  it('enforces minimalist UI contract: no explicit Compact button, /compact interception in Composer & SubagentTaskView, CompactionDividerCard in MessageItem', () => {
    const composerSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'chat', 'Composer.tsx'), 'utf8');
    const subagentSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'subagent', 'SubagentTaskView.tsx'),
      'utf8'
    );
    const msgItemSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'chat', 'MessageItem.tsx'), 'utf8');
    const streamSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'hooks', 'useAgentStream.ts'), 'utf8');

    // 1. Minimalist UI invariant: NEVER render an explicit manual Compact button in Composer or SubagentTaskView
    for (const [label, src] of [
      ['Composer.tsx', composerSrc],
      ['SubagentTaskView.tsx', subagentSrc],
    ] as const) {
      const buttonBlocks = Array.from(src.matchAll(/<button\b[\s\S]*?<\/button>/g)).map((m) => m[0]);
      assert.ok(buttonBlocks.length > 0, `Expected buttons in ${label}`);
      for (const btn of buttonBlocks) {
        assert.equal(
          /\bonCompact\b|\bhandleCompactSubagent\b|\bcompactSession\b|\bcompactSubagent\b|压缩上下文|\/compact/i.test(
            btn
          ),
          false,
          `${label} must NOT render an explicit manual Compact button; found: ${btn.slice(0, 200)}`
        );
      }
    }

    // 2. /compact slash interception MUST be wired in BOTH Composer.tsx (idle + streaming) and SubagentTaskView.tsx (idle + running)
    const composerCompactMatches = composerSrc.match(/parseSlashCompactCommand\(/g) ?? [];
    assert.ok(
      composerCompactMatches.length >= 2,
      `Composer.tsx must intercept /compact in both idle submit and streaming queue submit, found ${composerCompactMatches.length} call(s)`
    );
    const subagentCompactMatches = subagentSrc.match(/parseSlashCompactCommand\(/g) ?? [];
    assert.ok(
      subagentCompactMatches.length >= 2,
      `SubagentTaskView.tsx must intercept /compact in both idle send and running queue send, found ${subagentCompactMatches.length} call(s)`
    );

    // 3. MessageItem.tsx wires CompactionDividerCard for role === 'compaction'
    assert.ok(
      msgItemSrc.includes("message.role === 'compaction'") && msgItemSrc.includes('<CompactionDividerCard'),
      'MessageItem.tsx must render CompactionDividerCard when message.role === "compaction"'
    );

    // 4. useAgentStream.ts subscribes to compaction SSE events and avoids phantom fallback message after turn_segment_commit
    assert.ok(streamSrc.includes("addEventListener('compaction_start'"));
    assert.ok(streamSrc.includes("addEventListener('compaction_end'"));
    assert.ok(streamSrc.includes("addEventListener('compaction_queued'"));
    assert.ok(streamSrc.includes('appendCompactionMessageIfMissing'));
    assert.ok(streamSrc.includes('shouldSkipEmptyTurnFinish'));

    // 5. Verify compaction UI clarity contracts:
    //    - api.ts exposes triggerTokens?: number on both SubagentTaskSummary & SessionTokenUsageSnapshot contextUsage
    //    - SubagentTaskView.tsx renders triggerTokens compaction threshold when < contextWindow and deduplicates active compaction notices to ONLY 2 places (top header pill + above-input strip)
    //    - Composer.tsx renders 自动压缩触发线 when triggerTokens < contextWindow
    const apiSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'lib', 'api.ts'), 'utf8');
    const triggerFieldMatches = apiSrc.match(/triggerTokens\?:\s*number/g) ?? [];
    assert.ok(
      triggerFieldMatches.length >= 2,
      `web/src/lib/api.ts must declare triggerTokens?: number on both SubagentTaskSummary and SessionTokenUsageSnapshot contextUsage, found ${triggerFieldMatches.length}`
    );

    assert.ok(
      subagentSrc.includes('triggerTokens < contextWindow') &&
        subagentSrc.includes('自动压缩触发线') &&
        subagentSrc.includes('· 窗口'),
      'SubagentTaskView.tsx must display triggerTokens compaction threshold cleanly when triggerTokens < contextWindow'
    );
    const subagentCompactingNoticeCount = (subagentSrc.match(/正在压缩上下文…/g) ?? []).length;
    assert.equal(
      subagentCompactingNoticeCount,
      2,
      `SubagentTaskView.tsx must render 正在压缩上下文… in ONLY 2 places (top header statusMeta pill + above-input strip), found ${subagentCompactingNoticeCount}`
    );
    assert.ok(
      subagentSrc.includes('isCurrentRunning && !isSubagentCompacting && idx === streamingAssistantIdx'),
      'SubagentTaskView.tsx must pause last-message streaming status indicator while compacting to avoid duplicate pill'
    );
    assert.ok(
      subagentSrc.includes("t.activityState === 'compacting' ? '压缩中'"),
      'SubagentTaskView.tsx task selector must use concise 压缩中 label instead of repeating 正在压缩上下文…'
    );

    assert.ok(
      composerSrc.includes('tokenUsage.contextUsage.triggerTokens < tokenUsage.contextUsage.contextWindow') &&
        composerSrc.includes('<span>自动压缩触发线</span>'),
      'Composer.tsx must display 自动压缩触发线 in token popover when triggerTokens < contextWindow'
    );

    // 6. Verify shouldSkipEmptyTurnFinish suppresses phantom '已完成任务。' after post-turn compaction commit, while preserving normal/aborted endings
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

  it('verifies SubagentTaskView.tsx and ToolCallBlock.tsx surface translator live lastProgressSummary & isThinking while preserving minimalist invariants', () => {
    const subagentSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'subagent', 'SubagentTaskView.tsx'),
      'utf8'
    );
    const toolBlockSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'chat', 'ToolCallBlock.tsx'),
      'utf8'
    );
    const apiSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'lib', 'api.ts'), 'utf8');

    // 1. api.ts declares lastProgressSummary & isThinking on SubagentTaskSummary
    assert.ok(apiSrc.includes('lastProgressSummary: string | null;'));
    assert.ok(apiSrc.includes('isThinking?: boolean;'));

    // 2. SubagentTaskView.tsx surfaces translator live lastProgressSummary & isThinking
    assert.ok(
      subagentSrc.includes('function statusMeta') &&
        subagentSrc.includes("isThinking\n          ? '思考中'") &&
        subagentSrc.includes('activeSummary?.isThinking') &&
        subagentSrc.includes('activeSummary?.lastProgressSummary'),
      'SubagentTaskView.tsx must wire isThinking and lastProgressSummary into statusMeta and refresh effect'
    );
    assert.ok(
      subagentSrc.includes('isCurrentThinking = Boolean(activeSummary?.isThinking ?? currentSnap?.isThinking)') &&
        subagentSrc.includes('liveProgressSummary = activeSummary?.lastProgressSummary ?? currentSnap?.lastProgressSummary ?? null'),
      'SubagentTaskView.tsx must derive live isCurrentThinking and liveProgressSummary'
    );
    assert.ok(
      subagentSrc.includes('resolvedTaskId && isTranslator && (currentSnap || activeSummary)') &&
        subagentSrc.includes('(isCurrentRunning || liveProgressSummary)') &&
        subagentSrc.includes("liveProgressSummary || (isCurrentThinking ? '模型思考中…' : '等待模型返回译文流…')"),
      'SubagentTaskView.tsx must render liveProgressSummary & isCurrentThinking in the translator lightweight progress card'
    );

    // 3. Minimalist invariants preserved in SubagentTaskView.tsx:
    //    - 正在压缩上下文… in ONLY 2 places
    //    - No explicit Compact button
    //    - No raw translator chat transcript or composer
    const compactNoticeCount = (subagentSrc.match(/正在压缩上下文…/g) ?? []).length;
    assert.equal(compactNoticeCount, 2, `Expected 正在压缩上下文… in ONLY 2 places, found ${compactNoticeCount}`);
    const buttonBlocks = Array.from(subagentSrc.matchAll(/<button\b[\s\S]*?<\/button>/g)).map((m) => m[0]);
    for (const btn of buttonBlocks) {
      assert.equal(
        /\bonCompact\b|\bhandleCompactSubagent\b|\bcompactSubagent\b|压缩上下文|\/compact/i.test(btn),
        false,
        `SubagentTaskView.tsx must NOT render an explicit manual Compact button; found: ${btn.slice(0, 160)}`
      );
    }
    assert.ok(
      subagentSrc.includes("currentSnap && currentSnap.interactive !== false && currentSnap.role !== 'translator'") &&
        subagentSrc.includes('resolvedTaskId && !isTranslator') &&
        subagentSrc.includes('不保存逐条对话全文'),
      'SubagentTaskView.tsx must keep raw chat transcript & composer disabled for translator tasks'
    );

    // 4. ToolCallBlock.tsx surfaces translator lastProgressSummary & isThinking
    assert.ok(
      toolBlockSrc.includes("if (task.activityState === 'waiting_model')") &&
        toolBlockSrc.includes("if (task.isThinking) return '思考中';") &&
        toolBlockSrc.includes("if (task.lastProgressSummary) return '生成中';") &&
        toolBlockSrc.includes("return '等待模型';"),
      'ToolCallBlock.tsx describeSubagentActivity must distinguish 思考中 / 生成中 / 等待模型'
    );
    assert.ok(
      toolBlockSrc.includes("linkedSubagentTask.role === 'translator' && linkedSubagentTask.lastProgressSummary") &&
        toolBlockSrc.includes('describeSubagentActivity(linkedSubagentTask)'),
      'ToolCallBlock.tsx must surface translator lastProgressSummary directly and fall back to describeSubagentActivity'
    );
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

  it('preserves image upload/paste/drop, lightbox preview, imageCount pill & modelSupportsImage guard across chat & subagent components', () => {
    const composerSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'chat', 'Composer.tsx'), 'utf8');
    const messageItemSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'chat', 'MessageItem.tsx'), 'utf8');
    const queueTraySrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'chat', 'PendingQueueTray.tsx'), 'utf8');
    const stripSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'chat', 'ImageAttachmentStrip.tsx'), 'utf8');
    const lightboxSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'chat', 'ImageLightbox.tsx'), 'utf8');
    const subagentSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'subagent', 'SubagentTaskView.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'App.tsx'), 'utf8');

    // 1. Composer.tsx: file input upload, clipboard paste, drag-drop & modelSupportsImage guard
    assert.ok(
      composerSrc.includes('type="file"') &&
        composerSrc.includes('accept="image/png,image/jpeg,image/webp,image/gif"') &&
        composerSrc.includes('onPaste={handlePaste}') &&
        composerSrc.includes('onDrop={handleDrop}') &&
        composerSrc.includes('extractClipboardImageFiles') &&
        composerSrc.includes('readImageFilesToAttachments'),
      'Composer.tsx must wire image file upload, clipboard paste, and drag-and-drop'
    );
    assert.ok(
      composerSrc.includes('const modelBlocksImages = images.length > 0 && selectedOption?.supportsImage === false;') &&
        composerSrc.includes('!modelBlocksImages') &&
        composerSrc.includes('modelSupportsImage={selectedOption?.supportsImage}'),
      'Composer.tsx must enforce modelSupportsImage guard on send/queue and pass modelSupportsImage to ImageAttachmentStrip'
    );

    // 2. MessageItem.tsx: renders persisted user images and opens ImageLightbox on click
    assert.ok(
      messageItemSrc.includes('const userImages = Array.isArray(message.images) ? message.images : [];') &&
        messageItemSrc.includes('toImageDataUrl(img)') &&
        messageItemSrc.includes('setPreviewImageIdx(idx)') &&
        messageItemSrc.includes('<ImageLightbox'),
      'MessageItem.tsx must render user message image thumbnails with ImageLightbox preview'
    );

    // 3. PendingQueueTray.tsx: displays imageCount pill without base64 bloat
    assert.ok(
      queueTraySrc.includes('item.imageCount && item.imageCount > 0') &&
        queueTraySrc.includes('附带 ${item.imageCount} 张图片') &&
        queueTraySrc.includes('<span>{item.imageCount}</span>'),
      'PendingQueueTray.tsx must render imageCount pill for queued multimodal items'
    );

    // 4. ImageAttachmentStrip.tsx & ImageLightbox.tsx: preview lightbox, remove button, vision warning alert
    assert.ok(
      stripSrc.includes('setPreviewIndex(idx)') &&
        stripSrc.includes('onRemove(idx)') &&
        stripSrc.includes('modelSupportsImage === false') &&
        stripSrc.includes('role="alert"') &&
        stripSrc.includes('<ImageLightbox'),
      'ImageAttachmentStrip.tsx must provide thumbnail preview, removal, vision warning alert, and ImageLightbox'
    );
    assert.ok(
      lightboxSrc.includes('toImageDataUrl(current)') &&
        lightboxSrc.includes("e.key === 'ArrowLeft'") &&
        lightboxSrc.includes("e.key === 'ArrowRight'") &&
        lightboxSrc.includes('onChangeIndex(null)'),
      'ImageLightbox.tsx must validate data URL via toImageDataUrl and support keyboard prev/next navigation'
    );

    // 5. SubagentTaskView.tsx & App.tsx: upload/paste/drop & modelSupportsImage guard
    assert.ok(
      subagentSrc.includes('modelSupportsImage?: boolean;') &&
        subagentSrc.includes('const modelBlocksImages = images.length > 0 && modelSupportsImage === false;') &&
        subagentSrc.includes('!modelBlocksImages') &&
        subagentSrc.includes('modelSupportsImage={modelSupportsImage}') &&
        subagentSrc.includes('type="file"') &&
        subagentSrc.includes('accept="image/png,image/jpeg,image/webp,image/gif"') &&
        subagentSrc.includes('onPaste={handlePaste}') &&
        subagentSrc.includes('onDrop={handleDrop}'),
      'SubagentTaskView.tsx must preserve image upload/paste/drop and modelSupportsImage guard'
    );
    assert.ok(
      appSrc.includes('modelSupportsImage={models.find((m) => m.key === (selectedModel || models[0]?.key))?.supportsImage}'),
      'App.tsx must pass active model supportsImage down to SubagentTaskView'
    );
  });
});

describe('Single-track Agent convergence, Settings OSS Toolbox & EngineeringPanel/CorpusEditorDialog contracts', () => {
  it('enforces removal of web/src/components/workbench/ and absence of dual-mode AppViewMode switchers across App/TopBar/Sidebar', () => {
    assert.equal(
      fs.existsSync(path.join(WEB_SRC_DIR, 'components', 'workbench')),
      false,
      'web/src/components/workbench/ must be removed in single-track convergence'
    );

    const topBarSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'layout', 'TopBar.tsx'),
      'utf8'
    );
    const sidebarSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'layout', 'Sidebar.tsx'),
      'utf8'
    );
    const appSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'App.tsx'), 'utf8');

    const forbiddenDualModeTokens = [
      'AppViewMode',
      'APP_VIEW_MODE_KEY',
      'WorkbenchShell',
      'CopilotDrawer',
      'viewMode',
      'onChangeViewMode',
      'ensureCopilotOpen',
      'AI 副驾驶',
    ];
    for (const [label, src] of [
      ['App.tsx', appSrc],
      ['TopBar.tsx', topBarSrc],
      ['Sidebar.tsx', sidebarSrc],
    ] as const) {
      for (const token of forbiddenDualModeTokens) {
        assert.equal(
          src.includes(token),
          false,
          `${label} must not retain dual-mode symbol/label "${token}"`
        );
      }
    }

    // TopBar & Sidebar always expose single-track 工程状态 controls
    assert.ok(
      topBarSrc.includes('aria-label="工程状态面板"') && topBarSrc.includes('title="工程状态"'),
      'TopBar.tsx must label the right panel toggle 工程状态面板 / 工程状态'
    );
    assert.ok(
      sidebarSrc.includes('>工程状态</span>') && !sidebarSrc.includes('engineeringPanelLabel'),
      'Sidebar.tsx must render static 工程状态 button without engineeringPanelLabel'
    );

    // App.tsx single-track layout: main stage + EngineeringPanel in desktop aside & mobile Drawer + SettingsDialog wiring
    assert.ok(
      /new IntersectionObserver[\s\S]*?\},\s*\[activeSubagentView,\s*isEngineeringOpen\]\);/.test(appSrc),
      'App.tsx IntersectionObserver effect must depend on [activeSubagentView, isEngineeringOpen]'
    );
    assert.ok(
      /<main[\s\S]*?subagentViewProps \? \([\s\S]*?<SubagentTaskView[\s\S]*?\) : \([\s\S]*?<EmptyState[\s\S]*?<MessageItem[\s\S]*?pc-scroll-bottom-wrap[\s\S]*?<Composer[\s\S]*?<\/main>/.test(
        appSrc
      ),
      'App.tsx <main> must render pure single-track Agent stage directly'
    );
    assert.ok(
      /<aside[\s\S]*?<EngineeringPanel[\s\S]*?workbenchState=\{workbenchState\}[\s\S]*?<\/aside>/.test(appSrc) &&
        /<Drawer[\s\S]*?id=\{engineeringDrawerId\}[\s\S]*?<EngineeringPanel[\s\S]*?workbenchState=\{workbenchState\}[\s\S]*?<\/Drawer>/.test(
          appSrc
        ),
      'App.tsx must render <EngineeringPanel workbenchState={workbenchState} /> in both desktop <aside> and mobile <Drawer>'
    );
    assert.ok(
      /<SettingsDialog[\s\S]*?onToolsUpdated=\{\(\) => void refreshEngineeringStatus\(true\)\}[\s\S]*?onShowToast=\{pushToast\}/.test(
        appSrc
      ),
      'App.tsx must wire onToolsUpdated and onShowToast into SettingsDialog'
    );
  });

  it('verifies SettingsDialog OSS Toolbox wiring (fetchWorkbenchState, install, pick/bind/unbind, installWarning) and api.ts contracts', async () => {
    const settingsSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'dialogs', 'SettingsDialog.tsx'),
      'utf8'
    );
    const apiSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'lib', 'api.ts'), 'utf8');

    // api.ts Stage 2B types & OSS/corpus/release endpoints
    assert.ok(
      apiSrc.includes('vntextpatch_scripts?: number;') &&
        apiSrc.includes("needsSecondaryDecode: 'freemote-psb' | 'unrpyc' | 'vntextpatch' | null;"),
      'web/src/lib/api.ts must declare vntextpatch_scripts and vntextpatch in WorkbenchDetectionReport'
    );

    // SettingsDialog OSS Toolbox wiring
    assert.ok(
      settingsSrc.includes("const OSS_TOOL_IDS = ['garbro-cli', 'freemote-psb', 'vntextpatch', 'unrpyc'] as const;") &&
        settingsSrc.includes('fetchWorkbenchState(false, signal)') &&
        settingsSrc.includes('installWorkbenchTool(curatedId)') &&
        settingsSrc.includes('pickWorkbenchToolDir(provider.customBoundDir || undefined)') &&
        settingsSrc.includes('bindWorkbenchLocalTool(provider.id, picked.path)') &&
        settingsSrc.includes('unbindWorkbenchLocalTool(provider.id)') &&
        settingsSrc.includes('onToolsUpdated?.()') &&
        settingsSrc.includes('provider.installWarning') &&
        settingsSrc.includes('provider.customBoundDir') &&
        settingsSrc.includes('provider.executablePath') &&
        settingsSrc.includes('已绑定本机目录') &&
        settingsSrc.includes('已缓存') &&
        settingsSrc.includes('未安装') &&
        settingsSrc.includes('一键安装') &&
        settingsSrc.includes('绑定本机目录') &&
        settingsSrc.includes('重新绑定') &&
        settingsSrc.includes('解绑'),
      'SettingsDialog.tsx must wire full OSS Toolbox management, status badges, installWarning, and local binding actions'
    );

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

  it('verifies EngineeringPanel & CorpusEditorDialog wire corpus inline edit + QA refresh, smoke screenshot preview, and release ZIP / open folder', () => {
    const engPanelSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'engineering', 'EngineeringPanel.tsx'),
      'utf8'
    );
    const corpusDialogSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'dialogs', 'CorpusEditorDialog.tsx'),
      'utf8'
    );

    // EngineeringPanel.tsx workspace utilities & artifacts
    assert.ok(
      engPanelSrc.includes('工作区工具与产物') &&
        engPanelSrc.includes('精修双语语料') &&
        engPanelSrc.includes('setCorpusDialogOpen(true)') &&
        engPanelSrc.includes('<CorpusEditorDialog') &&
        engPanelSrc.includes('onCorpusUpdated={() => void handleRefresh()}') &&
        engPanelSrc.includes('查看冒烟截图') &&
        engPanelSrc.includes('setScreenshotDialogOpen(true)') &&
        engPanelSrc.includes('smokeReport?.screenshotUrls') &&
        engPanelSrc.includes('activeShot.url') &&
        engPanelSrc.includes('上一张') &&
        engPanelSrc.includes('下一张') &&
        engPanelSrc.includes('打包发布 ZIP') &&
        engPanelSrc.includes('buildWorkbenchReleaseZip()') &&
        engPanelSrc.includes('打开补丁目录') &&
        engPanelSrc.includes("openWorkbenchFolder('patch')"),
      'EngineeringPanel.tsx must wire CorpusEditorDialog, smoke screenshot preview dialog, release ZIP build, and patch folder opening'
    );

    // CorpusEditorDialog.tsx inline edit + QA refresh + filters/pagination
    assert.ok(
      corpusDialogSrc.includes('fetchWorkbenchCorpus({') &&
        corpusDialogSrc.includes('updateWorkbenchCorpusRow({') &&
        corpusDialogSrc.includes('onCorpusUpdated?.()') &&
        corpusDialogSrc.includes('row.qaIssues.map') &&
        corpusDialogSrc.includes('<textarea') &&
        corpusDialogSrc.includes('QA 告警') &&
        corpusDialogSrc.includes('handleSaveRow(row)'),
      'CorpusEditorDialog.tsx must wire bilingual corpus query, inline textarea edit, row save with QA refresh, and QA badge rendering'
    );
  });

  it('verifies api.ts fetchQaEnhanceConfig/updateQaEnhanceConfig contracts and SettingsDialog QA Enhance wiring', async () => {
    const apiSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'lib', 'api.ts'), 'utf8');
    const settingsSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'dialogs', 'SettingsDialog.tsx'),
      'utf8'
    );

    // 1. api.ts exports types & fetch/update helpers
    assert.ok(
      apiSrc.includes('export interface QaEnhanceConfig') &&
        apiSrc.includes('export interface QaEnhanceWorkspaceOverride') &&
        apiSrc.includes('export interface QaEnhanceConfigState') &&
        apiSrc.includes('export async function fetchQaEnhanceConfig(') &&
        apiSrc.includes('export async function updateQaEnhanceConfig('),
      'web/src/lib/api.ts must export QaEnhanceConfig types and fetchQaEnhanceConfig/updateQaEnhanceConfig helpers'
    );

    // 2. Runtime fetch contract verification for fetchQaEnhanceConfig & updateQaEnhanceConfig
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

    // 3. SettingsDialog.tsx wires QA enhance load, toggles, model input, chunk lines input, workspace override badge, and save handler
    assert.ok(
      settingsSrc.includes('fetchQaEnhanceConfig(controller.signal)') &&
        settingsSrc.includes('updateQaEnhanceConfig({') &&
        settingsSrc.includes('handleSaveQaEnhance') &&
        settingsSrc.includes('翻译质量增强（剧情树与人物画像 QA）') &&
        settingsSrc.includes('name="qaEnhanceEnabled"') &&
        settingsSrc.includes('启用翻译后剧情树与人物画像 QA 增强') &&
        settingsSrc.includes('name="qaEnhanceAutoApplyFixes"') &&
        settingsSrc.includes('高置信度语义修订自动回写') &&
        settingsSrc.includes('name="qaEnhanceModel"') &&
        settingsSrc.includes('摘要与分析模型（可选）') &&
        settingsSrc.includes('name="qaEnhanceMaxMapChunkLines"') &&
        settingsSrc.includes('papercup.toml [vn.qa_enhance]') &&
        settingsSrc.includes('工作区覆写') &&
        settingsSrc.includes('保存增强配置'),
      'SettingsDialog.tsx must wire QA enhance toggles, optional model input, max chunk lines input, workspace override indicator, and save handler'
    );
  });

  it('verifies api.ts fetchUiLocalizeConfig/updateUiLocalizeConfig workspace-header contracts and SettingsDialog UI localization wiring', async () => {
    const apiSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'lib', 'api.ts'), 'utf8');
    const settingsSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'dialogs', 'SettingsDialog.tsx'),
      'utf8'
    );

    // 1. api.ts exports types & fetch/update helpers
    assert.ok(
      apiSrc.includes("export type UiLocalizeFontStyle = 'sans' | 'serif' | 'round'") &&
        apiSrc.includes('export interface UiLocalizeConfig') &&
        apiSrc.includes('export interface UiLocalizeWorkspaceOverride') &&
        apiSrc.includes('export interface UiLocalizeConfigState') &&
        apiSrc.includes('export async function fetchUiLocalizeConfig(') &&
        apiSrc.includes('export async function updateUiLocalizeConfig('),
      'web/src/lib/api.ts must export UiLocalizeConfig types and fetchUiLocalizeConfig/updateUiLocalizeConfig helpers'
    );

    // 2. Runtime fetch contract verification with active X-PaperCup-Workspace header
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

    // 3. SettingsDialog.tsx exposes opt-in UI localization controls while keeping existing settings forms intact
    assert.ok(
      settingsSrc.includes('fetchUiLocalizeConfig(controller.signal)') &&
        settingsSrc.includes('updateUiLocalizeConfig({') &&
        settingsSrc.includes('handleSaveUiLocalize') &&
        settingsSrc.includes('name="uiLocalizeEnabled"') &&
        settingsSrc.includes('name="uiLocalizeVerifyInSmoke"') &&
        settingsSrc.includes('name="uiLocalizeInclude"') &&
        settingsSrc.includes('name="uiLocalizeFontStyle"') &&
        settingsSrc.includes('papercup.toml [vn.ui_localize]') &&
        settingsSrc.includes('保存 UI 汉化配置') &&
        settingsSrc.includes('handleSaveQaEnhance') &&
        settingsSrc.includes('handleSaveSmoke'),
      'SettingsDialog.tsx must expose opt-in UI localization controls (uiLocalizeEnabled, uiLocalizeVerifyInSmoke, uiLocalizeInclude, uiLocalizeFontStyle) without breaking existing settings forms'
    );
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
    const capturedHeaders: Array<Headers | null> = [];
    const capturedBodies: Array<Record<string, unknown> | null> = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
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
      assert.deepEqual(capturedBodies[2], {
        workspace: 'E:\\Other\\Game',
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

  it('enforces multi-workspace static source contracts across api.ts, useAgentStream.ts, Sidebar.tsx, WorkspaceDialog.tsx & App.tsx', () => {
    const apiSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'lib', 'api.ts'), 'utf8');
    const streamSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'hooks', 'useAgentStream.ts'), 'utf8');
    const sidebarSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'layout', 'Sidebar.tsx'), 'utf8');
    const wsDialogSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'dialogs', 'WorkspaceDialog.tsx'),
      'utf8'
    );
    const appSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'App.tsx'), 'utf8');

    // 1. api.ts: automatic X-PaperCup-Workspace URI-encoded header & workspace stream URL builder
    assert.ok(
      apiSrc.includes("headers.set('X-PaperCup-Workspace', encodeURIComponent(targetWs))") &&
        apiSrc.includes('export function setClientWorkspace(') &&
        apiSrc.includes('export function getClientWorkspace(') &&
        apiSrc.includes('export function getWorkspaceStreamUrl(') &&
        apiSrc.includes('export function indexWorkspaceRuntimes(') &&
        apiSrc.includes('export function normalizeWorkspaceKey('),
      'api.ts must auto-attach URI-encoded X-PaperCup-Workspace header and export multi-workspace helpers'
    );

    // 2. useAgentStream.ts: workspace-scoped SSE stream + workspaces_status listener
    assert.ok(
      streamSrc.includes('if (!boundWorkspace)') &&
        streamSrc.includes('new EventSource(getWorkspaceStreamUrl(boundWorkspace))') &&
        streamSrc.includes("es.addEventListener('workspaces_status'") &&
        streamSrc.includes('onWorkspacesStatusRef.current?.(data)'),
      'useAgentStream.ts must bind EventSource per workspace via getWorkspaceStreamUrl and listen to workspaces_status'
    );

    // 3. Sidebar.tsx: other-workspace switching NOT disabled by current workspace busy; per-target busy badge & alert badges
    assert.ok(
      sidebarSrc.includes('backgroundRunningList') &&
        sidebarSrc.includes('后台 {backgroundRunningList.length}') &&
        sidebarSrc.includes('formatWorkspaceRuntimeBadge(wsRuntime)') &&
        sidebarSrc.includes('切换到此工作区（查看实时进度）') &&
        sidebarSrc.includes('targetSessionDisabled = Boolean(\n                              wsRuntime?.busy && wsRuntime.sessionId !== s.id'),
      'Sidebar.tsx must render background running counts, per-workspace runtime badges, and per-target session guards'
    );
    // The "切换到此工作区" button inside otherWorkspaces must NOT be disabled by current workspace busy
    const otherWsSection = sidebarSrc.slice(sidebarSrc.indexOf('otherWorkspaces.map'));
    const switchOtherBtnMatch = /<button\b((?:(?!(?:<\/button>))[\s\S])*?)>[\s\S]*?切换到此工作区/.exec(
      otherWsSection
    );
    assert.ok(switchOtherBtnMatch, 'Expected "切换到此工作区" button inside otherWorkspaces in Sidebar.tsx');
    assert.equal(
      /\bdisabled=/.test(switchOtherBtnMatch[1]),
      false,
      'Sidebar.tsx "切换到此工作区" button must NOT be disabled when current workspace is busy'
    );

    // 4. WorkspaceDialog.tsx: no current-workspace busy prop blocking browse/switch; only busy target workspace blocks remove
    const wsDialogPropsBlock = /interface WorkspaceDialogProps\s*\{[\s\S]*?\}/.exec(wsDialogSrc)?.[0] ?? '';
    assert.ok(wsDialogPropsBlock.length > 0, 'Expected WorkspaceDialogProps in WorkspaceDialog.tsx');
    assert.equal(
      /\bbusy\??\s*:\s*boolean/.test(wsDialogPropsBlock),
      false,
      'WorkspaceDialogProps must NOT accept a global/current-workspace busy prop that blocks switching or folder browsing'
    );
    assert.ok(
      wsDialogSrc.includes('onClick={() => void handleBrowse()}') &&
        wsDialogSrc.includes('disabled={loading || picking}') &&
        wsDialogSrc.includes('disabled={Boolean(wsRuntime?.busy) || loading || picking}') &&
        wsDialogSrc.includes('该工作区正在后台运行任务，请等待完成或中止后再移除。'),
      'WorkspaceDialog.tsx must allow browsing/switching while current workspace is busy and only block removing a busy workspace'
    );

    // 5. App.tsx: sessionStorage per-tab workspace binding, workspace-scoped stream, background completion alerts & WorkspaceDialog/ApiKeyDialog wiring
    assert.ok(
      appSrc.includes("const TAB_WORKSPACE_KEY = 'papercup:tab-workspace';") &&
        appSrc.includes('window.sessionStorage.getItem(TAB_WORKSPACE_KEY)') &&
        appSrc.includes('window.sessionStorage.setItem(TAB_WORKSPACE_KEY, wsPath)') &&
        appSrc.includes('setClientWorkspace(trimmed)') &&
        appSrc.includes('persistTabWorkspace(trimmed)') &&
        appSrc.includes('workspace: activeWorkspace') &&
        appSrc.includes('onWorkspacesStatus: handleWorkspacesStatus') &&
        appSrc.includes('unreadWorkspaceAlerts') &&
        appSrc.includes('workspaceRuntimes={workspaceRuntimes}'),
      'App.tsx must persist tab-scoped workspace in sessionStorage, bind clientWorkspace + SSE stream per workspace, and wire workspaceRuntimes'
    );
    const wsDialogTag = /<WorkspaceDialog\b[\s\S]*?\n\s*\/>/.exec(appSrc)?.[0] ?? '';
    assert.ok(wsDialogTag.length > 0, 'Expected <WorkspaceDialog ... /> JSX element in App.tsx');
    assert.equal(
      /\bbusy=/.test(wsDialogTag),
      false,
      'App.tsx must NOT pass busy prop to WorkspaceDialog'
    );
    const apiKeyDialogTag = /<ApiKeyDialog\b[\s\S]*?\n\s*\/>/.exec(appSrc)?.[0] ?? '';
    assert.ok(
      apiKeyDialogTag.includes('busy={isAnyWorkspaceBusy}'),
      'App.tsx must guard ApiKeyDialog with busy={isAnyWorkspaceBusy} across all parallel workspaces'
    );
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

  it('enforces ThinkingBlock, MessageItem, and ToolCallGroup static Claude Desktop UI contracts', () => {
    const thinkingSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'chat', 'ThinkingBlock.tsx'),
      'utf8'
    );
    const messageItemSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'chat', 'MessageItem.tsx'),
      'utf8'
    );
    const toolCallGroupSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'chat', 'ToolCallGroup.tsx'),
      'utf8'
    );

    // 1. ThinkingBlock: collapsed by default (never forced open while streaming), live headline + thinking dots
    assert.equal(
      /\bcontrolledOpen\s*:/.test(thinkingSrc),
      false,
      'ThinkingBlock.tsx must NOT force controlledOpen (e.g. controlledOpen: isStreaming)'
    );
    const thinkingDetailsTag = /<details\b[\s\S]*?>/.exec(thinkingSrc)?.[0] ?? '';
    assert.ok(thinkingDetailsTag.length > 0, 'Expected <details> element in ThinkingBlock.tsx');
    assert.equal(
      /\bopen\s*=/.test(thinkingDetailsTag),
      false,
      'ThinkingBlock.tsx <details> must NOT bind open={isStreaming} so it stays collapsed by default'
    );
    assert.ok(
      thinkingSrc.includes('useState(false)') &&
        thinkingSrc.includes('extractThinkingHeadline(thinking, isStreaming)') &&
        thinkingSrc.includes('pc-think-dots'),
      'ThinkingBlock.tsx must default to collapsed and display live headline via extractThinkingHeadline + .pc-think-dots'
    );

    // 2. MessageItem: clean Claude Desktop conversation layout (no boxed CupMark header, soft user bubble,
    //    hover-revealed bottom actions, preserving interactive cards & lightbox)
    assert.equal(
      /\bCupMark\b/.test(messageItemSrc),
      false,
      'MessageItem.tsx must NOT render a boxed CupMark avatar header in assistant replies'
    );
    assert.ok(
      messageItemSrc.includes('rounded-[18px] bg-well/85') &&
        messageItemSrc.includes('className="pc-reveal-row flex flex-col gap-2"') &&
        messageItemSrc.includes('className="pc-reveal-row flex flex-col items-end gap-1.5"') &&
        messageItemSrc.includes('className="pc-reveal-action"') &&
        messageItemSrc.includes('!isStreaming && (message.content || message.timestamp)'),
      'MessageItem.tsx must keep soft user bubble, borderless assistant flow, and hover-revealed bottom actions'
    );
    assert.ok(
      messageItemSrc.includes('<CharacterRosterFormCard') &&
        messageItemSrc.includes('<CompactionDividerCard') &&
        messageItemSrc.includes('<ImageLightbox') &&
        messageItemSrc.includes('<ThinkingBlock thinking={message.thinking} isStreaming={isStreaming && isThinking} />') &&
        messageItemSrc.includes('<ToolCallGroup'),
      'MessageItem.tsx must keep CharacterRosterFormCard, CompactionDividerCard, ImageLightbox, ThinkingBlock, and ToolCallGroup intact'
    );

    // 3. ToolCallGroup: collapsed summary by default while surfacing live running calls when collapsed
    assert.equal(
      /\bcontrolledOpen\s*:/.test(toolCallGroupSrc),
      false,
      'ToolCallGroup.tsx must NOT force controlledOpen'
    );
    assert.ok(
      toolCallGroupSrc.includes('useState(false)') &&
        toolCallGroupSrc.includes('!open && runningEntries.length > 0'),
      'ToolCallGroup.tsx must stay collapsed by default while keeping active running entries visible'
    );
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

  it('enforces SmokeViewportPanel, TopBar, useAgentStream, and App.tsx live smoke viewport integration & EngineeringPanel invariants', () => {
    const panelSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'smoke', 'SmokeViewportPanel.tsx'),
      'utf8'
    );
    const topBarSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'layout', 'TopBar.tsx'),
      'utf8'
    );
    const streamSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'hooks', 'useAgentStream.ts'),
      'utf8'
    );
    const appSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'App.tsx'), 'utf8');

    // 1. SmokeViewportPanel.tsx contracts: live state sync, MJPEG stream, pointer/key input, PNG attach, start/stop & collapsed-panel background copy
    assert.ok(
      panelSrc.includes('fetchLiveSmokeState()') &&
        panelSrc.includes('getLiveSmokeStreamUrl(activeWorkspace') &&
        panelSrc.includes('startLiveSmoke({ mode: sourceMode })') &&
        panelSrc.includes('stopLiveSmoke()') &&
        panelSrc.includes('sendLiveSmokeInput({') &&
        panelSrc.includes("dispatchPointerClick(e, 'left')") &&
        panelSrc.includes("dispatchPointerClick(e, 'right')") &&
        panelSrc.includes('captureLiveSmokeImageAttachment()') &&
        panelSrc.includes('onAttachScreenshot(') &&
        panelSrc.includes('aria-label="收起实时游戏视口"') &&
        panelSrc.includes('收起面板仅暂停预览拉流，游戏仍在后台沙箱运行'),
      'SmokeViewportPanel.tsx must wire live state sync, MJPEG stream, left/right click & key input, screenshot attachment, and collapsed-panel background notice'
    );

    // 2. TopBar.tsx toggle button & running indicator
    assert.ok(
      topBarSrc.includes('onToggleSmokeViewport && (') &&
        topBarSrc.includes('aria-label="实时游戏视口"') &&
        topBarSrc.includes('aria-controls={!isDesktopEngineering ? smokeDrawerId : undefined}') &&
        topBarSrc.includes('isSmokeViewportOpen') &&
        topBarSrc.includes('isLiveSmokeRunning'),
      'TopBar.tsx must expose the 实时游戏视口 toggle button wired to smokeDrawerId and running indicator'
    );

    // 3. useAgentStream.ts SSE subscription & state exposure
    assert.ok(
      streamSrc.includes("es.addEventListener('smoke_live_state'") &&
        streamSrc.includes('setLiveSmokeState(data)') &&
        streamSrc.includes('liveSmokeState,') &&
        streamSrc.includes('setLiveSmokeState,'),
      'useAgentStream.ts must subscribe to smoke_live_state SSE events and expose liveSmokeState / setLiveSmokeState'
    );

    // 4. App.tsx collapsible desktop <aside>, mobile <Drawer id={smokeDrawerId}>, screenshot attachment wiring & preserved EngineeringPanel invariants
    assert.ok(
      /<aside[\s\S]*?aria-label="实时游戏视口"[\s\S]*?<SmokeViewportPanel[\s\S]*?onAttachScreenshot=\{handleAttachLiveSmokeScreenshot\}[\s\S]*?<\/aside>/.test(
        appSrc
      ),
      'App.tsx must render collapsible desktop right <aside aria-label="实时游戏视口"> with SmokeViewportPanel & onAttachScreenshot={handleAttachLiveSmokeScreenshot}'
    );
    assert.ok(
      /<Drawer[\s\S]*?id=\{smokeDrawerId\}[\s\S]*?<SmokeViewportPanel[\s\S]*?onAttachScreenshot=\{handleAttachLiveSmokeScreenshot\}[\s\S]*?<\/Drawer>/.test(
        appSrc
      ),
      'App.tsx must render mobile <Drawer id={smokeDrawerId}> with SmokeViewportPanel & onAttachScreenshot={handleAttachLiveSmokeScreenshot}'
    );
    assert.ok(
      appSrc.includes('onToggleSmokeViewport={toggleSmokeViewport}') &&
        appSrc.includes('smokeDrawerId={smokeDrawerId}') &&
        appSrc.includes('handleAttachLiveSmokeScreenshot'),
      'App.tsx must wire toggleSmokeViewport, smokeDrawerId, and handleAttachLiveSmokeScreenshot'
    );
    // Preserved EngineeringPanel invariants in both desktop <aside> and mobile <Drawer>
    assert.ok(
      /<aside[\s\S]*?<EngineeringPanel[\s\S]*?workbenchState=\{workbenchState\}[\s\S]*?<\/aside>/.test(appSrc) &&
        /<Drawer[\s\S]*?id=\{engineeringDrawerId\}[\s\S]*?<EngineeringPanel[\s\S]*?workbenchState=\{workbenchState\}[\s\S]*?<\/Drawer>/.test(
          appSrc
        ),
      'App.tsx must preserve <EngineeringPanel workbenchState={workbenchState} /> in both desktop <aside> and mobile <Drawer>'
    );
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

  it('enforces App.tsx sessionsRef & seedOtherWorkspaceCache contracts when switching workspaces', () => {
    const appSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'App.tsx'), 'utf8');

    // 1) sessionsRef stays synchronously mirrored to sessions state
    assert.ok(
      /const\s+sessionsRef\s*=\s*React\.useRef<SessionSummary\[\]>\(sessions\);\s*sessionsRef\.current\s*=\s*sessions;/.test(
        appSrc
      ),
      'App.tsx must mirror sessions state into sessionsRef for stale-closure-safe workspace switches'
    );

    // 2) seedOtherWorkspaceCache guards empty lists, deduplicates case-insensitively, and marks loaded: true
    assert.ok(
      appSrc.includes('const seedOtherWorkspaceCache = React.useCallback((wsPath: string, list: SessionSummary[]) => {') &&
        appSrc.includes('if (!wsPath || list.length === 0) return;') &&
        appSrc.includes('if (key.toLowerCase() === lower) continue;') &&
        appSrc.includes('next[wsPath] = { loading: false, loaded: true, sessions: list };'),
      'App.tsx seedOtherWorkspaceCache must guard empty lists, dedupe keys case-insensitively, and store loaded session list'
    );

    // 3) Both handleWorkspaceChanged and handleOpenWorkspaceSession capture prevSessions and seed cache for non-empty previous workspace
    const handleWorkspaceChangedMatch = appSrc.match(
      /const handleWorkspaceChanged = \([\s\S]*?\n  \};/
    );
    assert.ok(handleWorkspaceChangedMatch, 'Expected handleWorkspaceChanged in App.tsx');
    const hwcBody = handleWorkspaceChangedMatch[0];
    assert.ok(
      hwcBody.includes('const prevSessions = sessionsRef.current;') &&
        hwcBody.includes('invalidateOtherWorkspaceCache(newActive);') &&
        hwcBody.includes('if (prevWorkspace && prevWorkspace.toLowerCase() !== newActive.toLowerCase()) {') &&
        hwcBody.includes('if (prevSessions.length > 0) {') &&
        hwcBody.includes('seedOtherWorkspaceCache(prevWorkspace, prevSessions);') &&
        hwcBody.includes('invalidateOtherWorkspaceCache(prevWorkspace);'),
      'handleWorkspaceChanged must seed previous workspace session cache when non-empty and invalidate otherwise'
    );

    const handleOpenWsSessionMatch = appSrc.match(
      /const handleOpenWorkspaceSession = async \([\s\S]*?\n  \};/
    );
    assert.ok(handleOpenWsSessionMatch, 'Expected handleOpenWorkspaceSession in App.tsx');
    const howsBody = handleOpenWsSessionMatch[0];
    assert.ok(
      howsBody.includes('const prevSessions = sessionsRef.current;') &&
        howsBody.includes('invalidateOtherWorkspaceCache(res.workspaces.active);') &&
        howsBody.includes(
          'if (prevWorkspace && prevWorkspace.toLowerCase() !== res.workspaces.active.toLowerCase()) {'
        ) &&
        howsBody.includes('if (prevSessions.length > 0) {') &&
        howsBody.includes('seedOtherWorkspaceCache(prevWorkspace, prevSessions);') &&
        howsBody.includes('invalidateOtherWorkspaceCache(prevWorkspace);'),
      'handleOpenWorkspaceSession must seed previous workspace session cache when non-empty and invalidate otherwise'
    );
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

  it('enforces Round-2 anti-race, LRU cache, deferred workbench, case-insensitive lookup & rendering optimization contracts across frontend modules', () => {
    const streamSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'hooks', 'useAgentStream.ts'), 'utf8');
    const appSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'App.tsx'), 'utf8');
    const sidebarSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'layout', 'Sidebar.tsx'), 'utf8');
    const messageItemSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'chat', 'MessageItem.tsx'), 'utf8');
    const thinkingSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'chat', 'ThinkingBlock.tsx'), 'utf8');
    const toolCallGroupSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components', 'chat', 'ToolCallGroup.tsx'), 'utf8');
    const apiSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'lib', 'api.ts'), 'utf8');

    // 1) useAgentStream.ts: disposed guard, alreadyHydratedForWorkspace, cross-workspace session_changed filter, fingerprint dedup, clearSessionForSwitch
    assert.ok(
      streamSrc.includes('let disposed = false;') &&
        streamSrc.includes('disposed = true;\n      es.close();') &&
        streamSrc.includes('const alreadyHydratedForWorkspace =') &&
        streamSrc.includes('lastHydratedWorkspaceRef.current === boundWsKey') &&
        streamSrc.includes('setLatestSessionState(null);') &&
        streamSrc.includes('setLatestSessionsList(null);') &&
        streamSrc.includes('if (!alreadyHydratedForWorkspace) {') &&
        streamSrc.includes('if (data.workspace && boundWsKey && normalizeWorkspaceKey(data.workspace) !== boundWsKey)') &&
        streamSrc.includes('const fp = computeSessionHistoryFingerprint(data);') &&
        streamSrc.includes('const fp = computeSessionHistoryFingerprint(state);') &&
        streamSrc.includes('const clearSessionForSwitch = useCallback(() => {'),
      'useAgentStream.ts must retain disposed guard, alreadyHydratedForWorkspace preservation, cross-workspace session_changed filter, fingerprint dedup, and clearSessionForSwitch'
    );
    const disposedGuards = streamSrc.match(/if \(disposed\) return;/g) ?? [];
    assert.ok(
      disposedGuards.length >= 6,
      `Expected >= 6 disposed closure guards in useAgentStream.ts SSE handlers, found ${disposedGuards.length}`
    );

    // 2) api.ts: optional AbortSignal forwarding on openWorkspaceSession and selectSession
    assert.ok(
      /export async function openWorkspaceSession\([\s\S]*?signal\?: AbortSignal[\s\S]*?signal,\s*\}\);/.test(apiSrc) &&
        /export async function selectSession\([\s\S]*?signal\?: AbortSignal[\s\S]*?signal,\s*\}\);/.test(apiSrc),
      'web/src/lib/api.ts must accept and forward optional AbortSignal in openWorkspaceSession and selectSession'
    );

    // 3) App.tsx: seq + AbortController race cancellation, LRU sessionHistoryCacheRef (cap 12), deferred workbench, rollback on error, stable handleOpenSubagentTask, skipEntranceAnimation, case-insensitive lookup
    assert.ok(
      appSrc.includes('const sessionSwitchSeqRef = React.useRef(0);') &&
        appSrc.includes('const sessionSwitchAbortRef = React.useRef<AbortController | null>(null);') &&
        appSrc.includes('const sessionHistoryCacheRef = React.useRef<Map<string, SessionHistoryState>>(new Map());') &&
        appSrc.includes('while (cache.size > 12)') &&
        appSrc.includes('const hydratedMessageIdsRef = React.useRef<Set<string>>(new Set());') &&
        appSrc.includes('const lookupOtherWorkspaceState = React.useCallback(') &&
        appSrc.includes('skipEntranceAnimation={hydratedMessageIdsRef.current.has(m.id)}') &&
        /const handleOpenSubagentTask = React\.useCallback\(\(taskId: string, role\?: string\) => \{[\s\S]*?\}, \[\]\);/.test(
          appSrc
        ),
      'App.tsx must enforce sessionSwitchSeqRef/AbortController, 12-entry LRU sessionHistoryCacheRef, hydratedMessageIdsRef skipEntranceAnimation, lookupOtherWorkspaceState, and memoized handleOpenSubagentTask'
    );
    // Deferred workbench fetch in both fetchCurrentWorkspaceResources (.finally) and handleOpenWorkspaceSession (setTimeout 0)
    assert.ok(
      /fetchSessionHistory\(signal\)[\s\S]*?\.finally\(\(\) => \{[\s\S]*?triggerWorkbench\(\);/.test(appSrc) &&
        /const res = await openWorkspaceSession\(wsPath, sessionId, switchController\.signal\);[\s\S]*?applySessionState\(res\.session\);[\s\S]*?window\.setTimeout\(\(\) => \{[\s\S]*?fetchWorkbenchState\(false, signal\)/.test(
          appSrc
        ),
      'App.tsx must defer fetchWorkbenchState until after session history resolves so workbench scans never block conversation switching'
    );
    // Optimistic rollback on non-abort failure in handleOpenWorkspaceSession
    assert.ok(
      /catch \(err\) \{\s*if \(isAbortError\(err\) \|\| sessionSwitchSeqRef\.current !== reqSeq\) return;[\s\S]*?bindActiveWorkspace\(prevWorkspace\);/.test(
        appSrc
      ),
      'handleOpenWorkspaceSession must ignore abort/stale errors and roll back optimistic active workspace on real failure'
    );

    // 4) Sidebar.tsx: case-insensitive lookupWorkspaceSessionsState
    assert.ok(
      sidebarSrc.includes('function lookupWorkspaceSessionsState(') &&
        sidebarSrc.includes('normalizeWorkspaceKey(wsPath)') &&
        sidebarSrc.includes('lookupWorkspaceSessionsState(otherWorkspaceSessions, wsPath)'),
      'Sidebar.tsx must perform case-insensitive workspace lookup via lookupWorkspaceSessionsState'
    );

    // 5) MessageItem.tsx, ThinkingBlock.tsx, ToolCallGroup.tsx rendering optimizations
    assert.ok(
      messageItemSrc.includes('skipEntranceAnimation?: boolean;') &&
        messageItemSrc.includes('if (skipEntranceAnimation) return undefined;'),
      'MessageItem.tsx must skip GSAP entrance animation when skipEntranceAnimation is true'
    );
    assert.ok(
      thinkingSrc.includes('export const ThinkingBlock = React.memo(') &&
        thinkingSrc.includes('lazy: true') &&
        thinkingSrc.includes('isContentMounted ?'),
      'ThinkingBlock.tsx must use React.memo + useGsapDetails({ lazy: true }) + isContentMounted guard'
    );
    assert.ok(
      toolCallGroupSrc.includes('export const ToolCallGroup = React.memo('),
      'ToolCallGroup.tsx must be wrapped in React.memo'
    );
  });
});

describe('Per-Subagent-Role Model & Thinking Configuration — API parity & UI contracts', () => {
  it('exports exact canonical SUBAGENT_ROLE_CONFIG_KEYS and SUBAGENT_THINKING_PREFERENCES matching server contract', () => {
    assert.deepEqual(SUBAGENT_ROLE_CONFIG_KEYS, [
      'translator',
      'role-checker',
      'scene-summarizer',
      'story-analyst',
      'custom',
    ]);
    assert.deepEqual(SUBAGENT_THINKING_PREFERENCES, [
      'default',
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
  });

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
        'role-checker': { role: 'role-checker', defaultThinkingLevel: 'low', fallbackModelSource: 'qa_enhance_or_main' },
        'scene-summarizer': { role: 'scene-summarizer', defaultThinkingLevel: 'low', fallbackModelSource: 'qa_enhance_or_main' },
        'story-analyst': { role: 'story-analyst', defaultThinkingLevel: 'max', fallbackModelSource: 'qa_enhance_or_main' },
        custom: { role: 'custom', defaultThinkingLevel: null, fallbackModelSource: 'main' },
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
      assert.equal(loaded.roleDefaults['story-analyst'].defaultThinkingLevel, 'max');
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

  it('enforces SettingsDialog & SubagentTaskView subagent role labels, override indicators & no hardcoded medium fallback', () => {
    const settingsSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'dialogs', 'SettingsDialog.tsx'),
      'utf8'
    );
    const subagentViewSrc = fs.readFileSync(
      path.join(WEB_SRC_DIR, 'components', 'subagent', 'SubagentTaskView.tsx'),
      'utf8'
    );

    // SettingsDialog: all 5 role keys, fetch/update wiring, reset/save actions, workspace override & local MT hints, verbatim custom model
    for (const key of SUBAGENT_ROLE_CONFIG_KEYS) {
      assert.ok(
        settingsSrc.includes(`key: '${key}'`),
        `SettingsDialog.tsx SUBAGENT_ROLE_META_LIST must define role '${key}'`
      );
    }
    assert.ok(
      settingsSrc.includes('fetchSubagentModelsConfig(controller.signal)') &&
        settingsSrc.includes('updateSubagentModelsConfig(') &&
        settingsSrc.includes('子 Agent 模型与思考强度') &&
        settingsSrc.includes('恢复全部默认') &&
        settingsSrc.includes('保存子 Agent 配置') &&
        settingsSrc.includes('papercup.toml 覆写') &&
        settingsSrc.includes('当前本地 MT 生效') &&
        settingsSrc.includes('当前已保存：{savedCustomModel}'),
      'SettingsDialog.tsx must wire subagent config fetch/save/reset, workspace override badge, local MT hint, and verbatim custom model preservation'
    );

    // SubagentTaskView: scene-summarizer & story-analyst display labels, and no hardcoded 'medium' fallback on thinkingLevel
    assert.ok(
      subagentViewSrc.includes("case 'scene-summarizer':") &&
        subagentViewSrc.includes("case 'story-analyst':") &&
        subagentViewSrc.includes('Scene Summarizer 剧情摘要') &&
        subagentViewSrc.includes('Story Analyst 剧情与人设分析'),
      'SubagentTaskView.tsx must provide localized display names for scene-summarizer and story-analyst'
    );
    assert.equal(
      subagentViewSrc.includes("(activeSummary?.thinkingLevel ?? currentSnap?.thinkingLevel) || 'medium'"),
      false,
      'SubagentTaskView.tsx must NOT fall back to hardcoded "medium" when thinkingLevel is missing'
    );
    assert.ok(
      subagentViewSrc.includes("思考 {(activeSummary?.thinkingLevel ?? currentSnap?.thinkingLevel) || '默认'}"),
      'SubagentTaskView.tsx header telemetry must display resolved thinkingLevel with "默认" fallback'
    );
  });
});

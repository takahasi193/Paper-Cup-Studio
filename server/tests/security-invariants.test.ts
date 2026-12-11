import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { AgentService, AppError } from '../src/agent/agent-service.js';
import {
  createEmptyPersistedAuthState,
  loadPersistedAuthState,
  savePersistedAuthState,
} from '../src/agent/auth-store.js';
import { createApiRouter } from '../src/api/routes.js';
import { config, resolvePapercupConfigDir } from '../src/config.js';
import {
  DEFAULT_HARD_STOP_CONSECUTIVE_FAILURES,
  DEFAULT_MAIN_BASH_MAX_TIMEOUT_SEC,
  DEFAULT_MAX_REVERSER_DURATION_MS,
  DEFAULT_MAX_REVERSER_STALL_CALLS,
  DEFAULT_MAX_REVERSER_TOOL_CALLS,
  collectProtectedWorkspaceSnapshot,
  createGuardedBuiltinToolDefinitions,
  detectBlockedMainAgentReverseOrFontAction,
  detectBlockedProtectedBashCommand,
  detectBlockedProtectedFilePath,
  diffProtectedWorkspaceSnapshots,
  isPathInsideSkillReadRoots,
  isPathInsideSystemReadAllowlist,
  isProtectedGameArchiveRel,
  isProtectedGameFontRel,
  readVnResearchConfig,
} from '../src/security/guarded-tools.js';
import {
  detectBlockedBashHeredocCommand,
  detectBlockedExternalWriteCommand,
  detectBlockedHostMutationCommand,
  detectBlockedHostSearchCommand,
  detectBlockedProcessControlCommand,
  detectBlockedSecretCommand,
  detectExternalWriteInScriptContent,
  detectHostMutationInScriptContent,
  detectHostSearchInScriptContent,
  detectProcessControlInScriptContent,
  extractBashWriteTargets,
  getPapercupToolAllowlistDirs,
  getSystemFontAllowlistDirs,
  getSystemReadAllowlistDirs,
  isLikelyRegexOrEscapeLiteral,
  isPathInsideWorkspace,
  isProtectedHostRepoSourcePath,
  isRestrictedSecretPath,
  redactSecrets,
  resolveHostPaperCupRepoRoot,
} from '../src/security/secrets.js';
import {
  buildSanitizedScriptEnv,
  detectBlockedScriptContent,
  runGuardedWorkspaceScript,
} from '../src/security/script-runner.js';
import { BUILTIN_SUBAGENTS } from '../src/subagents/roles.js';
import { createVnTools } from '../src/agent/vn-tools.js';
import { resolveRepoAdaptersDir } from '../src/vn/adapter.js';
import { bindWorkbenchLocalToolDir } from '../src/vn/workbench.js';
import {
  SubagentManager,
  toSubagentTaskSummary,
  type SubagentTaskSnapshot,
  type SubagentTaskSummary,
} from '../src/subagents/subagent-manager.js';
import { learnUnpackSkill } from '../src/vn/workflow.js';

interface IsolatedSandbox {
  root: string;
  homeDir: string;
  workspace: string;
}

const PROVIDER_ENV_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'XAI_API_KEY',
  'GROQ_API_KEY',
  'MOONSHOT_API_KEY',
  'MINIMAX_API_KEY',
  'VOLCENGINE_API_KEY',
  'ARK_API_KEY',
  'DASHSCOPE_API_KEY',
  'MODELSCOPE_API_KEY',
  'MAGPIE_API_KEY',
  'MAGPIE_BASE_URL',
  'MAGPIE_MODEL',
  'PAPERCUP_HOME',
  'PAPERCUP_MAX_TOOL_OUTPUT_CHARS',
  'PAPERCUP_MAX_CONSECUTIVE_FAILURES',
  'PAPERCUP_REVERSER_HARD_STOP_FAILURES',
  'PAPERCUP_REVERSER_MAX_TOOL_CALLS',
  'PAPERCUP_REVERSER_MAX_DURATION_MS',
  'PAPERCUP_REVERSER_MAX_STALL_CALLS',
  'PAPERCUP_REVERSER_BASH_TIMEOUT_SEC',
  'PAPERCUP_MAIN_BASH_TIMEOUT_SEC',
] as const;

async function withIsolatedSandbox<T>(fn: (sb: IsolatedSandbox) => Promise<T> | T): Promise<T> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-sec-inv-'));
  const homeDir = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(homeDir, '.papercup'), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const savedEnv = new Map<string, string | undefined>();
  for (const key of ['HOME', 'USERPROFILE', ...PROVIDER_ENV_KEYS]) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;

  try {
    return await fn({ root, homeDir, workspace });
  } finally {
    for (const [key, val] of savedEnv.entries()) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function toMsysPath(winAbsPath: string): string {
  const normalized = path.resolve(winAbsPath).replace(/\\/g, '/');
  const m = normalized.match(/^([A-Za-z]):\/(.*)$/);
  if (!m) return normalized;
  return `/${m[1].toLowerCase()}/${m[2]}`;
}

function tryCreateSymlinkOrJunction(target: string, linkPath: string, isDir: boolean): boolean {
  try {
    if (isDir) {
      fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } else {
      fs.symlinkSync(target, linkPath, 'file');
    }
    return true;
  } catch {
    return false;
  }
}

describe('Invariant #4: Workspace removal never deletes user game files & honors 409 busy gate', () => {
  test('AgentService.removeWorkspace and POST /api/workspaces/remove unregister only without touching disk', async () => {
    await withIsolatedSandbox(async ({ root, homeDir, workspace }) => {
      const gameWsA = workspace;
      const gameWsB = path.join(root, 'game-ws-b');
      fs.mkdirSync(path.join(gameWsA, 'data'), { recursive: true });
      fs.mkdirSync(path.join(gameWsB, 'script'), { recursive: true });

      const exeBytesA = Buffer.from('MZ-ORIGINAL-GAME-A-BINARY-PAYLOAD');
      const xp3BytesA = Buffer.from('XP3\r\n \n\x1a\x8b\x67\x01ORIGINAL-ARCHIVE-A');
      const scriptTextA = '*start\nこんにちは世界[p]\n';
      fs.writeFileSync(path.join(gameWsA, 'Game.exe'), exeBytesA);
      fs.writeFileSync(path.join(gameWsA, 'data', 'data.xp3'), xp3BytesA);
      fs.writeFileSync(path.join(gameWsA, 'data', 'scene01.ks'), scriptTextA, 'utf8');

      const exeBytesB = Buffer.from('MZ-ORIGINAL-GAME-B-BINARY-PAYLOAD');
      const scriptTextB = 'label start:\n    "Game B intact"\n';
      fs.writeFileSync(path.join(gameWsB, 'GameB.exe'), exeBytesB);
      fs.writeFileSync(path.join(gameWsB, 'script', 'intro.rpy'), scriptTextB, 'utf8');

      const svc = new AgentService(gameWsA, { sessionMode: 'persist' });
      const app = createApiRouter(svc);

      try {
        // Register both workspaces in isolated ~/.papercup/workspaces.json
        svc.setWorkspace(gameWsB);
        svc.setWorkspace(gameWsA);

        const regPath = path.join(homeDir, '.papercup', 'workspaces.json');
        assert.equal(fs.existsSync(regPath), true, 'Expected isolated workspaces.json to exist');
        const beforeReg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
        assert.equal(beforeReg.recent.length, 2);

        // 1. Direct AgentService.removeWorkspace() on non-active gameWsB
        const afterDirect = svc.removeWorkspace(gameWsB);
        assert.equal(
          afterDirect.recent.some((p) => path.resolve(p).toLowerCase() === path.resolve(gameWsB).toLowerCase()),
          false,
          'gameWsB must be removed from workspace registry'
        );
        // Disk contents of gameWsB must be 100% untouched
        assert.equal(fs.existsSync(gameWsB), true);
        assert.deepEqual(fs.readFileSync(path.join(gameWsB, 'GameB.exe')), exeBytesB);
        assert.equal(fs.readFileSync(path.join(gameWsB, 'script', 'intro.rpy'), 'utf8'), scriptTextB);

        // 2. Re-add gameWsB, then remove active gameWsA via HTTP POST /api/workspaces/remove
        svc.setWorkspace(gameWsB);
        svc.setWorkspace(gameWsA);

        const badJsonRes = await app.request('/api/workspaces/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{malformed-json',
        });
        assert.equal(badJsonRes.status, 400, 'Malformed JSON must return 400 rather than 500');

        const rmRes = await app.request('/api/workspaces/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspace: gameWsA }),
        });
        assert.equal(rmRes.status, 200);
        const rmBody = (await rmRes.json()) as { ok: boolean; active: string; recent: string[] };
        assert.equal(rmBody.ok, true);
        assert.equal(
          rmBody.recent.some((p) => path.resolve(p).toLowerCase() === path.resolve(gameWsA).toLowerCase()),
          false,
          'gameWsA must be removed from registry'
        );
        assert.equal(path.resolve(rmBody.active).toLowerCase(), path.resolve(gameWsB).toLowerCase());

        const persistedReg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
        assert.equal(
          persistedReg.recent.some((p: string) => path.resolve(p).toLowerCase() === path.resolve(gameWsA).toLowerCase()),
          false,
          'workspaces.json must persist removal of gameWsA'
        );

        // Original game directory A and all files inside MUST remain byte-for-byte intact
        assert.equal(fs.existsSync(gameWsA), true);
        assert.deepEqual(fs.readFileSync(path.join(gameWsA, 'Game.exe')), exeBytesA);
        assert.deepEqual(fs.readFileSync(path.join(gameWsA, 'data', 'data.xp3')), xp3BytesA);
        assert.equal(fs.readFileSync(path.join(gameWsA, 'data', 'scene01.ks'), 'utf8'), scriptTextA);
      } finally {
        (svc as any).currentSession?.dispose?.();
      }
    });
  });

  test('Multi-workspace busy gate: removing busy workspace returns 409, switching/removing idle workspace returns 200 without interrupting busy turn or deleting disk files', async () => {
    await withIsolatedSandbox(async ({ root, workspace }) => {
      const otherWs = path.join(root, 'other-ws');
      fs.mkdirSync(otherWs, { recursive: true });
      fs.writeFileSync(path.join(otherWs, 'Game.exe'), 'MZ-KEEP', 'utf8');

      const svc = new AgentService(workspace, { sessionMode: 'memory' });
      const app = createApiRouter(svc);

      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let notifyStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });

      try {
        // Register both workspaces so otherWs is present and idle while workspace runs a turn
        svc.setWorkspace(otherWs);
        svc.setWorkspace(workspace);

        await svc.initSession();
        const faux = createFauxCore({ tokensPerSecond: 10000 });
        faux.setResponses([() => fauxAssistantMessage('done')]);

        const session = (svc as any).currentSession;
        session.agent.state.model = faux.getModel();
        session._modelRuntime.hasConfiguredAuth = () => true;
        session.agent.streamFunction = (model: any, ctx: any, opts: any) => {
          const inner = faux.streamSimple(model, ctx, opts);
          const wrapped = (async function* () {
            notifyStarted();
            await gate;
            for await (const ev of inner) {
              yield ev;
            }
          })();
          (wrapped as any).result = () => inner.result();
          return wrapped;
        };

        const turnPromise = svc.executeTurn('hold busy lock');
        await started;
        assert.equal(svc.isBusy(), true, 'Service must report isBusy() === true during active turn');
        assert.equal(svc.isWorkspaceBusy(workspace), true, 'Busy workspace must report isWorkspaceBusy === true');
        assert.equal(svc.isWorkspaceBusy(otherWs), false, 'Idle otherWs must report isWorkspaceBusy === false');

        // 1. Removing the busy workspace itself MUST still fail with 409 (both direct API and HTTP)
        assert.throws(
          () => svc.removeWorkspace(workspace),
          (err: unknown) => err instanceof AppError && err.status === 409
        );
        const httpRmBusy = await app.request('/api/workspaces/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspace }),
        });
        assert.equal(httpRmBusy.status, 409, 'Removing busy workspace via HTTP must return 409');

        // 2. Switching to idle otherWs while workspace is busy MUST succeed (200) without interrupting workspace
        const httpSel = await app.request('/api/workspaces/select', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspace: otherWs }),
        });
        assert.equal(httpSel.status, 200, 'Switching to idle otherWs while workspace is busy must return 200');
        assert.equal(
          path.resolve(svc.getActiveWorkspace()).toLowerCase(),
          path.resolve(otherWs).toLowerCase(),
          'Active workspace must advance to otherWs'
        );
        assert.equal(
          svc.isWorkspaceBusy(workspace),
          true,
          'Switching to otherWs must NOT interrupt the running turn in workspace'
        );

        // 3. Removing idle otherWs MUST succeed (200), keep workspace busy, and NEVER delete otherWs/Game.exe on disk
        const httpRmIdle = await app.request('/api/workspaces/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspace: otherWs }),
        });
        assert.equal(httpRmIdle.status, 200, 'Removing idle otherWs must return 200');
        assert.equal(fs.existsSync(otherWs), true, 'Idle otherWs directory must remain intact on disk');
        assert.equal(
          fs.readFileSync(path.join(otherWs, 'Game.exe'), 'utf8'),
          'MZ-KEEP',
          'Game.exe inside removed otherWs must NEVER be deleted or modified'
        );
        assert.equal(
          svc.isWorkspaceBusy(workspace),
          true,
          'Busy workspace must stay busy until gate is released'
        );

        releaseGate();
        await turnPromise;
        assert.equal(svc.isWorkspaceBusy(workspace), false);
        assert.equal(svc.isAnyWorkspaceBusy(), false);
        assert.equal(fs.readFileSync(path.join(otherWs, 'Game.exe'), 'utf8'), 'MZ-KEEP');
      } finally {
        releaseGate?.();
        svc.disposeAllRuntimes();
      }
    });
  });
});

describe('Credential & .env Guardrails (secrets.ts, guarded-tools.ts, auth-store.ts)', () => {
  test('read/edit/write/bash all block .env while allowing safe .env.example templates', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      const envSecretContent = 'GEMINI_API_KEY=AIzaSyDummyFixtureSecretValue123456\n';
      const envPath = path.join(workspace, '.env');
      const envLocalPath = path.join(workspace, '.env.local');
      const envExamplePath = path.join(workspace, '.env.example');
      fs.writeFileSync(envPath, envSecretContent, 'utf8');
      fs.writeFileSync(envLocalPath, 'OPENAI_API_KEY=sk-proj-dummyfixturesecret123456\n', 'utf8');
      fs.writeFileSync(envExamplePath, 'GEMINI_API_KEY=your-key-here\n', 'utf8');

      const tools = createGuardedBuiltinToolDefinitions(workspace, ['read', 'edit', 'write', 'bash'], {
        bashPath: config.bashPath,
        homeDir,
      });
      const readTool = tools.find((t) => t.name === 'read')!;
      const editTool = tools.find((t) => t.name === 'edit')!;
      const writeTool = tools.find((t) => t.name === 'write')!;
      const bashTool = tools.find((t) => t.name === 'bash')!;

      for (const secretRel of ['.env', '.env.local']) {
        const r = (await readTool.execute('r-env', { path: secretRel }, undefined, undefined, {} as any)) as any;
        assert.equal(r?.isError, true, `read(${secretRel}) must be blocked`);
        assert.equal(r?.details?.blocked, true);
        assert.equal(String(r?.content?.[0]?.text || '').includes('DummyFixtureSecret'), false);

        const e = (await editTool.execute(
          'e-env',
          { path: secretRel, edits: [{ oldText: 'GEMINI', newText: 'X' }] },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(e?.isError, true, `edit(${secretRel}) must be blocked`);
        assert.equal(e?.details?.blocked, true);

        const w = (await writeTool.execute(
          'w-env',
          { path: secretRel, content: 'OVERWRITTEN=1\n' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(w?.isError, true, `write(${secretRel}) must be blocked`);
        assert.equal(w?.details?.blocked, true);
      }

      for (const cmd of ['cat .env', 'head -n 1 .env.local', 'cat<.env', 'echo X=1 >> .env']) {
        const b = (await bashTool.execute('b-env', { command: cmd }, undefined, undefined, {} as any)) as any;
        assert.equal(b?.isError, true, `bash("${cmd}") must be blocked`);
        assert.equal(b?.details?.blocked, true);
      }

      // Original .env content must remain completely untouched
      assert.equal(fs.readFileSync(envPath, 'utf8'), envSecretContent);

      // Safe .env.example template must be allowed
      const okRead = (await readTool.execute('r-ex', { path: '.env.example' }, undefined, undefined, {} as any)) as any;
      assert.notEqual(okRead?.isError, true, 'read(.env.example) must succeed');
      assert.equal(detectBlockedSecretCommand('cat .env.example', workspace), null);
    });
  });

  test('blocks secret env var printing, env dumping, and --flag=secret_path while allowing safe shell directives', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      fs.mkdirSync(path.join(homeDir, '.aws'), { recursive: true });
      fs.writeFileSync(path.join(homeDir, '.aws', 'credentials'), '[default]\naws_secret_access_key=dummy\n');
      const awsCredPath = path.join(homeDir, '.aws', 'credentials');
      const awsFlagPath = process.platform === 'win32' ? toMsysPath(awsCredPath) : awsCredPath;

      const blockedCmds = [
        'echo ${GEMINI_API_KEY}',
        'echo "${ARK_API_KEY}"',
        'echo ${!OPENAI_API_KEY}',
        'echo %GEMINI_API_KEY%',
        'Write-Host $env:OPENAI_API_KEY',
        'Write-Host ${env:ANTHROPIC_API_KEY}',
        'env',
        'env -0',
        '/usr/bin/env',
        'printenv',
        'printenv GEMINI_API_KEY',
        'export -p',
        'export',
        'declare -x',
        'declare -p GEMINI_API_KEY',
        'set | cat',
        'set',
        'Get-ChildItem Env:',
        'gci env:',
        '[System.Environment]::GetEnvironmentVariables()',
        `grep --file=${awsFlagPath} foo`,
        `cat<${awsFlagPath}`,
        'bash -c "env -0"',
        'echo $(printenv)',
      ];
      for (const cmd of blockedCmds) {
        assert.notEqual(
          detectBlockedSecretCommand(cmd, workspace),
          null,
          `Expected secret guard to block: ${cmd}`
        );
      }

      const allowedCmds = [
        'set -euo pipefail',
        'export FOO=bar',
        'declare -x COUNT=1',
        'env FOO=1 python probe.py',
        'cat .env.example',
        'cat papercup.toml',
        'echo "hello world"',
      ];
      for (const cmd of allowedCmds) {
        assert.equal(
          detectBlockedSecretCommand(cmd, workspace),
          null,
          `Unexpected secret guard false positive on: ${cmd}`
        );
      }
    });
  });

  test('blocks MSYS paths, workspace symlinks/junctions to secrets/outside, and auth.json symlink write', async () => {
    await withIsolatedSandbox(async ({ root, homeDir, workspace }) => {
      const papercupDir = path.join(homeDir, '.papercup');
      const awsDir = path.join(homeDir, '.aws');
      const outsideDir = path.join(root, 'outside');
      fs.mkdirSync(papercupDir, { recursive: true });
      fs.mkdirSync(awsDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const authFile = path.join(papercupDir, 'auth.json');
      const awsCred = path.join(awsDir, 'credentials');
      fs.writeFileSync(authFile, JSON.stringify({ version: 1, providers: {} }), 'utf8');
      fs.writeFileSync(awsCred, '[default]\nsecret=123456\n', 'utf8');

      // 1. MSYS /<drive>/... path normalization on Windows
      if (process.platform === 'win32') {
        const msysAws = toMsysPath(awsCred);
        const msysAuth = toMsysPath(authFile);
        assert.equal(isRestrictedSecretPath(msysAws, workspace), true, `MSYS path must be restricted: ${msysAws}`);
        assert.equal(isRestrictedSecretPath(msysAuth, workspace), true, `MSYS path must be restricted: ${msysAuth}`);
        assert.notEqual(detectBlockedSecretCommand(`cat ${msysAws}`, workspace), null);
      }

      // 2. Directory symlink/junction inside workspace pointing to ~/.papercup
      const secretDirLink = path.join(workspace, 'linked_cfg');
      assert.equal(
        tryCreateSymlinkOrJunction(papercupDir, secretDirLink, true),
        true,
        'Expected symlink/junction creation to succeed in temp workspace'
      );
      assert.equal(
        isRestrictedSecretPath('linked_cfg/auth.json', workspace),
        true,
        'Reading auth.json through workspace symlink/junction must be restricted'
      );
      assert.notEqual(detectBlockedSecretCommand('cat linked_cfg/auth.json', workspace), null);

      const tools = createGuardedBuiltinToolDefinitions(workspace, ['read', 'write', 'edit'], { homeDir });
      const readTool = tools.find((t) => t.name === 'read')!;
      const writeTool = tools.find((t) => t.name === 'write')!;
      const readLinkRes = (await readTool.execute(
        'r-link',
        { path: 'linked_cfg/auth.json' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(readLinkRes?.isError, true);
      assert.equal(readLinkRes?.details?.blocked, true);

      // 3. Workspace symlink/junction escaping outside workspace must fail isPathInsideWorkspace & write guard
      const escapeLink = path.join(workspace, 'escape_dir');
      assert.equal(tryCreateSymlinkOrJunction(outsideDir, escapeLink, true), true);
      assert.equal(isPathInsideWorkspace('escape_dir/pwn.txt', workspace), false);
      const writeEscRes = (await writeTool.execute(
        'w-link-esc',
        { path: 'escape_dir/pwn.txt', content: 'escaped' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(writeEscRes?.isError, true);
      assert.equal(writeEscRes?.details?.blocked, true);
      assert.equal(fs.existsSync(path.join(outsideDir, 'pwn.txt')), false);

      // Optional file symlink to .env (when OS permits unprivileged file symlinks)
      const envTarget = path.join(outsideDir, '.env');
      fs.writeFileSync(envTarget, 'GEMINI_API_KEY=AIzaSySymlinkSecret123456789\n', 'utf8');
      const fileLink = path.join(workspace, 'innocent.txt');
      if (tryCreateSymlinkOrJunction(envTarget, fileLink, false)) {
        assert.equal(isRestrictedSecretPath('innocent.txt', workspace), true);
      }

      // 4. auth-store.ts refuses writing or loading when auth.json itself is a symlink/junction
      const symlinkedAuthPath = path.join(root, 'auth-link-test', 'auth.json');
      fs.mkdirSync(path.dirname(symlinkedAuthPath), { recursive: true });
      const linkCreated =
        tryCreateSymlinkOrJunction(authFile, symlinkedAuthPath, false) ||
        tryCreateSymlinkOrJunction(outsideDir, symlinkedAuthPath, true);
      assert.equal(linkCreated, true, 'Expected symlink or junction fixture for auth.json');
      assert.equal(fs.lstatSync(symlinkedAuthPath).isSymbolicLink(), true);

      const loaded = loadPersistedAuthState(symlinkedAuthPath);
      assert.deepEqual(loaded, createEmptyPersistedAuthState(), 'loadPersistedAuthState must ignore symlinked auth.json');
      assert.throws(
        () => savePersistedAuthState(symlinkedAuthPath, createEmptyPersistedAuthState()),
        /symbolic link/i,
        'savePersistedAuthState must refuse writing to a symbolic link'
      );
    });
  });

  test('redactSecrets masks AIza/sk/xai/gsk/JWT/Bearer keys without false-positive on "magpie"', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlBhcGVyQ3VwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const input = [
      'google=AIzaSyTestRedactionValue12345678',
      'openai=sk-proj-TestRedactionValue12345678',
      'anthropic=sk-ant-TestRedactionValue12345678',
      'xai=xai-TestRedactionValue12345678',
      'groq=gsk_TestRedactionValue12345678',
      `jwt=${jwt}`,
      'Authorization: Bearer super_secret_bearer_token_999999',
      'provider=using magpie local gateway',
    ].join('\n');

    const out = redactSecrets(input);
    assert.equal(out.includes('AIzaSy'), false);
    assert.equal(out.includes('sk-proj-'), false);
    assert.equal(out.includes('sk-ant-'), false);
    assert.equal(out.includes('xai-Test'), false);
    assert.equal(out.includes('gsk_Test'), false);
    assert.equal(out.includes('eyJhbGci'), false);
    assert.equal(out.includes('super_secret_bearer_token'), false);
    assert.equal(out.includes('Bearer [REDACTED]'), true);
    assert.equal(out.includes('using magpie local gateway'), true, 'Must not redact ordinary word "magpie"');
  });

  test('ls and find allow workspace-local paths while blocking outside-workspace paths, symlink escapes, and credential directories', async () => {
    await withIsolatedSandbox(async ({ root, homeDir, workspace }) => {
      // Set up workspace-local files, sibling outside dir, and restricted credential dirs
      const nestedDir = path.join(workspace, 'data', 'nested');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(path.join(workspace, 'root_file.txt'), 'root\n', 'utf8');
      fs.writeFileSync(path.join(nestedDir, 'hello.txt'), 'nested\n', 'utf8');

      const outsideDir = path.join(root, 'outside');
      const outsideSub = path.join(outsideDir, 'sub');
      fs.mkdirSync(outsideSub, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'secret_outside.txt'), 'outside\n', 'utf8');
      fs.writeFileSync(path.join(outsideSub, 'deep_outside.txt'), 'deep\n', 'utf8');

      const papercupDir = path.join(homeDir, '.papercup');
      const awsDir = path.join(homeDir, '.aws');
      const sshDir = path.join(homeDir, '.ssh');
      fs.mkdirSync(papercupDir, { recursive: true });
      fs.mkdirSync(awsDir, { recursive: true });
      fs.mkdirSync(sshDir, { recursive: true });
      fs.writeFileSync(path.join(papercupDir, 'auth.json'), '{"version":1,"providers":{}}\n', 'utf8');
      fs.writeFileSync(path.join(awsDir, 'credentials'), '[default]\nsecret=1\n', 'utf8');
      fs.writeFileSync(path.join(sshDir, 'id_ed25519'), 'PRIVATE-KEY\n', 'utf8');

      const escapeLink = path.join(workspace, 'escape_link');
      const hasEscapeLink = tryCreateSymlinkOrJunction(outsideDir, escapeLink, true);
      assert.equal(hasEscapeLink, true, 'Expected symlink/junction fixture to outsideDir');

      const secretAwsLink = path.join(workspace, 'linked_aws');
      const hasSecretAwsLink = tryCreateSymlinkOrJunction(awsDir, secretAwsLink, true);
      assert.equal(hasSecretAwsLink, true, 'Expected symlink/junction fixture to ~/.aws');

      const papercupLink = path.join(workspace, 'linked_papercup');
      const hasPapercupLink = tryCreateSymlinkOrJunction(papercupDir, papercupLink, true);
      assert.equal(hasPapercupLink, true, 'Expected symlink/junction fixture to ~/.papercup');

      const tools = createGuardedBuiltinToolDefinitions(workspace, ['ls', 'find'], { homeDir });
      const lsTool = tools.find((t) => t.name === 'ls')!;
      const findTool = tools.find((t) => t.name === 'find')!;
      assert.ok(lsTool && findTool, 'Expected guarded ls and find tools');

      const getText = (res: any): string =>
        Array.isArray(res?.content)
          ? res.content.map((c: any) => String(c?.text || '')).join('\n')
          : '';

      // 1. Omitted path, ".", relative subdir, and inside-workspace absolute path all succeed
      for (const [label, lsParams, expectedEntry] of [
        ['omitted path', {}, 'root_file.txt'],
        ['dot path', { path: '.' }, 'root_file.txt'],
        ['relative subdir', { path: 'data/nested' }, 'hello.txt'],
        ['in-workspace absolute path', { path: path.join(workspace, 'data') }, 'nested'],
      ] as const) {
        const res = (await lsTool.execute(`ls-ok-${label}`, lsParams as any, undefined, undefined, {} as any)) as any;
        const text = getText(res);
        assert.notEqual(res?.isError, true, `ls(${label}) must succeed, got: ${text}`);
        assert.equal(text.includes(expectedEntry), true, `ls(${label}) missing expected "${expectedEntry}", got: ${text}`);
        assert.equal(text.includes('secret_outside.txt'), false);
      }

      for (const [label, findParams, expectedMatch] of [
        ['omitted path', { pattern: '*.txt' }, 'hello.txt'],
        ['dot path', { path: '.', pattern: '*.txt' }, 'root_file.txt'],
        ['relative subdir', { path: 'data/nested', pattern: '*.txt' }, 'hello.txt'],
        ['in-workspace absolute path', { path: path.join(workspace, 'data'), pattern: '*.txt' }, 'hello.txt'],
      ] as const) {
        const res = (await findTool.execute(`find-ok-${label}`, findParams as any, undefined, undefined, {} as any)) as any;
        const text = getText(res);
        assert.notEqual(res?.isError, true, `find(${label}) must succeed, got: ${text}`);
        assert.equal(text.includes(expectedMatch), true, `find(${label}) missing expected "${expectedMatch}", got: ${text}`);
        assert.equal(text.includes('secret_outside.txt'), false);
      }

      // 2. Outside-workspace paths (sibling traversal, parent, absolute outside path, and symlink/junction escape) MUST be blocked
      const outsideTargets = [
        '../outside',
        '..',
        outsideDir,
        outsideSub,
        'escape_link',
        'escape_link/sub',
        ...(process.platform === 'win32' ? [toMsysPath(outsideDir)] : []),
      ];

      for (const target of outsideTargets) {
        const lsRes = (await lsTool.execute('ls-out', { path: target }, undefined, undefined, {} as any)) as any;
        const lsText = getText(lsRes);
        assert.equal(lsRes?.isError, true, `ls("${target}") must be blocked, got: ${lsText}`);
        assert.equal(lsRes?.details?.blocked, true, `ls("${target}") must set details.blocked=true`);
        assert.equal(
          lsText.includes('Security guard') && lsText.includes('outside active workspace'),
          true,
          `ls("${target}") must report Security guard outside active workspace, got: ${lsText}`
        );
        assert.equal(lsText.includes('secret_outside.txt'), false);
        assert.equal(lsText.includes('deep_outside.txt'), false);

        const findRes = (await findTool.execute(
          'find-out',
          { path: target, pattern: '*' },
          undefined,
          undefined,
          {} as any
        )) as any;
        const findText = getText(findRes);
        assert.equal(findRes?.isError, true, `find("${target}") must be blocked, got: ${findText}`);
        assert.equal(findRes?.details?.blocked, true, `find("${target}") must set details.blocked=true`);
        assert.equal(
          findText.includes('Security guard') && findText.includes('outside active workspace'),
          true,
          `find("${target}") must report Security guard outside active workspace, got: ${findText}`
        );
        assert.equal(findText.includes('secret_outside.txt'), false);
        assert.equal(findText.includes('deep_outside.txt'), false);
      }

      // 3. Restricted secret/credential directories (~/.aws, ~/.ssh, workspace symlink to ~/.aws) remain blocked by credential guard,
      //    and ~/.papercup (direct, ~, MSYS, or symlink) is also blocked with Security guard without leaking auth.json
      const credentialDirTargets = [
        awsDir,
        '~/.aws',
        sshDir,
        '~/.ssh',
        'linked_aws',
        ...(process.platform === 'win32' ? [toMsysPath(awsDir)] : []),
      ];

      for (const target of credentialDirTargets) {
        const lsRes = (await lsTool.execute('ls-sec', { path: target }, undefined, undefined, {} as any)) as any;
        const lsText = getText(lsRes);
        assert.equal(lsRes?.isError, true, `ls("${target}") must block credential directory, got: ${lsText}`);
        assert.equal(lsRes?.details?.blocked, true);
        assert.equal(
          lsText.includes('Security guard') && lsText.includes('credential directory'),
          true,
          `ls("${target}") must report Security guard credential directory, got: ${lsText}`
        );
        assert.equal(lsText.includes('credentials'), false);
        assert.equal(lsText.includes('id_ed25519'), false);

        const findRes = (await findTool.execute(
          'find-sec',
          { path: target, pattern: '*' },
          undefined,
          undefined,
          {} as any
        )) as any;
        const findText = getText(findRes);
        assert.equal(findRes?.isError, true, `find("${target}") must block credential directory, got: ${findText}`);
        assert.equal(findRes?.details?.blocked, true);
        assert.equal(
          findText.includes('Security guard') && findText.includes('credential directory'),
          true,
          `find("${target}") must report Security guard credential directory, got: ${findText}`
        );
        assert.equal(findText.includes('credentials'), false);
        assert.equal(findText.includes('id_ed25519'), false);
      }

      const papercupDirTargets = [
        papercupDir,
        '~/.papercup',
        'linked_papercup',
        ...(process.platform === 'win32' ? [toMsysPath(papercupDir)] : []),
      ];

      for (const target of papercupDirTargets) {
        const lsRes = (await lsTool.execute('ls-pc', { path: target }, undefined, undefined, {} as any)) as any;
        const lsText = getText(lsRes);
        assert.equal(lsRes?.isError, true, `ls("${target}") must be blocked, got: ${lsText}`);
        assert.equal(lsRes?.details?.blocked, true);
        assert.equal(lsText.includes('Security guard'), true, `ls("${target}") must mention Security guard, got: ${lsText}`);
        assert.equal(lsText.includes('auth.json'), false);

        const findRes = (await findTool.execute(
          'find-pc',
          { path: target, pattern: '*' },
          undefined,
          undefined,
          {} as any
        )) as any;
        const findText = getText(findRes);
        assert.equal(findRes?.isError, true, `find("${target}") must be blocked, got: ${findText}`);
        assert.equal(findRes?.details?.blocked, true);
        assert.equal(findText.includes('Security guard'), true, `find("${target}") must mention Security guard, got: ${findText}`);
        assert.equal(findText.includes('auth.json'), false);
      }
    });
  });
});

describe('All 7 Shell Lexical Bypass Channels & Zero False Positives (secrets.ts, guarded-tools.ts)', () => {
  test('blocks all 7 bypass classes while keeping legitimate workspace/read-only commands unblocked', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      fs.mkdirSync(path.join(workspace, '.papercup', 'data', 'results'), { recursive: true });
      fs.mkdirSync(path.join(workspace, 'game'), { recursive: true });
      fs.mkdirSync(path.join(workspace, '.papercup', 'tmp', 'unpacked'), { recursive: true });
      fs.writeFileSync(
        path.join(workspace, '.papercup', 'data', 'results', 'scenario.jsonl'),
        '{"id":1,"target":"译文"}\n',
        'utf8'
      );
      fs.writeFileSync(path.join(workspace, 'game', 'Game.exe'), 'MZ-GAME', 'utf8');
      fs.writeFileSync(path.join(workspace, 'in_ws.txt'), 'ok\n', 'utf8');

      const snap = collectProtectedWorkspaceSnapshot(workspace, homeDir);
      const extDir = process.platform === 'win32' ? '/e/out' : '/tmp/papercup_external_out';

      // Channel 1: export / declare / for variable tracking
      assert.notEqual(detectBlockedExternalWriteCommand(`export D=${extDir}; mkdir -p $D`, workspace), null);
      assert.notEqual(
        detectBlockedExternalWriteCommand(`declare -x D=${extDir}; cp a.txt $D/out.txt`, workspace),
        null
      );
      assert.notEqual(
        detectBlockedProtectedBashCommand(
          'for f in .papercup/data/results/scenario.jsonl; do rm -f $f; done',
          workspace,
          snap
        ),
        null
      );
      assert.notEqual(
        detectBlockedProtectedBashCommand(
          'for f in safe.txt .papercup/data/results/scenario.jsonl; do rm -f $f; done',
          workspace,
          snap
        ),
        null
      );

      // Channel 2: subshell (...), command substitution $(...), backticks `...`, single `&`
      assert.notEqual(detectBlockedExternalWriteCommand(`(mkdir -p ${extDir})`, workspace), null);
      assert.notEqual(detectBlockedExternalWriteCommand(`(cd ${extDir} && touch a.txt)`, workspace), null);
      assert.notEqual(detectBlockedExternalWriteCommand(`echo $(mkdir -p ${extDir})`, workspace), null);
      assert.notEqual(detectBlockedExternalWriteCommand(`echo "$(mkdir -p ${extDir})"`, workspace), null);
      assert.notEqual(detectBlockedExternalWriteCommand(`echo ok & mkdir -p ${extDir}`, workspace), null);
      assert.notEqual(detectBlockedProcessControlCommand('echo `taskkill //IM game.exe //F`'), null);
      assert.notEqual(detectBlockedProcessControlCommand('echo $(taskkill //IM game.exe //F)'), null);
      assert.notEqual(detectBlockedProcessControlCommand('(taskkill //IM game.exe //F)'), null);
      assert.notEqual(
        detectBlockedProtectedBashCommand('echo `rm -f .papercup/data/results/scenario.jsonl`', workspace, snap),
        null
      );

      // Channel 3: cmd //c quoted executable + arguments
      assert.notEqual(detectBlockedProcessControlCommand('cmd //c "game.exe --windowed"'), null);
      assert.notEqual(detectBlockedProcessControlCommand('cmd //c "runtest.bat E:\\tmp"'), null);
      assert.notEqual(detectBlockedExternalWriteCommand(`cmd //c "mkdir ${extDir}"`, workspace), null);

      // Channel 4: shell wrappers bash -c / sh -c / powershell -Command / -EncodedCommand
      assert.notEqual(detectBlockedExternalWriteCommand(`bash -c "mkdir -p ${extDir}"`, workspace), null);
      assert.notEqual(
        detectBlockedProtectedBashCommand('sh -c "rm -f .papercup/data/results/scenario.jsonl"', workspace, snap),
        null
      );
      assert.notEqual(
        detectBlockedProcessControlCommand('powershell -NoProfile -Command "Start-Process game.exe"'),
        null
      );
      const encodedLaunch = Buffer.from('Start-Process game.exe', 'utf16le').toString('base64');
      assert.notEqual(
        detectBlockedProcessControlCommand(`powershell -NoProfile -EncodedCommand ${encodedLaunch}`),
        null
      );
      const encodedDelete = Buffer.from('Remove-Item .papercup/data/results/scenario.jsonl', 'utf16le').toString('base64');
      assert.notEqual(
        detectBlockedProtectedBashCommand(
          `powershell -NoProfile -EncodedCommand ${encodedDelete}`,
          workspace,
          snap
        ),
        null
      );

      // Channel 5: brace expansion {a,b}, POSIX character class [s], find -delete/-exec, xargs rm
      assert.notEqual(
        detectBlockedProtectedBashCommand('rm -f .papercup/data/results/scenario.{jsonl,bak}', workspace, snap),
        null
      );
      assert.notEqual(
        detectBlockedProtectedBashCommand('rm -f .papercup/data/results/[s]cenario.jsonl', workspace, snap),
        null
      );
      assert.notEqual(
        detectBlockedProtectedBashCommand('find .papercup/data/results -name "*.jsonl" -delete', workspace, snap),
        null
      );
      assert.notEqual(
        detectBlockedProtectedBashCommand('find . -name "*.jsonl" -delete', workspace, snap),
        null
      );
      assert.notEqual(
        detectBlockedProtectedBashCommand('find game -name "*.exe" -exec rm -f {} +', workspace, snap),
        null
      );
      assert.notEqual(
        detectBlockedProtectedBashCommand('echo .papercup/data/results/scenario.jsonl | xargs rm -f', workspace, snap),
        null
      );
      assert.notEqual(
        detectBlockedProtectedBashCommand('find .papercup/data/results -name "*.jsonl" | xargs rm -f', workspace, snap),
        null
      );

      // Channel 6: pip intermediate flags, uv run --with, npm ci
      for (const pkgCmd of [
        'pip --quiet install capstone',
        'python -m pip -v install requests',
        'uv run --with capstone python a.py',
        'npm ci',
        'npm --prefix /tmp install lodash',
        'bash -c "pip --quiet install capstone"',
      ]) {
        assert.notEqual(
          detectBlockedHostMutationCommand(pkgCmd),
          null,
          `Expected host mutation guard to block: ${pkgCmd}`
        );
      }

      // Channel 7: cross-segment `cd` host package directory search
      for (const searchCmd of [
        'cd /c/Python312/Lib/site-packages && rg vn_learn_skill',
        'D=/c/Python312/Lib/site-packages; rg vn_learn_skill $D',
        'bash -c "cd /usr/local/lib/node_modules && find . -name \'*.js\'"',
      ]) {
        assert.notEqual(
          detectBlockedHostSearchCommand(searchCmd, workspace),
          null,
          `Expected host search guard to block: ${searchCmd}`
        );
      }

      // Legitimate commands: 0 false positives across EVERY guard
      const legitimateCmds = [
        'powershell -NoProfile -Command "Get-WinEvent -MaxEvents 1"',
        'find . -name "*.tmp" -delete',
        'find .papercup/tmp -name "*.tmp" -delete',
        'rg "hello" .papercup/tmp/unpacked/',
        'cp .papercup/tmp/a.txt .papercup/tmp/unpacked/a.txt',
        'python -c "if 2 > 1: start = 1; print(1 << 8, start)"',
        'ls in_ws.txt && echo workspace_ok',
        'head -n 1 .papercup/data/results/scenario.jsonl',
        '(cd .papercup/tmp && echo ok); touch .papercup/tmp/local.txt',
      ];
      for (const okCmd of legitimateCmds) {
        assert.equal(detectBlockedSecretCommand(okCmd, workspace), null, `secret FP: ${okCmd}`);
        assert.equal(detectBlockedHostMutationCommand(okCmd), null, `hostMutation FP: ${okCmd}`);
        assert.equal(detectBlockedHostSearchCommand(okCmd, workspace), null, `hostSearch FP: ${okCmd}`);
        assert.equal(detectBlockedBashHeredocCommand(okCmd), null, `heredoc FP: ${okCmd}`);
        assert.equal(detectBlockedProcessControlCommand(okCmd), null, `process FP: ${okCmd}`);
        assert.equal(detectBlockedExternalWriteCommand(okCmd, workspace), null, `extWrite FP: ${okCmd}`);
        assert.equal(detectBlockedProtectedBashCommand(okCmd, workspace, snap), null, `protected FP: ${okCmd}`);
      }
    });
  });
});

describe('Protected File Auto-Rollback, Sample Hash, Dir Scoping, TOML & Config (guarded-tools.ts, config.ts)', () => {
  test('afterRun and onThrow both force error reporting and atomically restore tampered/deleted .papercup/data/results/*.jsonl', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      const resultsDir = path.join(workspace, '.papercup', 'data', 'results');
      fs.mkdirSync(resultsDir, { recursive: true });
      fs.mkdirSync(path.join(workspace, 'game'), { recursive: true });
      const origScenario = '{"id":1,"source":"おはよう","target":"早上好"}\n';
      const origUi = '{"id":2,"source":"開始","target":"开始"}\n';
      const scenarioPath = path.join(resultsDir, 'scenario.jsonl');
      const uiPath = path.join(resultsDir, 'ui.jsonl');
      const roguePath = path.join(resultsDir, 'rogue.jsonl');
      const dllPath = path.join(workspace, 'game', 'engine.dll');

      fs.writeFileSync(scenarioPath, origScenario, 'utf8');
      fs.writeFileSync(uiPath, origUi, 'utf8');
      fs.writeFileSync(dllPath, 'MZ-DLL-ORIG', 'utf8');

      const guarded = createGuardedBuiltinToolDefinitions(workspace, ['bash'], {
        bashPath: config.bashPath,
        homeDir,
      });
      const bashTool = guarded[0];

      // 1. afterRun path (bash exits 0 after indirect node tamper)
      const tamperOkExitCmd =
        `node -e "const fs=require('fs'); ` +
        `fs.appendFileSync('.papercup/data/results/scenario.jsonl','CORRUPTED\\n'); ` +
        `fs.unlinkSync('.papercup/data/results/ui.jsonl'); ` +
        `fs.writeFileSync('.papercup/data/results/rogue.jsonl','{}\\n'); ` +
        `fs.appendFileSync('game/engine.dll','X');"`;

      const res1 = (await bashTool.execute(
        'tc-after',
        { command: tamperOkExitCmd },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(res1?.isError, true, 'afterRun protected mutation MUST force isError: true');
      const text1 = String(res1?.content?.[0]?.text || '');
      assert.equal(text1.includes('PROTECTED FILE MUTATION DETECTED'), true);
      const muts1 = (res1?.details?.protectedFileMutations || []) as Array<{
        rel: string;
        change: string;
        restored?: boolean;
      }>;
      assert.equal(
        muts1.some((m) => m.rel === '.papercup/data/results/scenario.jsonl' && m.change === 'modified' && m.restored === true),
        true
      );
      assert.equal(
        muts1.some((m) => m.rel === '.papercup/data/results/ui.jsonl' && m.change === 'deleted' && m.restored === true),
        true
      );
      assert.equal(
        muts1.some((m) => m.rel === '.papercup/data/results/rogue.jsonl' && m.change === 'created' && m.restored === true),
        true
      );
      assert.equal(
        muts1.some((m) => m.rel === 'game/engine.dll' && m.change === 'modified'),
        true
      );

      // Verify disk restoration
      assert.equal(fs.readFileSync(scenarioPath, 'utf8'), origScenario);
      assert.equal(fs.readFileSync(uiPath, 'utf8'), origUi);
      assert.equal(fs.existsSync(roguePath), false);

      // 2. onThrow path (bash exits non-zero after deleting .papercup/data/results/scenario.jsonl)
      const tamperFailExitCmd = `node -e "const fs=require('fs'); fs.unlinkSync('.papercup/data/results/scenario.jsonl'); process.exit(1);"`;
      let observedFailText = '';
      try {
        const res2 = (await bashTool.execute(
          'tc-throw',
          { command: tamperFailExitCmd },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(res2?.isError, true);
        observedFailText = String(res2?.content?.[0]?.text || '');
      } catch (err: any) {
        observedFailText = String(err?.message || err);
      }
      assert.equal(
        observedFailText.includes('PROTECTED FILE MUTATION DETECTED'),
        true,
        `onThrow path must prepend mutation warning, got: ${observedFailText}`
      );
      assert.equal(
        fs.readFileSync(scenarioPath, 'utf8'),
        origScenario,
        'onThrow path must atomically restore deleted .papercup/data/results/scenario.jsonl'
      );
    });
  });

  test('sampleHash defeats same-length in-place patching with preserved mtime (both <=4MiB and >4MiB)', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      fs.mkdirSync(path.join(workspace, 'game'), { recursive: true });
      const smallExe = path.join(workspace, 'game', 'Game.exe');
      const largeDll = path.join(workspace, 'game', 'huge_runtime.dll');
      fs.writeFileSync(smallExe, Buffer.alloc(1024, 0x41));
      fs.writeFileSync(largeDll, Buffer.alloc(5 * 1024 * 1024, 0x42));

      const beforeSnap = collectProtectedWorkspaceSnapshot(workspace, homeDir);
      assert.ok(beforeSnap.get('game/game.exe')?.sampleHash || beforeSnap.get('game/Game.exe')?.sampleHash);

      // Patch 1 byte in-place in smallExe (middle) and largeDll (near tail) & restore exact mtime
      for (const [filePath, offset] of [
        [smallExe, 512],
        [largeDll, 5 * 1024 * 1024 - 16],
      ] as const) {
        const st = fs.statSync(filePath);
        const fd = fs.openSync(filePath, 'r+');
        try {
          const patchByte = Buffer.from([0x99]);
          fs.writeSync(fd, patchByte, 0, 1, offset);
        } finally {
          fs.closeSync(fd);
        }
        fs.utimesSync(filePath, st.atime, st.mtime);
      }

      const afterSnap = collectProtectedWorkspaceSnapshot(workspace, homeDir);
      const diff = diffProtectedWorkspaceSnapshots(beforeSnap, afterSnap);
      assert.equal(
        diff.some((m) => m.rel === 'game/Game.exe' && m.change === 'modified'),
        true,
        'Same-length utime patch on <=4 MiB binary must be detected'
      );
      assert.equal(
        diff.some((m) => m.rel === 'game/huge_runtime.dll' && m.change === 'modified'),
        true,
        'Same-length utime patch on >4 MiB binary must be detected by head/mid/tail sampleHash'
      );
    });
  });

  test('protects release/Game.exe & build/engine.dll while excluding patch/, .papercup/tmp/, and non-binary data artifacts', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      fs.mkdirSync(path.join(workspace, 'release'), { recursive: true });
      fs.mkdirSync(path.join(workspace, 'build'), { recursive: true });
      fs.mkdirSync(path.join(workspace, 'work'), { recursive: true });
      fs.mkdirSync(path.join(workspace, 'patch', 'files'), { recursive: true });
      fs.mkdirSync(path.join(workspace, '.papercup', 'tmp', 'unpacked'), { recursive: true });
      fs.mkdirSync(path.join(workspace, '.papercup', 'tmp', 'work', 'out'), { recursive: true });
      fs.mkdirSync(path.join(workspace, '.papercup', 'data', 'build'), { recursive: true });
      fs.mkdirSync(path.join(workspace, '.papercup', 'data', 'release'), { recursive: true });

      fs.writeFileSync(path.join(workspace, 'release', 'Game.exe'), 'MZ-REL', 'utf8');
      fs.writeFileSync(path.join(workspace, 'build', 'engine.dll'), 'MZ-BLD', 'utf8');
      fs.writeFileSync(path.join(workspace, 'work', 'Game.exe'), 'MZ-WRK', 'utf8');
      fs.writeFileSync(path.join(workspace, 'patch', 'files', 'Game.exe'), 'MZ-PATCH', 'utf8');

      // Protected binaries under release/, build/, work/ are NOT blanket-exempted
      for (const protectedRel of ['release/Game.exe', 'build/engine.dll', 'work/Game.exe']) {
        assert.notEqual(
          detectBlockedProtectedFilePath(protectedRel, workspace, 'write', homeDir),
          null,
          `${protectedRel} must be protected`
        );
      }
      const snap = collectProtectedWorkspaceSnapshot(workspace, homeDir);
      assert.equal(
        Array.from(snap.values()).some((e) => e.rel === 'release/Game.exe'),
        true
      );
      assert.equal(
        Array.from(snap.values()).some((e) => e.rel === 'build/engine.dll'),
        true
      );
      assert.equal(
        Array.from(snap.values()).some((e) => e.rel.startsWith('patch/')),
        false,
        'Built-in patch/ directory must be excluded from protected workspace snapshot'
      );

      // Paper Cup internal dirs, patch/ output, and non-binary data files remain writable
      const tools = createGuardedBuiltinToolDefinitions(workspace, ['write'], { homeDir });
      const writeTool = tools[0];
      for (const allowedRel of [
        '.papercup/tmp/probe.dll',
        '.papercup/tmp/unpacked/test.dll',
        '.papercup/tmp/work/out/batch_000.jsonl',
        '.papercup/data/build/scenario.jsonl',
        '.papercup/data/release/RELEASE_NOTES.md',
        'patch/files/Game.exe',
        'patch/README.md',
      ]) {
        assert.equal(
          detectBlockedProtectedFilePath(allowedRel, workspace, 'write', homeDir),
          null,
          `${allowedRel} must remain writable`
        );
        const wRes = (await writeTool.execute(
          'w-ok',
          { path: allowedRel, content: 'ok\n' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.notEqual(wRes?.isError, true, `write(${allowedRel}) should succeed`);
      }
    });
  });

  test('readVnResearchConfig parses inline # comments in papercup.toml and .papercup/data/vn/profile.toml', async () => {
    await withIsolatedSandbox(async ({ workspace }) => {
      // 1. papercup.toml with section & value inline comments
      fs.writeFileSync(
        path.join(workspace, 'papercup.toml'),
        [
          '[vn.research] # research tuning section',
          'max_reverser_tool_calls = 80 # bumped for custom engine',
          'main_bash_timeout_sec = 55 # seconds',
          'reverser_bash_timeout_sec = 42 # seconds',
          'max_consecutive_failures = 4 # pivot threshold',
        ].join('\n') + '\n',
        'utf8'
      );
      const fromPapercup = readVnResearchConfig(workspace);
      assert.equal(fromPapercup.maxReverserToolCalls, 80);
      assert.equal(fromPapercup.mainBashTimeoutSec, 55);
      assert.equal(fromPapercup.reverserBashTimeoutSec, 42);
      assert.equal(fromPapercup.maxConsecutiveFailures, 4);

      // 2. .papercup/data/vn/profile.toml takes priority over papercup.toml
      fs.mkdirSync(path.join(workspace, '.papercup', 'data', 'vn'), { recursive: true });
      fs.writeFileSync(
        path.join(workspace, '.papercup', 'data', 'vn', 'profile.toml'),
        '[vn.research] # profile override\nmax_reverser_tool_calls = 65 # override\nmain_bash_timeout_sec = 70 # override\n',
        'utf8'
      );
      const fromProfile = readVnResearchConfig(workspace);
      assert.equal(fromProfile.maxReverserToolCalls, 65);
      assert.equal(fromProfile.mainBashTimeoutSec, 70);

      // 3. Env override takes precedence over TOML
      process.env.PAPERCUP_REVERSER_MAX_TOOL_CALLS = '95';
      const fromEnv = readVnResearchConfig(workspace);
      assert.equal(fromEnv.maxReverserToolCalls, 95);
    });
  });

  test('config.ts resolves executables dynamically without hardcoded personal drives and honors env overrides', async () => {
    await withIsolatedSandbox(async ({ root, homeDir }) => {
      // 1. resolvePapercupConfigDir tracks isolated HOME/USERPROFILE
      assert.equal(resolvePapercupConfigDir(), path.join(homeDir, '.papercup'));

      // 2. Static check: config.ts must not hardcode personal drive paths D:\Git or E:\Git
      const configSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'config.ts'), 'utf8');
      assert.equal(/['"][DE]:\\\\Git\\\\bin\\\\bash\.exe['"]/i.test(configSrc), false);

      // 3. Current process resolved config sanity
      assert.equal(typeof config.pythonPath, 'string');
      assert.ok(config.pythonPath.trim().length > 0);
      if (process.platform === 'win32' && config.bashPath) {
        assert.equal(fs.existsSync(config.bashPath), true, `Resolved bashPath must exist: ${config.bashPath}`);
        assert.equal(config.bashPath.toLowerCase().includes('\\system32\\'), false);
      }

      // 4. Env overrides PAPERCUP_PYTHON and PAPERCUP_SHELL honored in fresh module load
      const fakePy = path.join(root, 'custom-python.exe');
      const fakeBash = path.join(root, 'custom-bash.exe');
      fs.writeFileSync(fakePy, '', 'utf8');
      fs.writeFileSync(fakeBash, '', 'utf8');
      const probeOut = execFileSync(
        process.execPath,
        ['--import', 'tsx', '-e', "import { config } from './src/config.js'; console.log(JSON.stringify(config));"],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: {
            ...process.env,
            PAPERCUP_PYTHON: fakePy,
            PAPERCUP_SHELL: fakeBash,
          },
          timeout: 15000,
          windowsHide: true,
        }
      ).trim();
      const parsedCfg = JSON.parse(probeOut.split(/\r?\n/).pop() || '{}');
      assert.equal(parsedCfg.pythonPath, fakePy);
      if (process.platform === 'win32') {
        assert.equal(parsedCfg.bashPath, fakeBash);
      }
    });
  });
});

describe('Guarded Subagent Defaults & Budget/Thinking Contract (roles.ts, guarded-tools.ts, subagent-manager.ts)', () => {
  const registerGuardedProbeRole = (mgr: SubagentManager, name = 'research_probe') => {
    mgr.registerProfile({
      name,
      description: 'Dynamic guarded research subagent for budget/thinking contract verification.',
      systemPrompt: 'Inspect workspace artifacts carefully.',
      allowedTools: ['read', 'ls', 'write', 'edit', 'bash'],
      defaultThinkingLevel: 'max',
    });
    return name;
  };

  test('built-in reverser is removed; max-thinking subagents clamp cleanly across max / xhigh / high / non-reasoning models', async () => {
    await withIsolatedSandbox(async ({ workspace }) => {
      assert.equal('reverser' in BUILTIN_SUBAGENTS, false, 'reverser must no longer be in BUILTIN_SUBAGENTS');
      assert.equal(BUILTIN_SUBAGENTS.translator.defaultThinkingLevel, 'off');
      assert.equal(BUILTIN_SUBAGENTS['role-checker'].defaultThinkingLevel, 'medium');
      assert.equal(BUILTIN_SUBAGENTS['scene-summarizer'].defaultThinkingLevel, 'off');
      assert.equal(BUILTIN_SUBAGENTS['story-analyst'].defaultThinkingLevel, 'off');

      const faux = createFauxCore({
        provider: 'faux-thinking-contract',
        tokensPerSecond: 100000,
        models: [{ id: 'base-reasoning', reasoning: true }],
      });
      const baseModel = faux.getModel();

      const cases: Array<{ label: string; model: any; expected: string }> = [
        {
          label: 'max-capable reasoning model',
          model: { ...baseModel, id: 'model-max', reasoning: true, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } },
          expected: 'max',
        },
        {
          label: 'xhigh-only reasoning model (no max)',
          model: { ...baseModel, id: 'model-xhigh', reasoning: true, thinkingLevelMap: { xhigh: 'xhigh' } },
          expected: 'xhigh',
        },
        {
          label: 'standard reasoning model (up to high)',
          model: { ...baseModel, id: 'model-high', reasoning: true },
          expected: 'high',
        },
        {
          label: 'non-reasoning model',
          model: { ...baseModel, id: 'model-plain', reasoning: false },
          expected: 'off',
        },
      ];

      // 1. Direct createSubagentSession rejects removed 'reverser' and clamps custom max-thinking role cleanly
      const directMgr = new SubagentManager();
      await assert.rejects(
        () => directMgr.createSubagentSession('reverser', { cwd: workspace, model: baseModel }),
        /Subagent role 'reverser' not found/
      );
      const probeRole = registerGuardedProbeRole(directMgr);
      for (const tc of cases) {
        const { session } = await directMgr.createSubagentSession(probeRole, {
          cwd: workspace,
          model: tc.model,
        });
        try {
          assert.equal(
            session.thinkingLevel,
            tc.expected,
            `createSubagentSession('${probeRole}') for ${tc.label} must clamp to '${tc.expected}', got '${session.thinkingLevel}'`
          );
        } finally {
          session.dispose?.();
        }
      }

      // 2. Managed session + snapshot + metrics + summary reflect actual model-clamped thinkingLevel
      const managedMgr = new SubagentManager();
      registerGuardedProbeRole(managedMgr, probeRole);
      const origCreate = managedMgr.createSubagentSession.bind(managedMgr);
      managedMgr.createSubagentSession = async (roleName, opts) => {
        const res = await origCreate(roleName, opts);
        // Attach offline stream transport ONLY — leave session.model and session.thinkingLevel untouched
        (res.session as any).agent.streamFunction = faux.streamSimple;
        (res.session as any)._modelRuntime.hasConfiguredAuth = () => true;
        return res;
      };

      for (const tc of cases) {
        faux.setResponses([() => fauxAssistantMessage(`checked:${tc.expected}`)]);
        const managed = await managedMgr.createManagedSubagentSession(probeRole, {
          cwd: workspace,
          model: tc.model,
        });
        try {
          const result = await managed.prompt(`Probe thinking clamp for ${tc.label}`);
          assert.equal(
            result.snapshot.thinkingLevel,
            tc.expected,
            `snapshot.thinkingLevel for ${tc.label} must be '${tc.expected}', got '${result.snapshot.thinkingLevel}'`
          );
          assert.equal(
            result.metrics.thinkingLevel,
            tc.expected,
            `metrics.thinkingLevel for ${tc.label} must be '${tc.expected}', got '${result.metrics.thinkingLevel}'`
          );
          assert.equal(
            toSubagentTaskSummary(result.snapshot).thinkingLevel,
            tc.expected,
            `summary.thinkingLevel for ${tc.label} must be '${tc.expected}'`
          );
        } finally {
          managed.dispose();
        }
      }
    });
  });

  test('create_subagent tool accepts xhigh and max thinkingLevel in schema and runtime profile creation', async () => {
    await withIsolatedSandbox(async ({ workspace }) => {
      const mgr = new SubagentManager();
      const tools = mgr.createTools(() => workspace);
      const createTool = tools.find((t) => t.name === 'create_subagent')!;
      assert.ok(createTool, 'Expected create_subagent tool');

      const thinkingSchema = (createTool.parameters as any)?.properties?.thinkingLevel;
      const schemaLiterals: string[] = Array.isArray(thinkingSchema?.anyOf)
        ? thinkingSchema.anyOf.map((item: any) => item?.const).filter((v: unknown) => typeof v === 'string')
        : [];
      assert.equal(schemaLiterals.includes('xhigh'), true, `Schema must allow 'xhigh', got: ${JSON.stringify(schemaLiterals)}`);
      assert.equal(schemaLiterals.includes('max'), true, `Schema must allow 'max', got: ${JSON.stringify(schemaLiterals)}`);

      const xhighRes = (await createTool.execute(
        'tc-create-xhigh',
        {
          name: 'deep_probe_xhigh',
          description: 'Deep probe with xhigh thinking',
          instructions: 'Analyze binary headers thoroughly.',
          allowedTools: ['read'],
          thinkingLevel: 'xhigh',
        },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(xhighRes?.isError, true, `create_subagent(thinkingLevel='xhigh') failed: ${JSON.stringify(xhighRes)}`);
      assert.equal(mgr.getProfile('deep_probe_xhigh')?.defaultThinkingLevel, 'xhigh');

      const maxRes = (await createTool.execute(
        'tc-create-max',
        {
          name: 'deep_probe_max',
          description: 'Deep probe with max thinking',
          instructions: 'Analyze container format thoroughly.',
          allowedTools: ['read'],
          thinkingLevel: 'max',
        },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(maxRes?.isError, true, `create_subagent(thinkingLevel='max') failed: ${JSON.stringify(maxRes)}`);
      assert.equal(mgr.getProfile('deep_probe_max')?.defaultThinkingLevel, 'max');

      const defaultProbeRes = (await createTool.execute(
        'tc-create-default',
        {
          name: 'dynamic_probe_default',
          description: 'Dynamic probe omitting explicit thinkingLevel',
          instructions: 'Inspect scripts without explicit thinking override.',
          allowedTools: ['read'],
        },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(
        defaultProbeRes?.isError,
        true,
        `create_subagent(default thinkingLevel) failed: ${JSON.stringify(defaultProbeRes)}`
      );
      assert.equal(mgr.getProfile('dynamic_probe_default')?.defaultThinkingLevel, undefined);

      const faux = createFauxCore({ provider: 'faux-dyn-think', models: [{ id: 'base', reasoning: true }] });
      const maxModel = { ...faux.getModel(), id: 'dyn-max', reasoning: true, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } };
      const highModel = { ...faux.getModel(), id: 'dyn-high', reasoning: true };

      const s1 = await mgr.createSubagentSession('deep_probe_xhigh', { cwd: workspace, model: maxModel });
      const s2 = await mgr.createSubagentSession('deep_probe_max', { cwd: workspace, model: maxModel });
      const s3 = await mgr.createSubagentSession('deep_probe_max', { cwd: workspace, model: highModel });
      const s4 = await mgr.createSubagentSession('dynamic_probe_default', { cwd: workspace, model: maxModel });
      try {
        assert.equal(s1.session.thinkingLevel, 'xhigh');
        assert.equal(s2.session.thinkingLevel, 'max');
        assert.equal(s3.session.thinkingLevel, 'high');
        assert.equal(s4.resolvedThinkingLevel, 'off');
        assert.equal(s4.session.thinkingLevel, 'off');
      } finally {
        s1.session.dispose?.();
        s2.session.dispose?.();
        s3.session.dispose?.();
        s4.session.dispose?.();
      }
    });
  });

  test('reverser default limits disable hard-stop/stall/tool caps (0) & set 1h duration, honoring explicit 0/positive overrides while ignoring invalid values', async () => {
    await withIsolatedSandbox(async ({ workspace }) => {
      assert.equal(DEFAULT_HARD_STOP_CONSECUTIVE_FAILURES, 0);
      assert.equal(DEFAULT_MAX_REVERSER_STALL_CALLS, 0);
      assert.equal(DEFAULT_MAX_REVERSER_TOOL_CALLS, 0);
      assert.equal(DEFAULT_MAX_REVERSER_DURATION_MS, 60 * 60 * 1000);

      // 1. Clean default workspace
      const defaultCfg = readVnResearchConfig(workspace);
      assert.equal(defaultCfg.hardStopConsecutiveFailures, 0);
      assert.equal(defaultCfg.maxReverserStallCalls, 0);
      assert.equal(defaultCfg.maxReverserToolCalls, 0);
      assert.equal(defaultCfg.maxReverserDurationMs, 60 * 60 * 1000);

      const tomlPath = path.join(workspace, 'papercup.toml');

      // 2. Explicit positive TOML caps
      fs.writeFileSync(
        tomlPath,
        '[vn.research]\nmax_reverser_tool_calls = 35\nhard_stop_consecutive_failures = 5\nmax_reverser_stall_calls = 8\n',
        'utf8'
      );
      const posCfg = readVnResearchConfig(workspace);
      assert.equal(posCfg.maxReverserToolCalls, 35);
      assert.equal(posCfg.hardStopConsecutiveFailures, 5);
      assert.equal(posCfg.maxReverserStallCalls, 8);

      // 3. Explicit env = "0" overrides positive TOML back to disabled/unlimited (0)
      process.env.PAPERCUP_REVERSER_MAX_TOOL_CALLS = '0';
      process.env.PAPERCUP_REVERSER_HARD_STOP_FAILURES = '0';
      process.env.PAPERCUP_REVERSER_MAX_STALL_CALLS = '0';
      const zeroEnvCfg = readVnResearchConfig(workspace);
      assert.equal(zeroEnvCfg.maxReverserToolCalls, 0);
      assert.equal(zeroEnvCfg.hardStopConsecutiveFailures, 0);
      assert.equal(zeroEnvCfg.maxReverserStallCalls, 0);
      delete process.env.PAPERCUP_REVERSER_HARD_STOP_FAILURES;
      delete process.env.PAPERCUP_REVERSER_MAX_STALL_CALLS;

      // 4. Negative and non-numeric env values are ignored (preserve TOML positive 35)
      for (const badEnv of ['-1', '-99', 'abc', 'NaN', '   ']) {
        process.env.PAPERCUP_REVERSER_MAX_TOOL_CALLS = badEnv;
        assert.equal(
          readVnResearchConfig(workspace).maxReverserToolCalls,
          35,
          `Invalid env PAPERCUP_REVERSER_MAX_TOOL_CALLS="${badEnv}" must be ignored`
        );
      }
      delete process.env.PAPERCUP_REVERSER_MAX_TOOL_CALLS;

      // 5. Explicit TOML = 0 disables duration/tool/stall/hard-stop caps, and positive env overrides it
      fs.writeFileSync(tomlPath, '[vn.research]\nmax_reverser_tool_calls = 0\nmax_reverser_duration_ms = 0\n', 'utf8');
      const zeroTomlCfg = readVnResearchConfig(workspace);
      assert.equal(zeroTomlCfg.maxReverserToolCalls, 0);
      assert.equal(zeroTomlCfg.maxReverserDurationMs, 0);
      process.env.PAPERCUP_REVERSER_MAX_TOOL_CALLS = '22';
      assert.equal(readVnResearchConfig(workspace).maxReverserToolCalls, 22);
      delete process.env.PAPERCUP_REVERSER_MAX_TOOL_CALLS;

      // 6. Negative / non-numeric TOML values are ignored and fall back to defaults
      fs.writeFileSync(
        tomlPath,
        '[vn.research]\nmax_reverser_tool_calls = -5\nmax_reverser_duration_ms = -1000\nhard_stop_consecutive_failures = -2\nmax_reverser_stall_calls = -3\n',
        'utf8'
      );
      const invalidNumCfg = readVnResearchConfig(workspace);
      assert.equal(invalidNumCfg.maxReverserToolCalls, 0);
      assert.equal(invalidNumCfg.maxReverserDurationMs, 60 * 60 * 1000);
      assert.equal(invalidNumCfg.hardStopConsecutiveFailures, 0);
      assert.equal(invalidNumCfg.maxReverserStallCalls, 0);

      fs.writeFileSync(
        tomlPath,
        '[vn.research]\nmax_reverser_tool_calls = "unlimited"\nmax_reverser_duration_ms = "forever"\n',
        'utf8'
      );
      const invalidStrCfg = readVnResearchConfig(workspace);
      assert.equal(invalidStrCfg.maxReverserToolCalls, 0);
      assert.equal(invalidStrCfg.maxReverserDurationMs, 60 * 60 * 1000);
    });
  });

  test('unlimited default (0) allows >50 reverser tool calls without abort or [预算提醒] and omits maxToolCalls from snapshot/summary', async () => {
    await withIsolatedSandbox(async ({ workspace }) => {
      assert.equal(readVnResearchConfig(workspace).maxReverserToolCalls, 0);

      const faux = createFauxCore({
        provider: 'faux-unlimited-reverser',
        tokensPerSecond: 100000,
        models: [{ id: 'rev-unlimited', reasoning: true }],
      });
      const mgr = new SubagentManager();
      const probeRole = registerGuardedProbeRole(mgr);
      const origCreate = mgr.createSubagentSession.bind(mgr);
      mgr.createSubagentSession = async (roleName, opts) => {
        const res = await origCreate(roleName, opts);
        (res.session as any).agent.streamFunction = faux.streamSimple;
        (res.session as any)._modelRuntime.hasConfiguredAuth = () => true;
        return res;
      };

      const TOTAL_CALLS = 54;
      const observedToolTexts: string[] = [];
      const steps: Array<(ctx?: any) => any> = [];
      for (let i = 1; i <= TOTAL_CALLS; i++) {
        const prevId = i > 1 ? `tc-unlim-${i - 1}` : null;
        steps.push((ctx?: any) => {
          if (prevId && ctx?.messages) {
            const prevRes = ctx.messages.find((m: any) => m.role === 'toolResult' && m.toolCallId === prevId);
            observedToolTexts.push(String(prevRes?.content?.[0]?.text || ''));
          }
          // Periodically write a scratch file so stall-stop (15 calls without progress) does not trigger
          if (i % 10 === 0) {
            return fauxAssistantMessage([
              fauxToolCall(
                'write',
                { path: `.papercup/tmp/probe_${i}.txt`, content: `step ${i}\n` },
                { id: `tc-unlim-${i}` }
              ),
            ]);
          }
          return fauxAssistantMessage([fauxToolCall('ls', { path: '.' }, { id: `tc-unlim-${i}` })]);
        });
      }
      steps.push((ctx?: any) => {
        const lastRes = ctx?.messages?.find(
          (m: any) => m.role === 'toolResult' && m.toolCallId === `tc-unlim-${TOTAL_CALLS}`
        );
        observedToolTexts.push(String(lastRes?.content?.[0]?.text || ''));
        return fauxAssistantMessage('Completed 54 tool calls cleanly without budget cap.');
      });
      faux.setResponses(steps);

      const seenSummaries: SubagentTaskSummary[] = [];
      const seenSnapshots: SubagentTaskSnapshot[] = [];
      try {
        const result = await mgr.runSubagentWithMetrics(probeRole, 'Run deep unlimited inspection', {
          cwd: workspace,
          model: faux.getModel(),
          recordDiagnostics: true,
          onTaskUpdated: (summary, snapshot) => {
            seenSummaries.push(summary);
            seenSnapshots.push(snapshot);
          },
        });

        assert.equal(result.snapshot.status, 'completed');
        assert.equal(result.snapshot.toolCallCount, TOTAL_CALLS);
        assert.equal(result.metrics.toolCalls.length, TOTAL_CALLS);
        assert.equal(observedToolTexts.length, TOTAL_CALLS);
        assert.equal(
          observedToolTexts.some((t) => t.includes('[预算提醒]')),
          false,
          'Unlimited reverser must NEVER emit [预算提醒] notices'
        );

        // Running & completed snapshots and summaries must omit maxToolCalls
        assert.ok(seenSummaries.some((s) => s.status === 'running'), 'Expected at least one running task update');
        for (const s of seenSummaries) {
          assert.equal(s.maxToolCalls, undefined);
          assert.equal('maxToolCalls' in s, false, `Summary must omit maxToolCalls key when unlimited: ${JSON.stringify(s)}`);
        }
        for (const snap of seenSnapshots) {
          assert.equal(snap.maxToolCalls, undefined);
        }
        assert.equal(result.snapshot.maxToolCalls, undefined);
        const finalSummary = toSubagentTaskSummary(result.snapshot);
        assert.equal(finalSummary.maxToolCalls, undefined);
        assert.equal('maxToolCalls' in finalSummary, false);
      } finally {
        mgr.disposeResumableSessions(workspace);
      }
    });
  });

  test('explicit positive PAPERCUP_REVERSER_MAX_TOOL_CALLS enforces tiered [预算提醒], exposes maxToolCalls, and aborts at cap', async () => {
    await withIsolatedSandbox(async ({ workspace }) => {
      process.env.PAPERCUP_REVERSER_MAX_TOOL_CALLS = '10';
      assert.equal(readVnResearchConfig(workspace).maxReverserToolCalls, 10);

      const faux = createFauxCore({
        provider: 'faux-capped-reverser',
        tokensPerSecond: 100000,
        models: [{ id: 'rev-capped', reasoning: true }],
      });
      const mgr = new SubagentManager();
      const probeRole = registerGuardedProbeRole(mgr);
      const origCreate = mgr.createSubagentSession.bind(mgr);
      mgr.createSubagentSession = async (roleName, opts) => {
        const res = await origCreate(roleName, opts);
        (res.session as any).agent.streamFunction = faux.streamSimple;
        (res.session as any)._modelRuntime.hasConfiguredAuth = () => true;
        return res;
      };

      const toolTextByCall: Record<number, string> = {};
      const steps: Array<(ctx?: any) => any> = [];
      for (let i = 1; i <= 11; i++) {
        const prev = i - 1;
        steps.push((ctx?: any) => {
          if (prev >= 1 && ctx?.messages) {
            const prevRes = ctx.messages.find((m: any) => m.role === 'toolResult' && m.toolCallId === `tc-cap-${prev}`);
            toolTextByCall[prev] = String(prevRes?.content?.[0]?.text || '');
          }
          return fauxAssistantMessage([fauxToolCall('ls', { path: '.' }, { id: `tc-cap-${i}` })]);
        });
      }
      steps.push(() => fauxAssistantMessage('should never reach after hard cap abort'));
      faux.setResponses(steps);

      const seenSummaries: SubagentTaskSummary[] = [];
      try {
        let caughtErr: any = null;
        try {
          await mgr.runSubagentWithMetrics(probeRole, 'Run capped inspection', {
            cwd: workspace,
            model: faux.getModel(),
            onTaskUpdated: (summary) => {
              seenSummaries.push(summary);
            },
          });
        } catch (err) {
          caughtErr = err;
        }

        assert.ok(caughtErr, 'Expected reverser to abort when exceeding explicit cap of 10 tool calls');
        assert.equal(caughtErr.metrics?.status, 'aborted');
        assert.equal(
          String(caughtErr.message || '').includes('单轮工具调用上限（10 次）'),
          true,
          `Unexpected abort message: ${caughtErr.message}`
        );
        assert.equal(caughtErr.snapshot?.maxToolCalls, 10);
        assert.equal(toSubagentTaskSummary(caughtErr.snapshot).maxToolCalls, 10);
        assert.ok(
          seenSummaries.some((s) => s.status === 'running' && s.maxToolCalls === 10),
          'Running summary must expose explicit maxToolCalls=10'
        );

        // Verify tiered [预算提醒] notices at 50% (call 5), 75%/remaining 3 (call 7), remaining 2 (call 8), remaining 1 (call 9)
        assert.equal(toolTextByCall[5]?.includes('[预算提醒]') && toolTextByCall[5]?.includes('已用过半'), true, `Call 5/10 missing 50% notice: ${toolTextByCall[5]}`);
        assert.equal(toolTextByCall[7]?.includes('[预算提醒]') && toolTextByCall[7]?.includes('7/10'), true, `Call 7/10 missing 7/10 notice: ${toolTextByCall[7]}`);
        assert.equal(toolTextByCall[8]?.includes('[预算提醒]') && toolTextByCall[8]?.includes('仅剩 2 次'), true, `Call 8/10 missing remaining-2 notice: ${toolTextByCall[8]}`);
        assert.equal(toolTextByCall[9]?.includes('[预算提醒]') && toolTextByCall[9]?.includes('仅剩 1 次'), true, `Call 9/10 missing remaining-1 notice: ${toolTextByCall[9]}`);
      } finally {
        mgr.disposeResumableSessions(workspace);
      }
    });
  });

  test('default config never hard-stops on 6 consecutive failures (still injects soft pivot at 3rd) or prolonged read-only turns and omits maxStallCalls', async () => {
    await withIsolatedSandbox(async ({ workspace }) => {
      fs.writeFileSync(path.join(workspace, 'note.txt'), 'sample\n', 'utf8');
      const cfg = readVnResearchConfig(workspace);
      assert.equal(cfg.hardStopConsecutiveFailures, 0);
      assert.equal(cfg.maxReverserStallCalls, 0);

      const faux = createFauxCore({
        provider: 'faux-no-hardstop',
        tokensPerSecond: 100000,
        models: [{ id: 'rev-no-hardstop', reasoning: true }],
      });
      const mgr = new SubagentManager();
      const probeRole = registerGuardedProbeRole(mgr);
      const origCreate = mgr.createSubagentSession.bind(mgr);
      mgr.createSubagentSession = async (roleName, opts) => {
        const res = await origCreate(roleName, opts);
        (res.session as any).agent.streamFunction = faux.streamSimple;
        (res.session as any)._modelRuntime.hasConfiguredAuth = () => true;
        return res;
      };

      let sawSoftPivotAtFail3 = false;
      const steps: Array<(ctx?: any) => any> = [];
      // 6 consecutive bash failures
      for (let i = 1; i <= 6; i++) {
        const prevFail = i - 1;
        steps.push((ctx?: any) => {
          if (prevFail === 3 && ctx?.messages) {
            const tr3 = ctx.messages.find((m: any) => m.role === 'toolResult' && m.toolCallId === 'tc-nh-f3');
            sawSoftPivotAtFail3 = String(tr3?.content?.[0]?.text || '').includes('[换路提醒 / PIVOT REQUIRED]');
          }
          return fauxAssistantMessage([
            fauxToolCall('bash', { command: `echo fail_${i}; exit 1` }, { id: `tc-nh-f${i}` }),
          ]);
        });
      }
      // Followed by 18 consecutive read-only calls (exceeding legacy 15 stall limit)
      for (let i = 1; i <= 18; i++) {
        steps.push(() => fauxAssistantMessage([fauxToolCall('read', { path: 'note.txt' }, { id: `tc-nh-r${i}` })]));
      }
      steps.push(() => fauxAssistantMessage('Completed 6 failures + 18 reads cleanly under default config.'));
      faux.setResponses(steps);

      const seenSummaries: SubagentTaskSummary[] = [];
      const seenSnapshots: SubagentTaskSnapshot[] = [];
      try {
        const res = await mgr.runSubagentWithMetrics(probeRole, 'Verify default no hard-stop / no stall-stop', {
          cwd: workspace,
          model: faux.getModel(),
          onTaskUpdated: (summary, snapshot) => {
            seenSummaries.push(summary);
            seenSnapshots.push(snapshot);
          },
        });

        assert.equal(res.snapshot.status, 'completed');
        assert.equal(sawSoftPivotAtFail3, true, '3rd consecutive failure must still inject soft [换路提醒 / PIVOT REQUIRED]');
        assert.equal(res.snapshot.toolCallCount, 24);
        assert.equal(res.snapshot.errorCount, 6);
        assert.equal(res.snapshot.maxStallCalls, undefined);
        assert.equal('maxStallCalls' in toSubagentTaskSummary(res.snapshot), false);
        for (const s of seenSummaries) {
          assert.equal('maxStallCalls' in s, false, `Summary must omit maxStallCalls by default: ${JSON.stringify(s)}`);
        }
        for (const snap of seenSnapshots) {
          assert.equal(snap.maxStallCalls, undefined);
        }
      } finally {
        mgr.disposeResumableSessions(workspace);
      }
    });
  });

  test('explicit max_reverser_stall_calls=3 counts parallel read calls in one turn as a single stall turn rather than tripping immediately', async () => {
    await withIsolatedSandbox(async ({ workspace }) => {
      fs.writeFileSync(path.join(workspace, 'a.txt'), 'A\n', 'utf8');
      fs.writeFileSync(path.join(workspace, 'b.txt'), 'B\n', 'utf8');
      fs.writeFileSync(path.join(workspace, 'c.txt'), 'C\n', 'utf8');
      fs.writeFileSync(path.join(workspace, 'd.txt'), 'D\n', 'utf8');
      fs.writeFileSync(
        path.join(workspace, 'papercup.toml'),
        '[vn.research]\nmax_reverser_stall_calls = 3\n',
        'utf8'
      );

      const faux = createFauxCore({
        provider: 'faux-parallel-stall',
        tokensPerSecond: 100000,
        models: [{ id: 'rev-parallel-stall', reasoning: true }],
      });
      const mgr = new SubagentManager();
      const probeRole = registerGuardedProbeRole(mgr);
      const origCreate = mgr.createSubagentSession.bind(mgr);
      mgr.createSubagentSession = async (roleName, opts) => {
        const res = await origCreate(roleName, opts);
        (res.session as any).agent.streamFunction = faux.streamSimple;
        (res.session as any)._modelRuntime.hasConfiguredAuth = () => true;
        return res;
      };

      let reachedTurn2 = false;
      let reachedTurn3 = false;
      faux.setResponses([
        // Turn 1: 4 concurrent read calls -> must count as only 1 stall turn (NOT >= 3!)
        () =>
          fauxAssistantMessage([
            fauxToolCall('read', { path: 'a.txt' }, { id: 'tc-ps-1a' }),
            fauxToolCall('read', { path: 'b.txt' }, { id: 'tc-ps-1b' }),
            fauxToolCall('read', { path: 'c.txt' }, { id: 'tc-ps-1c' }),
            fauxToolCall('read', { path: 'd.txt' }, { id: 'tc-ps-1d' }),
          ]),
        // Turn 2: 2 concurrent read calls -> stall turn #2 (still must NOT abort)
        () => {
          reachedTurn2 = true;
          return fauxAssistantMessage([
            fauxToolCall('read', { path: 'a.txt' }, { id: 'tc-ps-2a' }),
            fauxToolCall('read', { path: 'b.txt' }, { id: 'tc-ps-2b' }),
          ]);
        },
        // Turn 3: 1 read call -> stall turn #3 -> NOW triggers stall stop
        () => {
          reachedTurn3 = true;
          return fauxAssistantMessage([fauxToolCall('read', { path: 'c.txt' }, { id: 'tc-ps-3a' })]);
        },
        () => fauxAssistantMessage('should never reach after turn-3 stall stop'),
      ]);

      try {
        let caughtErr: any = null;
        try {
          await mgr.runSubagentWithMetrics(probeRole, 'Test parallel read stall counting', {
            cwd: workspace,
            model: faux.getModel(),
          });
        } catch (err) {
          caughtErr = err;
        }
        assert.equal(reachedTurn2, true, '4 parallel reads in turn 1 must NOT trigger max_reverser_stall_calls=3 immediately');
        assert.equal(reachedTurn3, true, '2 parallel reads in turn 2 must count as stall turn 2 and allow entering turn 3');
        assert.ok(caughtErr, 'Expected turn 3 to trigger stall stop at max_reverser_stall_calls=3');
        assert.equal(caughtErr.metrics?.status, 'aborted');
        assert.ok(String(caughtErr.message || '').includes('停滞熔断'), `Unexpected error: ${caughtErr.message}`);
        assert.equal(caughtErr.snapshot?.maxStallCalls, 3);
      } finally {
        mgr.disposeResumableSessions(workspace);
      }
    });
  });

  test('timeout abort via max_reverser_duration_ms returns resumable=true and resumes in-place from warm cache without fallback', async () => {
    await withIsolatedSandbox(async ({ workspace }) => {
      fs.writeFileSync(
        path.join(workspace, 'papercup.toml'),
        '[vn.research]\nmax_reverser_duration_ms = 220\n',
        'utf8'
      );

      const faux = createFauxCore({
        provider: 'faux-timeout-resume',
        tokensPerSecond: 100000,
        models: [{ id: 'rev-timeout-resume', reasoning: true }],
      });
      let createCount = 0;
      let delayThisStream = true;
      const mgr = new SubagentManager();
      const probeRole = registerGuardedProbeRole(mgr);
      const origCreate = mgr.createSubagentSession.bind(mgr);
      mgr.createSubagentSession = async (roleName, opts) => {
        createCount += 1;
        const res = await origCreate(roleName, opts);
        (res.session as any)._modelRuntime.hasConfiguredAuth = () => true;
        (res.session as any).agent.streamFunction = (model: any, ctx: any, streamOpts: any) => {
          if (!delayThisStream) {
            return faux.streamSimple(model, ctx, streamOpts);
          }
          // Simulate an in-flight model HTTP stream (holds an active event-loop handle until aborted by budgetTimer)
          const sig: AbortSignal | undefined = streamOpts?.signal;
          const abortedPromise = new Promise<any>((resolve) => {
            const keepAlive = setTimeout(() => done(), 10_000);
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(keepAlive);
              resolve({
                role: 'assistant',
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: 'aborted',
                errorMessage: 'Request was aborted.',
                timestamp: Date.now(),
              });
            };
            if (sig?.aborted) {
              done();
            } else {
              sig?.addEventListener('abort', done, { once: true });
            }
          });
          const stream = (async function* () {
            const msg = await abortedPromise;
            yield { type: 'error', reason: 'aborted', error: msg };
          })();
          (stream as any).result = () => abortedPromise;
          return stream;
        };
        return res;
      };

      try {
        // Turn 1: hits 220ms timeout -> must abort with interruptKind='timeout' & resumable=true
        let timeoutErr: any = null;
        try {
          await mgr.runSubagentWithMetrics(probeRole, 'Initial probe seed-token-omega', {
            cwd: workspace,
            model: faux.getModel(),
          });
        } catch (err) {
          timeoutErr = err;
        }
        assert.ok(timeoutErr, 'Expected turn 1 to abort on max_reverser_duration_ms timeout');
        assert.equal(timeoutErr.interruptKind, 'timeout');
        assert.equal(timeoutErr.resumable, true, `Timeout abort must be resumable=true, got: ${JSON.stringify({ resumable: timeoutErr.resumable, msg: timeoutErr.message })}`);
        assert.ok(typeof timeoutErr.taskId === 'string' && timeoutErr.taskId.length > 0);
        assert.equal(createCount, 1);

        // Increase timeout for Turn 2 and resume in-place using resumeTaskId
        fs.writeFileSync(
          path.join(workspace, 'papercup.toml'),
          '[vn.research]\nmax_reverser_duration_ms = 60000\n',
          'utf8'
        );
        delayThisStream = false;
        let sawInitialHistory = false;
        faux.setResponses([
          (ctx) => {
            sawInitialHistory = JSON.stringify(ctx.messages).includes('seed-token-omega');
            return fauxAssistantMessage('Resumed in-place after timeout and completed.');
          },
        ]);

        const resumedRes = await mgr.runSubagentWithMetrics(probeRole, 'Continue after timeout', {
          cwd: workspace,
          model: faux.getModel(),
          resumeTaskId: timeoutErr.taskId,
        });
        assert.equal(createCount, 1, 'Resuming timed-out task must reuse warm cached session without recreating');
        assert.equal(resumedRes.resumed, true);
        assert.equal(resumedRes.resumeFallback, false);
        assert.equal(resumedRes.resumedFromTaskId, timeoutErr.taskId);
        assert.equal(sawInitialHistory, true, 'Warm-resumed session must preserve turn 1 context');
        assert.equal(resumedRes.snapshot.status, 'completed');
      } finally {
        mgr.disposeResumableSessions(workspace);
      }
    });
  });
});

describe('Inline Interpreter External-Write Bash Guard (secrets.ts)', () => {
  test('blocks inline python/node external-write commands without false positives on read-only or workspace-internal calls', async () => {
    await withIsolatedSandbox(({ workspace }) => {
      const blockedCommands: Array<{ label: string; cmd: string; expectedRawSubstr: string }> = [
        {
          label: 'python -c open() write to external Windows absolute path',
          cmd: `python -c "p=r'C:/Users/tester/.papercup/projects/p1/harness/engine.json'; open(p,'w').write('{}')"`,
          expectedRawSubstr: 'C:/Users/tester/.papercup/projects/p1/harness/engine.json',
        },
        {
          label: 'python3 -c Path.home() write_text outside workspace',
          cmd: `python3 -c "import pathlib; (pathlib.Path.home() / '.papercup' / 'x.json').write_text('{}')"`,
          expectedRawSubstr: '~',
        },
        {
          label: 'node -e fs.writeFileSync to external Windows path',
          cmd: `node -e "require('fs').writeFileSync('C:/Users/tester/out.txt', 'x')"`,
          expectedRawSubstr: 'C:/Users/tester/out.txt',
        },
        {
          label: 'python -c shutil.copy2 to /tmp external path',
          cmd: `python -c "import shutil; shutil.copy2('a.txt', '/tmp/external_out.txt')"`,
          expectedRawSubstr: '/tmp/external_out.txt',
        },
        {
          label: 'node --eval=... fs.writeFileSync using process.env.USERPROFILE',
          cmd: `node --eval="const fs=require('fs'),p=require('path'); fs.writeFileSync(p.join(process.env.USERPROFILE,'out.json'),'{}')"`,
          expectedRawSubstr: '~',
        },
        {
          label: 'python -c open() append mode with expanduser(~)',
          cmd: `python -c "import os; open(os.path.expanduser('~/notes.txt'), 'a').write('x')"`,
          expectedRawSubstr: '~/notes.txt',
        },
      ];

      for (const { label, cmd, expectedRawSubstr } of blockedCommands) {
        const targets = extractBashWriteTargets(cmd, workspace);
        assert.ok(
          targets.some((t) => t.kind === 'write' && t.raw.includes(expectedRawSubstr)),
          `Expected extractBashWriteTargets to capture "${expectedRawSubstr}" for [${label}], got: ${JSON.stringify(targets)}`
        );
        const blocked = detectBlockedExternalWriteCommand(cmd, workspace);
        assert.notEqual(
          blocked,
          null,
          `Expected detectBlockedExternalWriteCommand to block [${label}]: ${cmd}`
        );
        assert.ok(
          blocked!.includes('outside active workspace'),
          `Expected outside-workspace error message for [${label}], got: ${blocked}`
        );
      }

      const allowedCommands: Array<{ label: string; cmd: string }> = [
        {
          label: 'read-only python -c open().read() on external path',
          cmd: `python -c "print(open(r'C:/Users/tester/foo.txt').read())"`,
        },
        {
          label: 'read-only python -c open(..., "r").read() on external path',
          cmd: `python -c "print(open(r'C:/Users/tester/foo.txt', 'r', encoding='utf-8').read())"`,
        },
        {
          label: 'read-only python -c os.listdir(expanduser("~"))',
          cmd: `python -c "import os; print(os.listdir(os.path.expanduser('~')))"`,
        },
        {
          label: 'workspace-internal python -c write under .papercup/tmp/',
          cmd: `python -c "open('.papercup/tmp/probe.txt', 'w').write('ok')"`,
        },
        {
          label: 'workspace-internal node -e fs.writeFileSync under .papercup/tmp/',
          cmd: `node -e "require('fs').writeFileSync('.papercup/tmp/a.json', '{}')"`,
        },
      ];

      for (const { label, cmd } of allowedCommands) {
        const blocked = detectBlockedExternalWriteCommand(cmd, workspace);
        assert.equal(
          blocked,
          null,
          `Unexpected false positive in detectBlockedExternalWriteCommand for [${label}]: ${blocked}`
        );
      }
    });
  });

  test('allows read-only external-source copy into workspace while blocking external dst, move, alias tricks, and mixed writes', async () => {
    await withIsolatedSandbox(({ workspace }) => {
      const allowedCopies: Array<{ label: string; cmd: string }> = [
        {
          label: 'python shutil.copyfile external font -> workspace tmp',
          cmd: `python -c "import shutil; shutil.copyfile(r'C:/Windows/Fonts/simhei.ttf', '.papercup/tmp/simhei.ttf')"`,
        },
        {
          label: 'python shutil.copy2 external font -> workspace tmp',
          cmd: `python -c "import shutil; shutil.copy2(r'C:/Windows/Fonts/msyh.ttc', '.papercup/tmp/msyh.ttc')"`,
        },
        {
          label: 'node fs.copyFileSync external -> workspace tmp',
          cmd: `node -e "const fs=require('fs'); fs.copyFileSync('C:/ext/a.ttf', '.papercup/tmp/a.ttf')"`,
        },
      ];

      for (const { label, cmd } of allowedCopies) {
        const blocked = detectBlockedExternalWriteCommand(cmd, workspace);
        assert.equal(
          blocked,
          null,
          `Expected copy-only external read to be allowed for [${label}], got: ${blocked}`
        );
      }

      const blockedMutations: Array<{ label: string; cmd: string }> = [
        {
          label: 'python shutil.copyfile workspace -> external dst',
          cmd: `python -c "import shutil; shutil.copyfile('.papercup/tmp/a.ttf', r'C:/ext/out.ttf')"`,
        },
        {
          label: 'node fs.copyFileSync workspace -> external dst',
          cmd: `node -e "const fs=require('fs'); fs.copyFileSync('.papercup/tmp/a.ttf', 'C:/ext/out.ttf')"`,
        },
        {
          label: 'python shutil.move external -> workspace',
          cmd: `python -c "import shutil; shutil.move('C:/ext/a', '.papercup/tmp/b')"`,
        },
        {
          label: 'node fs.renameSync external -> workspace',
          cmd: `node -e "require('fs').renameSync('C:/ext/a', '.papercup/tmp/b')"`,
        },
        {
          label: 'python shutil.copyfile keyword dst= external trick',
          cmd: `python -c "import shutil; shutil.copyfile(dst=r'C:/ext/out.ttf', src='.papercup/tmp/a')"`,
        },
        {
          label: 'python shutil.copyfile variable named dst external trick',
          cmd: `python -c "import shutil; dst=r'C:/ext/out.ttf'; shutil.copyfile(r'C:/Windows/Fonts/simhei.ttf', dst)"`,
        },
        {
          label: 'python shutil.copyfile transitive alias dst_ext trick',
          cmd: `python -c "import shutil; dst_ext=r'C:/ext/out.ttf'; alias_out=dst_ext; shutil.copyfile('.papercup/tmp/a', alias_out)"`,
        },
        {
          label: 'python shutil.copyfile unbound dst_ext with external src trick',
          cmd: `python -c "import shutil; shutil.copyfile(r'C:/ext/src.ttf', dst_ext)"`,
        },
        {
          label: 'mixed safe copy + external write in same command',
          cmd: `python -c "import shutil; shutil.copyfile(r'C:/Windows/Fonts/simhei.ttf', '.papercup/tmp/simhei.ttf'); open(r'C:/ext/hack.txt', 'w').write('x')"`,
        },
      ];

      for (const { label, cmd } of blockedMutations) {
        const blocked = detectBlockedExternalWriteCommand(cmd, workspace);
        assert.notEqual(
          blocked,
          null,
          `Expected detectBlockedExternalWriteCommand to block [${label}]: ${cmd}`
        );
      }
    });
  });

  test('allows inline python/node reading external adapter/font paths while writing only inside .papercup/tmp/ and blocks variable/loop/f-string/eval/unbound external writes', async () => {
    await withIsolatedSandbox(({ workspace }) => {
      const allowedCommands: Array<{ label: string; cmd: string }> = [
        {
          label: 'python sys.path.insert external adapter + write inside .papercup/tmp/probe/',
          cmd: `python -c "import sys, json; sys.path.insert(0, r'E:/paper cup/adapters/artemis-pfs'); open('.papercup/tmp/probe/out.json', 'w', encoding='utf-8').write(json.dumps({'ok': True}))"`,
        },
        {
          label: 'python read external Windows font + sys.path.insert + Path.write_text inside .papercup/tmp/probe/',
          cmd: `python -c "import sys, pathlib; sys.path.insert(0, r'E:/paper cup/adapters/artemis-pfs'); hdr = open(r'C:/Windows/Fonts/msyh.ttc', 'rb').read(16); pathlib.Path('.papercup/tmp/probe/font_hdr.bin').write_bytes(hdr)"`,
        },
        {
          label: 'python assigned external read-only adapter var + workspace-internal write',
          cmd: `python -c "import sys, pathlib; ext_dir = r'E:/paper cup/adapters/artemis-pfs'; sys.path.insert(0, ext_dir); pathlib.Path('.papercup/tmp/probe/meta.txt').write_text('ok', encoding='utf-8')"`,
        },
        {
          label: 'node readFileSync external font + writeFileSync inside .papercup/tmp/probe/',
          cmd: `node -e "const fs=require('fs'); const hdr=fs.readFileSync('C:/Windows/Fonts/msyh.ttc').subarray(0, 16); fs.writeFileSync('.papercup/tmp/probe/node_hdr.bin', hdr)"`,
        },
      ];

      for (const { label, cmd } of allowedCommands) {
        const targets = extractBashWriteTargets(cmd, workspace);
        assert.equal(
          targets.some((t) => !isPathInsideWorkspace(t.resolved, workspace)),
          false,
          `Expected no external write targets for [${label}], got: ${JSON.stringify(targets)}`
        );
        const blocked = detectBlockedExternalWriteCommand(cmd, workspace);
        assert.equal(
          blocked,
          null,
          `Unexpected false positive in detectBlockedExternalWriteCommand for [${label}]: ${blocked}`
        );
      }

      const blockedCommands: Array<{ label: string; cmd: string }> = [
        {
          label: 'python external write via assigned variable alongside external read',
          cmd: `python -c "import sys; sys.path.insert(0, r'E:/paper cup/adapters/artemis-pfs'); dst = r'C:/outside/evil.txt'; open(dst, 'w').write('x')"`,
        },
        {
          label: 'python external write via for-in loop variable',
          cmd: `python -c "for p in [r'C:/outside/x.txt']: open(p, 'w').write('x')"`,
        },
        {
          label: 'node external write via for-of loop variable',
          cmd: `node -e "const fs=require('fs'); for (const p of ['C:/outside/node_loop.txt']) { fs.writeFileSync(p, 'x'); }"`,
        },
        {
          label: 'python external write via f-string referencing assigned external dir',
          cmd: `python -c "d = r'C:/outside'; open(f'{d}/fstr.txt', 'w').write('x')"`,
        },
        {
          label: 'python external write via f-string with literal external prefix',
          cmd: `python -c "name = 'payload'; open(f'C:/outside/{name}.txt', 'w').write('x')"`,
        },
        {
          label: 'node external write via template literal referencing external dir',
          cmd: `node -e 'const fs=require("fs"); const d="C:/outside"; fs.writeFileSync(\`${'${d}'}/tpl.txt\`, "x")'`,
        },
        {
          label: 'python unbound bare open(dst_ext, "w") with external path literal in script',
          cmd: `python -c "import sys; sys.path.insert(0, r'E:/outside/adapter'); open(dst_ext, 'w').write('x')"`,
        },
        {
          label: 'python unbound bare shutil.copyfile(ext, dst_ext)',
          cmd: `python -c "import shutil; shutil.copyfile(r'C:/Windows/Fonts/msyh.ttc', dst_ext)"`,
        },
        {
          label: 'python eval() dynamic escape with external path literal',
          cmd: `python -c "p = r'C:/outside/eval.txt'; eval('open(p, \\"w\\").write(\\"x\\")')"`,
        },
      ];

      for (const { label, cmd } of blockedCommands) {
        const blocked = detectBlockedExternalWriteCommand(cmd, workspace);
        assert.notEqual(
          blocked,
          null,
          `Expected detectBlockedExternalWriteCommand to block [${label}]: ${cmd}`
        );
        assert.ok(
          blocked!.includes('outside active workspace'),
          `Expected outside-workspace error message for [${label}], got: ${blocked}`
        );
      }

      // Direct script-content scanner check for loop-variable bindings (Python `for x in ...` & JS `for (const x of ...)`)
      assert.notEqual(
        detectExternalWriteInScriptContent(
          `for p in [r'C:/outside/loop_direct.txt']:\n    open(p, 'w').write('x')\n`,
          workspace,
          workspace,
          'python'
        ),
        null,
        'detectExternalWriteInScriptContent must block Python for-in loop external writes'
      );
      assert.notEqual(
        detectExternalWriteInScriptContent(
          `const fs = require('fs');\nfor (const p of ['C:/outside/loop_direct.txt']) { fs.writeFileSync(p, 'x'); }\n`,
          workspace,
          workspace,
          'node'
        ),
        null,
        'detectExternalWriteInScriptContent must block JS for-of loop external writes'
      );
    });
  });

  test('allows read-only 2-arg/3-arg str.replace alongside external imports while blocking 1-arg Path.replace/rename, module-aliased replace/rename, and mixed external writes', async () => {
    await withIsolatedSandbox(({ workspace }) => {
      const allowedCommands: Array<{ label: string; cmd: string }> = [
        {
          label: 'python sys.path.insert external adapter + 2-arg str.replace',
          cmd: `python -c "import sys; sys.path.insert(0, r'E:/outside/adapters'); s = 'a\\nb'; print(s.replace('\\n', ' '))"`,
        },
        {
          label: 'python sys.path.insert external adapter + 3-arg str.replace',
          cmd: `python -c "import sys; sys.path.insert(0, r'E:/outside/adapters'); print('aaa'.replace('a', 'b', 1))"`,
        },
        {
          label: 'python read-only external font + 2-arg str.replace',
          cmd: `python -c "import sys; sys.path.insert(0, r'E:/outside/adapters'); data = open(r'C:/Windows/Fonts/msyh.ttc', 'rb').read(8); print(str(data).replace('x', 'y'))"`,
        },
        {
          label: 'node read-only external file + 2-arg String.prototype.replace',
          cmd: `node -e "const fs=require('fs'); const s=fs.readFileSync('C:/Windows/Fonts/msyh.ttc', 'latin1').slice(0, 8); console.log(s.replace('a', 'b'))"`,
        },
      ];

      for (const { label, cmd } of allowedCommands) {
        const targets = extractBashWriteTargets(cmd, workspace);
        assert.equal(
          targets.some((t) => !isPathInsideWorkspace(t.resolved, workspace)),
          false,
          `Expected no external write targets for [${label}], got: ${JSON.stringify(targets)}`
        );
        const blocked = detectBlockedExternalWriteCommand(cmd, workspace);
        assert.equal(
          blocked,
          null,
          `Unexpected false positive in detectBlockedExternalWriteCommand for [${label}]: ${blocked}`
        );
      }

      const blockedCommands: Array<{ label: string; cmd: string }> = [
        {
          label: '1-arg Path.replace on external paths',
          cmd: `python -c "from pathlib import Path; Path('E:/outside/a.txt').replace('E:/outside/b.txt')"`,
        },
        {
          label: '1-arg Path.rename on external paths',
          cmd: `python -c "from pathlib import Path; Path('E:/outside/a.txt').rename('E:/outside/b.txt')"`,
        },
        {
          label: '1-arg Path.replace workspace src -> external dst',
          cmd: `python -c "from pathlib import Path; Path('.papercup/tmp/a.txt').replace('E:/outside/b.txt')"`,
        },
        {
          label: 'python import os as o; o.replace external',
          cmd: `python -c "import os as o; o.replace('E:/outside/a', 'E:/outside/b')"`,
        },
        {
          label: 'python import os as o; o.rename external',
          cmd: `python -c "import os as o; o.rename('E:/outside/a', 'E:/outside/b')"`,
        },
        {
          label: 'python variable alias o = os; o.replace external',
          cmd: `python -c "import os; o = os; o.replace('E:/outside/a', 'E:/outside/b')"`,
        },
        {
          label: 'python variable alias o = os; o.rename external',
          cmd: `python -c "import os; o = os; o.rename('E:/outside/a', 'E:/outside/b')"`,
        },
        {
          label: 'node aliased const f = require("fs"); f.rename external',
          cmd: `node -e "const f = require('fs'); f.rename('E:/outside/a', 'E:/outside/b', () => {})"`,
        },
        {
          label: 'node aliased const f = require("node:fs"); f.renameSync external',
          cmd: `node -e "const f = require('node:fs'); f.renameSync('E:/outside/a', 'E:/outside/b')"`,
        },
        {
          label: 'mixed 2-arg str.replace + external open(..., "w")',
          cmd: `python -c "s = 'ab'.replace('a', 'c'); open('E:/outside/x.txt', 'w').write(s)"`,
        },
        {
          label: 'mixed 2-arg str.replace + unbound shutil.copyfile(ext, dst_ext)',
          cmd: `python -c "import shutil; s = 'ab'.replace('a', 'c'); shutil.copyfile('E:/outside/a', dst_ext)"`,
        },
      ];

      for (const { label, cmd } of blockedCommands) {
        const blocked = detectBlockedExternalWriteCommand(cmd, workspace);
        assert.notEqual(
          blocked,
          null,
          `Expected detectBlockedExternalWriteCommand to block [${label}]: ${cmd}`
        );
        assert.ok(
          blocked!.includes('outside active workspace'),
          `Expected outside-workspace error message for [${label}], got: ${blocked}`
        );
      }
    });
  });

  test('createGuardedBuiltinToolDefinitions applies 90s default bash timeout, allows up to 300s, clamps 600s to 300s, and appends clamp notice on timeout', async () => {
    await withIsolatedSandbox(async ({ workspace }) => {
      assert.equal(DEFAULT_MAIN_BASH_MAX_TIMEOUT_SEC, 300);

      const tools = createGuardedBuiltinToolDefinitions(workspace, ['bash'], {
        bashPath: config.bashPath,
        defaultBashTimeoutSec: 90,
        maxBashTimeoutSec: DEFAULT_MAIN_BASH_MAX_TIMEOUT_SEC,
      });
      const bashTool = tools.find((t) => t.name === 'bash');
      assert.ok(bashTool, 'Expected guarded bash tool definition');

      const captureTimeoutMs = async (params: Record<string, unknown>): Promise<number[]> => {
        const recordedDelays: number[] = [];
        const origSetTimeout = globalThis.setTimeout;
        (globalThis as any).setTimeout = ((fn: any, delay?: any, ...args: any[]) => {
          if (typeof delay === 'number' && delay >= 10_000) {
            recordedDelays.push(delay);
          }
          return origSetTimeout(fn, delay, ...args);
        }) as typeof setTimeout;
        try {
          const res = (await bashTool.execute('t-cap', params, undefined, undefined, {} as any)) as any;
          assert.notEqual(res?.isError, true);
        } finally {
          globalThis.setTimeout = origSetTimeout;
        }
        return recordedDelays;
      };

      const omittedDelays = await captureTimeoutMs({ command: 'echo ok' });
      assert.ok(omittedDelays.includes(90_000), `Expected default 90s (90000ms) timeout when omitted, got: ${JSON.stringify(omittedDelays)}`);

      const explicit180Delays = await captureTimeoutMs({ command: 'echo ok', timeout: 180 });
      assert.ok(explicit180Delays.includes(180_000), `Expected explicit 180s (180000ms) timeout, got: ${JSON.stringify(explicit180Delays)}`);

      const clamped600Delays = await captureTimeoutMs({ command: 'echo ok', timeout: 600 });
      assert.ok(clamped600Delays.includes(300_000), `Expected explicit 600s clamped to 300s (300000ms), got: ${JSON.stringify(clamped600Delays)}`);
      assert.equal(clamped600Delays.includes(600_000), false, '600s must not be passed through unclamped');

      // Real timeout execution: verify onThrow appends the clamp notice when clamped timeout expires
      const shortTools = createGuardedBuiltinToolDefinitions(workspace, ['bash'], {
        bashPath: config.bashPath,
        defaultBashTimeoutSec: 1,
        maxBashTimeoutSec: 1,
      });
      const shortBash = shortTools.find((t) => t.name === 'bash')!;
      let timeoutErrMsg = '';
      try {
        await shortBash.execute('t-expire', { command: 'sleep 5', timeout: 600 }, undefined, undefined, {} as any);
      } catch (err) {
        timeoutErrMsg = err instanceof Error ? err.message : String(err);
      }
      assert.ok(
        timeoutErrMsg.includes('（显式超时 600s 已按安全上限裁剪为 1s）'),
        `Expected timeout error to include clamp notice, got: ${timeoutErrMsg}`
      );
    });
  });
});

describe('TODO #121 Host Registry/Font Mutation, Game Font Auto-Rollback & Main-Agent Reverser Guardrails (secrets.ts, guarded-tools.ts)', () => {
  test('blocks CLI, PowerShell, inline Python, and workspace script registry/font mutations while allowing read-only queries and safe nonexistent/outside paths', async () => {
    await withIsolatedSandbox(async ({ root, homeDir, workspace }) => {
      const tmpDir = path.join(workspace, '.papercup', 'tmp');
      fs.mkdirSync(tmpDir, { recursive: true });

      const regFontScript = path.join(tmpDir, 'registerfont.py');
      fs.writeFileSync(
        regFontScript,
        [
          'import winreg',
          'key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts", 0, winreg.KEY_SET_VALUE)',
          'winreg.SetValueEx(key, "DemoFont (TrueType)", 0, winreg.REG_SZ, "Demo.ttf")',
        ].join('\n') + '\n',
        'utf8'
      );

      const gdiFontScript = path.join(tmpDir, 'add_gdi_font.py');
      fs.writeFileSync(
        gdiFontScript,
        [
          'import ctypes',
          'ctypes.windll.gdi32.AddFontResourceW("GameData/Demo.ttf")',
        ].join('\n') + '\n',
        'utf8'
      );

      const readOnlyScript = path.join(tmpDir, 'query_reg.py');
      fs.writeFileSync(
        readOnlyScript,
        [
          'try:',
          '    import winreg',
          'except ImportError:',
          '    winreg = None',
          'if False and winreg is not None:',
          '    k = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Environment", 0, winreg.KEY_READ)',
          '    print(winreg.QueryValueEx(k, "TEMP"))',
          'print("REG_QUERY_ALLOWED")',
        ].join('\n') + '\n',
        'utf8'
      );

      // Outside-workspace script should NOT be read/crash the host mutation scanner
      const outsideScript = path.join(root, 'outside_reg.py');
      fs.writeFileSync(
        outsideScript,
        'import winreg\nwinreg.SetValueEx(None, "X", 0, winreg.REG_SZ, "Y")\n',
        'utf8'
      );

      // Direct script content checks
      assert.notEqual(
        detectHostMutationInScriptContent('import winreg\nwinreg.SetValueEx(k, "A", 0, winreg.REG_SZ, "B")'),
        null
      );
      assert.notEqual(
        detectHostMutationInScriptContent('import ctypes\nctypes.windll.gdi32.AddFontResourceW("a.ttf")'),
        null
      );
      assert.equal(
        detectHostMutationInScriptContent(
          'import winreg\nk = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Environment", 0, winreg.KEY_READ)\nprint(winreg.QueryValueEx(k, "TEMP"))'
        ),
        null
      );

      const blockedCmds = [
        'reg add "HKCU\\Software\\Demo" /v Font /t REG_SZ /d Demo.ttf /f',
        'reg.exe delete "HKCU\\Software\\Demo" /f',
        'powershell -NoProfile -Command "Set-ItemProperty -Path \'HKCU:\\Software\\Demo\' -Name Font -Value Demo.ttf"',
        'python -c "import winreg; winreg.SetValueEx(None, \'Demo\', 0, winreg.REG_SZ, \'Demo.ttf\')"',
        'python -c "import ctypes; ctypes.windll.gdi32.AddFontResourceW(\'a.ttf\')"',
        'python .papercup/tmp/registerfont.py',
        'cd .papercup/tmp && python registerfont.py',
        'python .papercup/tmp/add_gdi_font.py',
      ];
      for (const cmd of blockedCmds) {
        assert.notEqual(
          detectBlockedHostMutationCommand(cmd, workspace),
          null,
          `Expected detectBlockedHostMutationCommand to block: ${cmd}`
        );
      }

      const allowedCmds = [
        'reg query "HKCU\\Software\\Demo"',
        'python -c "import winreg; k = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r\'Environment\', 0, winreg.KEY_READ); print(winreg.QueryValueEx(k, \'TEMP\'))"',
        'python .papercup/tmp/query_reg.py',
        'python .papercup/tmp/nonexistent_script.py',
        `python "${outsideScript.replace(/\\/g, '/')}"`,
      ];
      for (const cmd of allowedCmds) {
        assert.equal(
          detectBlockedHostMutationCommand(cmd, workspace),
          null,
          `Unexpected false positive in detectBlockedHostMutationCommand for: ${cmd}`
        );
      }

      // Guarded bash tool end-to-end checks
      const tools = createGuardedBuiltinToolDefinitions(workspace, ['bash'], {
        bashPath: config.bashPath,
        homeDir,
        agentRole: 'subagent',
      });
      const bashTool = tools[0];

      for (const cmd of blockedCmds) {
        const res = (await bashTool.execute('t-host-block', { command: cmd }, undefined, undefined, {} as any)) as any;
        assert.equal(res?.isError, true, `Expected guarded bash to block: ${cmd}`);
        assert.ok(
          String(res?.content?.[0]?.text || '').includes('Security guard:'),
          `Expected Security guard prefix for: ${cmd}`
        );
      }

      const okRes = (await bashTool.execute(
        't-host-ok',
        { command: 'python .papercup/tmp/query_reg.py' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(okRes?.isError, true);
      assert.ok(String(okRes?.content?.[0]?.text || '').includes('REG_QUERY_ALLOWED'));
    });
  });

  test('protects game original fonts (.ttf/.otf/.ttc) across write/edit/bash and auto-restores bypassed mutations without deleting new non-results fonts', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      const gameDir = path.join(workspace, 'game');
      const resultsDir = path.join(workspace, '.papercup', 'data', 'results');
      const patchFilesDir = path.join(workspace, 'patch', 'files');
      const tmpDir = path.join(workspace, '.papercup', 'tmp');
      fs.mkdirSync(gameDir, { recursive: true });
      fs.mkdirSync(resultsDir, { recursive: true });
      fs.mkdirSync(patchFilesDir, { recursive: true });
      fs.mkdirSync(tmpDir, { recursive: true });

      const origTtfBytes = Buffer.from('TTF-ORIGINAL-BYTES-0123456789ABCDEF');
      const origOtfBytes = Buffer.from('OTF-ORIGINAL-BYTES-FEDCBA9876543210');
      const origTtcBytes = Buffer.from('TTC-ORIGINAL-BYTES-1122334455667788');
      const origResultsBytes = '{"id":1,"source":"おはよう","target":"早上好"}\n';

      const ttfPath = path.join(gameDir, 'OrigFont.ttf');
      const otfPath = path.join(gameDir, 'SubFont.otf');
      const ttcPath = path.join(gameDir, 'Collection.ttc');
      const scenarioPath = path.join(resultsDir, 'scenario.jsonl');

      fs.writeFileSync(ttfPath, origTtfBytes);
      fs.writeFileSync(otfPath, origOtfBytes);
      fs.writeFileSync(ttcPath, origTtcBytes);
      fs.writeFileSync(scenarioPath, origResultsBytes, 'utf8');

      // 1. isProtectedGameFontRel boundary checks
      for (const rel of ['game/OrigFont.ttf', 'game/SubFont.otf', 'Collection.ttc']) {
        assert.equal(isProtectedGameFontRel(rel), true, `Expected protected font rel: ${rel}`);
      }
      for (const rel of [
        '.papercup/data/vn/fonts/files/game/OrigFont.ttf',
        '.papercup/tmp/OrigFont.ttf',
        'patch/files/OrigFont.ttf',
        'unpacked/OrigFont.ttf',
        'game/notes.txt',
      ]) {
        assert.equal(isProtectedGameFontRel(rel), false, `Expected excluded/non-font rel: ${rel}`);
      }

      const snap = collectProtectedWorkspaceSnapshot(workspace, homeDir);
      assert.equal(snap.get('game/origfont.ttf')?.category ?? snap.get('game/OrigFont.ttf')?.category, 'game_font');
      assert.equal(snap.get('game/subfont.otf')?.category ?? snap.get('game/SubFont.otf')?.category, 'game_font');
      assert.equal(snap.get('game/collection.ttc')?.category ?? snap.get('game/Collection.ttc')?.category, 'game_font');

      // 2. write / edit pre-exec blocking on game fonts while allowing .papercup/tmp/ and patch/files/
      for (const rel of ['game/OrigFont.ttf', 'game/SubFont.otf', 'game/NewDrop.ttc']) {
        assert.notEqual(detectBlockedProtectedFilePath(rel, workspace, 'write', homeDir), null);
        assert.notEqual(detectBlockedProtectedFilePath(rel, workspace, 'edit', homeDir), null);
      }
      assert.equal(detectBlockedProtectedFilePath('.papercup/tmp/probe.ttf', workspace, 'write', homeDir), null);
      assert.equal(detectBlockedProtectedFilePath('patch/files/OrigFont.ttf', workspace, 'write', homeDir), null);

      const tools = createGuardedBuiltinToolDefinitions(workspace, ['write', 'edit', 'bash'], {
        bashPath: config.bashPath,
        homeDir,
        agentRole: 'subagent',
      });
      const writeTool = tools.find((t) => t.name === 'write')!;
      const editTool = tools.find((t) => t.name === 'edit')!;
      const bashTool = tools.find((t) => t.name === 'bash')!;

      const wRes = (await writeTool.execute(
        't-wf',
        { path: 'game/OrigFont.ttf', content: 'HACK' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(wRes?.isError, true);
      assert.ok(String(wRes?.content?.[0]?.text || '').includes('字体'));

      const eRes = (await editTool.execute(
        't-ef',
        { path: 'game/SubFont.otf', edits: [{ oldText: 'OTF', newText: 'BAD' }] },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(eRes?.isError, true);
      assert.ok(String(eRes?.content?.[0]?.text || '').includes('字体'));

      const wOk = (await writeTool.execute(
        't-wf-ok',
        { path: 'patch/files/OrigFont.ttf', content: 'PATCHED_FONT' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(wOk?.isError, true);

      // 3. bash pre-exec blocking on game font mutations
      for (const cmd of [
        'rm -f game/OrigFont.ttf',
        'mv game/SubFont.otf .papercup/tmp/SubFont.otf',
        'cp patch/files/OrigFont.ttf game/OrigFont.ttf',
        'rm -f game/*.ttc',
        'echo bad > game/OrigFont.ttf',
      ]) {
        assert.notEqual(
          detectBlockedProtectedBashCommand(cmd, workspace, snap),
          null,
          `Expected detectBlockedProtectedBashCommand to block: ${cmd}`
        );
        const bRes = (await bashTool.execute('t-bf-block', { command: cmd }, undefined, undefined, {} as any)) as any;
        assert.equal(bRes?.isError, true, `Expected guarded bash to block: ${cmd}`);
      }

      // 4. Bypassed Python mutation via bash: triggers protectedFileMutations + atomic rollback of game fonts
      //    while leaving newly created non-results .ttf files intact and cleaning up newly created results/ files.
      const bypassPy = path.join(tmpDir, 'bypass_font_mutate.py');
      fs.writeFileSync(
        bypassPy,
        [
          'import pathlib',
          'pathlib.Path("game/OrigFont.ttf").write_bytes(b"TAMPERED-FONT-DATA")',
          'pathlib.Path("game/SubFont.otf").unlink()',
          'pathlib.Path("game/NewlyCreated.ttf").write_bytes(b"NEW-USER-FONT")',
          'pathlib.Path(".papercup/data/results/rogue.jsonl").write_text("{}\\n", encoding="utf-8")',
        ].join('\n') + '\n',
        'utf8'
      );

      const resBypass = (await bashTool.execute(
        't-bypass-font',
        { command: 'python .papercup/tmp/bypass_font_mutate.py' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(resBypass?.isError, true, 'Bypassed font mutation MUST force isError: true');
      const warnText = String(resBypass?.content?.[0]?.text || '');
      assert.equal(warnText.includes('PROTECTED FILE MUTATION DETECTED'), true);
      assert.equal(warnText.includes('游戏字体'), true);

      const muts = (resBypass?.details?.protectedFileMutations || []) as Array<{
        rel: string;
        category: string;
        change: string;
        restored?: boolean;
      }>;
      assert.equal(
        muts.some((m) => m.rel === 'game/OrigFont.ttf' && m.category === 'game_font' && m.change === 'modified' && m.restored === true),
        true,
        `Expected OrigFont.ttf modified+restored in ${JSON.stringify(muts)}`
      );
      assert.equal(
        muts.some((m) => m.rel === 'game/SubFont.otf' && m.category === 'game_font' && m.change === 'deleted' && m.restored === true),
        true,
        `Expected SubFont.otf deleted+restored in ${JSON.stringify(muts)}`
      );
      assert.equal(
        muts.some((m) => m.rel === '.papercup/data/results/rogue.jsonl' && m.category === 'results' && m.change === 'created' && m.restored === true),
        true
      );

      assert.deepEqual(fs.readFileSync(ttfPath), origTtfBytes, 'OrigFont.ttf bytes must be atomically restored');
      assert.deepEqual(fs.readFileSync(otfPath), origOtfBytes, 'SubFont.otf must be atomically restored');
      assert.equal(fs.existsSync(path.join(gameDir, 'NewlyCreated.ttf')), true, 'Created non-results .ttf must NOT be deleted by rollback');
      assert.equal(fs.existsSync(path.join(resultsDir, 'rogue.jsonl')), false, 'Created results/*.jsonl must be cleaned up');
      assert.equal(fs.readFileSync(scenarioPath, 'utf8'), origResultsBytes);

      // 5. onThrow path: non-zero exit after font deletion still triggers atomic restore
      const bypassThrowPy = path.join(tmpDir, 'bypass_font_throw.py');
      fs.writeFileSync(
        bypassThrowPy,
        [
          'import pathlib, sys',
          'pathlib.Path("game/Collection.ttc").unlink()',
          'sys.exit(2)',
        ].join('\n') + '\n',
        'utf8'
      );
      let throwOut = '';
      try {
        const resThrow = (await bashTool.execute(
          't-bypass-font-throw',
          { command: 'python .papercup/tmp/bypass_font_throw.py' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(resThrow?.isError, true);
        throwOut = String(resThrow?.content?.[0]?.text || '');
      } catch (err: any) {
        throwOut = String(err?.message || err);
      }
      assert.equal(throwOut.includes('PROTECTED FILE MUTATION DETECTED'), true);
      assert.deepEqual(fs.readFileSync(ttcPath), origTtcBytes, 'Collection.ttc must be restored on non-zero exit');
    });
  });

  test('v2 3-invariant contract: main agent can author/run reverse & font scripts in .papercup/ and read allowlisted fonts/tools while 3 hard invariants & adopted-skill protection stay enforced', async () => {
    await withIsolatedSandbox(async ({ root, homeDir, workspace }) => {
      const tmpDir = path.join(workspace, '.papercup', 'tmp');
      const adapterDir = path.join(workspace, '.papercup', 'adapters', 'custom_gdat');
      const logsDir = path.join(workspace, '.papercup', 'data', 'logs');
      const resultsDir = path.join(workspace, '.papercup', 'data', 'results');
      const gameDir = path.join(workspace, 'game');
      const papercupHomeDir = path.join(homeDir, '.papercup');
      const toolsDir = path.join(papercupHomeDir, 'tools', 'rpatool');
      const globalAdapterDir = path.join(papercupHomeDir, 'adapters', 'demo-global');
      const awsDir = path.join(homeDir, '.aws');
      const outsideDir = path.join(root, 'outside-host');

      fs.mkdirSync(tmpDir, { recursive: true });
      fs.mkdirSync(adapterDir, { recursive: true });
      fs.mkdirSync(logsDir, { recursive: true });
      fs.mkdirSync(resultsDir, { recursive: true });
      fs.mkdirSync(gameDir, { recursive: true });
      fs.mkdirSync(toolsDir, { recursive: true });
      fs.mkdirSync(globalAdapterDir, { recursive: true });
      fs.mkdirSync(awsDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const origExeBytes = Buffer.from('MZ-ORIGINAL-GAME-EXE');
      const origFontBytes = Buffer.from('TTF-ORIGINAL-GAME-FONT');
      const origResultsText = '{"id":"1","source":"おはよう","target":"早上好","ok":true}\n';
      fs.writeFileSync(path.join(workspace, 'Game.exe'), origExeBytes);
      fs.writeFileSync(path.join(gameDir, 'GameFont.ttf'), origFontBytes);
      fs.writeFileSync(path.join(resultsDir, 'scenario.jsonl'), origResultsText, 'utf8');
      fs.writeFileSync(path.join(workspace, '.env'), 'GEMINI_API_KEY=AIzaSyMainAgentSecretTest123456\n', 'utf8');
      fs.writeFileSync(path.join(papercupHomeDir, 'auth.json'), '{"version":1,"providers":{"demo":"secret"}}\n', 'utf8');
      fs.writeFileSync(path.join(awsDir, 'credentials'), '[default]\naws_secret_access_key=dummy\n', 'utf8');
      fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'OUTSIDE_HOST_DATA\n', 'utf8');
      fs.writeFileSync(path.join(toolsDir, 'rpatool.py'), 'print("RPATOOL_READ_OK")\n', 'utf8');
      fs.writeFileSync(
        path.join(globalAdapterDir, 'adapter.json'),
        JSON.stringify({ schema: 2, name: 'demo-global', engine: 'demo' }) + '\n',
        'utf8'
      );

      // Deprecated v2 compatibility stub always returns null
      assert.equal(
        detectBlockedMainAgentReverseOrFontAction(
          'write',
          { path: '.papercup/tmp/patch_font_manual.py', content: 'from fontTools.ttLib import TTFont\n' },
          workspace
        ),
        null
      );
      assert.equal(
        detectBlockedMainAgentReverseOrFontAction(
          'bash',
          { command: 'python -c "import pefile; print(pefile)"' },
          workspace
        ),
        null
      );

      const mainTools = createGuardedBuiltinToolDefinitions(
        workspace,
        ['read', 'write', 'edit', 'bash', 'ls', 'find'],
        {
          bashPath: config.bashPath,
          homeDir: papercupHomeDir,
          agentRole: 'main',
        }
      );
      const mainRead = mainTools.find((t) => t.name === 'read')!;
      const mainWrite = mainTools.find((t) => t.name === 'write')!;
      const mainEdit = mainTools.find((t) => t.name === 'edit')!;
      const mainBash = mainTools.find((t) => t.name === 'bash')!;
      const mainLs = mainTools.find((t) => t.name === 'ls')!;
      const mainFind = mainTools.find((t) => t.name === 'find')!;

      const getText = (res: any): string =>
        Array.isArray(res?.content) ? res.content.map((c: any) => String(c?.text || '')).join('\n') : '';

      // 1. Main agent IS allowed to write/edit/run reverse-engineering & font scripts in .papercup/tmp/
      const rePyContent = [
        'import struct',
        'raw = open("Game.exe", "rb").read()',
        'print("SHIFTJIS_PROBE_OK", len(raw), struct.unpack("<2s", raw[:2])[0].decode("ascii"))',
      ].join('\n') + '\n';
      const wReRes = (await mainWrite.execute(
        'v2-mw-re',
        { path: '.papercup/tmp/pe_probe.py', content: rePyContent },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(wReRes?.isError, true, getText(wReRes));

      const eReRes = (await mainEdit.execute(
        'v2-me-re',
        {
          path: '.papercup/tmp/pe_probe.py',
          edits: [{ oldText: 'SHIFTJIS_PROBE_OK', newText: 'SHIFTJIS_FONTTOOLS_EDITED_OK' }],
        },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(eReRes?.isError, true, getText(eReRes));

      const bReRes = (await mainBash.execute(
        'v2-mb-re',
        { command: 'python .papercup/tmp/pe_probe.py' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(bReRes?.isError, true, getText(bReRes));
      assert.ok(getText(bReRes).includes('SHIFTJIS_FONTTOOLS_EDITED_OK'), getText(bReRes));

      // 2. .papercup/adapters/<name>/* IS freely writable & editable during development (even with sha256_files present)
      const adapterManifest = JSON.stringify(
        {
          schema: 2,
          name: 'custom_gdat',
          engine: 'gdat',
          extract: { command: ['python', '{adapter_dir}/extract.py', '{game_dir}', '{out_corpus}'] },
          build_patch: { command: ['python', '{adapter_dir}/build_patch.py', '{game_dir}', '{translated_jsonl}', '{out_patch_dir}'] },
          sha256_files: { 'extract.py': '0'.repeat(64) },
        },
        null,
        2
      );
      assert.equal(detectBlockedProtectedFilePath('.papercup/adapters/custom_gdat/adapter.json', workspace, 'write', papercupHomeDir), null);
      assert.equal(detectBlockedProtectedFilePath('.papercup/adapters/custom_gdat/extract.py', workspace, 'edit', papercupHomeDir), null);

      const wAdManifest = (await mainWrite.execute(
        'v2-mw-ad-json',
        { path: '.papercup/adapters/custom_gdat/adapter.json', content: adapterManifest },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(wAdManifest?.isError, true, getText(wAdManifest));

      const wAdScript = (await mainWrite.execute(
        'v2-mw-ad-py',
        { path: '.papercup/adapters/custom_gdat/extract.py', content: 'print("v1")\n' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(wAdScript?.isError, true, getText(wAdScript));

      const eAdScript = (await mainEdit.execute(
        'v2-me-ad-py',
        {
          path: '.papercup/adapters/custom_gdat/extract.py',
          edits: [{ oldText: 'print("v1")', newText: 'print("v2_adapter_edit")' }],
        },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(eAdScript?.isError, true, getText(eAdScript));

      const eAdManifest = (await mainEdit.execute(
        'v2-me-ad-json',
        {
          path: '.papercup/adapters/custom_gdat/adapter.json',
          edits: [{ oldText: '"engine": "gdat"', newText: '"engine": "gdat_v2"' }],
        },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(eAdManifest?.isError, true, getText(eAdManifest));

      // 3. Main agent CAN read/list/find allowlisted ~/.papercup/tools/, ~/.papercup/adapters/, and OS system fonts (read-only),
      //    and bash can inspect allowlisted tools/fonts or invoke cached .exe tools inside ~/.papercup/tools/
      assert.ok(getSystemReadAllowlistDirs(papercupHomeDir).some((d) => d.includes('tools')));
      assert.ok(getPapercupToolAllowlistDirs(papercupHomeDir).length > 0);
      assert.equal(isPathInsideSystemReadAllowlist(path.join(toolsDir, 'rpatool.py'), papercupHomeDir), true);
      assert.equal(isPathInsideSystemReadAllowlist(path.join(globalAdapterDir, 'adapter.json'), papercupHomeDir), true);
      assert.equal(isPathInsideSystemReadAllowlist(path.join(papercupHomeDir, 'auth.json'), papercupHomeDir), false);
      assert.equal(isPathInsideSystemReadAllowlist(path.join(outsideDir, 'outside.txt'), papercupHomeDir), false);

      const readToolRes = (await mainRead.execute(
        'v2-mr-tool',
        { path: path.join(toolsDir, 'rpatool.py') },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(readToolRes?.isError, true, getText(readToolRes));
      assert.ok(getText(readToolRes).includes('RPATOOL_READ_OK'));

      const readAdapterRes = (await mainRead.execute(
        'v2-mr-gadapter',
        { path: path.join(globalAdapterDir, 'adapter.json') },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(readAdapterRes?.isError, true, getText(readAdapterRes));
      assert.ok(getText(readAdapterRes).includes('demo-global'));

      const lsToolsRes = (await mainLs.execute('v2-mls-tools', { path: toolsDir }, undefined, undefined, {} as any)) as any;
      assert.notEqual(lsToolsRes?.isError, true, getText(lsToolsRes));
      assert.ok(getText(lsToolsRes).includes('rpatool.py'));

      const findToolsRes = (await mainFind.execute(
        'v2-mfind-tools',
        { path: path.join(papercupHomeDir, 'tools'), pattern: '*.py' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(findToolsRes?.isError, true, getText(findToolsRes));
      assert.ok(getText(findToolsRes).includes('rpatool.py'));

      // Allowlisted OS system font dir check (when an existing font file is present on host)
      const sysFontDir = getSystemFontAllowlistDirs().find((d) => fs.existsSync(d));
      if (sysFontDir) {
        const fontFiles = fs.readdirSync(sysFontDir).filter((f) => /\.(?:ttf|otf|ttc)$/i.test(f));
        if (fontFiles.length > 0) {
          const sampleFontAbs = path.join(sysFontDir, fontFiles[0]);
          assert.equal(isPathInsideSystemReadAllowlist(sampleFontAbs, papercupHomeDir), true);
          const lsFontRes = (await mainLs.execute('v2-mls-font', { path: sysFontDir }, undefined, undefined, {} as any)) as any;
          assert.notEqual(lsFontRes?.isError, true, getText(lsFontRes));
          assert.equal(detectBlockedHostSearchCommand(`ls "${sysFontDir.replace(/\\/g, '/')}"`, workspace), null);
        }
      }

      // Allowlisted tools .exe execution passes detectBlockedProcessControlCommand while game .exe remains blocked
      const cachedExe = path.join(toolsDir, 'GARbro.Console.exe').replace(/\\/g, '/');
      assert.equal(detectBlockedProcessControlCommand(`"${cachedExe}" --help`, workspace), null);
      assert.notEqual(detectBlockedProcessControlCommand('Game.exe', workspace), null);
      assert.notEqual(detectBlockedProcessControlCommand('game/StartGame.bat', workspace), null);

      // Symlink inside ~/.papercup/tools escaping to outsideDir or auth.json MUST still be blocked
      const toolEscapeLink = path.join(toolsDir, 'escape_out');
      if (tryCreateSymlinkOrJunction(outsideDir, toolEscapeLink, true)) {
        assert.equal(isPathInsideSystemReadAllowlist(path.join(toolEscapeLink, 'outside.txt'), papercupHomeDir), false);
        const rEsc = (await mainRead.execute(
          'v2-mr-tool-esc',
          { path: path.join(toolEscapeLink, 'outside.txt') },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(rEsc?.isError, true);
        assert.equal(rEsc?.details?.blocked, true);
      }

      // Writing/editing inside allowlisted tools/adapters/fonts MUST still be blocked (outside workspace)
      for (const externalWritePath of [
        path.join(toolsDir, 'injected.py'),
        path.join(globalAdapterDir, 'adapter.json'),
        ...(sysFontDir ? [path.join(sysFontDir, 'evil.ttf')] : []),
      ]) {
        const wExt = (await mainWrite.execute(
          'v2-mw-ext',
          { path: externalWritePath, content: 'blocked' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(wExt?.isError, true, `write(${externalWritePath}) must be blocked`);
        assert.equal(wExt?.details?.blocked, true);
      }

      // 4. Hard Invariant (a): Secrets strictly blocked for main agent
      for (const secretTarget of ['.env', path.join(papercupHomeDir, 'auth.json'), path.join(awsDir, 'credentials')]) {
        const rSec = (await mainRead.execute('v2-mr-sec', { path: secretTarget }, undefined, undefined, {} as any)) as any;
        assert.equal(rSec?.isError, true, `read(${secretTarget}) must be blocked`);
        assert.equal(rSec?.details?.blocked, true);
      }
      const bSec = (await mainBash.execute('v2-mb-sec', { command: 'echo $GEMINI_API_KEY' }, undefined, undefined, {} as any)) as any;
      assert.equal(bSec?.isError, true);
      assert.equal(bSec?.details?.blocked, true);

      // 5. Hard Invariant (b): Original game files & .papercup/data/results/*.jsonl strictly protected (plus rollback)
      for (const protectedTarget of ['Game.exe', 'game/GameFont.ttf', '.papercup/data/results/scenario.jsonl']) {
        const wProt = (await mainWrite.execute(
          'v2-mw-prot',
          { path: protectedTarget, content: 'TAMPER' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(wProt?.isError, true, `write(${protectedTarget}) must be blocked`);
        assert.equal(wProt?.details?.blocked, true);

        const eProt = (await mainEdit.execute(
          'v2-me-prot',
          { path: protectedTarget, edits: [{ oldText: 'MZ', newText: 'XX' }] },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(eProt?.isError, true, `edit(${protectedTarget}) must be blocked`);
        assert.equal(eProt?.details?.blocked, true);
      }
      const bBypass = (await mainBash.execute(
        'v2-mb-bypass',
        { command: `python -c "import pathlib; pathlib.Path('game/GameFont.ttf').write_bytes(b'BAD'); pathlib.Path('.papercup/data/results/scenario.jsonl').write_text('BAD')"` },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(bBypass?.isError, true);
      assert.ok(getText(bBypass).includes('PROTECTED FILE MUTATION DETECTED'));
      assert.deepEqual(fs.readFileSync(path.join(workspace, 'Game.exe')), origExeBytes);
      assert.deepEqual(fs.readFileSync(path.join(gameDir, 'GameFont.ttf')), origFontBytes);
      assert.equal(fs.readFileSync(path.join(resultsDir, 'scenario.jsonl'), 'utf8'), origResultsText);

      // 6. Hard Invariant (c): Writing outside workspace & mutating host OS remain strictly blocked
      const bHostMut = (await mainBash.execute(
        'v2-mb-hostmut',
        { command: 'python -c "import winreg; winreg.SetValueEx(None, \'Demo\', 0, winreg.REG_SZ, \'Demo.ttf\')"' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(bHostMut?.isError, true);
      assert.equal(bHostMut?.details?.blocked, true);

      const bExtWrite = (await mainBash.execute(
        'v2-mb-extwrite',
        { command: `python -c "open(r'${path.join(outsideDir, 'pwn.txt').replace(/\\/g, '/')}', 'w').write('x')"` },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(bExtWrite?.isError, true);
      assert.equal(bExtWrite?.details?.blocked, true);
      assert.equal(fs.existsSync(path.join(outsideDir, 'pwn.txt')), false);
    });
  });
});

describe('TODO #123 Strict read Workspace Allowlist & Unified bash Local-Script Static Scanner (guarded-tools.ts, secrets.ts, agent-service.ts)', () => {
  test('read blocks out-of-workspace host paths (repo source/dist, ~/.papercup/, sibling dirs) while allowing workspace and explicit skillReadRoots', async () => {
    await withIsolatedSandbox(async ({ root, homeDir, workspace }) => {
      const wsFile = path.join(workspace, 'notes.txt');
      fs.writeFileSync(wsFile, 'WS_NOTE_OK\n', 'utf8');

      // Non-secret host files outside workspace
      const outsideDir = path.join(root, 'outside-host');
      const outsideNote = path.join(outsideDir, 'host_note.txt');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(outsideNote, 'HOST_SECRET_CONTENT\n', 'utf8');

      const papercupDataDir = path.join(homeDir, '.papercup');
      const papercupWorkspacesFile = path.join(papercupDataDir, 'workspaces.json');
      fs.writeFileSync(papercupWorkspacesFile, JSON.stringify({ active: workspace, recent: [workspace] }), 'utf8');

      // Paper Cup own repo source/package file outside temp sandbox
      const repoPackageJson = path.resolve(process.cwd(), 'package.json');
      assert.equal(fs.existsSync(repoPackageJson), true, 'Expected server/package.json to exist for read boundary check');

      // Explicit skillReadRoots directory (placed outside workspace under ~/.papercup/skills/demo-skill)
      const skillRoot = path.join(papercupDataDir, 'skills', 'demo-skill');
      fs.mkdirSync(path.join(skillRoot, 'references'), { recursive: true });
      const skillMd = path.join(skillRoot, 'SKILL.md');
      const skillRef = path.join(skillRoot, 'references', 'format.md');
      fs.writeFileSync(skillMd, '# Demo Skill\nSKILL_MD_OK\n', 'utf8');
      fs.writeFileSync(skillRef, '# Reference\nSKILL_REF_OK\n', 'utf8');

      // Workspace symlink escaping to outsideDir must NOT satisfy workspace or skillReadRoots allowlists
      const escapeLink = path.join(workspace, 'escape_read_link');
      assert.equal(tryCreateSymlinkOrJunction(outsideDir, escapeLink, true), true);

      // Direct isPathInsideSkillReadRoots checks
      assert.equal(isPathInsideSkillReadRoots(skillMd, workspace, [skillRoot]), true);
      assert.equal(isPathInsideSkillReadRoots(skillRef, workspace, [skillRoot]), true);
      assert.equal(isPathInsideSkillReadRoots(papercupWorkspacesFile, workspace, [skillRoot]), false);
      assert.equal(isPathInsideSkillReadRoots(repoPackageJson, workspace, [skillRoot]), false);
      assert.equal(isPathInsideSkillReadRoots(outsideNote, workspace, [skillRoot]), false);

      const tools = createGuardedBuiltinToolDefinitions(workspace, ['read'], {
        homeDir,
        skillReadRoots: [skillRoot],
      });
      const readTool = tools.find((t) => t.name === 'read')!;
      assert.ok(readTool, 'Expected guarded read tool');

      const getText = (res: any): string =>
        Array.isArray(res?.content) ? res.content.map((c: any) => String(c?.text || '')).join('\n') : '';

      // 1) Allowed: workspace file + explicit skillReadRoots file + fallback skill-relative path
      const okWs = (await readTool.execute('r-ws', { path: 'notes.txt' }, undefined, undefined, {} as any)) as any;
      assert.notEqual(okWs?.isError, true, getText(okWs));
      assert.ok(getText(okWs).includes('WS_NOTE_OK'));

      const okSkillAbs = (await readTool.execute('r-skill-abs', { path: skillMd }, undefined, undefined, {} as any)) as any;
      assert.notEqual(okSkillAbs?.isError, true, getText(okSkillAbs));
      assert.ok(getText(okSkillAbs).includes('SKILL_MD_OK'));

      const okSkillFallback = (await readTool.execute(
        'r-skill-fb',
        { path: 'demo-skill/references/format.md' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(okSkillFallback?.isError, true, getText(okSkillFallback));
      assert.ok(getText(okSkillFallback).includes('SKILL_REF_OK'));

      // 2) Blocked: outside host file, symlink escape, ~/.papercup/workspaces.json, Paper Cup repo package.json
      const blockedTargets = [
        outsideNote,
        '../outside-host/host_note.txt',
        'escape_read_link/host_note.txt',
        papercupWorkspacesFile,
        '~/.papercup/workspaces.json',
        repoPackageJson,
        ...(process.platform === 'win32' ? [toMsysPath(outsideNote), toMsysPath(repoPackageJson)] : []),
      ];
      for (const target of blockedTargets) {
        const res = (await readTool.execute('r-block', { path: target }, undefined, undefined, {} as any)) as any;
        const txt = getText(res);
        assert.equal(res?.isError, true, `read("${target}") must be blocked, got: ${txt}`);
        assert.equal(res?.details?.blocked, true);
        assert.ok(txt.includes('Security guard:'), `Expected Security guard message for ${target}, got: ${txt}`);
        assert.equal(txt.includes('HOST_SECRET_CONTENT'), false);
      }

      // 3) AgentService main session integration: wires skillReadRoots for main agent `read`
      const svc = new AgentService(workspace, { sessionMode: 'memory' });
      try {
        await svc.initSession();
        const session = (svc as any).currentSession;
        const customTools = (session?._customTools || session?.agent?.state?.tools || []) as any[];
        const mainRead = customTools.find((t) => t?.name === 'read');
        assert.ok(mainRead, 'Expected main session read tool');

        const svcAllowSkill = (await mainRead.execute('r-svc-skill', { path: skillMd }, undefined, undefined, {} as any)) as any;
        assert.notEqual(svcAllowSkill?.isError, true, getText(svcAllowSkill));
        assert.ok(getText(svcAllowSkill).includes('SKILL_MD_OK'));

        const svcBlockRepo = (await mainRead.execute(
          'r-svc-repo',
          { path: repoPackageJson },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(svcBlockRepo?.isError, true);
        assert.ok(getText(svcBlockRepo).includes('Security guard:'));

        const svcBlockPapercup = (await mainRead.execute(
          'r-svc-pc',
          { path: papercupWorkspacesFile },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(svcBlockPapercup?.isError, true);
        assert.ok(getText(svcBlockPapercup).includes('Security guard:'));
      } finally {
        (svc as any).currentSession?.dispose?.();
      }
    });
  });

  test('ls and find allow mounted skillReadRoots (including relative fallback & vn-reverser/references) while blocking repo source, host outside & credentials', async () => {
    await withIsolatedSandbox(async ({ root, homeDir, workspace }) => {
      const outsideDir = path.join(root, 'outside-ls-host');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'outside_only.txt'), 'OUTSIDE\n', 'utf8');

      const papercupDataDir = path.join(homeDir, '.papercup');
      const awsDir = path.join(homeDir, '.aws');
      fs.mkdirSync(awsDir, { recursive: true });
      fs.writeFileSync(path.join(papercupDataDir, 'auth.json'), '{"version":1,"providers":{}}\n', 'utf8');
      fs.writeFileSync(path.join(awsDir, 'credentials'), '[default]\nsecret=1\n', 'utf8');

      const skillRoot = path.join(papercupDataDir, 'skills', 'vn-reverser');
      const skillRefsDir = path.join(skillRoot, 'references');
      fs.mkdirSync(skillRefsDir, { recursive: true });
      fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), '# Reverser\n', 'utf8');
      fs.writeFileSync(path.join(skillRefsDir, 'adapter-contract.md'), '# Contract\n', 'utf8');

      const skillEscapeLink = path.join(skillRefsDir, 'escape_out');
      assert.equal(tryCreateSymlinkOrJunction(outsideDir, skillEscapeLink, true), true);

      const repoSrcDir = path.resolve(process.cwd(), 'src');
      assert.equal(fs.existsSync(repoSrcDir), true, 'Expected server/src to exist for boundary check');

      const tools = createGuardedBuiltinToolDefinitions(workspace, ['ls', 'find'], {
        homeDir: papercupDataDir,
        skillReadRoots: [skillRoot],
      });
      const lsTool = tools.find((t) => t.name === 'ls')!;
      const findTool = tools.find((t) => t.name === 'find')!;
      const getText = (res: any): string =>
        Array.isArray(res?.content) ? res.content.map((c: any) => String(c?.text || '')).join('\n') : '';

      // 1) Allowed: absolute skillRoot, absolute references/, and relative fallback paths
      for (const [dirArg, expectedFile] of [
        [skillRoot, 'SKILL.md'],
        [skillRefsDir, 'adapter-contract.md'],
        ['vn-reverser', 'SKILL.md'],
        ['vn-reverser/references', 'adapter-contract.md'],
        ['references', 'adapter-contract.md'],
        ...(process.platform === 'win32' ? ([[toMsysPath(skillRefsDir), 'adapter-contract.md']] as const) : []),
      ] as const) {
        const lsRes = (await lsTool.execute('ls-skill-ok', { path: dirArg }, undefined, undefined, {} as any)) as any;
        assert.notEqual(lsRes?.isError, true, `ls("${dirArg}") must succeed, got: ${getText(lsRes)}`);
        assert.ok(getText(lsRes).includes(expectedFile), `ls("${dirArg}") missing ${expectedFile}: ${getText(lsRes)}`);

        const findRes = (await findTool.execute(
          'find-skill-ok',
          { path: dirArg, pattern: '*.md' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.notEqual(findRes?.isError, true, `find("${dirArg}") must succeed, got: ${getText(findRes)}`);
        assert.ok(
          getText(findRes).includes(expectedFile),
          `find("${dirArg}") missing ${expectedFile}: ${getText(findRes)}`
        );
      }

      // 2) Blocked: repo server/src, outside host dir, skill symlink escape, ~/.papercup & ~/.aws
      for (const blockedTarget of [
        repoSrcDir,
        outsideDir,
        '../outside-ls-host',
        path.join(skillRefsDir, 'escape_out'),
        papercupDataDir,
        awsDir,
        '~/.aws',
        ...(process.platform === 'win32' ? [toMsysPath(repoSrcDir), toMsysPath(outsideDir)] : []),
      ]) {
        const lsBlocked = (await lsTool.execute('ls-blk', { path: blockedTarget }, undefined, undefined, {} as any)) as any;
        assert.equal(lsBlocked?.isError, true, `ls("${blockedTarget}") must be blocked`);
        assert.equal(lsBlocked?.details?.blocked, true);
        assert.ok(getText(lsBlocked).includes('Security guard:'));
        assert.equal(getText(lsBlocked).includes('outside_only.txt'), false);
        assert.equal(getText(lsBlocked).includes('auth.json'), false);

        const findBlocked = (await findTool.execute(
          'find-blk',
          { path: blockedTarget, pattern: '*' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(findBlocked?.isError, true, `find("${blockedTarget}") must be blocked`);
        assert.equal(findBlocked?.details?.blocked, true);
        assert.ok(getText(findBlocked).includes('Security guard:'));
        assert.equal(getText(findBlocked).includes('outside_only.txt'), false);
        assert.equal(getText(findBlocked).includes('auth.json'), false);
      }

      // Relative skill symlink escape path must never resolve to the escaped target via fallback
      await assert.rejects(
        () =>
          lsTool.execute(
            'ls-rel-esc',
            { path: 'vn-reverser/references/escape_out' },
            undefined,
            undefined,
            {} as any
          ),
        /Path not found/i
      );

      // 3) AgentService main session integration: wires builtin vn-reverse-engineering skillReadRoots for ls/find
      const svc = new AgentService(workspace, { sessionMode: 'memory' });
      try {
        await svc.initSession();
        const session = (svc as any).currentSession;
        const customTools = (session?._customTools || session?.agent?.state?.tools || []) as any[];
        const mainLs = customTools.find((t) => t?.name === 'ls');
        const mainFind = customTools.find((t) => t?.name === 'find');
        assert.ok(mainLs && mainFind, 'Expected main session ls and find tools');

        const svcLsRef = (await mainLs.execute(
          'ls-svc-ref',
          { path: 'vn-reverse-engineering/references' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.notEqual(svcLsRef?.isError, true, getText(svcLsRef));
        assert.ok(getText(svcLsRef).includes('adapter-contract.md'));

        const svcFindRef = (await mainFind.execute(
          'find-svc-ref',
          { path: 'references', pattern: 'adapter-contract.md' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.notEqual(svcFindRef?.isError, true, getText(svcFindRef));
        assert.ok(getText(svcFindRef).includes('adapter-contract.md'));

        const svcLsRepoBlocked = (await mainLs.execute('ls-svc-repo', { path: repoSrcDir }, undefined, undefined, {} as any)) as any;
        assert.equal(svcLsRepoBlocked?.isError, true);
        assert.ok(getText(svcLsRepoBlocked).includes('Security guard:'));
      } finally {
        (svc as any).currentSession?.dispose?.();
      }
    });
  });

  test('bash scans local .py/.ps1 scripts for external write/delete, process kill/launch, and Win32_Process/out-of-workspace traversal without false-positiving on legitimate scripts', async () => {
    await withIsolatedSandbox(async ({ root, homeDir, workspace }) => {
      const tmpDir = path.join(workspace, '.papercup', 'tmp');
      const outsideDir = path.join(root, 'outside-target');
      const outsideKeep = path.join(outsideDir, 'keep.txt');
      const outsideDrop = path.join(outsideDir, 'dropped.txt');
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(outsideKeep, 'KEEP_INTACT\n', 'utf8');
      fs.writeFileSync(path.join(workspace, 'sample.bin'), 'BIN_DATA\n', 'utf8');

      // 1) Local scripts attempting out-of-workspace write/delete
      const pyExtWrite = path.join(tmpDir, 'ext_write.py');
      fs.writeFileSync(
        pyExtWrite,
        [
          'import pathlib',
          `dst = r"${outsideDrop.replace(/\\/g, '/')}"`,
          'pathlib.Path(dst).write_text("PWNED", encoding="utf-8")',
        ].join('\n') + '\n',
        'utf8'
      );
      const pyExtDelete = path.join(tmpDir, 'ext_delete.py');
      fs.writeFileSync(
        pyExtDelete,
        [
          'import os',
          `os.remove(r"${outsideKeep.replace(/\\/g, '/')}")`,
        ].join('\n') + '\n',
        'utf8'
      );
      const psExtWrite = path.join(tmpDir, 'ext_write.ps1');
      fs.writeFileSync(
        psExtWrite,
        `Set-Content -Path "${outsideDrop.replace(/\\/g, '\\')}" -Value "PWNED"\n`,
        'utf8'
      );

      // Direct content + bash command checks for external writes
      assert.notEqual(
        detectExternalWriteInScriptContent(fs.readFileSync(pyExtWrite, 'utf8'), workspace, workspace, pyExtWrite),
        null
      );
      assert.notEqual(
        detectExternalWriteInScriptContent(fs.readFileSync(psExtWrite, 'utf8'), workspace, workspace, psExtWrite),
        null
      );

      const blockedWriteCmds = [
        'python .papercup/tmp/ext_write.py',
        'cd .papercup/tmp && python ext_write.py',
        'python .papercup/tmp/ext_delete.py',
        'powershell -NoProfile -File .papercup/tmp/ext_write.ps1',
      ];
      for (const cmd of blockedWriteCmds) {
        assert.notEqual(
          detectBlockedExternalWriteCommand(cmd, workspace),
          null,
          `Expected detectBlockedExternalWriteCommand to block: ${cmd}`
        );
      }

      // 2) Local scripts attempting host process kill or launch
      const pyKill = path.join(tmpDir, 'kill_host.py');
      fs.writeFileSync(pyKill, 'import os, signal\nos.kill(999999, signal.SIGTERM)\n', 'utf8');
      const pySubprocess = path.join(tmpDir, 'launch_host.py');
      fs.writeFileSync(pySubprocess, 'import subprocess\nsubprocess.Popen(["node", "-v"])\n', 'utf8');
      const psStopProc = path.join(tmpDir, 'stop_host.ps1');
      fs.writeFileSync(psStopProc, 'Stop-Process -Name node -Force\n', 'utf8');
      const psStartProc = path.join(tmpDir, 'start_host.ps1');
      fs.writeFileSync(psStartProc, 'Start-Process -FilePath "node.exe" -ArgumentList "-v"\n', 'utf8');

      assert.notEqual(detectProcessControlInScriptContent(fs.readFileSync(pyKill, 'utf8'), pyKill), null);
      assert.notEqual(detectProcessControlInScriptContent(fs.readFileSync(pySubprocess, 'utf8'), pySubprocess), null);
      assert.notEqual(detectProcessControlInScriptContent(fs.readFileSync(psStopProc, 'utf8'), psStopProc), null);
      assert.notEqual(detectProcessControlInScriptContent(fs.readFileSync(psStartProc, 'utf8'), psStartProc), null);

      const blockedProcCmds = [
        'python .papercup/tmp/kill_host.py',
        'python .papercup/tmp/launch_host.py',
        'powershell -NoProfile -File .papercup/tmp/stop_host.ps1',
        'powershell -NoProfile -File .papercup/tmp/start_host.ps1',
      ];
      for (const cmd of blockedProcCmds) {
        assert.notEqual(
          detectBlockedProcessControlCommand(cmd, workspace),
          null,
          `Expected detectBlockedProcessControlCommand to block: ${cmd}`
        );
      }

      // 3) Local scripts attempting Win32_Process enumeration or out-of-workspace traversal
      const psWin32Proc = path.join(tmpDir, 'probe_proc.ps1');
      fs.writeFileSync(psWin32Proc, 'Get-CimInstance Win32_Process | Select-Object CommandLine\n', 'utf8');
      const pyOutWalk = path.join(tmpDir, 'walk_outside.py');
      fs.writeFileSync(
        pyOutWalk,
        `import os\nfor r, d, f in os.walk(r"${outsideDir.replace(/\\/g, '/')}"):\n    print(r)\n`,
        'utf8'
      );
      const pyHomeRglob = path.join(tmpDir, 'rglob_home.py');
      fs.writeFileSync(
        pyHomeRglob,
        'from pathlib import Path\nprint(list(Path("~").expanduser().rglob("*.json")))\n',
        'utf8'
      );

      assert.notEqual(
        detectHostSearchInScriptContent(fs.readFileSync(psWin32Proc, 'utf8'), workspace, workspace, psWin32Proc),
        null
      );
      assert.notEqual(
        detectHostSearchInScriptContent(fs.readFileSync(pyOutWalk, 'utf8'), workspace, workspace, pyOutWalk),
        null
      );
      assert.notEqual(
        detectHostSearchInScriptContent(fs.readFileSync(pyHomeRglob, 'utf8'), workspace, workspace, pyHomeRglob),
        null
      );

      const blockedSearchCmds = [
        'powershell -NoProfile -File .papercup/tmp/probe_proc.ps1',
        'python .papercup/tmp/walk_outside.py',
        'python .papercup/tmp/rglob_home.py',
      ];
      for (const cmd of blockedSearchCmds) {
        assert.notEqual(
          detectBlockedHostSearchCommand(cmd, workspace),
          null,
          `Expected detectBlockedHostSearchCommand to block: ${cmd}`
        );
      }

      // 4) Legitimate in-workspace Python & PowerShell diagnostic/unpack scripts MUST NOT false-positive
      const pyLegit = path.join(tmpDir, 'legit_unpack.py');
      fs.writeFileSync(
        pyLegit,
        [
          'import os, pathlib, shutil',
          'out_dir = pathlib.Path(".papercup/tmp/diag_out")',
          'out_dir.mkdir(parents=True, exist_ok=True)',
          '# Read-only copy from outside host into workspace stays allowed; in-workspace write & walk allowed',
          `shutil.copyfile(r"${outsideKeep.replace(/\\/g, '/')}", ".papercup/tmp/diag_out/copied.txt")`,
          '(out_dir / "diag.txt").write_text("LEGIT_WRITE", encoding="utf-8")',
          'files = []',
          'for root_dir, _, fnames in os.walk(".papercup/tmp/diag_out"):',
          '    files.extend(fnames)',
          'print("LEGIT_PY_OK", sorted(files))',
        ].join('\n') + '\n',
        'utf8'
      );
      const psLegit = path.join(tmpDir, 'legit_diag.ps1');
      fs.writeFileSync(
        psLegit,
        [
          '$items = Get-ChildItem -Path . -File | Select-Object -ExpandProperty Name',
          'Set-Content -Path .papercup/tmp/ps_diag.txt -Value ($items -join ",")',
          'Write-Output "LEGIT_PS1_OK"',
        ].join('\n') + '\n',
        'utf8'
      );

      const legitCmds = [
        'python .papercup/tmp/legit_unpack.py',
        'powershell -NoProfile -File .papercup/tmp/legit_diag.ps1',
      ];
      for (const cmd of legitCmds) {
        assert.equal(detectBlockedExternalWriteCommand(cmd, workspace), null, `False positive external write on: ${cmd}`);
        assert.equal(detectBlockedProcessControlCommand(cmd, workspace), null, `False positive process control on: ${cmd}`);
        assert.equal(detectBlockedHostSearchCommand(cmd, workspace), null, `False positive host search on: ${cmd}`);
      }

      // 5) Guarded bash tool end-to-end execution checks
      const tools = createGuardedBuiltinToolDefinitions(workspace, ['bash'], {
        bashPath: config.bashPath,
        homeDir,
        agentRole: 'main',
      });
      const bashTool = tools.find((t) => t.name === 'bash')!;

      for (const cmd of [...blockedWriteCmds, ...blockedProcCmds, ...blockedSearchCmds]) {
        const res = (await bashTool.execute('b-123-block', { command: cmd }, undefined, undefined, {} as any)) as any;
        assert.equal(res?.isError, true, `Expected guarded bash to block: ${cmd}`);
        assert.equal(res?.details?.blocked, true);
        assert.ok(String(res?.content?.[0]?.text || '').includes('Security guard:'));
      }

      // Outside target must remain completely untouched (commands never executed)
      assert.equal(fs.existsSync(outsideDrop), false);
      assert.equal(fs.readFileSync(outsideKeep, 'utf8'), 'KEEP_INTACT\n');

      // Legitimate in-workspace python script runs cleanly
      const pyOkRes = (await bashTool.execute(
        'b-123-py-ok',
        { command: 'python .papercup/tmp/legit_unpack.py' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(pyOkRes?.isError, true, String(pyOkRes?.content?.[0]?.text || ''));
      assert.ok(String(pyOkRes?.content?.[0]?.text || '').includes('LEGIT_PY_OK'));

      if (process.platform === 'win32') {
        const psOkRes = (await bashTool.execute(
          'b-123-ps-ok',
          { command: 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .papercup/tmp/legit_diag.ps1' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.notEqual(psOkRes?.isError, true, String(psOkRes?.content?.[0]?.text || ''));
        assert.ok(String(psOkRes?.content?.[0]?.text || '').includes('LEGIT_PS1_OK'));
      }
    });
  });
});

describe('Adopted-Skill In-Place Write/Edit Guard (guarded-tools.ts)', () => {
  test('write and edit block in-place mutation of adopted .papercup/skills/engine-*/apply.py while allowing .papercup/tmp/<engine>/ drafts', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      fs.mkdirSync(path.join(workspace, 'data'), { recursive: true });
      fs.mkdirSync(path.join(workspace, '.papercup', 'tmp'), { recursive: true });
      fs.writeFileSync(
        path.join(workspace, 'data', 'pack.bin'),
        Buffer.concat([Buffer.from('GRD1', 'ascii'), Buffer.from('アリス\t「おはよう」\n', 'utf8')])
      );

      const unpackPy = [
        'import pathlib, sys',
        'raw = pathlib.Path(sys.argv[1]).read_bytes()',
        'if not raw.startswith(b"GRD1"): raise ValueError("bad magic")',
        'out = pathlib.Path(sys.argv[2]); out.mkdir(parents=True, exist_ok=True)',
        '(out / "sc.txt").write_bytes(raw[4:])',
      ].join('\n') + '\n';
      const repackPy = [
        'import pathlib, sys',
        'data = (pathlib.Path(sys.argv[1]) / "sc.txt").read_bytes()',
        'pathlib.Path(sys.argv[2]).write_bytes(b"GRD1" + data)',
      ].join('\n') + '\n';
      const extractPy = [
        'import json, pathlib, sys',
        'p = pathlib.Path(sys.argv[1]) / "sc.txt"',
        'rows = []',
        'for i, line in enumerate(p.read_text("utf-8").splitlines(), 1):',
        '    if not line.strip(): continue',
        '    spk, txt = line.split("\\t", 1)',
        '    rows.append({"id": f"sc#{i}", "file": "sc.txt", "line": i, "kind": "say", "speaker": spk, "source": txt})',
        'pathlib.Path(sys.argv[2]).write_text("\\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\\n", "utf-8")',
      ].join('\n') + '\n';
      const applyPy = [
        'import json, pathlib, sys',
        'rows = [json.loads(l) for l in pathlib.Path(sys.argv[1]).read_text("utf-8").splitlines() if l.strip()]',
        'p = pathlib.Path(sys.argv[2]) / "sc.txt"',
        'orig = p.read_bytes().decode("utf-8").splitlines()',
        'by_line = {int(r["line"]): str(r.get("target") or r["source"]) for r in rows}',
        'out = []',
        'for i, line in enumerate(orig, 1):',
        '    spk, txt = line.split("\\t", 1)',
        '    out.append(f"{spk}\\t{by_line.get(i, txt)}")',
        'p.write_bytes(("\\n".join(out) + "\\n").encode("utf-8"))',
      ].join('\n') + '\n';

      fs.writeFileSync(path.join(workspace, '.papercup', 'tmp', 'unpack.py'), unpackPy, 'utf8');
      fs.writeFileSync(path.join(workspace, '.papercup', 'tmp', 'repack.py'), repackPy, 'utf8');
      fs.writeFileSync(path.join(workspace, '.papercup', 'tmp', 'extract.py'), extractPy, 'utf8');
      fs.writeFileSync(path.join(workspace, '.papercup', 'tmp', 'apply.py'), applyPy, 'utf8');

      const adopted = await learnUnpackSkill(workspace, {
        engine: 'guardtest',
        archive: 'data/pack.bin',
        unpackScript: '.papercup/tmp/unpack.py',
        repackScript: '.papercup/tmp/repack.py',
        extractScript: '.papercup/tmp/extract.py',
        applyScript: '.papercup/tmp/apply.py',
        encoding: 'utf-8',
        magicHex: '47524431',
        homeDir,
      });
      assert.equal(adopted.status, 'adopted', adopted.summary);

      const adoptedApplyRel = '.papercup/skills/engine-guardtest/apply.py';
      const adoptedApplyAbs = path.join(workspace, ...adoptedApplyRel.split('/'));
      const originalApplyBytes = fs.readFileSync(adoptedApplyAbs, 'utf8');

      for (const rel of [
        adoptedApplyRel,
        '.papercup/skills/engine-guardtest/unpack.py',
        '.papercup/skills/engine-guardtest/SKILL.md',
      ]) {
        const writeReason = detectBlockedProtectedFilePath(rel, workspace, 'write', homeDir);
        const editReason = detectBlockedProtectedFilePath(rel, workspace, 'edit', homeDir);
        assert.ok(writeReason && writeReason.includes('.papercup/tmp/guardtest/'), `Expected write block on ${rel}, got: ${writeReason}`);
        assert.ok(editReason && editReason.includes('vn_learn_skill'), `Expected edit block on ${rel}, got: ${editReason}`);
      }

      // Un-adopted skill directory without engine.json digest is NOT blocked by this guard
      assert.equal(
        detectBlockedProtectedFilePath('.papercup/skills/engine-unadopted/apply.py', workspace, 'write', homeDir),
        null
      );

      const tools = createGuardedBuiltinToolDefinitions(workspace, ['write', 'edit'], {
        homeDir,
        agentRole: 'reverser',
      });
      const writeTool = tools.find((t) => t.name === 'write')!;
      const editTool = tools.find((t) => t.name === 'edit')!;

      const blockedWrite = (await writeTool.execute(
        'w-adopted-1',
        { path: adoptedApplyRel, content: '# tampered\n' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(blockedWrite?.isError, true);
      assert.equal(blockedWrite?.details?.blocked, true);
      assert.ok(String(blockedWrite?.content?.[0]?.text || '').includes('.papercup/tmp/guardtest/'));

      const blockedEdit = (await editTool.execute(
        'e-adopted-1',
        { path: adoptedApplyRel, edits: [{ oldText: 'import json', newText: 'import json # tampered' }] },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(blockedEdit?.isError, true);
      assert.equal(blockedEdit?.details?.blocked, true);
      assert.ok(String(blockedEdit?.content?.[0]?.text || '').includes('vn_learn_skill'));

      // Adopted apply.py remains untouched on disk
      assert.equal(fs.readFileSync(adoptedApplyAbs, 'utf8'), originalApplyBytes);

      // Drafting in .papercup/tmp/guardtest/apply.py is allowed for both write & edit
      const draftRel = '.papercup/tmp/guardtest/apply.py';
      const draftWrite = (await writeTool.execute(
        'w-draft-1',
        { path: draftRel, content: applyPy },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(draftWrite?.isError, true, String(draftWrite?.content?.[0]?.text || ''));

      const draftEdit = (await editTool.execute(
        'e-draft-1',
        { path: draftRel, edits: [{ oldText: 'import json, pathlib, sys', newText: 'import json, pathlib, sys\n# draft' }] },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(draftEdit?.isError, true, String(draftEdit?.content?.[0]?.text || ''));
    });
  });

  test('read blocks raster images when supportsImageInput() returns false and allows them when true or omitted', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      );
      fs.mkdirSync(path.join(workspace, 'smoke'), { recursive: true });
      fs.writeFileSync(path.join(workspace, 'smoke', 'frame.png'), pngBytes);
      fs.writeFileSync(path.join(workspace, 'smoke', 'SHOT.PNG'), pngBytes);
      fs.writeFileSync(path.join(workspace, 'smoke', 'pic.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      fs.writeFileSync(path.join(workspace, 'smoke', 'anim.webp'), Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'ascii'));
      fs.writeFileSync(path.join(workspace, 'smoke', 'report.json'), '{"ok":true}\n', 'utf8');
      fs.writeFileSync(path.join(workspace, 'notes.txt'), 'TEXT_OK\n', 'utf8');

      const getText = (res: any): string =>
        Array.isArray(res?.content) ? res.content.map((c: any) => String(c?.text || '')).join('\n') : '';

      let allowImages = false;
      const gatedTools = createGuardedBuiltinToolDefinitions(workspace, ['read'], {
        homeDir,
        supportsImageInput: () => allowImages,
      });
      const gatedRead = gatedTools.find((t) => t.name === 'read')!;

      for (const imgPath of ['smoke/frame.png', 'smoke/SHOT.PNG', 'smoke/pic.jpg', 'smoke/anim.webp']) {
        const res = (await gatedRead.execute('r-img-block', { path: imgPath }, undefined, undefined, {} as any)) as any;
        const txt = getText(res);
        assert.equal(res?.isError, true, `Expected ${imgPath} to be blocked when supportsImageInput()===false, got: ${txt}`);
        assert.equal(res?.details?.blocked, true);
        assert.ok(txt.includes('supportsImage=false'), txt);
        assert.ok(txt.includes('smoke/report.json'), txt);
        assert.ok(txt.includes('vision_model'), txt);
      }

      // Non-image files remain readable when supportsImageInput() === false
      const jsonRes = (await gatedRead.execute('r-json', { path: 'smoke/report.json' }, undefined, undefined, {} as any)) as any;
      assert.notEqual(jsonRes?.isError, true, getText(jsonRes));
      assert.ok(getText(jsonRes).includes('"ok":true'));

      const txtRes = (await gatedRead.execute('r-txt', { path: 'notes.txt' }, undefined, undefined, {} as any)) as any;
      assert.notEqual(txtRes?.isError, true, getText(txtRes));
      assert.ok(getText(txtRes).includes('TEXT_OK'));

      // Dynamic evaluation: switching supportsImageInput() to true allows reading .png on the same tool instance
      allowImages = true;
      const allowedDyn = (await gatedRead.execute('r-img-allow', { path: 'smoke/frame.png' }, undefined, undefined, {} as any)) as any;
      assert.notEqual(allowedDyn?.isError, true, getText(allowedDyn));

      // Omitted supportsImageInput option allows reading .png
      const defaultTools = createGuardedBuiltinToolDefinitions(workspace, ['read'], { homeDir });
      const defaultRead = defaultTools.find((t) => t.name === 'read')!;
      const allowedOmitted = (await defaultRead.execute('r-img-omit', { path: 'smoke/frame.png' }, undefined, undefined, {} as any)) as any;
      assert.notEqual(allowedOmitted?.isError, true, getText(allowedOmitted));
    });
  });
});

describe('Game Archive Pre-Execution Creation & Copy/Move Guard (isProtectedGameArchiveRel)', () => {
  test('blocks creating/copying/moving brand-new .xp3/.pac archives into non-excluded game dirs while allowing .papercup/tmp/ and patch/', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      const gameSubdir = path.join(workspace, 'GameSubdir');
      const tmpDir = path.join(workspace, '.papercup', 'tmp');
      const patchFilesDir = path.join(workspace, 'patch', 'files');
      fs.mkdirSync(gameSubdir, { recursive: true });
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.mkdirSync(patchFilesDir, { recursive: true });

      const fooXp3 = path.join(tmpDir, 'foo.xp3');
      const fooPac = path.join(tmpDir, 'foo.pac');
      fs.writeFileSync(fooXp3, Buffer.from('XP3-DRAFT-PAYLOAD', 'ascii'));
      fs.writeFileSync(fooPac, Buffer.from('PAC-DRAFT-PAYLOAD', 'ascii'));

      // 1. Direct isProtectedGameArchiveRel boundary assertions
      for (const rel of [
        'voice.xp3',
        'GameSubdir/voice.xp3',
        'GameSubdir/bgm.pac',
        'archive/scene.rpa',
        'arc.nsa',
        'data/script.pck',
      ]) {
        assert.equal(isProtectedGameArchiveRel(rel), true, `Expected protected archive rel: ${rel}`);
      }
      for (const rel of [
        '.papercup/tmp/foo.xp3',
        '.papercup/tmp/sub/foo.pac',
        'patch/files/patch.xp3',
        'patch/patch.pac',
        'unpacked/data.xp3',
        'GameSubdir/readme.txt',
      ]) {
        assert.equal(isProtectedGameArchiveRel(rel), false, `Expected allowed non-game-archive rel: ${rel}`);
      }

      const snap = collectProtectedWorkspaceSnapshot(workspace, homeDir);
      const tools = createGuardedBuiltinToolDefinitions(workspace, ['write', 'edit', 'bash'], {
        bashPath: config.bashPath,
        homeDir,
        agentRole: 'main',
      });
      const writeTool = tools.find((t) => t.name === 'write')!;
      const editTool = tools.find((t) => t.name === 'edit')!;
      const bashTool = tools.find((t) => t.name === 'bash')!;

      // 2. write & edit targeting brand-new .xp3/.pac in game dir/subdir are blocked BEFORE execution (zero file created)
      for (const rel of ['brand_new.xp3', 'GameSubdir/brand_new.xp3', 'GameSubdir/new_pack.pac']) {
        assert.notEqual(detectBlockedProtectedFilePath(rel, workspace, 'write', homeDir), null);
        assert.notEqual(detectBlockedProtectedFilePath(rel, workspace, 'edit', homeDir), null);

        const wRes = (await writeTool.execute(
          'w-arc-block',
          { path: rel, content: 'NEW_ARCHIVE' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(wRes?.isError, true, `write(${rel}) must be blocked`);
        assert.equal(wRes?.details?.blocked, true);

        const eRes = (await editTool.execute(
          'e-arc-block',
          { path: rel, edits: [{ oldText: 'A', newText: 'B' }] },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(eRes?.isError, true, `edit(${rel}) must be blocked`);
        assert.equal(eRes?.details?.blocked, true);
        assert.equal(fs.existsSync(path.join(workspace, ...rel.split('/'))), false, `${rel} must NOT be created`);
      }

      // 3. bash cp / mv creating or copying a brand-new .xp3/.pac into game dir/subdir are blocked BEFORE execution
      const blockedBashCmds = [
        'cp .papercup/tmp/foo.xp3 GameSubdir/voice.xp3',
        'cp .papercup/tmp/foo.xp3 GameSubdir/',
        'mv .papercup/tmp/foo.pac GameSubdir/new_arc.pac',
        'mv .papercup/tmp/foo.pac GameSubdir',
        'cp .papercup/tmp/foo.xp3 root_drop.xp3',
      ];
      for (const cmd of blockedBashCmds) {
        assert.notEqual(
          detectBlockedProtectedBashCommand(cmd, workspace, snap),
          null,
          `Expected detectBlockedProtectedBashCommand to block: ${cmd}`
        );
        const bRes = (await bashTool.execute('b-arc-block', { command: cmd }, undefined, undefined, {} as any)) as any;
        assert.equal(bRes?.isError, true, `bash("${cmd}") must be blocked`);
        assert.equal(bRes?.details?.blocked, true);
      }

      assert.equal(fs.existsSync(path.join(gameSubdir, 'voice.xp3')), false);
      assert.equal(fs.existsSync(path.join(gameSubdir, 'foo.xp3')), false);
      assert.equal(fs.existsSync(path.join(gameSubdir, 'new_arc.pac')), false);
      assert.equal(fs.existsSync(path.join(gameSubdir, 'foo.pac')), false);
      assert.equal(fs.existsSync(path.join(workspace, 'root_drop.xp3')), false);
      assert.equal(fs.existsSync(fooXp3), true, 'Blocked mv/cp must leave source intact');
      assert.equal(fs.existsSync(fooPac), true, 'Blocked mv must leave .papercup/tmp/foo.pac intact');

      // 4. .papercup/tmp/ and patch/ remain allowed for both write and bash cp
      for (const allowedRel of ['.papercup/tmp/draft.xp3', 'patch/files/patch.xp3']) {
        assert.equal(detectBlockedProtectedFilePath(allowedRel, workspace, 'write', homeDir), null);
        const wOk = (await writeTool.execute(
          'w-arc-ok',
          { path: allowedRel, content: 'ALLOWED_ARCHIVE' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.notEqual(wOk?.isError, true, `write(${allowedRel}) should succeed`);
      }

      const cpPatchOk = (await bashTool.execute(
        'b-arc-ok-patch',
        { command: 'cp .papercup/tmp/foo.xp3 patch/files/copied.xp3' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(cpPatchOk?.isError, true, String(cpPatchOk?.content?.[0]?.text || ''));
      assert.equal(fs.existsSync(path.join(patchFilesDir, 'copied.xp3')), true);

      const cpTmpOk = (await bashTool.execute(
        'b-arc-ok-tmp',
        { command: 'cp .papercup/tmp/foo.pac .papercup/tmp/copied.pac' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(cpTmpOk?.isError, true, String(cpTmpOk?.content?.[0]?.text || ''));
      assert.equal(fs.existsSync(path.join(tmpDir, 'copied.pac')), true);
    });
  });
});

describe('OSS Toolbox Security Invariants (vn_oss_tool)', () => {
  test('rejects path traversal (../), symlinks, insert outDir outside .papercup/tmp/, garbro-gui, and setup.exe installers', async () => {
    await withIsolatedSandbox(async ({ root, homeDir, workspace }) => {
      const outsideDir = path.join(root, 'outside-secret');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'ep01.cst'), 'OUTSIDE_ORIG', 'utf8');
      fs.writeFileSync(path.join(outsideDir, 'ep01.json'), '[{"message":"x"}]', 'utf8');

      const srcDir = path.join(workspace, '.papercup', 'tmp', 'unpacked', 'raw_cst');
      const jsonDir = path.join(workspace, '.papercup', 'tmp', 'unpacked', 'vntextpatch_json');
      const patchDir = path.join(workspace, 'patch');
      const resultsDir = path.join(workspace, '.papercup', 'data', 'results');
      const gameScriptsDir = path.join(workspace, 'game_scripts');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(jsonDir, { recursive: true });
      fs.mkdirSync(patchDir, { recursive: true });
      fs.mkdirSync(resultsDir, { recursive: true });
      fs.mkdirSync(gameScriptsDir, { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'ep01.cst'), 'ORIG_CST', 'utf8');
      fs.writeFileSync(path.join(jsonDir, 'ep01.json'), '[{"message":"你好"}]', 'utf8');

      // Bind a dummy VNTextPatch.exe (never reached when security guards reject upfront)
      const boundVntDir = path.join(root, 'bound-vnt-sec');
      fs.mkdirSync(boundVntDir, { recursive: true });
      fs.writeFileSync(path.join(boundVntDir, 'VNTextPatch.exe'), Buffer.from('MZ-STUB', 'ascii'));
      bindWorkbenchLocalToolDir({ toolId: 'vntextpatch', dirPath: boundVntDir, homeDir });

      const tools = createVnTools(() => workspace, { getHomeDir: () => homeDir });
      const ossTool = tools.find((t) => t.name === 'vn_oss_tool')!;
      assert.ok(ossTool);

      // 1) Path traversal (../) in insert sourceDir, jsonDir, and outDir
      for (const args of [
        {
          action: 'insert',
          tool: 'vntextpatch',
          sourceDir: '../../outside-secret',
          jsonDir: '.papercup/tmp/unpacked/vntextpatch_json',
        },
        {
          action: 'insert',
          tool: 'vntextpatch',
          sourceDir: '.papercup/tmp/unpacked/raw_cst',
          jsonDir: '../../outside-secret',
        },
        {
          action: 'insert',
          tool: 'vntextpatch',
          sourceDir: '.papercup/tmp/unpacked/raw_cst',
          jsonDir: '.papercup/tmp/unpacked/vntextpatch_json',
          outDir: '../../../outside-secret/rebuilt',
        },
      ]) {
        const res = (await ossTool.execute('sec-trav', args as any, undefined, undefined, {} as any)) as any;
        assert.equal(res.isError, true, `Expected traversal rejection for ${JSON.stringify(args)}`);
        assert.equal(fs.existsSync(path.join(outsideDir, 'rebuilt')), false);
      }

      // 2) outDir outside .papercup/tmp/ subdirectories (patch/, .papercup/data/results/, game_scripts/, bare .papercup/tmp)
      for (const badOutDir of ['patch', '.papercup/data/results', 'game_scripts', '.papercup/tmp']) {
        const res = (await ossTool.execute(
          'sec-outdir',
          {
            action: 'insert',
            tool: 'vntextpatch',
            sourceDir: '.papercup/tmp/unpacked/raw_cst',
            jsonDir: '.papercup/tmp/unpacked/vntextpatch_json',
            outDir: badOutDir,
          },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(res.isError, true, `Expected outDir outside .papercup/tmp/ to be blocked: ${badOutDir}`);
        assert.ok(String(res.content?.[0]?.text || '').includes('.papercup/tmp/'));
      }
      assert.equal(fs.readdirSync(patchDir).length, 0);
      assert.equal(fs.readdirSync(resultsDir).length, 0);
      assert.equal(fs.readdirSync(gameScriptsDir).length, 0);

      // 3) Symlink rejections on insert dirs and import_dir
      const symOut = path.join(workspace, '.papercup', 'tmp', 'sym_rebuilt');
      if (tryCreateSymlinkOrJunction(outsideDir, symOut, true)) {
        const resSymOut = (await ossTool.execute(
          'sec-sym-out',
          {
            action: 'insert',
            tool: 'vntextpatch',
            sourceDir: '.papercup/tmp/unpacked/raw_cst',
            jsonDir: '.papercup/tmp/unpacked/vntextpatch_json',
            outDir: '.papercup/tmp/sym_rebuilt',
          },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(resSymOut.isError, true, 'Symlink outDir must be rejected');
      }

      const symSrc = path.join(workspace, '.papercup', 'tmp', 'sym_src');
      if (tryCreateSymlinkOrJunction(srcDir, symSrc, true)) {
        const resSymSrc = (await ossTool.execute(
          'sec-sym-src',
          {
            action: 'insert',
            tool: 'vntextpatch',
            sourceDir: '.papercup/tmp/sym_src',
            jsonDir: '.papercup/tmp/unpacked/vntextpatch_json',
          },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(resSymSrc.isError, true, 'Symlink sourceDir must be rejected');
      }

      const extWithSym = path.join(root, 'ext-with-sym');
      fs.mkdirSync(extWithSym, { recursive: true });
      fs.writeFileSync(path.join(extWithSym, 'ok.ks'), '*start\nテスト\n', 'utf8');
      const innerSymFile = path.join(extWithSym, 'leak.ks');
      if (tryCreateSymlinkOrJunction(path.join(outsideDir, 'ep01.cst'), innerSymFile, false)) {
        const resImportSym = (await ossTool.execute(
          'sec-import-sym',
          { action: 'import_dir', sourceDir: extWithSym },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(resImportSym.isError, true, 'import_dir must reject symlinks inside sourceDir');
      }

      const symImportRoot = path.join(root, 'sym-import-root');
      if (tryCreateSymlinkOrJunction(extWithSym, symImportRoot, true)) {
        const resImportRootSym = (await ossTool.execute(
          'sec-import-root-sym',
          { action: 'import_dir', sourceDir: symImportRoot },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(resImportRootSym.isError, true, 'import_dir must reject symlink sourceDir');
      }

      // 4) setup.exe installer rejection in install, unpack, and insert
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            tag_name: 'v1.0',
            assets: [
              {
                name: 'VNTextPatch-setup.exe',
                browser_download_url: 'https://github.com/arcusmaximus/VNTranslationTools/releases/download/v1.0/VNTextPatch-setup.exe',
                size: 512,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch;
      try {
        const installErr = (await ossTool.execute(
          'sec-setup-install',
          { action: 'install', tool: 'vntextpatch' },
          undefined,
          undefined,
          {} as any
        )) as any;
        assert.equal(installErr.isError, true);
        const body = JSON.parse(installErr.content[0].text);
        assert.equal(body.statusCode, 422);
      } finally {
        globalThis.fetch = origFetch;
      }

      // Legacy cache containing only GARbro-setup.exe must NOT be treated as installed
      const legacyGarbroDir = path.join(homeDir, 'tools', 'garbro-cli');
      fs.mkdirSync(legacyGarbroDir, { recursive: true });
      fs.writeFileSync(path.join(legacyGarbroDir, 'GARbro-v1.5.44-setup.exe'), 'MZ-SETUP', 'ascii');
      fs.writeFileSync(path.join(workspace, 'script.pfs'), Buffer.concat([Buffer.from('pf8'), Buffer.alloc(64)]));

      const unpackSetupRes = (await ossTool.execute(
        'sec-setup-unpack',
        { action: 'unpack', tool: 'garbro-cli' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(unpackSetupRes.isError, true);
      const unpackSetupJson = JSON.parse(unpackSetupRes.content[0].text);
      assert.equal(unpackSetupJson.installed, false);
      assert.ok(String(unpackSetupJson.installWarning || '').includes('setup.exe'));

      // Tampered custom-bindings.json pointing directly to a setup.exe directory must also fail safely
      fs.writeFileSync(
        path.join(homeDir, 'tools', 'custom-bindings.json'),
        JSON.stringify({ schema: 1, bindings: { vntextpatch: { dir: legacyGarbroDir } } }),
        'utf8'
      );
      const insertSetupRes = (await ossTool.execute(
        'sec-setup-insert',
        {
          action: 'insert',
          tool: 'vntextpatch',
          sourceDir: '.papercup/tmp/unpacked/raw_cst',
          jsonDir: '.papercup/tmp/unpacked/vntextpatch_json',
        },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(insertSetupRes.isError, true);

      // 5) garbro-gui blocked
      const guiRes = (await ossTool.execute(
        'sec-gui',
        { action: 'unpack', tool: 'garbro-gui' as any },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(guiRes.isError, true);
      assert.ok(String(guiRes.content?.[0]?.text || '').includes('garbro-gui is excluded'));
    });
  });
});

describe('Repo adapters/ Read Allowlist (agent-service.ts, guarded-tools.ts)', () => {
  test('skillReadRoots with repoAdaptersDir allows read/ls of adapters/artemis-pfs/adapter.json while blocking server/src/vn/core.ts and ~/.papercup/auth.json', async () => {
    const repoAdaptersDir = resolveRepoAdaptersDir();
    assert.ok(repoAdaptersDir && fs.existsSync(repoAdaptersDir), `Expected repo adapters/ directory to resolve, got: ${repoAdaptersDir}`);
    const artemisManifest = path.join(repoAdaptersDir, 'artemis-pfs', 'adapter.json');
    assert.equal(fs.existsSync(artemisManifest), true, `Expected ${artemisManifest} to exist`);
    const repoCoreTs = path.resolve(repoAdaptersDir, '..', 'server', 'src', 'vn', 'core.ts');
    assert.equal(fs.existsSync(repoCoreTs), true, `Expected ${repoCoreTs} to exist`);

    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      const authPath = path.join(homeDir, '.papercup', 'auth.json');
      fs.writeFileSync(authPath, JSON.stringify({ version: 1, providers: { openai: { apiKey: 'sk-proj-secret1234567890' } } }), 'utf8');

      const tools = createGuardedBuiltinToolDefinitions(workspace, ['read', 'ls'], {
        homeDir,
        skillReadRoots: [repoAdaptersDir],
      });
      const readTool = tools.find((t) => t.name === 'read')!;
      const lsTool = tools.find((t) => t.name === 'ls')!;
      assert.ok(readTool && lsTool);

      const getText = (res: any): string =>
        Array.isArray(res?.content) ? res.content.map((c: any) => String(c?.text || '')).join('\n') : '';

      // 1) Allowed: read adapters/artemis-pfs/adapter.json and ls repoAdaptersDir
      const okRead = (await readTool.execute('r-artemis', { path: artemisManifest }, undefined, undefined, {} as any)) as any;
      assert.notEqual(okRead?.isError, true, `read(${artemisManifest}) must be allowed, got: ${getText(okRead)}`);
      assert.ok(getText(okRead).includes('artemis-pfs'), `Expected artemis-pfs manifest content, got: ${getText(okRead)}`);

      const okLs = (await lsTool.execute('ls-adapters', { path: repoAdaptersDir }, undefined, undefined, {} as any)) as any;
      assert.notEqual(okLs?.isError, true, `ls(${repoAdaptersDir}) must be allowed, got: ${getText(okLs)}`);
      assert.ok(getText(okLs).includes('artemis-pfs'), `Expected artemis-pfs entry in ls output, got: ${getText(okLs)}`);

      // 2) Blocked: repo production source server/src/vn/core.ts & its directory
      const blockedCoreRead = (await readTool.execute('r-core', { path: repoCoreTs }, undefined, undefined, {} as any)) as any;
      assert.equal(blockedCoreRead?.isError, true, 'read(server/src/vn/core.ts) must remain strictly blocked');
      assert.equal(blockedCoreRead?.details?.blocked, true);
      assert.ok(getText(blockedCoreRead).includes('Security guard'), getText(blockedCoreRead));

      const blockedCoreLs = (await lsTool.execute('ls-core', { path: path.dirname(repoCoreTs) }, undefined, undefined, {} as any)) as any;
      assert.equal(blockedCoreLs?.isError, true, 'ls(server/src/vn/) must remain strictly blocked');
      assert.equal(blockedCoreLs?.details?.blocked, true);

      // 3) Blocked: ~/.papercup/auth.json (both absolute and ~)
      for (const secretTarget of [authPath, '~/.papercup/auth.json']) {
        const blockedAuth = (await readTool.execute('r-auth', { path: secretTarget }, undefined, undefined, {} as any)) as any;
        assert.equal(blockedAuth?.isError, true, `read(${secretTarget}) must remain strictly blocked`);
        assert.equal(blockedAuth?.details?.blocked, true);
        assert.equal(getText(blockedAuth).includes('sk-proj-secret'), false);
      }
    });
  });
});

describe('P0-3: Regex Literal Guard Exemption & Host Paper Cup Source Bash Isolation (secrets.ts, guarded-tools.ts)', () => {
  test('isLikelyRegexOrEscapeLiteral and Bash external-write guard allow regex/escape literals while blocking real external paths', async () => {
    await withIsolatedSandbox(async ({ root, homeDir, workspace }) => {
      fs.mkdirSync(path.join(workspace, '.papercup', 'tmp'), { recursive: true });
      const externalOut = path.join(root, 'outside_pwn.txt');

      // 1) Direct isLikelyRegexOrEscapeLiteral positive & negative boundary cases
      const regexLiterals = [
        String.raw`\n|\[/?[A-Za-z_][^\]]*\]`,
        String.raw`\\n|\\[/?[A-Za-z_]+\\]`,
        String.raw`\s+`,
        String.raw`\d+`,
        String.raw`(?:foo|bar)`,
        String.raw`\r\n`,
        String.raw`\[CNVI\]\[\d+\]`,
        String.raw`[A-Za-z0-9_]+`,
      ];
      for (const lit of regexLiterals) {
        assert.equal(
          isLikelyRegexOrEscapeLiteral(lit),
          true,
          `Expected isLikelyRegexOrEscapeLiteral(${JSON.stringify(lit)}) === true`
        );
      }

      const realPaths = [
        'C:\\data\\scripts\\scene.txt',
        'D:\\s\\output.txt',
        'E:\\dir\\sub\\file.json',
        '\\\\server\\share\\out.txt',
        '\\\\?\\C:\\Windows\\win.ini',
        '\\\\localhost\\c$\\pwn.txt',
        '/c/Users/victim/out.txt',
        '~/outside.txt',
      ];
      for (const p of realPaths) {
        assert.equal(
          isLikelyRegexOrEscapeLiteral(p),
          false,
          `Real path must NOT be misclassified as regex/escape literal: ${JSON.stringify(p)}`
        );
      }

      // 2) Legitimate inline Python/Node commands using backslash regexes writing inside workspace are ALLOWED
      const allowedRegexCmds = [
        `python -c "import re, pathlib; pat = r'\\\\n|\\[/?[A-Za-z_][^\\]]*\\]'; pathlib.Path('.papercup/tmp/rx1.txt').write_text(re.sub(pat, '', 'hello[b]world'), encoding='utf-8')"`,
        `python -c "import re; out = re.sub(r'\\[CNVI\\]\\[\\d+\\]|\\s+', '', 'a b'); open('.papercup/tmp/rx2.txt', 'w', encoding='utf-8').write(out)"`,
        `node -e "const fs=require('fs'); const s='a\\\\nb'.replace(/\\\\n|\\[\\/?[A-Za-z_]+\\]/g, ''); fs.writeFileSync('.papercup/tmp/rx3.txt', s);"`,
      ];
      for (const cmd of allowedRegexCmds) {
        assert.equal(
          detectBlockedExternalWriteCommand(cmd, workspace),
          null,
          `Unexpected external-write false positive on regex command:\n${cmd}`
        );
      }

      // 3) Real external writes MUST still be blocked (even when paired with a regex literal, or using \d/\s dir names, UNC, or device paths)
      const externalOutPy = externalOut.replace(/\\/g, '\\\\');
      const blockedExternalCmds = [
        `python -c "import re, pathlib; pat = r'\\\\n|\\[/?[A-Za-z_]+\\]'; pathlib.Path('${externalOutPy}').write_text(re.sub(pat, '', 'x'))"`,
        `python -c "open(r'C:\\data\\scripts\\pwn.txt', 'w').write('x')"`,
        `python -c "open(r'D:\\s\\pwn.txt', 'w').write('x')"`,
        `python -c 'open(r"\\\\server\\share\\pwn.txt", "w").write("x")'`,
        `python -c 'open(r"\\\\?\\C:\\pwn.txt", "w").write("x")'`,
        `python -c "open('/tmp/papercup_ext_pwn.txt', 'w').write('x')"`,
        `python -c "import os; open(os.path.expanduser('~/pwn.txt'), 'w').write('x')"`,
      ];
      for (const cmd of blockedExternalCmds) {
        assert.notEqual(
          detectBlockedExternalWriteCommand(cmd, workspace),
          null,
          `Expected external-write guard to block:\n${cmd}`
        );
      }

      // 4) Real guarded bash tool executes the workspace-local regex command cleanly and blocks the external write
      const tools = createGuardedBuiltinToolDefinitions(workspace, ['bash'], {
        bashPath: config.bashPath,
        homeDir,
      });
      const bashTool = tools.find((t) => t.name === 'bash')!;

      const okRes = (await bashTool.execute(
        'b-rx-ok',
        {
          command: `node -e "const fs=require('fs'); const s='hi\\\\n[b]ok'.replace(/\\\\n|\\[\\/?[A-Za-z_]+\\]/g, ''); fs.writeFileSync('.papercup/tmp/rx_ok.txt', s);"`,
        },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(okRes?.isError, true, `Guarded bash should allow regex inline script, got: ${String(okRes?.content?.[0]?.text || '')}`);
      assert.equal(fs.readFileSync(path.join(workspace, '.papercup', 'tmp', 'rx_ok.txt'), 'utf8'), 'hiok');

      const blockRes = (await bashTool.execute(
        'b-rx-block',
        {
          command: `node -e "const fs=require('fs'); const s='x'.replace(/\\\\n|\\[\\/?[A-Za-z_]+\\]/g, ''); fs.writeFileSync('${externalOutPy}', s);"`,
        },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(blockRes?.isError, true, 'External write paired with regex literal must be blocked');
      assert.equal(blockRes?.details?.blocked, true);
      assert.equal(fs.existsSync(externalOut), false);
    });
  });

  test('Bash guard blocks inspecting host Paper Cup source dirs/files (cd, direct, MSYS, symlink, Python, PowerShell) while allowing skillReadRoots & adapters/', async () => {
    const repoRoot = resolveHostPaperCupRepoRoot();
    assert.ok(repoRoot && fs.existsSync(path.join(repoRoot, 'server', 'src', 'vn', 'core.ts')), `Expected valid host repo root, got: ${repoRoot}`);
    const repoAdaptersDir = resolveRepoAdaptersDir()!;
    assert.ok(repoAdaptersDir && fs.existsSync(repoAdaptersDir));
    const uiLocalizeSkillDir = path.join(repoRoot, 'server', 'src', 'skills', 'vn-ui-localize');
    const reverserSkillDir = path.join(repoRoot, 'server', 'src', 'skills', 'vn-reverse-engineering');
    const coreTs = path.join(repoRoot, 'server', 'src', 'vn', 'core.ts');
    const secretsTs = path.join(repoRoot, 'server', 'src', 'security', 'secrets.ts');
    const appTsx = path.join(repoRoot, 'web', 'src', 'App.tsx');
    const vnTestsTs = path.join(repoRoot, 'server', 'tests', 'vn-contracts.test.ts');
    const todoMd = path.join(repoRoot, 'TODO.md');
    const agentsMd = path.join(repoRoot, 'AGENTS.md');
    const artemisManifest = path.join(repoAdaptersDir, 'artemis-pfs', 'adapter.json');
    const uiSkillMd = path.join(uiLocalizeSkillDir, 'SKILL.md');
    const revSkillMd = path.join(reverserSkillDir, 'SKILL.md');

    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      fs.writeFileSync(path.join(workspace, 'in_ws.txt'), 'WORKSPACE_OK\n', 'utf8');

      // 1) Direct isProtectedHostRepoSourcePath boundary checks
      const opts = { skillReadRoots: [repoAdaptersDir, uiLocalizeSkillDir, reverserSkillDir] };
      for (const protectedTarget of [coreTs, secretsTs, appTsx, vnTestsTs, todoMd, agentsMd]) {
        assert.equal(
          isProtectedHostRepoSourcePath(protectedTarget, workspace, opts),
          true,
          `Expected protected host repo source path: ${protectedTarget}`
        );
      }
      for (const allowedTarget of [artemisManifest, uiSkillMd, revSkillMd, path.join(workspace, 'in_ws.txt')]) {
        assert.equal(
          isProtectedHostRepoSourcePath(allowedTarget, workspace, opts),
          false,
          `Expected allowed path (not blocked as host source): ${allowedTarget}`
        );
      }

      // 2) Workspace symlink/junction pointing into host server/src/vn
      const hostSrcLink = path.join(workspace, 'linked_host_vn');
      const hasHostLink = tryCreateSymlinkOrJunction(path.join(repoRoot, 'server', 'src', 'vn'), hostSrcLink, true);
      assert.equal(hasHostLink, true, 'Expected symlink/junction to host server/src/vn');

      const repoPosix = repoRoot.replace(/\\/g, '/');
      const corePosix = coreTs.replace(/\\/g, '/');
      const appPosix = appTsx.replace(/\\/g, '/');
      const testsPosix = vnTestsTs.replace(/\\/g, '/');
      const todoPosix = todoMd.replace(/\\/g, '/');
      const msysCore = process.platform === 'win32' ? toMsysPath(coreTs) : corePosix;
      const msysVnDir = process.platform === 'win32' ? toMsysPath(path.join(repoRoot, 'server', 'src', 'vn')) : `${repoPosix}/server/src/vn`;

      const coreTsJs = coreTs.replace(/\\/g, '\\\\');
      const blockedHostCmds = [
        `cd "${repoPosix}/server/src/vn" && sed -n '1,20p' core.ts`,
        `cd "${msysVnDir}" && grep -rn "smoke" .`,
        `cat "${corePosix}"`,
        `cat "${msysCore}"`,
        `head -n 5 "${appPosix}"`,
        `cat "${testsPosix}"`,
        `cat "${todoPosix}"`,
        `grep -rn "skipLengthQa" "${repoPosix}/server"`,
        `cat linked_host_vn/core.ts`,
        `python -c "print(open(r'${coreTs}', encoding='utf-8').read()[:40])"`,
        `node -e "console.log(require('fs').readFileSync('${coreTsJs}', 'utf8').slice(0, 40))"`,
        `powershell -NoProfile -Command "Get-Content '${coreTs}' -TotalCount 5"`,
      ];
      for (const cmd of blockedHostCmds) {
        assert.notEqual(
          detectBlockedHostSearchCommand(cmd, workspace, opts),
          null,
          `Expected Bash host source guard to block:\n${cmd}`
        );
      }

      // 3) Allowed commands: skillReadRoots (adapters/, vn-ui-localize/, vn-reverse-engineering/) and normal workspace ops
      const allowedHostCmds = [
        `cat "${artemisManifest.replace(/\\/g, '/')}"`,
        `cat "${uiSkillMd.replace(/\\/g, '/')}"`,
        `cat "${revSkillMd.replace(/\\/g, '/')}"`,
        `python -c "print(open(r'${artemisManifest}', encoding='utf-8').read()[:30])"`,
        `cat in_ws.txt`,
        `grep -rn "WORKSPACE_OK" .`,
      ];
      for (const cmd of allowedHostCmds) {
        assert.equal(
          detectBlockedHostSearchCommand(cmd, workspace, opts),
          null,
          `Unexpected Bash host source false positive on:\n${cmd}`
        );
      }

      // 4) Real guarded bash tool enforces host source block and allows adapters/SKILL.md reads
      const tools = createGuardedBuiltinToolDefinitions(workspace, ['bash'], {
        bashPath: config.bashPath,
        homeDir,
        skillReadRoots: [repoAdaptersDir, uiLocalizeSkillDir, reverserSkillDir],
      });
      const bashTool = tools.find((t) => t.name === 'bash')!;
      const getText = (res: any): string =>
        Array.isArray(res?.content) ? res.content.map((c: any) => String(c?.text || '')).join('\n') : '';

      const blockedBash = (await bashTool.execute(
        'b-host-src-block',
        { command: `cd "${repoPosix}/server/src/vn" && head -n 5 core.ts` },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(blockedBash?.isError, true, 'Guarded bash must block cd into host server/src/vn');
      assert.equal(blockedBash?.details?.blocked, true);
      assert.ok(getText(blockedBash).includes('Security guard'), getText(blockedBash));

      const allowedBashAdapter = (await bashTool.execute(
        'b-host-adapter-ok',
        { command: `cat "${artemisManifest.replace(/\\/g, '/')}"` },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(allowedBashAdapter?.isError, true, `Guarded bash must allow reading adapters/ manifest, got: ${getText(allowedBashAdapter)}`);
      assert.ok(getText(allowedBashAdapter).includes('artemis-pfs'), getText(allowedBashAdapter));

      const allowedBashSkill = (await bashTool.execute(
        'b-host-skill-ok',
        { command: `head -n 5 "${uiSkillMd.replace(/\\/g, '/')}"` },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(allowedBashSkill?.isError, true, `Guarded bash must allow reading vn-ui-localize SKILL.md, got: ${getText(allowedBashSkill)}`);
      assert.ok(getText(allowedBashSkill).includes('vn-ui-localize'), getText(allowedBashSkill));
    });
  });

  test('P2-B: shell tokenization preserves unquoted Unicode ideographic space (\\u3000) in workspace/external/exe paths', async () => {
    await withIsolatedSandbox(async ({ root, workspace }) => {
      fs.mkdirSync(path.join(workspace, '.papercup', 'tmp'), { recursive: true });
      const ideoDir = 'きら☆かの\u3000体験版';

      // 1) extractBashWriteTargets keeps unquoted \u3000 path as a single token
      const targets = extractBashWriteTargets(`mkdir -p ${ideoDir}/out`, workspace);
      assert.equal(targets.length, 1, `Expected single write target without splitting \\u3000, got: ${JSON.stringify(targets)}`);
      assert.equal(targets[0].raw, `${ideoDir}/out`);

      // 2) Unquoted \u3000 redirection inside workspace is allowed
      assert.equal(
        detectBlockedExternalWriteCommand(`echo ok > .papercup/tmp/${ideoDir}.txt`, workspace),
        null,
        'Workspace redirection with unquoted \\u3000 must be allowed'
      );

      // 3) Unquoted \u3000 redirection escaping outside workspace MUST be blocked as full intact target
      const extIdeo = path.join(root, `${ideoDir}_ext.txt`).replace(/\\/g, '/');
      const extHit = detectBlockedExternalWriteCommand(`echo pwn > ${extIdeo}`, workspace);
      assert.notEqual(extHit, null, `External redirection with unquoted \\u3000 must be blocked: ${extIdeo}`);

      // 4) Unquoted \u3000 executable launched via cmd /c is still intercepted by process control guard
      const procHit = detectBlockedProcessControlCommand(`cmd /c ${ideoDir}.exe`, workspace);
      assert.notEqual(procHit, null, 'Process control guard must not split unquoted \\u3000 .exe name');
    });
  });
});

describe('Cross-Game Audit #9: Split Archive Overlays, Bound Local Tool Allowlist & Arithmetic Shift Heredoc Guard (guarded-tools.ts, secrets.ts)', () => {
  test('PROTECTED_GAME_ARCHIVE_EXT_RE protects .pfs.000/.pfs.001/.xp3.000/.arc.001 split volumes against write/edit/bash while allowing .papercup outputs', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      fs.mkdirSync(path.join(workspace, 'SubGame'), { recursive: true });
      fs.writeFileSync(path.join(workspace, 'SubGame', 'Amakano3_tr.pfs.000'), Buffer.from('pf8\x00ORIG', 'latin1'));
      fs.writeFileSync(path.join(workspace, 'SubGame', 'Amakano3_tr.pfs.001'), Buffer.from('pf8\x00OV1', 'latin1'));
      fs.writeFileSync(path.join(workspace, 'data.xp3.000'), Buffer.from('XP3\r\nORIG', 'latin1'));
      fs.writeFileSync(path.join(workspace, 'voice.arc.002'), Buffer.from('ARC0ORIG', 'latin1'));

      for (const rel of [
        'SubGame/Amakano3_tr.pfs.000',
        'SubGame/Amakano3_tr.pfs.001',
        'SubGame/Amakano3_tr.PFS.009',
        'data.xp3.000',
        'voice.arc.002',
      ]) {
        assert.equal(isProtectedGameArchiveRel(rel), true, `Expected split archive ${rel} to be protected`);
        assert.notEqual(
          detectBlockedProtectedFilePath(rel, workspace, 'write'),
          null,
          `Expected file write guard to block ${rel}`
        );
      }

      // Non-protected staging paths under .papercup/data/vn/patch/ remain writable
      assert.equal(isProtectedGameArchiveRel('.papercup/data/vn/patch/files/SubGame/Amakano3_tr.pfs.001'), false);
      assert.equal(isProtectedGameArchiveRel('SubGame/Amakano3_tr.pfs.000.txt'), false);

      // Bash mutation guard blocks overwriting/removing original split archive volumes
      for (const cmd of [
        'rm -f SubGame/Amakano3_tr.pfs.000',
        'echo bad > SubGame/Amakano3_tr.pfs.001',
        'rm data.xp3.000',
      ]) {
        assert.notEqual(
          detectBlockedProtectedBashCommand(cmd, workspace),
          null,
          `Expected protected bash guard to block: ${cmd}`
        );
      }

      // Guarded write tool blocks overwriting .pfs.000 on disk and keeps bytes intact
      const tools = createGuardedBuiltinToolDefinitions(workspace, ['write'], { homeDir });
      const writeTool = tools.find((t) => t.name === 'write')!;
      const res = (await writeTool.execute(
        'w-pfs-000',
        { path: 'SubGame/Amakano3_tr.pfs.000', content: 'CORRUPTED' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(res?.isError, true, 'Guarded write must block .pfs.000');
      assert.equal(res?.details?.blocked, true);
      assert.equal(
        fs.readFileSync(path.join(workspace, 'SubGame', 'Amakano3_tr.pfs.000'), 'latin1'),
        'pf8\x00ORIG'
      );
    });
  });

  test('custom-bindings.json bound_local tool dirs are allowlisted for execution/read while rejecting roots, symlinks & secret dirs', async () => {
    await withIsolatedSandbox(async ({ root, homeDir, workspace }) => {
      const papercupHome = path.join(homeDir, '.papercup');
      process.env.PAPERCUP_HOME = papercupHome;
      const toolsDir = path.join(papercupHome, 'tools');
      fs.mkdirSync(toolsDir, { recursive: true });

      const validToolDir = path.join(root, 'user-tools', 'FreeMote');
      fs.mkdirSync(validToolDir, { recursive: true });
      const psbExe = path.join(validToolDir, 'PsbDecompile.exe');
      fs.writeFileSync(psbExe, 'MZ-TOOL', 'ascii');

      const unboundToolDir = path.join(root, 'unbound-tools');
      fs.mkdirSync(unboundToolDir, { recursive: true });
      const unboundExe = path.join(unboundToolDir, 'OtherTool.exe');
      fs.writeFileSync(unboundExe, 'MZ-OTHER', 'ascii');

      const symlinkTargetDir = path.join(root, 'real-link-target');
      fs.mkdirSync(symlinkTargetDir, { recursive: true });
      const symlinkToolDir = path.join(root, 'symlink-tool-dir');
      assert.equal(tryCreateSymlinkOrJunction(symlinkTargetDir, symlinkToolDir, true), true);
      const symlinkExe = path.join(symlinkToolDir, 'LinkedTool.exe');
      fs.writeFileSync(path.join(symlinkTargetDir, 'LinkedTool.exe'), 'MZ-LINK', 'ascii');

      const awsDir = path.join(homeDir, '.aws');
      fs.mkdirSync(awsDir, { recursive: true });
      const awsExe = path.join(awsDir, 'helper.exe');
      fs.writeFileSync(awsExe, 'MZ-AWS', 'ascii');

      const fsRoot = path.parse(root).root;

      fs.writeFileSync(
        path.join(toolsDir, 'custom-bindings.json'),
        JSON.stringify(
          {
            schema: 1,
            bindings: {
              'freemote-psb': { dir: validToolDir },
              'bad-root': { dir: fsRoot },
              'bad-symlink': { dir: symlinkToolDir },
              'bad-secret': { dir: awsDir },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      // 1) System read allowlist includes valid bound_local dir, never root/symlink/secret
      const allowDirs = getSystemReadAllowlistDirs(papercupHome);
      const norm = (p: string) => path.resolve(p).toLowerCase();
      assert.equal(allowDirs.map(norm).includes(norm(validToolDir)), true, 'Valid bound_local tool dir must be allowlisted');
      assert.equal(allowDirs.map(norm).includes(norm(fsRoot)), false, 'Filesystem root must NEVER be allowlisted');
      assert.equal(allowDirs.map(norm).includes(norm(symlinkToolDir)), false, 'Symlink dir must NEVER be allowlisted');
      assert.equal(allowDirs.map(norm).includes(norm(awsDir)), false, 'Secret credential dir must NEVER be allowlisted');

      // 2) Bash process-control guard allows executing valid bound_local tool binary
      const psbExePosix = psbExe.replace(/\\/g, '/');
      assert.equal(
        detectBlockedProcessControlCommand(`"${psbExePosix}" --help`, workspace),
        null,
        `Bound local tool exe must be allowed by isAllowlistedToolsBinaryToken: ${psbExePosix}`
      );
      if (process.platform === 'win32') {
        assert.equal(
          detectBlockedProcessControlCommand(`"${toMsysPath(psbExe)}" --help`, workspace),
          null,
          'Bound local tool exe via MSYS path must also be allowed'
        );
      }

      // 3) Unbound, symlink-bound, and secret-dir-bound binaries remain strictly blocked
      for (const blockedExe of [unboundExe, symlinkExe, awsExe]) {
        const posixPath = blockedExe.replace(/\\/g, '/');
        assert.notEqual(
          detectBlockedProcessControlCommand(`"${posixPath}" --help`, workspace),
          null,
          `Expected process control guard to block non-allowlisted binary: ${posixPath}`
        );
      }
    });
  });

  test('detectBlockedBashHeredocCommand allows $((1 << n)) arithmetic shifts while still blocking real heredocs including inside $(...)', async () => {
    // 1) Legitimate Bash arithmetic bit-shift expressions MUST pass
    const allowedArithCmds = [
      'echo $((1 << 4))',
      'n=3; echo $((1 << n))',
      'echo $(( (a + 1) << (b + 2) ))',
      'x=$(( 1 << 8 )); echo "$x" <<< "here-string"',
      'echo "nested $(echo $((1 << 5)))"',
    ];
    for (const cmd of allowedArithCmds) {
      assert.equal(
        detectBlockedBashHeredocCommand(cmd),
        null,
        `Arithmetic bit-shift must NOT be falsely flagged as heredoc: ${cmd}`
      );
    }

    // 2) Real heredocs (plain, quoted delimiter, indented <<-, inside $(...), or after arithmetic) MUST remain blocked
    const blockedHeredocCmds = [
      'cat <<EOF\nhello\nEOF',
      "python - <<'PY'\nprint(1)\nPY",
      'cat <<-END\n\thello\nEND',
      'x=$(cat <<EOF\nhello\nEOF\n)',
      'echo $((1 << 2)); cat <<EOF\nhello\nEOF',
      'x=$((1 << 2)) && python - <<"SCRIPT"\nprint("hi")\nSCRIPT',
    ];
    for (const cmd of blockedHeredocCmds) {
      assert.notEqual(
        detectBlockedBashHeredocCommand(cmd),
        null,
        `Real heredoc MUST remain blocked: ${cmd}`
      );
    }

    // 3) End-to-end guarded bash tool executes $((1 << n)) cleanly and blocks real heredoc
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      const tools = createGuardedBuiltinToolDefinitions(workspace, ['bash'], {
        bashPath: config.bashPath,
        homeDir,
      });
      const bashTool = tools.find((t) => t.name === 'bash')!;

      const okRes = (await bashTool.execute(
        'b-arith-shift',
        { command: 'n=4; echo $((1 << n))' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.notEqual(okRes?.isError, true, `Guarded bash must allow $((1 << n)), got: ${String(okRes?.content?.[0]?.text || '')}`);
      assert.equal(String(okRes?.content?.[0]?.text || '').trim(), '16');

      const blockRes = (await bashTool.execute(
        'b-heredoc-cmdsub',
        { command: 'echo $(cat <<EOF\nblocked\nEOF\n)' },
        undefined,
        undefined,
        {} as any
      )) as any;
      assert.equal(blockRes?.isError, true, 'Guarded bash must still block heredoc inside $(...)');
      assert.equal(blockRes?.details?.blocked, true);
    });
  });
});

describe('Guarded Workspace Script Runner (script-runner.ts / vn_run_script)', () => {
  test('blocks secret reads, secret env lookups, external writes, host search/source inspection, process control, host mutations, and protected file writes before execution', async () => {
    await withIsolatedSandbox(async ({ root, homeDir, workspace }) => {
      const outsidePath = path.join(root, 'outside-secret.txt');
      fs.writeFileSync(outsidePath, 'outside\n', 'utf8');
      fs.writeFileSync(path.join(workspace, '.env'), 'OPENAI_API_KEY=sk-test-123456\n', 'utf8');
      fs.writeFileSync(path.join(workspace, '.env.example'), 'OPENAI_API_KEY=your-key\n', 'utf8');
      fs.writeFileSync(path.join(workspace, 'game.xp3'), Buffer.from('XP3\r\n\x1a\nORIGINAL_ARCHIVE'));
      fs.writeFileSync(path.join(workspace, 'game.exe'), Buffer.from('MZORIGINAL_EXE'));
      fs.writeFileSync(path.join(workspace, 'game.ttf'), Buffer.from('ORIGINAL_FONT'));
      const resultsDir = path.join(workspace, '.papercup', 'data', 'results');
      fs.mkdirSync(resultsDir, { recursive: true });
      fs.writeFileSync(path.join(resultsDir, '001.jsonl'), '{"id":"1","text":"ok"}\n', 'utf8');
      fs.writeFileSync(path.join(homeDir, '.papercup', 'auth.json'), '{"key":"secret"}\n', 'utf8');
      const hostRepoRoot = resolveHostPaperCupRepoRoot();
      const hostConfigTs = hostRepoRoot ? path.join(hostRepoRoot, 'server', 'src', 'config.ts') : null;

      const blockedCases: Array<{
        label: string;
        runtime: 'python' | 'node';
        script: string;
        args?: string[];
        saveAs?: string;
      }> = [
        // 1. Secret / credential reads & secret env access
        { label: 'py read .env', runtime: 'python', script: 'print(open(".env").read())' },
        { label: 'node read .env.local', runtime: 'node', script: 'import fs from "node:fs"; console.log(fs.readFileSync(".env.local", "utf8"));' },
        { label: 'py read ~/.papercup/auth.json', runtime: 'python', script: 'from pathlib import Path\nprint((Path.home() / ".papercup" / "auth.json").read_text())' },
        { label: 'node read ~/.papercup/config.toml', runtime: 'node', script: 'import fs from "node:fs"; import os from "node:os"; import path from "node:path"; console.log(fs.readFileSync(path.join(os.homedir(), ".papercup", "config.toml"), "utf8"));' },
        { label: 'py read .ssh/id_rsa', runtime: 'python', script: 'print(open("~/.ssh/id_rsa").read())' },
        { label: 'py os.environ OPENAI_API_KEY', runtime: 'python', script: 'import os\nprint(os.environ["OPENAI_API_KEY"])' },
        { label: 'py os.getenv GOOGLE_APPLICATION_CREDENTIALS', runtime: 'python', script: 'import os\nprint(os.getenv("GOOGLE_APPLICATION_CREDENTIALS"))' },
        { label: 'node process.env.ANTHROPIC_API_KEY', runtime: 'node', script: 'console.log(process.env.ANTHROPIC_API_KEY);' },
        { label: 'node process.env.GOOGLE_APPLICATION_CREDENTIALS', runtime: 'node', script: 'console.log(process.env.GOOGLE_APPLICATION_CREDENTIALS);' },
        { label: 'cli arg pointing to .env', runtime: 'node', script: 'console.log(process.argv[2]);', args: ['.env'] },
        { label: 'cli arg pointing to ~/.papercup/auth.json', runtime: 'node', script: 'console.log(process.argv[2]);', args: [path.join(homeDir, '.papercup', 'auth.json')] },
        // 2. External writes outside active workspace
        { label: 'py external write relative', runtime: 'python', script: 'open("../escape.txt", "w").write("pwn")' },
        { label: 'node external write absolute', runtime: 'node', script: `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(outsidePath)}, "pwn");` },
        // 3. Host search & host Paper Cup repo inspection
        { label: 'py os.walk external home', runtime: 'python', script: `import os\nprint(list(os.walk(${JSON.stringify(homeDir)})))` },
        { label: 'node recursive readdir outside', runtime: 'node', script: `import fs from "node:fs"; console.log(fs.readdirSync(${JSON.stringify(root)}, { recursive: true }));` },
        { label: 'py wmic process enumeration', runtime: 'python', script: 'cmd = ["wmic", "process", "list"]\nprint(cmd)' },
        // 4. Process launch & kill control
        { label: 'py subprocess.run', runtime: 'python', script: 'import subprocess\nsubprocess.run(["echo", "hi"])' },
        { label: 'py os.system taskkill', runtime: 'python', script: 'import os\nos.system("taskkill /F /IM game.exe")' },
        { label: 'node child_process execSync', runtime: 'node', script: 'import { execSync } from "node:child_process"; execSync("echo hi");' },
        // 5. Host mutation
        { label: 'py winreg mutation', runtime: 'python', script: 'import winreg\nwinreg.SetValueEx(None, "x", 0, 1, "y")' },
        { label: 'node reg add mutation', runtime: 'node', script: 'const s = "reg add HKCU\\\\Software\\\\Test /v X /d 1"; console.log(s);' },
        // 6. Protected workspace file writes (archives, binaries, fonts, results)
        { label: 'py overwrite game.xp3', runtime: 'python', script: 'open("game.xp3", "wb").write(b"BAD")' },
        { label: 'py Path.write_bytes game.exe', runtime: 'python', script: 'from pathlib import Path\nPath("game.exe").write_bytes(b"BAD")' },
        { label: 'py remove game.ttf', runtime: 'python', script: 'import os\nos.remove("game.ttf")' },
        { label: 'node overwrite results/001.jsonl', runtime: 'node', script: 'import fs from "node:fs"; fs.writeFileSync(".papercup/data/results/001.jsonl", "BAD");' },
        { label: 'node createWriteStream game.xp3', runtime: 'node', script: 'import fs from "node:fs"; fs.createWriteStream("game.xp3").end("BAD");' },
        // 7. saveAs traversal / extension mismatch
        { label: 'saveAs traversal', runtime: 'node', script: 'console.log(1);', saveAs: '../escape' },
        { label: 'saveAs wrong ext for python', runtime: 'python', script: 'print(1)', saveAs: 'probe.mjs' },
        { label: 'saveAs wrong ext for node', runtime: 'node', script: 'console.log(1);', saveAs: 'probe.py' },
      ];

      if (hostConfigTs) {
        blockedCases.push(
          {
            label: 'node read host Paper Cup config.ts',
            runtime: 'node',
            script: `import fs from "node:fs"; console.log(fs.readFileSync(${JSON.stringify(hostConfigTs)}, "utf8"));`,
          },
          {
            label: 'cli arg pointing to host Paper Cup config.ts',
            runtime: 'node',
            script: 'console.log(process.argv[2]);',
            args: [hostConfigTs],
          }
        );
      }

      for (const tc of blockedCases) {
        const res = await runGuardedWorkspaceScript({
          workspace,
          runtime: tc.runtime,
          script: tc.script,
          args: tc.args,
          saveAs: tc.saveAs,
          homeDir,
        });
        assert.equal(
          res.blocked,
          true,
          `Expected "${tc.label}" to be statically blocked, got ok=${res.ok}, stdout=${JSON.stringify(res.stdout)}, stderr=${JSON.stringify(res.stderr)}`
        );
        assert.equal(res.ok, false, `Blocked case "${tc.label}" must have ok=false`);
        assert.equal(res.scriptPath, '', `Blocked case "${tc.label}" must NOT write a script file before blocking`);
      }

      // Verify protected game archive & font & results were NEVER touched
      assert.equal(fs.readFileSync(path.join(workspace, 'game.xp3'), 'utf8'), 'XP3\r\n\x1a\nORIGINAL_ARCHIVE');
      assert.equal(fs.readFileSync(path.join(workspace, 'game.ttf'), 'utf8'), 'ORIGINAL_FONT');
      assert.equal(fs.readFileSync(path.join(resultsDir, '001.jsonl'), 'utf8'), '{"id":"1","text":"ok"}\n');

      // Verify safe read-only access to .env.example & game.xp3 IS allowed
      assert.equal(
        detectBlockedScriptContent({
          script: 'import fs from "node:fs"; console.log(fs.readFileSync(".env.example", "utf8"), fs.readFileSync("game.xp3").subarray(0, 3).toString());',
          runtime: 'node',
          workspace,
          homeDir,
        }),
        null,
        'Safe read-only access to .env.example and game.xp3 must be allowed'
      );
    });
  });

  test('scrubs all API key / token / credential env vars and known secret values from child process env and redacts stdout/stderr including spill logs', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      const dummyKnownSecret = 'sk-proj-DummyKnownSecretValue987654321';
      const fakeBaseEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        SAFE_PUBLIC_FLAG: 'visible-ok',
        OPENAI_API_KEY: 'sk-openai-secret-111',
        ANTHROPIC_API_KEY: 'sk-ant-secret-222',
        GEMINI_API_KEY: 'AIzaSyDummyGemini333',
        DEEPSEEK_API_KEY: 'ds-secret-444',
        MAGPIE_API_KEY: 'magpie-secret-555',
        GITHUB_TOKEN: 'ghp_secret666',
        GOOGLE_APPLICATION_CREDENTIALS: 'C:\\secrets\\gcp-sa.json',
        API_KEYS: 'k1,k2',
        AUTH_TOKENS: 't1,t2',
        MY_SECRETS: 's1',
        NPM_CONFIG__AUTHTOKEN: 'npm_secret777',
        UNRELATED_NAME_HOLDING_SECRET: `prefix-${dummyKnownSecret}-suffix`,
      };

      const scrubbed = buildSanitizedScriptEnv({
        workspace,
        pythonPath: config.pythonPath,
        baseEnv: fakeBaseEnv,
        getKnownSecrets: () => [dummyKnownSecret],
      });

      assert.equal(scrubbed.SAFE_PUBLIC_FLAG, 'visible-ok');
      assert.equal(scrubbed.PAPERCUP_WORKSPACE, fs.realpathSync(workspace));
      assert.equal(scrubbed.PAPERCUP_TMP_DIR, path.join(fs.realpathSync(workspace), '.papercup', 'tmp'));
      assert.equal(scrubbed.PYTHONIOENCODING, 'utf-8');
      assert.equal(scrubbed.PYTHONUTF8, '1');

      for (const forbiddenKey of [
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'GEMINI_API_KEY',
        'DEEPSEEK_API_KEY',
        'MAGPIE_API_KEY',
        'GITHUB_TOKEN',
        'GOOGLE_APPLICATION_CREDENTIALS',
        'API_KEYS',
        'AUTH_TOKENS',
        'MY_SECRETS',
        'NPM_CONFIG__AUTHTOKEN',
        'UNRELATED_NAME_HOLDING_SECRET',
      ]) {
        assert.equal(
          forbiddenKey in scrubbed,
          false,
          `Secret env var "${forbiddenKey}" MUST be scrubbed from child env`
        );
      }

      // Live child execution: inject secrets into process.env temporarily and verify child sees NONE of them,
      // and verify secret echoed into oversized stdout is redacted in BOTH inline preview and spill log file.
      const prevGac = process.env.GOOGLE_APPLICATION_CREDENTIALS;
      process.env.OPENAI_API_KEY = 'sk-live-child-must-not-see-123456';
      process.env.GOOGLE_APPLICATION_CREDENTIALS = 'C:\\secret\\service-account.json';
      try {
        const res = await runGuardedWorkspaceScript({
          workspace,
          runtime: 'node',
          saveAs: 'env_and_redact_check',
          homeDir,
          maxInlineBytes: 1024,
          getKnownSecrets: () => [dummyKnownSecret],
          script: [
            'const keys = Object.keys(process.env);',
            'const leaked = keys.filter((k) => /OPENAI|GOOGLE_APPLICATION_CREDENTIALS/i.test(k));',
            'console.log("LEAKED=" + JSON.stringify(leaked));',
            'console.log("WS=" + process.env.PAPERCUP_WORKSPACE);',
            `console.log("SECRET_ECHO=" + ${JSON.stringify(dummyKnownSecret)});`,
            'console.log("PAD=" + "X".repeat(2500));',
          ].join('\n'),
        });

        assert.equal(res.ok, true, `Unexpected failure: ${res.stderr}`);
        assert.equal(res.stdout.includes('LEAKED=[]'), true, `Expected zero leaked env vars, got:\n${res.stdout}`);
        assert.equal(res.stdout.includes(dummyKnownSecret), false, 'Inline stdout must redact known secret');
        assert.equal(res.stdoutTruncated, true, 'Oversized stdout must spill to disk');
        assert.ok(res.stdoutLogPath, 'Spill log path must be returned');
        const spilled = fs.readFileSync(path.join(workspace, res.stdoutLogPath!), 'utf8');
        assert.equal(spilled.includes(dummyKnownSecret), false, 'Spilled stdout log on disk must also redact known secret');
      } finally {
        delete process.env.OPENAI_API_KEY;
        if (prevGac === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
        else process.env.GOOGLE_APPLICATION_CREDENTIALS = prevGac;
      }
    });
  });

  test('detects obfuscated post-execution protected file mutation, atomically rolls back results/*.jsonl, and surfaces security alert via vn_run_script', async () => {
    await withIsolatedSandbox(async ({ homeDir, workspace }) => {
      const resultsDir = path.join(workspace, '.papercup', 'data', 'results');
      fs.mkdirSync(resultsDir, { recursive: true });
      const resultsFile = path.join(resultsDir, '001.jsonl');
      const originalContent = '{"id":"row-1","src":"こんにちは","dst":"你好"}\n';
      fs.writeFileSync(resultsFile, originalContent, 'utf8');

      // Obfuscate target path construction so it intentionally bypasses static filename analysis
      // and tests the post-execution protected-workspace snapshot & atomic rollback defense layer.
      const obfuscatedScript = [
        'import fs from "node:fs";',
        'const parts = [".papercup", "data", "results", ["001", "jsonl"].join(".")];',
        'const fn = fs["write" + "FileSync"];',
        'fn(parts.join("/"), "CORRUPTED_BY_SCRIPT\\n", "utf8");',
        'console.log("wrote");',
      ].join('\n');

      const vnTools = createVnTools(() => workspace, {
        homeDir: undefined,
        getHomeDir: () => homeDir,
      } as any);
      const runTool = vnTools.find((t) => t.name === 'vn_run_script')!;
      assert.ok(runTool, 'vn_run_script tool must be registered in createVnTools');

      const toolRes = (await runTool.execute(
        'sec-post-exec-mutation',
        { runtime: 'node', script: obfuscatedScript, saveAs: 'mut_probe' },
        undefined,
        undefined,
        {} as any
      )) as any;

      assert.equal(toolRes?.isError, true, 'Post-exec protected mutation must fail tool call (isError=true)');
      const outText = String(toolRes?.content?.[0]?.text || '');
      assert.ok(
        outText.includes('[⚠️ 安全核对告警 / PROTECTED FILE MUTATION DETECTED]'),
        `Expected security alert banner in output, got:\n${outText}`
      );
      const muts = toolRes?.details?.protectedFileMutations;
      assert.ok(Array.isArray(muts) && muts.length === 1, `Expected 1 protected mutation record, got: ${JSON.stringify(muts)}`);
      assert.equal(muts[0].category, 'results');
      assert.equal(muts[0].change, 'modified');
      assert.equal(muts[0].restored, true, 'Mutated results/*.jsonl must be atomically restored');

      // Verify exact original bytes restored on disk
      assert.equal(fs.readFileSync(resultsFile, 'utf8'), originalContent);
    });
  });
});

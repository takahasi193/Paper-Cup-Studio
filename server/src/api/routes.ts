import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { cors } from 'hono/cors';
import { serveStatic } from '@hono/node-server/serve-static';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AgentService, AgentEvent, type WorkspaceAgentRuntime } from '../agent/agent-service.js';
import { DEFAULT_MESSAGE_WINDOW_LIMIT } from '../agent/turn-orchestrator.js';
import { parseSlashCompactCommand } from '../runtime/compaction.js';
import { validateAndNormalizeImageAttachments } from '../runtime/image-attachments.js';
import type { QueuedMessageMode } from '../runtime/message-queue.js';
import { validateSubagentModelsPatchPayload } from '../vn/subagent-config.js';
import {
  readJsonBody,
  resolveRequestRuntime,
  resolveRequestWorkspace,
  sendErrorResponse,
} from './http-helpers.js';
import { registerWorkbenchRoutes } from './workbench-routes.js';

export { resolveRequestRuntime, resolveRequestWorkspace } from './http-helpers.js';

function resolvePackageVersion(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '../../../package.json'),
    path.resolve(process.cwd(), '../package.json'),
    path.resolve(process.cwd(), 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        if (typeof parsed?.version === 'string' && parsed.version.trim()) {
          return parsed.version.trim();
        }
      }
    } catch {
      // Try next candidate
    }
  }
  return '0.1.0-beta.1';
}

const APP_VERSION = resolvePackageVersion();

function parseQueueMode(raw: unknown, defaultMode: QueuedMessageMode = 'steer'): QueuedMessageMode | null {
  if (raw === undefined || raw === null || raw === '') return defaultMode;
  if (raw === 'steer' || raw === 'followUp') return raw;
  return null;
}

function parseOptionalNonNegInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseMessageWindowQuery(c: any): { limit?: number; before?: number } {
  const limit = parseOptionalNonNegInt(c.req.query('limit'));
  const before = parseOptionalNonNegInt(c.req.query('before'));
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(before !== undefined ? { before } : {}),
  };
}

export function createApiRouter(agentService: AgentService): Hono {
  const app = new Hono();

  const withRuntime =
    (
      fn: (c: any, runtime: WorkspaceAgentRuntime) => any | Promise<any>,
      fallbackStatus: 400 | 500 = 400,
      fallbackMessage?: string
    ) =>
    async (c: any) => {
      try {
        return await fn(c, resolveRequestRuntime(c, agentService));
      } catch (err: any) {
        return sendErrorResponse(c, err, fallbackStatus, fallbackMessage);
      }
    };

  const readBodyObj = (c: any): Promise<Record<string, any>> => c.req.json().catch(() => ({}));

  const registerConfigPair = (
    routePath: string,
    label: string,
    getState: (rt: WorkspaceAgentRuntime) => any,
    updateState: (rt: WorkspaceAgentRuntime, body: Record<string, any>) => any | Promise<any>
  ) => {
    app.get(routePath, withRuntime((c, rt) => c.json(getState(rt)), 500));
    app.post(routePath, async (c) => {
      const body = await readJsonBody(c);
      if (!body) return c.json({ error: `Invalid ${label} configuration payload.` }, 400);
      try {
        const runtime = resolveRequestRuntime(c, agentService);
        if (runtime.isBusy()) {
          return c.json({ error: `Cannot update ${label} configuration while a turn is in progress.` }, 409);
        }
        return c.json({ ok: true, ...(await updateState(runtime, body)) });
      } catch (err: any) {
        return sendErrorResponse(c, err, 400);
      }
    });
  };

  const sendQueueMutationJson = (c: any, result: any, includeRemoved = false) => {
    if (!result.found) {
      return c.json(
        {
          ok: false,
          code: result.alreadyDelivered ? 'ALREADY_DELIVERED' : 'NOT_FOUND',
          ...(includeRemoved ? { removed: null } : {}),
          queue: result.queue,
        },
        result.alreadyDelivered ? 409 : 404
      );
    }
    return c.json({ ok: true, ...result });
  };

  const parseImagesOrError = (c: any, rawImages: unknown) => {
    try {
      return { ok: true as const, images: validateAndNormalizeImageAttachments(rawImages) };
    } catch (err: any) {
      return {
        ok: false as const,
        response: c.json({ error: String(err?.message || err || 'Invalid image attachments') }, 400),
      };
    }
  };

  const extractPromptText = (body: Record<string, any>, primaryKey: 'message' | 'prompt'): string => {
    const secondaryKey = primaryKey === 'message' ? 'prompt' : 'message';
    return typeof body?.[primaryKey] === 'string'
      ? body[primaryKey]
      : typeof body?.[secondaryKey] === 'string'
        ? body[secondaryKey]
        : '';
  };

  const trySlashCompact = async (
    c: any,
    rawText: string,
    imagesCount: number,
    runCompact: (focus?: string) => Promise<{ status: string }>,
    fallbackError: string
  ): Promise<Response | null> => {
    const parsedCompact = imagesCount === 0 ? parseSlashCompactCommand(rawText) : null;
    if (!parsedCompact) return null;
    try {
      const result = await runCompact(parsedCompact.focus);
      return c.json(result, result.status === 'queued' ? 202 : 200);
    } catch (err: any) {
      return sendErrorResponse(c, err, 400, fallbackError);
    }
  };

  // フロントエンド開発用の CORS を有効化（例: localhost:5173 上の Vite）
  app.use('*', cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-PaperCup-Workspace'],
  }));

  app.get('/health', (c) => c.json({ status: 'ok', version: APP_VERSION }));
  app.get('/api/workspaces', (c) => c.json(agentService.getWorkspacesWithRuntimes()));

  app.post('/api/workspaces/select', async (c) => {
    const body = await readJsonBody(c);
    if (!body || typeof body.workspace !== 'string' || !body.workspace.trim()) {
      return c.json({ error: 'Missing workspace parameter' }, 400);
    }
    const updateGlobalActive = body.updateGlobalActive !== false;
    try {
      const selected = agentService.setWorkspace(body.workspace, { updateGlobalActive });
      const overview = agentService.getWorkspacesWithRuntimes();
      return c.json({ ok: true, ...overview, ...(updateGlobalActive ? {} : { active: selected }) });
    } catch (err: any) {
      return sendErrorResponse(c, err, 400);
    }
  });

  app.post('/api/workspaces/remove', async (c) => {
    const body = await readJsonBody(c);
    if (!body || typeof body.workspace !== 'string' || !body.workspace.trim()) {
      return c.json({ error: 'Missing workspace parameter' }, 400);
    }
    try {
      agentService.removeWorkspace(body.workspace);
      return c.json({ ok: true, ...agentService.getWorkspacesWithRuntimes() });
    } catch (err: any) {
      return sendErrorResponse(c, err, 400);
    }
  });

  app.post(
    '/api/workspaces/pick',
    withRuntime(async (c, rt) => {
      const body = await readBodyObj(c);
      const res = await rt.pickWorkspaceFolder(typeof body?.initialDir === 'string' ? body.initialDir : undefined);
      return c.json({ ok: true, canceled: res.canceled, path: res.path });
    })
  );

  app.get('/api/workspaces/sessions', async (c) => {
    const workspace = (c.req.query('workspace') || '').trim();
    if (!workspace) return c.json({ error: 'Missing workspace parameter' }, 400);
    try {
      return c.json(await agentService.listRegisteredWorkspaceSessions(workspace));
    } catch (err: any) {
      return sendErrorResponse(c, err, 400);
    }
  });

  app.post('/api/workspaces/open-session', async (c) => {
    const body = await readBodyObj(c);
    const workspace = typeof body?.workspace === 'string' ? body.workspace.trim() : '';
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!workspace || !sessionId) return c.json({ error: 'Missing workspace or sessionId parameter' }, 400);
    try {
      const result = await agentService.openWorkspaceSession(workspace, sessionId, {
        updateGlobalActive: body?.updateGlobalActive !== false,
      });
      return c.json({ ok: true, ...result });
    } catch (err: any) {
      return sendErrorResponse(c, err, 400);
    }
  });

  const handleSessionHistory = withRuntime(
    async (c, rt) => c.json(await rt.getSessionHistory(parseMessageWindowQuery(c))),
    500
  );
  const handleNewSession = withRuntime(async (c, rt) => {
    if (rt.isBusy()) return c.json({ error: 'Cannot start a new session while a turn is in progress.' }, 409);
    return c.json({ ok: true, ...(await rt.createNewSession()) });
  }, 500);

  app.get('/api/session/history', handleSessionHistory);
  app.get('/api/sessions', handleSessionHistory);
  app.post('/api/session/new', handleNewSession);
  app.post('/api/sessions/new', handleNewSession);

  app.post(
    '/api/session/compact',
    withRuntime(async (c, rt) => {
      const body = await readBodyObj(c);
      const result = await rt.compactMainSession(typeof body?.focus === 'string' ? body.focus : undefined);
      return c.json(result, result.status === 'queued' ? 202 : 200);
    }, 400, 'Failed to compact session')
  );

  for (const [route, verb, action] of [
    ['/api/sessions/select', 'switch', (rt: WorkspaceAgentRuntime, id: string) => rt.selectSession(id)],
    ['/api/sessions/delete', 'delete', (rt: WorkspaceAgentRuntime, id: string) => rt.deleteSession(id)],
  ] as const) {
    app.post(route, async (c) => {
      const body = await readBodyObj(c);
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!sessionId) return c.json({ error: 'Missing sessionId parameter' }, 400);
      try {
        const runtime = resolveRequestRuntime(c, agentService);
        if (runtime.isBusy()) {
          return c.json({ error: `Cannot ${verb} session while a turn is in progress.` }, 409);
        }
        return c.json({ ok: true, ...(await action(runtime, sessionId)) });
      } catch (err: any) {
        return sendErrorResponse(c, err, 400);
      }
    });
  }

  app.get('/api/models', withRuntime(async (c, rt) => c.json(await rt.getModelsState()), 500));

  app.post(
    '/api/models/select',
    withRuntime(async (c, rt) => {
      const body = await readBodyObj(c);
      const model = typeof body?.model === 'string' ? body.model.trim() : '';
      if (!model) return c.json({ error: 'Missing model parameter' }, 400);
      if (rt.isBusy()) return c.json({ error: 'Cannot switch model while a turn is in progress.' }, 409);
      return c.json({ ok: true, ...(await rt.selectModel(model)) });
    })
  );

  app.post(
    '/api/models/key',
    withRuntime(async (c, rt) => {
      const body = await readBodyObj(c);
      const rawProvider = typeof body?.provider === 'string' ? body.provider.trim() : '';
      const apiKey = typeof body?.apiKey === 'string' ? body.apiKey : '';
      const customModel = typeof body?.customModel === 'string' ? body.customModel.trim() : undefined;
      const baseUrl = typeof body?.baseUrl === 'string' ? body.baseUrl.trim() : undefined;
      const useStored = body?.useStored === true;
      const clear = body?.clear === true;
      if ((useStored || clear) && (!rawProvider || rawProvider.toLowerCase() === 'auto')) {
        return c.json({ error: 'Missing provider parameter' }, 400);
      }
      const provider = rawProvider || (apiKey.trim() ? 'auto' : '');
      if (!provider) return c.json({ error: 'Missing provider parameter' }, 400);
      if (agentService.isAnyWorkspaceBusy()) {
        return c.json({ error: 'Cannot update API key while a turn is in progress.' }, 409);
      }
      const state = await rt.setProviderApiKey(provider, apiKey, customModel, {
        useStored,
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(clear ? { clear: true } : {}),
      });
      return c.json({ ok: true, ...state });
    })
  );

  app.post(
    '/api/models/key/detect',
    withRuntime(async (c, rt) => {
      const body = await readBodyObj(c);
      const apiKey = typeof body?.apiKey === 'string' ? body.apiKey : '';
      if (!apiKey.trim()) return c.json({ error: 'Missing apiKey parameter' }, 400);
      if (agentService.isAnyWorkspaceBusy()) {
        return c.json({ error: 'Cannot detect provider while a turn is in progress.' }, 409);
      }
      return c.json({ ok: true, ...(await rt.detectApiKeyProvider(apiKey)) });
    })
  );

  app.post(
    '/api/models/thinking',
    withRuntime(async (c, rt) => {
      const body = await readBodyObj(c);
      const thinkingLevel = typeof body?.thinkingLevel === 'string' ? body.thinkingLevel.trim() : '';
      if (!thinkingLevel) return c.json({ error: 'Missing thinkingLevel parameter' }, 400);
      if (rt.isBusy()) return c.json({ error: 'Cannot change thinking level while a turn is in progress.' }, 409);
      return c.json({ ok: true, ...(await rt.setThinkingLevel(thinkingLevel)) });
    })
  );

  registerConfigPair(
    '/api/translator/config',
    'translator',
    (rt) => rt.getTranslatorConfigState(),
    (rt, body) => rt.updateTranslatorConfig(body)
  );

  app.post(
    '/api/translator/probe',
    withRuntime(async (c, rt) => {
      const body = await readBodyObj(c);
      const baseUrl = typeof body?.baseUrl === 'string' ? body.baseUrl.trim() : '';
      if (!baseUrl) return c.json({ error: 'Missing baseUrl parameter' }, 400);
      return c.json(
        await rt.probeLocalTranslator(baseUrl, typeof body?.apiKey === 'string' ? body.apiKey : undefined, {
          ollamaPath: typeof body?.ollamaPath === 'string' ? body.ollamaPath : undefined,
          autoStartOllama: typeof body?.autoStartOllama === 'boolean' ? body.autoStartOllama : undefined,
          concurrency: typeof body?.concurrency === 'number' ? body.concurrency : undefined,
        })
      );
    })
  );

  app.post(
    '/api/translator/ollama/pick',
    withRuntime(async (c, rt) => {
      if (rt.isBusy()) return c.json({ error: 'Cannot pick Ollama executable while a turn is in progress.' }, 409);
      const body = await readBodyObj(c);
      const initialPath = typeof body?.initialPath === 'string' ? body.initialPath : undefined;
      return c.json({ ok: true, ...(await rt.pickOllamaBinary(initialPath)) });
    })
  );

  app.get(
    '/api/translator/ollama/status',
    withRuntime(
      async (c, rt) =>
        c.json(
          await rt.getLocalOllamaStatus({
            baseUrl: c.req.query('baseUrl') || undefined,
            ollamaPath: c.req.query('ollamaPath') ?? undefined,
          })
        ),
      500
    )
  );

  app.post(
    '/api/translator/ollama/start',
    withRuntime(async (c, rt) => {
      if (rt.isBusy()) return c.json({ error: 'Cannot start or restart Ollama while a turn is in progress.' }, 409);
      const body = await readBodyObj(c);
      return c.json(
        await rt.startLocalOllama({
          baseUrl: typeof body?.baseUrl === 'string' ? body.baseUrl : undefined,
          ollamaPath: typeof body?.ollamaPath === 'string' ? body.ollamaPath : undefined,
          concurrency: typeof body?.concurrency === 'number' ? body.concurrency : undefined,
          forceRestart: typeof body?.forceRestart === 'boolean' ? body.forceRestart : false,
        })
      );
    })
  );

  registerConfigPair(
    '/api/smoke/config',
    'smoke test',
    (rt) => rt.getSmokeConfigState(),
    (rt, body) => rt.updateSmokeConfig(body)
  );

  app.post(
    '/api/smoke/pick',
    withRuntime(async (c, rt) => {
      if (rt.isBusy()) return c.json({ error: 'Cannot pick smoke test executable while a turn is in progress.' }, 409);
      const body = await readBodyObj(c);
      const tool = body?.tool === 'locale_emulator' ? 'locale_emulator' : 'textractor';
      const initialPath = typeof body?.initialPath === 'string' ? body.initialPath : undefined;
      return c.json({ ok: true, ...(await rt.pickSmokeToolBinary(tool, initialPath)) });
    })
  );

  app.get(
    '/api/smoke/report',
    withRuntime((c, rt) => c.json({ config: rt.getSmokeConfigState(), report: rt.getLatestSmokeReport() }), 500)
  );

  registerConfigPair(
    '/api/qa-enhance/config',
    'QA enhance',
    (rt) => rt.getQaEnhanceConfigState(),
    (rt, body) => rt.updateQaEnhanceConfig(body)
  );

  registerConfigPair(
    '/api/ui-localize/config',
    'UI localize',
    (rt) => rt.getUiLocalizeConfigState(),
    (rt, body) => rt.updateUiLocalizeConfig(body)
  );

  app.get('/api/config/subagents', withRuntime((c, rt) => c.json(rt.getSubagentModelsConfigState()), 500));

  app.post(
    '/api/config/subagents',
    withRuntime(async (c, rt) => {
      const validated = validateSubagentModelsPatchPayload(await c.req.json().catch(() => null));
      if (!validated.ok) return c.json({ error: validated.error }, 400);
      if (rt.isBusy()) {
        return c.json({ error: 'Cannot update subagent configuration while a turn is in progress.' }, 409);
      }
      return c.json({ ok: true, ...rt.updateSubagentModelsConfig(validated.patch) });
    })
  );

  app.get('/api/turns/status', withRuntime((c, rt) => c.json(rt.getTurnSyncState())));
  app.get(
    '/api/subagents/tasks',
    withRuntime((c, rt) => c.json({ tasks: rt.listSubagentTasks(c.req.query('sessionId') || undefined) }))
  );
  app.get(
    '/api/subagents/tasks/:taskId',
    withRuntime((c, rt) => {
      const windowQuery = parseMessageWindowQuery(c);
      const task = rt.getSubagentTask(c.req.param('taskId'), {
        limit: windowQuery.limit ?? DEFAULT_MESSAGE_WINDOW_LIMIT,
        ...(windowQuery.before !== undefined ? { before: windowQuery.before } : {}),
      });
      return task ? c.json(task) : c.json({ error: 'Subagent task not found' }, 404);
    })
  );

  app.post('/api/subagents/tasks/:taskId/message', async (c) => {
    const taskId = c.req.param('taskId');
    const body = await readBodyObj(c);
    const rawMessage = extractPromptText(body, 'message');
    const parsedImages = parseImagesOrError(c, body?.images);
    if (!parsedImages.ok) return parsedImages.response;
    const compactRes = await trySlashCompact(
      c,
      rawMessage,
      parsedImages.images.length,
      (focus) => resolveRequestRuntime(c, agentService).compactSubagent(taskId, focus),
      'Failed to compact subagent session'
    );
    if (compactRes) return compactRes;
    try {
      const result = await resolveRequestRuntime(c, agentService).startDirectSubagentMessage(
        taskId,
        rawMessage,
        parsedImages.images
      );
      return c.json({ ok: true, ...result }, 202);
    } catch (err: any) {
      return sendErrorResponse(c, err, 400, 'Failed to message subagent task');
    }
  });

  const handleSubagentCompact = withRuntime(async (c, rt) => {
    const body = await readBodyObj(c);
    const result = await rt.compactSubagent(c.req.param('taskId'), typeof body?.focus === 'string' ? body.focus : undefined);
    return c.json(result, result.status === 'queued' ? 202 : 200);
  }, 400, 'Failed to compact subagent session');

  app.post('/api/subagents/:taskId/compact', handleSubagentCompact);
  app.post('/api/subagents/tasks/:taskId/compact', handleSubagentCompact);

  app.post('/api/subagents/tasks/:taskId/queue', async (c) => {
    const taskId = c.req.param('taskId');
    const body = await readBodyObj(c);
    const rawMessage = extractPromptText(body, 'message');
    const parsedImages = parseImagesOrError(c, body?.images);
    if (!parsedImages.ok) return parsedImages.response;
    const compactRes = await trySlashCompact(
      c,
      rawMessage,
      parsedImages.images.length,
      (focus) => resolveRequestRuntime(c, agentService).compactSubagent(taskId, focus),
      'Failed to compact subagent session'
    );
    if (compactRes) return compactRes;
    const mode = parseQueueMode(body?.mode, 'steer');
    if (!mode) return c.json({ error: 'Invalid queue mode; expected "steer" or "followUp".' }, 400);
    try {
      const result = await resolveRequestRuntime(c, agentService).enqueueSubagentMessage(
        taskId,
        rawMessage,
        mode,
        parsedImages.images
      );
      return c.json({ ok: true, ...result }, 202);
    } catch (err: any) {
      return sendErrorResponse(c, err, 400, 'Failed to queue subagent message');
    }
  });

  app.patch(
    '/api/subagents/tasks/:taskId/queue/:itemId',
    withRuntime(async (c, rt) => {
      const body = await readBodyObj(c);
      const mode = parseQueueMode(body?.mode);
      if (!mode || body?.mode === undefined) {
        return c.json({ error: 'Missing or invalid mode; expected "steer" or "followUp".' }, 400);
      }
      return sendQueueMutationJson(c, await rt.switchSubagentQueueItemMode(c.req.param('taskId'), c.req.param('itemId'), mode));
    }, 400, 'Failed to update subagent queue item')
  );

  app.delete(
    '/api/subagents/tasks/:taskId/queue/:itemId',
    withRuntime(async (c, rt) => {
      const result = await rt.removeSubagentQueueItem(c.req.param('taskId'), c.req.param('itemId'));
      return sendQueueMutationJson(c, result, true);
    }, 400, 'Failed to remove subagent queue item')
  );

  app.delete(
    '/api/subagents/tasks/:taskId/queue',
    withRuntime(async (c, rt) => c.json({ ok: true, ...(await rt.clearSubagentQueue(c.req.param('taskId'))) }), 400, 'Failed to clear subagent queue')
  );

  app.post(
    '/api/subagents/tasks/:taskId/abort',
    withRuntime((c, rt) => {
      const result = rt.abortDirectSubagentTaskWithResult(c.req.param('taskId'));
      return c.json({ ok: true, aborted: result.aborted, restoredDraft: result.restoredDraft });
    })
  );

  app.get(
    '/api/engineering/status',
    withRuntime(async (c, rt) => {
      const refreshParam = c.req.query('refresh') ?? c.req.query('force');
      return c.json(await rt.getEngineeringStatus({ forceRefresh: refreshParam === '1' || refreshParam === 'true' }));
    }, 500)
  );

  app.get('/api/vn/forms', withRuntime((c, rt) => c.json(rt.getChatFormsState()), 500, 'Failed to list chat forms'));

  app.post(
    '/api/vn/forms/:formId/submit',
    withRuntime(async (c, rt) => {
      const body = await readJsonBody(c);
      if (!body || !Array.isArray(body.items)) return c.json({ error: 'Missing items array' }, 400);
      const dismissedNames = Array.isArray(body.dismissedNames)
        ? body.dismissedNames.map((v: unknown) => String(v ?? '').trim()).filter(Boolean)
        : undefined;
      const result = await rt.submitCharacterForm(c.req.param('formId'), {
        items: body.items,
        ...(dismissedNames ? { dismissedNames } : {}),
        autoContinue: body.autoContinue !== false,
        model: typeof body.model === 'string' ? body.model.trim() : undefined,
      });
      return c.json({ ok: true, ...result });
    }, 400, 'Failed to submit character form')
  );

  app.post(
    '/api/vn/forms/:formId/cancel',
    withRuntime((c, rt) => c.json({ ok: true, form: rt.cancelWorkspaceChatForm(c.req.param('formId')) }), 400, 'Failed to cancel chat form')
  );

  app.get('/api/turns/stream', (c) => {
    const explicitWs = resolveRequestWorkspace(c);
    let boundRuntime: WorkspaceAgentRuntime | null = null;
    if (explicitWs) {
      try {
        boundRuntime = agentService.getWorkspaceRuntime(explicitWs);
      } catch (err: any) {
        return sendErrorResponse(c, err, 400);
      }
    }

    return streamSSE(c, async (stream) => {
      let closed = false;
      const safeWrite = (event: string, data: string) => {
        if (closed) return;
        try {
          void Promise.resolve(stream.writeSSE({ event, data })).catch(() => {
            // Ignore closed SSE stream write failures
          });
        } catch {
          // Ignore synchronous closed SSE stream write failures
        }
      };

      const isSameWorkspace = (a: string | undefined, b: string | undefined): boolean => {
        if (!a || !b) return false;
        const ra = path.resolve(a);
        const rb = path.resolve(b);
        return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
      };

      const listener = (event: AgentEvent) => safeWrite(event.type, JSON.stringify(event.data));
      const globalConfigForwarders: Record<string, [string, (rt: WorkspaceAgentRuntime) => any]> = {
        global_translator_config_updated: ['translator_config_updated', (rt) => rt.getTranslatorConfigState()],
        global_smoke_config_updated: ['smoke_config_updated', (rt) => rt.getSmokeConfigState()],
        global_qa_enhance_config_updated: ['qa_enhance_config_updated', (rt) => rt.getQaEnhanceConfigState()],
        global_ui_localize_config_updated: ['ui_localize_config_updated', (rt) => rt.getUiLocalizeConfigState()],
      };

      const globalListener = (event: { type: string; data: any }) => {
        if (closed) return;
        if (event.type === 'workspaces_status_changed') {
          safeWrite('workspaces_status', JSON.stringify(agentService.getWorkspacesWithRuntimes()));
          return;
        }
        const targetRuntime = boundRuntime ?? agentService.getActiveRuntime();
        if (isSameWorkspace(event.data?.sourceWorkspace, targetRuntime.getWorkspace())) return;
        if (event.type === 'global_models_updated') {
          void targetRuntime.getModelsState().then((s) => safeWrite('models_updated', JSON.stringify(s))).catch(() => {});
          return;
        }
        if (event.type === 'global_translator_sync_status') {
          if (event.data?.payload) safeWrite('translator_sync_status', JSON.stringify(event.data.payload));
          return;
        }
        const fwd = globalConfigForwarders[event.type];
        if (fwd) safeWrite(fwd[0], JSON.stringify(fwd[1](targetRuntime)));
      };

      const eventEmitter = boundRuntime ?? agentService;
      eventEmitter.on('agent_event', listener);
      agentService.onGlobalEvent(globalListener);

      const initialRuntime = boundRuntime ?? agentService.getActiveRuntime();
      safeWrite('sync_state', JSON.stringify(initialRuntime.getTurnSyncState()));
      safeWrite('workspaces_status', JSON.stringify(agentService.getWorkspacesWithRuntimes()));

      // 15秒ごとのキープアライブハートビート
      const timer = setInterval(() => safeWrite('ping', 'heartbeat'), 15000);

      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          closed = true;
          eventEmitter.off('agent_event', listener);
          agentService.offGlobalEvent(globalListener);
          clearInterval(timer);
          resolve();
        });
      });
    });
  });

  app.post('/api/turns/start', async (c) => {
    const body = await readJsonBody(c);
    if (!body) return c.json({ error: 'Missing prompt' }, 400);
    const rawPrompt = typeof body.prompt === 'string' ? body.prompt : '';
    const parsedImages = parseImagesOrError(c, body.images);
    if (!parsedImages.ok) return parsedImages.response;
    if (!rawPrompt.trim() && parsedImages.images.length === 0) return c.json({ error: 'Missing prompt' }, 400);
    let runtime: WorkspaceAgentRuntime;
    try {
      runtime = resolveRequestRuntime(c, agentService);
    } catch (err: any) {
      return sendErrorResponse(c, err, 400);
    }
    const compactRes = await trySlashCompact(
      c,
      rawPrompt,
      parsedImages.images.length,
      (focus) => runtime.compactMainSession(focus),
      'Failed to compact session'
    );
    if (compactRes) return compactRes;
    if (runtime.isBusy()) return c.json({ error: 'A turn is already in progress.' }, 409);
    try {
      await runtime.startTurn(rawPrompt, {
        model: typeof body.model === 'string' ? body.model.trim() : undefined,
        ...(parsedImages.images.length > 0 ? { images: parsedImages.images } : {}),
      });
    } catch (err: any) {
      return sendErrorResponse(c, err, 400);
    }
    return c.json({ ok: true, status: 'started' });
  });

  app.post('/api/turns/queue', async (c) => {
    const body = await readBodyObj(c);
    const rawPrompt = extractPromptText(body, 'prompt');
    const parsedImages = parseImagesOrError(c, body?.images);
    if (!parsedImages.ok) return parsedImages.response;
    let runtime: WorkspaceAgentRuntime;
    try {
      runtime = resolveRequestRuntime(c, agentService);
    } catch (err: any) {
      return sendErrorResponse(c, err, 400);
    }
    const compactRes = await trySlashCompact(
      c,
      rawPrompt,
      parsedImages.images.length,
      (focus) => runtime.compactMainSession(focus),
      'Failed to compact session'
    );
    if (compactRes) return compactRes;
    const mode = parseQueueMode(body?.mode, 'steer');
    if (!mode) return c.json({ error: 'Invalid queue mode; expected "steer" or "followUp".' }, 400);
    try {
      const result = await runtime.enqueueMainTurnMessage(rawPrompt, mode, parsedImages.images);
      return c.json({ ok: true, ...result }, 202);
    } catch (err: any) {
      return sendErrorResponse(c, err, 400, 'Failed to queue message');
    }
  });

  app.patch(
    '/api/turns/queue/:itemId',
    withRuntime(async (c, rt) => {
      const body = await readBodyObj(c);
      const mode = parseQueueMode(body?.mode);
      if (!mode || body?.mode === undefined) {
        return c.json({ error: 'Missing or invalid mode; expected "steer" or "followUp".' }, 400);
      }
      return sendQueueMutationJson(c, await rt.switchMainQueueItemMode(c.req.param('itemId'), mode));
    }, 400, 'Failed to update queue item')
  );

  app.delete(
    '/api/turns/queue/:itemId',
    withRuntime(async (c, rt) => sendQueueMutationJson(c, await rt.removeMainQueueItem(c.req.param('itemId')), true), 400, 'Failed to remove queue item')
  );

  app.delete(
    '/api/turns/queue',
    withRuntime(async (c, rt) => c.json({ ok: true, ...(await rt.clearMainQueue()) }), 400, 'Failed to clear queue')
  );

  app.post(
    '/api/turns/abort',
    withRuntime(async (c, rt) => {
      const result = await rt.abortTurnWithResult();
      return c.json({ ok: true, aborted: result.aborted, restoredDraft: result.restoredDraft });
    }, 500)
  );

  registerWorkbenchRoutes(app, agentService);

  // Serve compiled web frontend if available (CWD-independent for quick launch & monorepo runs)
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const webDist = [
    path.resolve(currentDir, '../../../web/dist'),
    path.resolve(process.cwd(), '../web/dist'),
    path.resolve(process.cwd(), 'web/dist'),
  ].find((dir) => fs.existsSync(path.join(dir, 'index.html')));

  if (webDist) {
    const serveRoot = (path.relative(process.cwd(), webDist) || '.').replace(/\\/g, '/');
    app.use('/*', serveStatic({ root: serveRoot }));
    app.get('*', (c) => {
      const indexPath = path.join(webDist, 'index.html');
      return c.html(fs.readFileSync(indexPath, 'utf-8'));
    });
  }

  return app;
}

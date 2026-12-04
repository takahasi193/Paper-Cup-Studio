import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Hono } from 'hono';
import { AppError, type AgentService } from '../agent/agent-service.js';
import {
  type LiveSmokeInputAction,
  type LiveSmokeSourceMode,
  clampNormCoord,
  normalizeLiveSmokeKey,
} from '../vn/smoke-live.js';
import { resolveRequestRuntime } from './routes.js';
import {
  WorkbenchError,
  bindWorkbenchLocalToolDir,
  buildReleaseZip,
  detectWorkbenchPipeline,
  importExternalUnpackedDir,
  installWorkbenchCuratedTool,
  launchWorkbenchAssistedGuiTool,
  queryWorkbenchCorpus,
  resolveSafeSmokeFramePath,
  resolveSafeWorkbenchFolder,
  runWorkbenchHeadlessTool,
  unbindWorkbenchLocalToolDir,
  updateWorkbenchCorpusRow,
} from '../vn/workbench.js';

async function readJsonBody(c: any): Promise<Record<string, any> | null> {
  const raw = await c.req.json().catch(() => null);
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, any>)
    : null;
}

function sendWorkbenchError(c: any, err: unknown, fallback = 'Workbench request failed') {
  if (err instanceof WorkbenchError) {
    return c.json({ error: err.message }, err.statusCode as any);
  }
  if (err instanceof AppError) {
    return c.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status as any);
  }
  const msg = String((err as any)?.message || err || fallback);
  return c.json({ error: msg }, 400);
}

function contentTypeForImage(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}

export function registerWorkbenchRoutes(app: Hono, agentService: AgentService): void {
  app.get('/api/workbench/state', async (c) => {
    const refreshParam = c.req.query('refresh') ?? c.req.query('force');
    const forceRefresh = refreshParam === '1' || refreshParam === 'true';
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const state = await runtime.getWorkbenchState({ forceRefresh });
      return c.json(state);
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to read workbench state');
    }
  });

  app.post('/api/workbench/detect', async (c) => {
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const workspace = runtime.getActiveWorkspace();
      const homeDir = runtime.getGlobalHomeDir();
      const detection = detectWorkbenchPipeline(workspace, { homeDir });
      runtime.invalidateWorkbenchCache();
      return c.json({ ok: true, detection });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to run two-stage detection');
    }
  });

  app.post('/api/workbench/tools/pick-dir', async (c) => {
    const body = await readJsonBody(c);
    const initialDir = typeof body?.initialDir === 'string' ? body.initialDir : undefined;
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const picked = await runtime.pickWorkbenchToolFolder(initialDir);
      return c.json({ ok: true, canceled: picked.canceled, path: picked.path });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to pick local tool directory');
    }
  });

  app.post('/api/workbench/tools/:toolId/bind-local', async (c) => {
    const toolId = String(c.req.param('toolId') || '').trim();
    const body = await readJsonBody(c);
    const dirPath =
      typeof body?.dirPath === 'string'
        ? body.dirPath
        : typeof body?.path === 'string'
          ? body.path
          : '';
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const homeDir = runtime.getGlobalHomeDir();
      const result = bindWorkbenchLocalToolDir({ toolId, dirPath, homeDir });
      runtime.invalidateWorkbenchCache();
      return c.json(result);
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to bind local tool directory');
    }
  });

  app.delete('/api/workbench/tools/:toolId/bind-local', async (c) => {
    const toolId = String(c.req.param('toolId') || '').trim();
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const homeDir = runtime.getGlobalHomeDir();
      const result = unbindWorkbenchLocalToolDir({ toolId, homeDir });
      runtime.invalidateWorkbenchCache();
      return c.json(result);
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to unbind local tool directory');
    }
  });

  app.post('/api/workbench/tools/:toolId/install', async (c) => {
    const toolId = String(c.req.param('toolId') || '').trim();
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const homeDir = runtime.getGlobalHomeDir();
      const result = await installWorkbenchCuratedTool(toolId, { homeDir });
      runtime.invalidateWorkbenchCache();
      return c.json({ ok: true, ...result });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to install curated tool');
    }
  });

  app.post('/api/workbench/tools/:toolId/run', async (c) => {
    const toolId = String(c.req.param('toolId') || '').trim();
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const workspace = runtime.getActiveWorkspace();
      const homeDir = runtime.getGlobalHomeDir();
      const result = await runWorkbenchHeadlessTool({
        workspace,
        toolId,
        homeDir,
      });
      runtime.invalidateWorkbenchCache();
      return c.json(result);
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to run tool');
    }
  });

  app.post('/api/workbench/tools/:toolId/launch', async (c) => {
    const toolId = String(c.req.param('toolId') || '').trim();
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const workspace = runtime.getActiveWorkspace();
      const homeDir = runtime.getGlobalHomeDir();
      const result = launchWorkbenchAssistedGuiTool({
        workspace,
        toolId,
        homeDir,
      });
      return c.json({ ok: true, ...result });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to launch GUI tool');
    }
  });

  app.post('/api/workbench/unpack/pick-import', async (c) => {
    const body = await readJsonBody(c);
    const initialDir = typeof body?.initialDir === 'string' ? body.initialDir : undefined;
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const picked = await runtime.pickWorkbenchImportFolder(initialDir);
      return c.json({ ok: true, canceled: picked.canceled, path: picked.path });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to pick import directory');
    }
  });

  app.post('/api/workbench/unpack/import', async (c) => {
    const body = await readJsonBody(c);
    const sourceDir = typeof body?.sourceDir === 'string' ? body.sourceDir : '';
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const workspace = runtime.getActiveWorkspace();
      const result = importExternalUnpackedDir(workspace, sourceDir);
      runtime.invalidateWorkbenchCache();
      return c.json(result);
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to import unpacked directory');
    }
  });

  app.post('/api/workbench/extract', async (c) => {
    const body = await readJsonBody(c);
    const engine = typeof body?.engine === 'string' ? body.engine.trim() : undefined;
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const result = await runtime.runWorkbenchExtract({ engine });
      return c.json(result);
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to extract scripts');
    }
  });

  app.post('/api/workbench/roster/prepare', async (c) => {
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const result = runtime.prepareWorkbenchRoster();
      return c.json({ ok: true, ...result });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to prepare character roster form');
    }
  });

  app.post('/api/workbench/plan', async (c) => {
    const body = await readJsonBody(c);
    const force = Boolean(body?.force);
    const generateBatches = body?.generateBatches !== false;
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const result = runtime.runWorkbenchPlan({ force, generateBatches });
      return c.json(result);
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to build batch plan');
    }
  });

  app.post('/api/workbench/translate/start', async (c) => {
    const body = (await readJsonBody(c)) ?? {};
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const result = runtime.startWorkbenchBatchTranslation(body);
      return c.json(result);
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to start batch translation');
    }
  });

  app.post('/api/workbench/translate/abort', (c) => {
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const result = runtime.abortWorkbenchBatchTranslation();
      return c.json(result);
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to abort batch translation');
    }
  });

  app.get('/api/workbench/translate/status', (c) => {
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      return c.json({ ok: true, job: runtime.getWorkbenchTranslateJobState() });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to read translation job status');
    }
  });

  app.get('/api/workbench/corpus', (c) => {
    const rawTrack = (c.req.query('track') || 'all').trim();
    const rawFilter = (c.req.query('filter') || 'all').trim();
    const search = c.req.query('search') || '';
    const page = Number(c.req.query('page') || 1);
    const pageSize = Number(c.req.query('pageSize') || 50);

    const track = rawTrack === 'scenario' || rawTrack === 'ui' ? rawTrack : 'all';
    const filter =
      rawFilter === 'translated' || rawFilter === 'untranslated' || rawFilter === 'qa_issue'
        ? rawFilter
        : 'all';

    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const result = queryWorkbenchCorpus(runtime.getActiveWorkspace(), {
        track,
        filter,
        search,
        page: Number.isFinite(page) ? page : 1,
        pageSize: Number.isFinite(pageSize) ? pageSize : 50,
        homeDir: runtime.getGlobalHomeDir(),
      });
      return c.json(result);
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to query bilingual corpus');
    }
  });

  app.patch('/api/workbench/corpus/row', async (c) => {
    const body = await readJsonBody(c);
    if (!body || typeof body.id !== 'string' || typeof body.target !== 'string') {
      return c.json({ error: 'Missing required fields: id, track, target' }, 400);
    }
    const track = body.track === 'ui' ? 'ui' : body.track === 'scenario' ? 'scenario' : null;
    if (!track) {
      return c.json({ error: 'Invalid track: must be scenario or ui' }, 400);
    }
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const result = updateWorkbenchCorpusRow(runtime.getActiveWorkspace(), {
        id: body.id,
        track,
        target: body.target,
        homeDir: runtime.getGlobalHomeDir(),
      });
      runtime.invalidateWorkbenchCache();
      return c.json(result);
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to update corpus row');
    }
  });

  app.post('/api/workbench/qa', async (c) => {
    const body = await readJsonBody(c);
    const track = typeof body?.track === 'string' ? body.track.trim() : undefined;
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const result = runtime.runWorkbenchQa({ track });
      return c.json(result);
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to run deterministic QA');
    }
  });

  app.post('/api/workbench/smoke/run', async (c) => {
    const body = await readJsonBody(c);
    const smokeMode =
      body?.smokeMode === 'boot' || body?.smokeMode === 'direct_scene' || body?.smokeMode === 'auto'
        ? body.smokeMode
        : undefined;
    const skipVision = typeof body?.skipVision === 'boolean' ? body.skipVision : undefined;
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const report = await runtime.runWorkbenchSmoke({ smokeMode, skipVision });
      return c.json({ ok: true, report });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to run runtime smoke test');
    }
  });

  app.get('/api/workbench/smoke/frame/:kind/:filename', (c) => {
    const kind = String(c.req.param('kind') || '').trim();
    const filename = String(c.req.param('filename') || '').trim();
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const filePath = resolveSafeSmokeFramePath(runtime.getActiveWorkspace(), kind, filename);
      const data = fs.readFileSync(filePath);
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': contentTypeForImage(filePath),
          'Cache-Control': 'no-store',
        },
      });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to read smoke screenshot');
    }
  });

  app.get('/api/workbench/smoke/live/state', (c) => {
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      return c.json({ ok: true, state: runtime.getLiveSmokeState() });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to read live smoke viewport state');
    }
  });

  app.post('/api/workbench/smoke/live/start', async (c) => {
    const body = await readJsonBody(c);
    const mode: LiveSmokeSourceMode | undefined =
      body?.mode === 'auto' || body?.mode === 'patched' || body?.mode === 'raw' ? body.mode : undefined;
    const exe = typeof body?.exe === 'string' && body.exe.trim() ? body.exe.trim() : undefined;
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const state = await runtime.startLiveSmoke({ mode, exe });
      return c.json({ ok: true, state });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to start live smoke viewport');
    }
  });

  app.post('/api/workbench/smoke/live/stop', async (c) => {
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const state = await runtime.stopLiveSmoke();
      return c.json({ ok: true, state });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to stop live smoke viewport');
    }
  });

  app.post('/api/workbench/smoke/live/input', async (c) => {
    const body = await readJsonBody(c);
    if (!body || typeof body.type !== 'string') {
      return c.json({ error: 'Missing live smoke input action type.' }, 400);
    }
    let action: LiveSmokeInputAction;
    if (body.type === 'capture') {
      action = { type: 'capture' };
    } else if (body.type === 'click') {
      const xNorm = clampNormCoord(body.xNorm);
      const yNorm = clampNormCoord(body.yNorm);
      if (xNorm === null || yNorm === null) {
        return c.json({ error: 'Click action requires numeric xNorm and yNorm in [0..1].' }, 400);
      }
      action = {
        type: 'click',
        xNorm,
        yNorm,
        button: body.button === 'right' ? 'right' : 'left',
        foreground: Boolean(body.foreground),
        ...(typeof body.strictSilent === 'boolean' ? { strictSilent: body.strictSilent } : {}),
      };
    } else if (body.type === 'key') {
      const key = normalizeLiveSmokeKey(body.key);
      if (!key) {
        return c.json({ error: `Unsupported key: ${String(body.key)}` }, 400);
      }
      action = {
        type: 'key',
        key,
        foreground: Boolean(body.foreground),
        ...(typeof body.strictSilent === 'boolean' ? { strictSilent: body.strictSilent } : {}),
      };
    } else {
      return c.json({ error: `Unsupported live smoke input type: ${body.type}` }, 400);
    }
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const state = await runtime.sendLiveSmokeInput(action);
      return c.json({ ok: true, state });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to send input to live smoke viewport');
    }
  });

  app.get('/api/workbench/smoke/live/frame', async (c) => {
    const fresh = c.req.query('fresh') === '1' || c.req.query('fresh') === 'true';
    const format = c.req.query('format') === 'jpeg' ? 'jpeg' : 'png';
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      let frame = fresh ? null : runtime.getLatestLiveSmokeFrame();
      if (!frame || (format === 'png' && frame.mimeType !== 'image/png' && fresh)) {
        frame = await runtime.captureLiveSmokeFrame({ format, saveToDisk: false });
      }
      if (!frame) {
        return c.json({ error: 'No live smoke frame available yet.' }, 404);
      }
      return new Response(new Uint8Array(frame.buffer), {
        status: 200,
        headers: {
          'Content-Type': frame.mimeType,
          'Cache-Control': 'no-store',
          'X-Frame-Seq': String(frame.seq),
          'X-Frame-Width': String(frame.width),
          'X-Frame-Height': String(frame.height),
          'X-Capture-Method': frame.captureMethod,
          'X-Frame-Uniform': frame.uniform ? '1' : '0',
        },
      });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to capture live smoke frame');
    }
  });

  app.get('/api/workbench/smoke/live/stream', (c) => {
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const boundary = 'papercupframe';
      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | null = null;
      let closed = false;

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const cleanup = () => {
            if (closed) return;
            closed = true;
            if (unsubscribe) {
              const fn = unsubscribe;
              unsubscribe = null;
              fn();
            }
          };

          const abortSignal = c.req.raw?.signal;
          if (abortSignal) {
            if (abortSignal.aborted) {
              cleanup();
              try {
                controller.close();
              } catch {
                // ignore
              }
              return;
            }
            abortSignal.addEventListener('abort', () => {
              cleanup();
              try {
                controller.close();
              } catch {
                // ignore
              }
            }, { once: true });
          }

          unsubscribe = runtime.subscribeLiveSmokeStream((frame) => {
            if (closed) return;
            try {
              const header = encoder.encode(
                `--${boundary}\r\nContent-Type: ${frame.mimeType}\r\nContent-Length: ${frame.buffer.length}\r\nX-Frame-Seq: ${frame.seq}\r\n\r\n`
              );
              const footer = encoder.encode('\r\n');
              controller.enqueue(header);
              controller.enqueue(new Uint8Array(frame.buffer));
              controller.enqueue(footer);
            } catch {
              cleanup();
            }
          });
        },
        cancel() {
          if (closed) return;
          closed = true;
          if (unsubscribe) {
            const fn = unsubscribe;
            unsubscribe = null;
            fn();
          }
        },
      });

      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}`,
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          Pragma: 'no-cache',
          Connection: 'keep-alive',
        },
      });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to open live smoke stream');
    }
  });

  app.post('/api/workbench/release/zip', (c) => {
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const result = buildReleaseZip(runtime.getActiveWorkspace());
      runtime.invalidateWorkbenchCache();
      return c.json({ ok: true, ...result });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to build release ZIP');
    }
  });

  app.post('/api/workbench/open-folder', async (c) => {
    const body = await readJsonBody(c);
    const target = typeof body?.target === 'string' ? body.target : 'workspace';
    try {
      const runtime = resolveRequestRuntime(c, agentService);
      const dirPath = resolveSafeWorkbenchFolder(runtime.getActiveWorkspace(), target);
      if (process.platform === 'win32') {
        const child = spawn('explorer.exe', [dirPath], { detached: true, stdio: 'ignore' });
        child.unref();
      } else if (process.platform === 'darwin') {
        const child = spawn('open', [dirPath], { detached: true, stdio: 'ignore' });
        child.unref();
      } else {
        const child = spawn('xdg-open', [dirPath], { detached: true, stdio: 'ignore' });
        child.unref();
      }
      return c.json({ ok: true, path: dirPath });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to open folder');
    }
  });
}

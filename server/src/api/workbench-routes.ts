import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Hono } from 'hono';
import { AppError, type AgentService, type WorkspaceAgentRuntime } from '../agent/agent-service.js';
import {
  type LiveSmokeInputAction,
  type LiveSmokeSourceMode,
  clampNormCoord,
  normalizeLiveSmokeKey,
} from '../vn/smoke-live.js';
import { readJsonBody, resolveRequestRuntime } from './http-helpers.js';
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
  const wb =
    (fallback: string, fn: (c: any, rt: WorkspaceAgentRuntime) => any | Promise<any>) =>
    async (c: any) => {
      try {
        return await fn(c, resolveRequestRuntime(c, agentService));
      } catch (err: any) {
        return sendWorkbenchError(c, err, fallback);
      }
    };

  app.get(
    '/api/workbench/state',
    wb('Failed to read workbench state', async (c, rt) => {
      const refreshParam = c.req.query('refresh') ?? c.req.query('force');
      return c.json(await rt.getWorkbenchState({ forceRefresh: refreshParam === '1' || refreshParam === 'true' }));
    })
  );

  app.post(
    '/api/workbench/detect',
    wb('Failed to run two-stage detection', (c, rt) => {
      const detection = detectWorkbenchPipeline(rt.getActiveWorkspace(), { homeDir: rt.getGlobalHomeDir() });
      rt.invalidateWorkbenchCache();
      return c.json({ ok: true, detection });
    })
  );

  app.post(
    '/api/workbench/tools/pick-dir',
    wb('Failed to pick local tool directory', async (c, rt) => {
      const body = await readJsonBody(c);
      const picked = await rt.pickWorkbenchToolFolder(typeof body?.initialDir === 'string' ? body.initialDir : undefined);
      return c.json({ ok: true, canceled: picked.canceled, path: picked.path });
    })
  );

  app.post(
    '/api/workbench/tools/:toolId/bind-local',
    wb('Failed to bind local tool directory', async (c, rt) => {
      const toolId = String(c.req.param('toolId') || '').trim();
      const body = await readJsonBody(c);
      const dirPath = typeof body?.dirPath === 'string' ? body.dirPath : typeof body?.path === 'string' ? body.path : '';
      const result = bindWorkbenchLocalToolDir({ toolId, dirPath, homeDir: rt.getGlobalHomeDir() });
      rt.invalidateWorkbenchCache();
      return c.json(result);
    })
  );

  app.delete(
    '/api/workbench/tools/:toolId/bind-local',
    wb('Failed to unbind local tool directory', (c, rt) => {
      const result = unbindWorkbenchLocalToolDir({
        toolId: String(c.req.param('toolId') || '').trim(),
        homeDir: rt.getGlobalHomeDir(),
      });
      rt.invalidateWorkbenchCache();
      return c.json(result);
    })
  );

  app.post(
    '/api/workbench/tools/:toolId/install',
    wb('Failed to install curated tool', async (c, rt) => {
      const result = await installWorkbenchCuratedTool(String(c.req.param('toolId') || '').trim(), {
        homeDir: rt.getGlobalHomeDir(),
      });
      rt.invalidateWorkbenchCache();
      return c.json({ ok: true, ...result });
    })
  );

  app.post(
    '/api/workbench/tools/:toolId/run',
    wb('Failed to run tool', async (c, rt) => {
      const result = await runWorkbenchHeadlessTool({
        workspace: rt.getActiveWorkspace(),
        toolId: String(c.req.param('toolId') || '').trim(),
        homeDir: rt.getGlobalHomeDir(),
      });
      rt.invalidateWorkbenchCache();
      return c.json(result);
    })
  );

  app.post(
    '/api/workbench/tools/:toolId/launch',
    wb('Failed to launch GUI tool', (c, rt) =>
      c.json({
        ok: true,
        ...launchWorkbenchAssistedGuiTool({
          workspace: rt.getActiveWorkspace(),
          toolId: String(c.req.param('toolId') || '').trim(),
          homeDir: rt.getGlobalHomeDir(),
        }),
      })
    )
  );

  app.post(
    '/api/workbench/unpack/pick-import',
    wb('Failed to pick import directory', async (c, rt) => {
      const body = await readJsonBody(c);
      const picked = await rt.pickWorkbenchImportFolder(typeof body?.initialDir === 'string' ? body.initialDir : undefined);
      return c.json({ ok: true, canceled: picked.canceled, path: picked.path });
    })
  );

  app.post(
    '/api/workbench/unpack/import',
    wb('Failed to import unpacked directory', async (c, rt) => {
      const body = await readJsonBody(c);
      const result = importExternalUnpackedDir(rt.getActiveWorkspace(), typeof body?.sourceDir === 'string' ? body.sourceDir : '');
      rt.invalidateWorkbenchCache();
      return c.json(result);
    })
  );

  app.post(
    '/api/workbench/extract',
    wb('Failed to extract scripts', async (c, rt) => {
      const body = await readJsonBody(c);
      return c.json(await rt.runWorkbenchExtract({ engine: typeof body?.engine === 'string' ? body.engine.trim() : undefined }));
    })
  );

  app.post(
    '/api/workbench/roster/prepare',
    wb('Failed to prepare character roster form', (c, rt) => c.json({ ok: true, ...rt.prepareWorkbenchRoster() }))
  );

  app.post(
    '/api/workbench/plan',
    wb('Failed to build batch plan', async (c, rt) => {
      const body = await readJsonBody(c);
      return c.json(rt.runWorkbenchPlan({ force: Boolean(body?.force), generateBatches: body?.generateBatches !== false }));
    })
  );

  app.post(
    '/api/workbench/translate/start',
    wb('Failed to start batch translation', async (c, rt) => c.json(rt.startWorkbenchBatchTranslation((await readJsonBody(c)) ?? {})))
  );

  app.post(
    '/api/workbench/translate/abort',
    wb('Failed to abort batch translation', (c, rt) => c.json(rt.abortWorkbenchBatchTranslation()))
  );

  app.get(
    '/api/workbench/translate/status',
    wb('Failed to read translation job status', (c, rt) => c.json({ ok: true, job: rt.getWorkbenchTranslateJobState() }))
  );

  app.get(
    '/api/workbench/corpus',
    wb('Failed to query bilingual corpus', (c, rt) => {
      const rawTrack = (c.req.query('track') || 'all').trim();
      const rawFilter = (c.req.query('filter') || 'all').trim();
      const page = Number(c.req.query('page') || 1);
      const pageSize = Number(c.req.query('pageSize') || 50);
      return c.json(
        queryWorkbenchCorpus(rt.getActiveWorkspace(), {
          track: rawTrack === 'scenario' || rawTrack === 'ui' ? rawTrack : 'all',
          filter:
            rawFilter === 'translated' || rawFilter === 'untranslated' || rawFilter === 'qa_issue'
              ? rawFilter
              : 'all',
          search: c.req.query('search') || '',
          page: Number.isFinite(page) ? page : 1,
          pageSize: Number.isFinite(pageSize) ? pageSize : 50,
          homeDir: rt.getGlobalHomeDir(),
        })
      );
    })
  );

  app.patch('/api/workbench/corpus/row', async (c) => {
    const body = await readJsonBody(c);
    if (!body || typeof body.id !== 'string' || typeof body.target !== 'string') {
      return c.json({ error: 'Missing required fields: id, track, target' }, 400);
    }
    const track = body.track === 'ui' ? 'ui' : body.track === 'scenario' ? 'scenario' : null;
    if (!track) return c.json({ error: 'Invalid track: must be scenario or ui' }, 400);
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

  app.post(
    '/api/workbench/qa',
    wb('Failed to run deterministic QA', async (c, rt) => {
      const body = await readJsonBody(c);
      return c.json(rt.runWorkbenchQa({ track: typeof body?.track === 'string' ? body.track.trim() : undefined }));
    })
  );

  app.post(
    '/api/workbench/smoke/run',
    wb('Failed to run runtime smoke test', async (c, rt) => {
      const body = await readJsonBody(c);
      const smokeMode =
        body?.smokeMode === 'boot' || body?.smokeMode === 'direct_scene' || body?.smokeMode === 'auto'
          ? body.smokeMode
          : undefined;
      const skipVision = typeof body?.skipVision === 'boolean' ? body.skipVision : undefined;
      return c.json({ ok: true, report: await rt.runWorkbenchSmoke({ smokeMode, skipVision }) });
    })
  );

  app.get(
    '/api/workbench/smoke/frame/:kind/:filename',
    wb('Failed to read smoke screenshot', (c, rt) => {
      const filePath = resolveSafeSmokeFramePath(
        rt.getActiveWorkspace(),
        String(c.req.param('kind') || '').trim(),
        String(c.req.param('filename') || '').trim()
      );
      return new Response(fs.readFileSync(filePath), {
        status: 200,
        headers: { 'Content-Type': contentTypeForImage(filePath), 'Cache-Control': 'no-store' },
      });
    })
  );

  app.get(
    '/api/workbench/smoke/live/state',
    wb('Failed to read live smoke viewport state', (c, rt) => c.json({ ok: true, state: rt.getLiveSmokeState() }))
  );

  app.post(
    '/api/workbench/smoke/live/start',
    wb('Failed to start live smoke viewport', async (c, rt) => {
      const body = await readJsonBody(c);
      const mode: LiveSmokeSourceMode | undefined =
        body?.mode === 'auto' || body?.mode === 'patched' || body?.mode === 'raw' ? body.mode : undefined;
      const exe = typeof body?.exe === 'string' && body.exe.trim() ? body.exe.trim() : undefined;
      const muteAudio = typeof body?.muteAudio === 'boolean' ? body.muteAudio : undefined;
      return c.json({
        ok: true,
        state: await rt.startLiveSmoke({ mode, exe, ...(muteAudio !== undefined ? { muteAudio } : {}) }),
      });
    })
  );

  app.post(
    '/api/workbench/smoke/live/stop',
    wb('Failed to stop live smoke viewport', async (c, rt) => c.json({ ok: true, state: await rt.stopLiveSmoke() }))
  );

  app.post('/api/workbench/smoke/live/mute', async (c) => {
    const body = await readJsonBody(c);
    if (!body || typeof body.muted !== 'boolean') {
      return c.json({ error: 'Missing required boolean field: muted' }, 400);
    }
    try {
      return c.json({ ok: true, state: await resolveRequestRuntime(c, agentService).setLiveSmokeMuted(body.muted) });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to update live smoke mute state');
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
      if (!key) return c.json({ error: `Unsupported key: ${String(body.key)}` }, 400);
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
      return c.json({ ok: true, state: await resolveRequestRuntime(c, agentService).sendLiveSmokeInput(action) });
    } catch (err: any) {
      return sendWorkbenchError(c, err, 'Failed to send input to live smoke viewport');
    }
  });

  app.get(
    '/api/workbench/smoke/live/frame',
    wb('Failed to capture live smoke frame', async (c, rt) => {
      const fresh = c.req.query('fresh') === '1' || c.req.query('fresh') === 'true';
      const format = c.req.query('format') === 'jpeg' ? 'jpeg' : 'png';
      let frame = fresh ? null : rt.getLatestLiveSmokeFrame();
      if (!frame || (format === 'png' && frame.mimeType !== 'image/png' && fresh)) {
        frame = await rt.captureLiveSmokeFrame({ format, saveToDisk: false });
      }
      if (!frame) return c.json({ error: 'No live smoke frame available yet.' }, 404);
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
    })
  );

  app.get(
    '/api/workbench/smoke/live/stream',
    wb('Failed to open live smoke stream', (c, rt) => {
      const boundary = 'papercupframe';
      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | null = null;
      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (unsubscribe) {
          const fn = unsubscribe;
          unsubscribe = null;
          fn();
        }
      };

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const onAbort = () => {
            cleanup();
            try {
              controller.close();
            } catch {
              // ignore
            }
          };
          const abortSignal = c.req.raw?.signal;
          if (abortSignal) {
            if (abortSignal.aborted) {
              onAbort();
              return;
            }
            abortSignal.addEventListener('abort', onAbort, { once: true });
          }

          unsubscribe = rt.subscribeLiveSmokeStream((frame) => {
            if (closed) return;
            try {
              const header = encoder.encode(
                `--${boundary}\r\nContent-Type: ${frame.mimeType}\r\nContent-Length: ${frame.buffer.length}\r\nX-Frame-Seq: ${frame.seq}\r\n\r\n`
              );
              controller.enqueue(header);
              controller.enqueue(new Uint8Array(frame.buffer));
              controller.enqueue(encoder.encode('\r\n'));
            } catch {
              cleanup();
            }
          });
        },
        cancel: cleanup,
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
    })
  );

  app.post(
    '/api/workbench/release/zip',
    wb('Failed to build release ZIP', (c, rt) => {
      const result = buildReleaseZip(rt.getActiveWorkspace());
      rt.invalidateWorkbenchCache();
      return c.json({ ok: true, ...result });
    })
  );

  app.post(
    '/api/workbench/open-folder',
    wb('Failed to open folder', async (c, rt) => {
      const body = await readJsonBody(c);
      const dirPath = resolveSafeWorkbenchFolder(
        rt.getActiveWorkspace(),
        typeof body?.target === 'string' ? body.target : 'workspace'
      );
      const opener = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      spawn(opener, [dirPath], { detached: true, stdio: 'ignore' }).unref();
      return c.json({ ok: true, path: dirPath });
    })
  );
}

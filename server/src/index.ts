import { serve } from '@hono/node-server';
import { config } from './config.js';
import { AgentService } from './agent/agent-service.js';
import { createApiRouter } from './api/routes.js';

const initialWorkspace = process.env.PAPERCUP_WORKSPACE?.trim() || undefined;
const agentService = new AgentService(initialWorkspace);
const app = createApiRouter(agentService);

console.log(`[Paper Cup] Starting Agent Core Server...`);
console.log(`[Paper Cup] Active Workspace: ${agentService.getWorkspace()}`);
console.log(`[Paper Cup] Python Path: ${config.pythonPath}`);

const server = serve(
  {
    fetch: app.fetch,
    port: config.port,
    hostname: config.host,
  },
  (info) => {
    console.log(`[Paper Cup] Server ready at http://${info.address}:${info.port}`);
    // Defer background session/model warmup briefly so the event loop handles
    // the launcher's first /health probe and initial browser asset requests immediately.
    const warmupTimer = setTimeout(() => {
      void agentService.warmup().catch((err) => {
        console.warn('[Paper Cup] Warmup warning:', err);
      });
    }, 150);
    warmupTimer.unref?.();
  }
);

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err?.code === 'EADDRINUSE') {
    console.error(`[Paper Cup] Port ${config.port} on ${config.host} is already in use (EADDRINUSE).`);
  } else if (err?.code === 'EACCES') {
    console.error(
      `[Paper Cup] Permission denied binding ${config.host}:${config.port} (EACCES). On Windows this port may be reserved by Hyper-V/WSL2/WinNAT; try --port=<other>.`
    );
  } else {
    console.error('[Paper Cup] HTTP server error:', err);
  }
  process.exit(1);
});

const cleanupLiveSmoke = () => {
  try {
    agentService.disposeLiveSmokeSessions();
  } catch {
    // ignore shutdown cleanup errors
  }
};
process.once('exit', cleanupLiveSmoke);
process.once('SIGINT', () => {
  cleanupLiveSmoke();
  process.exit(0);
});
process.once('SIGTERM', () => {
  cleanupLiveSmoke();
  process.exit(0);
});

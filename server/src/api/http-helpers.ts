import { AppError, type AgentService, type WorkspaceAgentRuntime } from '../agent/agent-service.js';

export function resolveRequestWorkspace(c: any): string | undefined {
  const queryWs = c.req.query('workspace');
  if (typeof queryWs === 'string' && queryWs.trim()) {
    return queryWs.trim();
  }
  const rawHeader = c.req.header('x-papercup-workspace');
  if (typeof rawHeader === 'string' && rawHeader.trim()) {
    const trimmed = rawHeader.trim();
    try {
      const decoded = decodeURIComponent(trimmed).trim();
      return decoded || undefined;
    } catch {
      return trimmed;
    }
  }
  return undefined;
}

export function resolveRequestRuntime(
  c: any,
  agentService: AgentService,
  explicitWorkspace?: string
): WorkspaceAgentRuntime {
  const target =
    typeof explicitWorkspace === 'string' && explicitWorkspace.trim()
      ? explicitWorkspace.trim()
      : resolveRequestWorkspace(c);
  return agentService.resolveRuntime(target);
}

export async function readJsonBody(c: any): Promise<Record<string, any> | null> {
  const raw = await c.req.json().catch(() => null);
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, any>)
    : null;
}

const ERROR_PREFIX_RULES: ReadonlyArray<readonly [prefix: string, status: 404 | 409, code?: string]> = [
  ['NOT_FOUND:', 404],
  ['CONFLICT:', 409],
  ['TASK_NOT_RUNNING:', 409, 'TASK_NOT_RUNNING'],
  ['TURN_NOT_RUNNING:', 409, 'TURN_NOT_RUNNING'],
  ['CONFLICT_DIRECT_SUBAGENT:', 409, 'CONFLICT_DIRECT_SUBAGENT'],
];

export function sendErrorResponse(
  c: any,
  err: unknown,
  fallbackStatus: 400 | 500 = 400,
  fallbackMessage = 'Request failed'
) {
  if (err instanceof AppError) {
    const payload: Record<string, unknown> = { error: err.message };
    if (err.code && err.code !== 'NOT_FOUND' && err.code !== 'CONFLICT') {
      payload.code = err.code;
    }
    return c.json(payload, err.status as any);
  }
  const msg = String((err as any)?.message || err || fallbackMessage);
  for (const [prefix, status, code] of ERROR_PREFIX_RULES) {
    if (msg.startsWith(prefix)) {
      return c.json({ error: msg.slice(prefix.length).trim(), ...(code ? { code } : {}) }, status);
    }
  }
  return c.json({ error: msg }, fallbackStatus);
}

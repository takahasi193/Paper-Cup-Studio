/**
 * Core HTTP fetch wrapper with automatic per-tab workspace header injection.
 */

import { ApiRequestError } from './types.js';

let clientWorkspace: string | null = null;

export function setClientWorkspace(workspace: string | null): void {
  const trimmed = typeof workspace === 'string' ? workspace.trim() : '';
  clientWorkspace = trimmed || null;
}

export function getClientWorkspace(): string | null {
  return clientWorkspace;
}

export function getWorkspaceStreamUrl(workspace?: string | null): string {
  const target = (workspace ?? clientWorkspace ?? '').trim();
  return target
    ? `/api/turns/stream?workspace=${encodeURIComponent(target)}`
    : '/api/turns/stream';
}

export function apiFetch(
  input: string,
  init?: RequestInit,
  workspaceOverride?: string | null
): Promise<Response> {
  const targetWs = (workspaceOverride !== undefined ? workspaceOverride : clientWorkspace)?.trim();
  if (!targetWs) {
    return fetch(input, init);
  }
  const headers = new Headers(init?.headers);
  if (!headers.has('X-PaperCup-Workspace')) {
    headers.set('X-PaperCup-Workspace', encodeURIComponent(targetWs));
  }
  return fetch(input, {
    ...init,
    headers,
  });
}

export async function readApiResponse<T>(res: Response, fallbackMsg: string): Promise<T> {
  const body = await res.json().catch(() => ({ error: fallbackMsg }));
  if (!res.ok) {
    throw new ApiRequestError(body.error || fallbackMsg, res.status, body.code, body.queue);
  }
  return body as T;
}

export async function apiRequest<T>(
  input: string,
  fallbackMsg: string,
  options?: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
    workspaceOverride?: string | null;
  }
): Promise<T> {
  const init: RequestInit = {};
  if (options?.method) init.method = options.method;
  if (options?.body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(options.body);
  }
  if (options?.signal) init.signal = options.signal;
  const hasInit = Boolean(options?.method || options?.body !== undefined || options?.signal);
  const res = await apiFetch(input, hasInit ? init : undefined, options?.workspaceOverride);
  return readApiResponse<T>(res, fallbackMsg);
}

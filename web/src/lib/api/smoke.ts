/**
 * Automated smoke test config/execution and interactive live smoke viewport endpoints.
 */

import { apiFetch, apiRequest, getClientWorkspace } from './client.js';
import type {
  ChatImageAttachment,
  LiveSmokeInputAction,
  LiveSmokeSourceMode,
  LiveSmokeState,
  SmokeConfigState,
  SmokeTestConfig,
  SupportedImageMimeType,
} from './types.js';

export function fetchSmokeConfig(): Promise<SmokeConfigState> {
  return apiRequest('/api/smoke/config', '读取冒烟测试配置失败');
}

export function updateSmokeConfig(
  patch: Partial<SmokeTestConfig>
): Promise<SmokeConfigState & { ok: boolean }> {
  return apiRequest('/api/smoke/config', '保存冒烟测试配置失败', { method: 'POST', body: patch });
}

export function pickSmokeToolBinary(
  tool: 'textractor' | 'locale_emulator',
  initialPath?: string
): Promise<{ ok: boolean; canceled: boolean; path: string | null }> {
  return apiRequest('/api/smoke/pick', '选择工具路径失败', {
    method: 'POST',
    body: { tool, ...(initialPath ? { initialPath } : {}) },
  });
}

export function getLiveSmokeStreamUrl(workspace?: string | null, cacheBust?: string | number): string {
  const target = (workspace ?? getClientWorkspace() ?? '').trim();
  const params = new URLSearchParams();
  if (target) params.set('workspace', target);
  if (cacheBust !== undefined) params.set('v', String(cacheBust));
  const qs = params.toString();
  return qs ? `/api/workbench/smoke/live/stream?${qs}` : '/api/workbench/smoke/live/stream';
}

export function fetchLiveSmokeState(): Promise<{ ok: boolean; state: LiveSmokeState }> {
  return apiRequest('/api/workbench/smoke/live/state', '获取实时游戏视口状态失败');
}

export function startLiveSmoke(params: {
  mode?: LiveSmokeSourceMode;
  exe?: string;
} = {}): Promise<{ ok: boolean; state: LiveSmokeState }> {
  return apiRequest('/api/workbench/smoke/live/start', '启动实时游戏视口失败', {
    method: 'POST',
    body: params,
  });
}

export function stopLiveSmoke(): Promise<{ ok: boolean; state: LiveSmokeState }> {
  return apiRequest('/api/workbench/smoke/live/stop', '停止实时游戏视口失败', { method: 'POST' });
}

export function setLiveSmokeMuted(
  muted: boolean,
  workspace?: string | null
): Promise<{ ok: boolean; state: LiveSmokeState }> {
  return apiRequest(
    '/api/workbench/smoke/live/mute',
    muted ? '静音实时游戏窗口失败' : '取消静音实时游戏窗口失败',
    { method: 'POST', body: { muted }, workspaceOverride: workspace }
  );
}

export function sendLiveSmokeInput(
  action: LiveSmokeInputAction
): Promise<{ ok: boolean; state: LiveSmokeState }> {
  return apiRequest('/api/workbench/smoke/live/input', '向实时游戏窗口发送操作失败', {
    method: 'POST',
    body: action,
  });
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function captureLiveSmokeImageAttachment(): Promise<{
  attachment: ChatImageAttachment;
  seq: number;
  width: number;
  height: number;
  captureMethod: string;
}> {
  const res = await apiFetch('/api/workbench/smoke/live/frame?fresh=1&format=png');
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    let msg = '抓取实时游戏截图失败';
    try {
      const parsed = JSON.parse(errText);
      if (parsed?.error) msg = String(parsed.error);
    } catch {
      if (errText.trim()) msg = errText.trim();
    }
    throw new Error(msg);
  }
  const buf = await res.arrayBuffer();
  const rawMime = (res.headers.get('Content-Type') || 'image/png').split(';')[0].trim().toLowerCase();
  const mimeType: SupportedImageMimeType =
    rawMime === 'image/jpeg' || rawMime === 'image/webp' || rawMime === 'image/gif'
      ? rawMime
      : 'image/png';
  const seq = Number(res.headers.get('X-Frame-Seq') || 0);
  const width = Number(res.headers.get('X-Frame-Width') || 0);
  const height = Number(res.headers.get('X-Frame-Height') || 0);
  const captureMethod = res.headers.get('X-Capture-Method') || 'unknown';
  const ext = mimeType === 'image/jpeg' ? 'jpg' : 'png';
  return {
    attachment: {
      data: arrayBufferToBase64(buf),
      mimeType,
      name: `smoke-live-${seq || Date.now()}.${ext}`,
    },
    seq,
    width,
    height,
    captureMethod,
  };
}

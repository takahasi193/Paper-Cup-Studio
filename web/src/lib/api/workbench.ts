/**
 * Integrated VN workbench endpoints (detect, OSS toolbox, extract, roster, translate, corpus, QA, release).
 */

import { apiRequest } from './client.js';
import type { WorkbenchCorpusResponse, WorkbenchCorpusRow, WorkbenchState } from './types.js';

export function fetchWorkbenchState(
  forceRefresh = false,
  signal?: AbortSignal
): Promise<WorkbenchState> {
  return apiRequest(
    `/api/workbench/state${forceRefresh ? '?refresh=1' : ''}`,
    '获取工作台状态失败',
    { signal }
  );
}

export function installWorkbenchTool(toolId: string): Promise<{ ok: boolean; toolId: string }> {
  return apiRequest(
    `/api/workbench/tools/${encodeURIComponent(toolId)}/install`,
    '安装开源工具失败',
    { method: 'POST' }
  );
}

export function pickWorkbenchToolDir(
  initialDir?: string
): Promise<{ ok: boolean; canceled: boolean; path: string | null }> {
  return apiRequest('/api/workbench/tools/pick-dir', '选择本机工具目录失败', {
    method: 'POST',
    body: initialDir ? { initialDir } : {},
  });
}

export function bindWorkbenchLocalTool(
  toolId: string,
  dirPath: string
): Promise<{
  ok: boolean;
  toolId: string;
  bindingGroup: string;
  boundDir: string;
  detectedExecutables: string[];
}> {
  return apiRequest(
    `/api/workbench/tools/${encodeURIComponent(toolId)}/bind-local`,
    '绑定本机工具目录失败',
    { method: 'POST', body: { dirPath } }
  );
}

export function unbindWorkbenchLocalTool(toolId: string): Promise<{
  ok: boolean;
  toolId: string;
  bindingGroup: string;
}> {
  return apiRequest(
    `/api/workbench/tools/${encodeURIComponent(toolId)}/bind-local`,
    '解绑本机工具目录失败',
    { method: 'DELETE' }
  );
}

export function fetchWorkbenchCorpus(params: {
  track?: 'all' | 'scenario' | 'ui';
  filter?: 'all' | 'translated' | 'untranslated' | 'qa_issue';
  search?: string;
  page?: number;
  pageSize?: number;
} = {}): Promise<WorkbenchCorpusResponse> {
  const q = new URLSearchParams();
  if (params.track) q.set('track', params.track);
  if (params.filter) q.set('filter', params.filter);
  if (params.search) q.set('search', params.search);
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('pageSize', String(params.pageSize));
  return apiRequest(`/api/workbench/corpus?${q.toString()}`, '获取双语对照语料失败');
}

export function updateWorkbenchCorpusRow(params: {
  id: string;
  track: 'scenario' | 'ui';
  target: string;
}): Promise<{ ok: boolean; row: WorkbenchCorpusRow }> {
  return apiRequest('/api/workbench/corpus/row', '保存译文修改失败', {
    method: 'PATCH',
    body: params,
  });
}

export function buildWorkbenchReleaseZip(): Promise<{
  ok: boolean;
  zipPath: string;
  zipRel: string;
  fileCount: number;
  totalBytes: number;
}> {
  return apiRequest('/api/workbench/release/zip', '打包发布 ZIP 失败', { method: 'POST' });
}

export function openWorkbenchFolder(
  target: 'workspace' | 'unpacked' | 'patch' | 'release'
): Promise<{ ok: boolean; path: string }> {
  return apiRequest('/api/workbench/open-folder', '打开目录失败', {
    method: 'POST',
    body: { target },
  });
}

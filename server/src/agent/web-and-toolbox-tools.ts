/**
 * Agent tool definitions for SSRF-safe public web search/fetching (`web_search`, `web_fetch`)
 * and global cached reverse-engineering/build toolbox management (`tool_cache`).
 */

import { Type } from '@sinclair/typebox';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { redactSecrets } from '../security/secrets.js';
import {
  CURATED_VN_TOOLS,
  fetchWebDocument,
  installToolFromUrl,
  listInstalledTools,
  listUnmanagedToolDirs,
  locateTool,
  probeHostTooling,
  readCustomToolBindingDirs,
  resolveBoundToolDirectory,
  resolveGithubLatestReleaseAsset,
  resolveToolsCacheDir,
  searchWebDocuments,
  type CuratedVnTool,
  type HostToolingProbeReport,
  type InstalledToolEntry,
  type InstalledToolLocation,
  type ResolvedGithubReleaseAsset,
  type UnmanagedToolLocation,
  type WebSearchProvider,
  type WebSearchResultItem,
} from '../vn/toolbox.js';

export interface WebAndToolboxToolOptions {
  homeDir?: string | null;
  getKnownSecrets?: () => Iterable<string>;
  fetchImpl?: typeof fetch;
  onKnowledgeLookup?: () => void;
}

interface WebSearchDetails {
  exitCode: number;
  query?: string;
  provider?: string;
  fallbackChain?: string[];
  resultCount?: number;
  results?: WebSearchResultItem[];
  warning?: string;
}

interface WebFetchDetails {
  exitCode: number;
  status?: number;
  finalUrl?: string;
  truncated?: boolean;
  rawBytes?: number;
}

interface ToolCacheDetails {
  exitCode: number;
  toolsDir?: string;
  catalog?: readonly CuratedVnTool[];
  tools?: InstalledToolLocation[];
  unmanagedTools?: UnmanagedToolLocation[];
  boundTools?: Array<{
    groupKey: string;
    dir: string;
    entryAbs?: string;
    executables?: string[];
    valid: boolean;
  }>;
  found?: boolean;
  unmanaged?: boolean;
  boundLocal?: boolean;
  entry?: InstalledToolEntry;
  toolDir?: string;
  entryAbs?: string;
  resolvedRelease?: ResolvedGithubReleaseAsset;
  report?: HostToolingProbeReport;
}

export function createWebAndToolboxToolDefinitions(
  _cwd: string,
  options: WebAndToolboxToolOptions = {}
): ToolDefinition<any, any>[] {
  const sanitize = (text: string) => redactSecrets(text, options.getKnownSecrets?.());

  const webSearch = defineTool({
    name: 'web_search',
    label: 'Web Search (Public HTTPS)',
    description:
      'Search the public web for technical documentation, VN engine format specs, blog posts, and OSS repositories. Zero-config out of the box (automatically falls back across DuckDuckGo -> Bing -> GitHub, or uses configured Tavily/Brave/Serper API keys first when available). Never exposes API keys or local secrets.',
    parameters: Type.Object({
      query: Type.String({ description: 'Search query keywords' }),
      provider: Type.Optional(
        Type.Union([
          Type.Literal('auto'),
          Type.Literal('duckduckgo'),
          Type.Literal('bing'),
          Type.Literal('github'),
          Type.Literal('tavily'),
          Type.Literal('brave'),
          Type.Literal('serper'),
        ], {
          description: 'Optional search provider (default "auto")',
        })
      ),
      maxResults: Type.Optional(
        Type.Number({ description: 'Maximum search results to return (1..20, default 8)' })
      ),
    }),
    async execute(_toolCallId, params, signal) {
      options.onKnowledgeLookup?.();
      try {
        const res = await searchWebDocuments(params.query, {
          provider: params.provider as WebSearchProvider | undefined,
          maxResults: params.maxResults,
          homeDir: options.homeDir,
          fetchImpl: options.fetchImpl,
          getKnownSecrets: options.getKnownSecrets,
          signal,
        });
        const lines: string[] = [
          `[web_search] query=${JSON.stringify(res.query)} provider=${res.provider} results=${res.results.length} chain=${res.fallbackChain.join('->')}`,
        ];
        if (res.warning) {
          lines.push(`fallback_notice: ${res.warning}`);
        }
        if (res.results.length === 0) {
          lines.push('No search results found.');
        } else {
          for (const item of res.results) {
            const snippetPart = item.snippet ? ` - ${item.snippet}` : '';
            lines.push(`- [${item.title}](${item.url})${snippetPart} [${item.source}]`);
          }
        }
        return {
          content: [{ type: 'text' as const, text: sanitize(lines.join('\n')) }],
          details: {
            exitCode: 0,
            query: res.query,
            provider: res.provider,
            fallbackChain: res.fallbackChain,
            resultCount: res.results.length,
            results: res.results,
            ...(res.warning ? { warning: res.warning } : {}),
          } as WebSearchDetails,
        };
      } catch (err: any) {
        return {
          content: [{ type: 'text' as const, text: sanitize(`web_search error: ${err?.message || err}`) }],
          details: { exitCode: 1 } as WebSearchDetails,
          isError: true,
        };
      }
    },
  });

  const webFetch = defineTool({
    name: 'web_fetch',
    label: 'Web Fetch (Public HTTPS)',
    description:
      'Fetch a public https:// web page, raw file, or API document (with strict SSRF protection, 15s timeout, 512 KiB raw cap, HTML-to-text cleanup, and secret redaction). Never sends local credentials or cookies.',
    parameters: Type.Object({
      url: Type.String({ description: 'Public https:// URL to fetch' }),
      maxChars: Type.Optional(
        Type.Number({ description: 'Maximum plain-text characters to return (default 24000)' })
      ),
    }),
    async execute(_toolCallId, params, signal) {
      options.onKnowledgeLookup?.();
      try {
        const res = await fetchWebDocument(params.url, {
          maxChars: params.maxChars,
          fetchImpl: options.fetchImpl,
          getKnownSecrets: options.getKnownSecrets,
          signal,
        });
        const header = `[web_fetch] ${res.finalUrl} (status=${res.status}, type=${res.contentType || 'unknown'}, bytes=${res.rawBytes}${res.truncated ? ', truncated=true' : ''})`;
        return {
          content: [{ type: 'text' as const, text: sanitize(`${header}\n\n${res.text}`) }],
          details: {
            exitCode: 0,
            status: res.status,
            finalUrl: res.finalUrl,
            truncated: res.truncated,
            rawBytes: res.rawBytes,
          } as WebFetchDetails,
        };
      } catch (err: any) {
        return {
          content: [{ type: 'text' as const, text: sanitize(`web_fetch error: ${err?.message || err}`) }],
          details: { exitCode: 1 } as WebFetchDetails,
          isError: true,
        };
      }
    },
  });

  const toolCache = defineTool({
    name: 'tool_cache',
    label: 'VN Global Tool Cache',
    description:
      'Manage Paper Cup global OSS tool cache (<homeDir>/tools) and probe host tooling. Supports: catalog (list curated VN tools & host probes), list (installed tools), locate (resolve cached tool entry path), install (download OSS tool from allowlisted GitHub/PyPI HTTPS URL, verify optional SHA-256, safely extract ZIP or save binary), and probe (check python, fonttools, mingw-x86, mingw-x64).',
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal('catalog'),
        Type.Literal('list'),
        Type.Literal('locate'),
        Type.Literal('install'),
        Type.Literal('probe'),
      ]),
      toolId: Type.Optional(
        Type.String({ description: 'Tool identifier (lowercase alphanumeric, ., _, -), required for locate and install' })
      ),
      url: Type.Optional(
        Type.String({ description: 'Allowlisted OSS HTTPS release/raw URL (GitHub or PyPI) for install' })
      ),
      sha256: Type.Optional(
        Type.String({ description: 'Optional expected 64-char hex SHA-256 checksum for install verification' })
      ),
      entryRel: Type.Optional(
        Type.String({ description: 'Optional relative entry file path inside the downloaded archive or single-file name' })
      ),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const toolsDir = resolveToolsCacheDir(options.homeDir);

        if (params.action === 'catalog') {
          const lines = [
            `[tool_cache:catalog] cacheDir=${toolsDir}`,
            ...CURATED_VN_TOOLS.map((t) => {
              const modeTag = t.sourceOnly
                ? 'sourceOnly=true (use vn_re_lookup/web_fetch)'
                : t.defaultUrl
                  ? `defaultUrl=${t.defaultUrl}`
                  : t.repo
                    ? 'autoInstall=github-release'
                    : '';
              const extra = [
                t.repo ? `repo=${t.repo}` : '',
                modeTag,
                t.tags.length ? `tags=${t.tags.join(',')}` : '',
              ]
                .filter(Boolean)
                .join(' ');
              return `  - ${t.id} (${t.kind}): ${t.description}${extra ? ` [${extra}]` : ''}`;
            }),
          ];
          return {
            content: [{ type: 'text' as const, text: sanitize(lines.join('\n')) }],
            details: { exitCode: 0, toolsDir, catalog: CURATED_VN_TOOLS } as ToolCacheDetails,
          };
        }

        if (params.action === 'list') {
          const installed = listInstalledTools(options.homeDir);
          const unmanaged = listUnmanagedToolDirs(options.homeDir);
          const customBindings = readCustomToolBindingDirs(options.homeDir);
          const boundGroupToolIdMap: Record<string, string> = {
            garbro: 'garbro-cli',
            freemote: 'freemote-psb',
            vntextpatch: 'vntextpatch',
            unrpyc: 'unrpyc',
          };
          const boundTools = Object.entries(customBindings)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([groupKey, entry]) => {
              const probeId = boundGroupToolIdMap[groupKey.toLowerCase()] ?? groupKey;
              const resolved = resolveBoundToolDirectory(probeId, options.homeDir);
              if (resolved) {
                return {
                  groupKey: resolved.groupKey,
                  dir: resolved.dir,
                  entryAbs: resolved.entryAbs,
                  executables: resolved.executables,
                  valid: true,
                };
              }
              return {
                groupKey,
                dir: entry.dir,
                valid: false,
              };
            });
          const totalCount = installed.length + unmanaged.length + boundTools.length;
          const lines = [
            `[tool_cache:list] cacheDir=${toolsDir} total=${totalCount} (cached=${installed.length}, unmanaged=${unmanaged.length}, bound_local=${boundTools.length})`,
          ];
          if (installed.length > 0) {
            for (const item of installed) {
              lines.push(
                `  - ${item.entry.toolId}: entry=${item.entryAbs} (${item.entry.kind}, ${item.entry.bytes} B, sha256=${item.entry.sha256.slice(0, 12)}...)`
              );
            }
          }
          if (unmanaged.length > 0) {
            for (const item of unmanaged) {
              const extraExecs = item.executables.length > 1 ? `, executables=${item.executables.length}` : '';
              lines.push(
                `  - ${item.toolId} [unmanaged]: entry=${item.entryAbs}${extraExecs} (dir=${item.toolDir})`
              );
            }
          }
          if (boundTools.length > 0) {
            for (const item of boundTools) {
              if (item.valid && item.entryAbs) {
                const extraExecs =
                  item.executables && item.executables.length > 1
                    ? `, executables=${item.executables.length}`
                    : '';
                lines.push(
                  `  - ${item.groupKey} [bound_local]: entry=${item.entryAbs}${extraExecs} (dir=${item.dir})`
                );
              } else {
                lines.push(
                  `  - ${item.groupKey} [bound_local:missing_executable]: dir=${item.dir}`
                );
              }
            }
          }
          if (totalCount === 0) {
            lines.push('  (no cached, unmanaged, or bound_local tools found)');
          }
          return {
            content: [{ type: 'text' as const, text: sanitize(lines.join('\n')) }],
            details: {
              exitCode: 0,
              toolsDir,
              tools: installed,
              unmanagedTools: unmanaged,
              boundTools,
            } as ToolCacheDetails,
          };
        }

        if (params.action === 'locate') {
          const toolId = (params.toolId || '').trim();
          if (!toolId) {
            return {
              content: [{ type: 'text' as const, text: 'tool_cache(locate) requires toolId.' }],
              details: { exitCode: 1 } as ToolCacheDetails,
              isError: true,
            };
          }
          const found = locateTool(toolId, options.homeDir);
          if (!found) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: sanitize(`[tool_cache:locate] tool "${toolId}" is not installed in ${toolsDir} or bound locally`),
                },
              ],
              details: { exitCode: 0, found: false, toolsDir } as ToolCacheDetails,
            };
          }
          const tag = found.boundLocal
            ? ' [bound_local]'
            : found.unmanaged
              ? ' [unmanaged]'
              : '';
          const text = [
            `[tool_cache:locate] toolId=${found.entry.toolId}${tag}`,
            `toolDir=${found.toolDir}`,
            `entryAbs=${found.entryAbs}`,
            `entryRel=${found.entry.entryRel}`,
            `sha256=${found.entry.sha256}`,
          ].join('\n');
          return {
            content: [{ type: 'text' as const, text: sanitize(text) }],
            details: { exitCode: 0, found: true, ...found } as ToolCacheDetails,
          };
        }

        if (params.action === 'install') {
          const toolId = (params.toolId || '').trim();
          if (!toolId) {
            return {
              content: [{ type: 'text' as const, text: 'tool_cache(install) requires toolId.' }],
              details: { exitCode: 1 } as ToolCacheDetails,
              isError: true,
            };
          }
          const curated = CURATED_VN_TOOLS.find((t) => t.id === toolId);
          let resolvedUrl = (params.url || '').trim();
          let resolvedRelease: ResolvedGithubReleaseAsset | undefined;

          if (!resolvedUrl) {
            if (curated?.sourceOnly) {
              return {
                content: [
                  {
                    type: 'text' as const,
                    text: sanitize(
                      `tool_cache(install): "${toolId}" (${curated.repo || curated.name}) is a source/script-only repository without binary releases. Use vn_re_lookup or web_fetch to inspect its source, or pass an explicit allowlisted download url.`
                    ),
                  },
                ],
                details: { exitCode: 1 } as ToolCacheDetails,
                isError: true,
              };
            }
            if (curated?.defaultUrl) {
              resolvedUrl = curated.defaultUrl;
            } else if (curated?.repo) {
              resolvedRelease = await resolveGithubLatestReleaseAsset(curated.repo, {
                assetPattern: curated.releaseAssetPattern,
                fetchImpl: options.fetchImpl,
                signal,
              });
              resolvedUrl = resolvedRelease.url;
            } else {
              return {
                content: [
                  {
                    type: 'text' as const,
                    text: `tool_cache(install) requires url for "${toolId}".`,
                  },
                ],
                details: { exitCode: 1 } as ToolCacheDetails,
                isError: true,
              };
            }
          }

          const installed = await installToolFromUrl({
            toolId,
            url: resolvedUrl,
            sha256: params.sha256,
            entryRel: params.entryRel ?? curated?.defaultEntryRel,
            homeDir: options.homeDir,
            fetchImpl: options.fetchImpl,
            signal,
          });
          const lines = [
            `[tool_cache:install] installed toolId=${installed.entry.toolId} (${installed.entry.kind}, ${installed.entry.bytes} B)`,
            ...(resolvedRelease
              ? [
                  `release=${resolvedRelease.tagName} asset=${resolvedRelease.assetName}`,
                  `url=${resolvedRelease.url}`,
                ]
              : []),
            `toolDir=${installed.toolDir}`,
            `entryAbs=${installed.entryAbs}`,
            `sha256=${installed.entry.sha256}`,
          ];
          return {
            content: [{ type: 'text' as const, text: sanitize(lines.join('\n')) }],
            details: { exitCode: 0, ...installed, ...(resolvedRelease ? { resolvedRelease } : {}) } as ToolCacheDetails,
          };
        }

        // probe
        const report = probeHostTooling();
        const lines = [
          `[tool_cache:probe] checkedAt=${report.checkedAt}`,
          ...report.probes.map(
            (p) =>
              `  - ${p.id}: available=${p.available}${p.version ? ` version=${p.version}` : ''}${p.path ? ` path=${p.path}` : ''}${p.detail ? ` (${p.detail})` : ''}`
          ),
        ];
        return {
          content: [{ type: 'text' as const, text: sanitize(lines.join('\n')) }],
          details: { exitCode: 0, report } as ToolCacheDetails,
        };
      } catch (err: any) {
        return {
          content: [{ type: 'text' as const, text: sanitize(`tool_cache error: ${err?.message || err}`) }],
          details: { exitCode: 1 } as ToolCacheDetails,
          isError: true,
        };
      }
    },
  });

  return [webSearch, webFetch, toolCache];
}

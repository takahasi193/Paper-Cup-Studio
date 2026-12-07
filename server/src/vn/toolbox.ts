/**
 * Pure Node.js standard-library VN reverser & build toolbox manager and SSRF-safe web fetcher.
 *
 * Zero external npm dependencies:
 * - Curated catalog of OSS VN reverse-engineering tools + host toolchain probes
 * - Strict SSRF-safe public HTTPS URL validation and OSS release host allowlisting
 * - Bounded web document fetcher with HTML-to-text extraction and secret redaction
 * - Pure-Node ZIP extractor with Zip-Slip, symlink, file-count, and zip-bomb protections
 * - Atomic tool cache under `<homeDir>/tools` (`registry.json`)
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { config } from '../config.js';
import { redactSecrets } from '../security/secrets.js';
import { scanWorkspace, type ArchiveHit } from './archives.js';
import { isSymlinkPath, parseTomlSections, pickTomlString, realpathSafe, resolveHomeDir } from './profile.js';
import { resolveWorkspacePaths } from './workspace-paths.js';

export interface CuratedVnTool {
  id: string;
  name: string;
  kind: 'downloadable' | 'host_probe';
  description: string;
  repo?: string;
  homepage?: string;
  defaultUrl?: string;
  defaultEntryRel?: string;
  releaseAssetPattern?: string;
  sourceOnly?: boolean;
  tags: string[];
}

export interface InstalledToolEntry {
  toolId: string;
  url: string;
  sha256: string;
  bytes: number;
  entryRel: string;
  installedAt: string;
  kind: 'zip' | 'single_file';
}

export interface ToolRegistry {
  schema: 1;
  updatedAt: string;
  tools: Record<string, InstalledToolEntry>;
}

export interface InstalledToolLocation {
  entry: InstalledToolEntry;
  toolDir: string;
  entryAbs: string;
  unmanaged?: boolean;
  boundLocal?: boolean;
}

export interface ResolvedGithubReleaseAsset {
  url: string;
  assetName: string;
  tagName: string;
  size?: number;
}

export interface UnmanagedToolLocation {
  toolId: string;
  toolDir: string;
  entryAbs: string;
  executables: string[];
  unmanaged: true;
}

export interface WebDocumentResult {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  text: string;
  truncated: boolean;
  rawBytes: number;
}

export type WebSearchProvider = 'auto' | 'duckduckgo' | 'bing' | 'github' | 'tavily' | 'brave' | 'serper';

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  source: string;
}

export interface WebSearchResponse {
  query: string;
  provider: string;
  fallbackChain: string[];
  results: WebSearchResultItem[];
  warning?: string;
}

export interface WebSearchOptions {
  maxResults?: number;
  provider?: WebSearchProvider;
  homeDir?: string | null;
  fetchImpl?: typeof fetch;
  getKnownSecrets?: () => Iterable<string>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ExtractZipResult {
  files: string[];
  totalBytes: number;
}

export interface HostToolProbe {
  id: 'python' | 'fonttools' | 'unitypy' | 'mingw-x86' | 'mingw-x64';
  available: boolean;
  path?: string;
  version?: string;
  detail?: string;
}

export interface HostToolingProbeReport {
  checkedAt: string;
  probes: HostToolProbe[];
  optionalProbes?: HostToolProbe[];
}

export const CURATED_VN_TOOLS: readonly CuratedVnTool[] = Object.freeze([
  {
    id: 'garbro-cli',
    name: 'GARbro CLI / Source',
    kind: 'downloadable',
    description: 'Open-source Visual Novel archive/image/audio extraction suite (Siglus, BGI, Artemis, YU-RIS, Majiro, QLIE, etc.).',
    repo: 'morkt/GARbro',
    homepage: 'https://github.com/morkt/GARbro',
    releaseAssetPattern: '(?:GARbro|Console).*\\.zip$',
    tags: ['archive', 'unpack', 'siglus', 'bgi', 'artemis', 'majiro', 'yuris', 'qlie'],
  },
  {
    id: 'garbro-mod',
    name: 'GARbro Mod Portable',
    kind: 'downloadable',
    description: 'Maintained portable GARbro Mod fork with GARbro.Console.exe & GARbro.GUI.exe for 200+ commercial VN engines (Artemis .pfs, CatSystem2 .int, Siglus, BGI, etc.).',
    repo: 'crskycode/GARbro',
    homepage: 'https://github.com/crskycode/GARbro',
    releaseAssetPattern: 'GARbro.*\\.zip$',
    tags: ['archive', 'unpack', 'garbro', 'artemis', 'catsystem2', 'siglus', 'bgi', 'majiro', 'yuris', 'qlie'],
  },
  {
    id: 'vntextpatch',
    name: 'VNTextPatch / VNTranslationTools',
    kind: 'downloadable',
    description: 'Visual Novel script extraction and insertion CLI supporting CatSystem2 (.cst), Artemis (.ast/.asb), Siglus, RealLive, BGI/Ethornell, Majiro, YU-RIS, QLIE, AdvHD, and Softpal.',
    repo: 'arcusmaximus/VNTranslationTools',
    homepage: 'https://github.com/arcusmaximus/VNTranslationTools',
    releaseAssetPattern: '(?:VNTranslationTools|VNTextPatch).*\\.zip$',
    tags: ['script', 'extract', 'insert', 'catsystem2', 'cst', 'artemis', 'ast', 'siglus', 'reallive', 'bgi', 'majiro', 'yuris', 'qlie', 'softpal', 'escude'],
  },
  {
    id: 'dir-a-revn',
    name: 'Dir-A ReVN',
    kind: 'downloadable',
    description: 'C++ Visual Novel unpackers, repackers, script text editors, and VFS hooks (GSD, ISM, PJADV, Valkyria).',
    repo: 'Dir-A/ReVN',
    homepage: 'https://github.com/Dir-A/ReVN',
    releaseAssetPattern: '\\.zip$',
    tags: ['revn', 'repack', 'vfs', 'hook', 'gsd', 'ism', 'pjadv', 'valkyria'],
  },
  {
    id: 'galgame-reverse',
    name: 'GalgameReverse',
    kind: 'downloadable',
    description: 'Galgame localization & reverse-engineering scripts, hooks, font builders, and engine analyzers (MAJIROv3, AZsystem, krkrz/hxv4).',
    repo: 'YuriSizuku/GalgameReverse',
    homepage: 'https://github.com/YuriSizuku/GalgameReverse',
    sourceOnly: true,
    tags: ['galgame', 'majiro', 'azsystem', 'krkr', 'krkrz', 'font', 'hook'],
  },
  {
    id: 'chinesize',
    name: 'regomne/chinesize (VN & CatSystem2 Reference)',
    kind: 'downloadable',
    description: 'Open-source Galgame localization patches, Win32 hooks, and archive/script reference implementations (CatSystem2, Siglus, BGI, Majiro, CMVS).',
    repo: 'regomne/chinesize',
    homepage: 'https://github.com/regomne/chinesize',
    sourceOnly: true,
    tags: ['catsystem2', 'cs2', 'kif', 'cst', 'siglus', 'bgi', 'majiro', 'hook', 'gbk'],
  },
  {
    id: 'rpatool',
    name: 'rpatool',
    kind: 'downloadable',
    description: "Standalone Python CLI to inspect, extract, and rebuild Ren'Py RPA archives (.rpa).",
    repo: 'Shizmob/rpatool',
    homepage: 'https://github.com/Shizmob/rpatool',
    defaultUrl: 'https://raw.githubusercontent.com/Shizmob/rpatool/master/rpatool',
    defaultEntryRel: 'rpatool',
    tags: ['renpy', 'rpa', 'unpack', 'repack', 'python'],
  },
  {
    id: 'freemote',
    name: 'FreeMote (PSB / E-mote)',
    kind: 'downloadable',
    description: 'Open-source PSB/MDF/SCN decompiler & compiler (PsbDecompile) for E-mote / KiriKiri PSB scripts.',
    repo: 'UlyssesWu/FreeMote',
    homepage: 'https://github.com/UlyssesWu/FreeMote',
    releaseAssetPattern: '(?:FreeMote|PsbDecompile).*\\.zip$',
    tags: ['psb', 'scn', 'emote', 'kirikiri', 'script', 'decode'],
  },
  {
    id: 'unrpyc',
    name: 'unrpyc (Ren\'Py Decompiler)',
    kind: 'downloadable',
    description: "Open-source Ren'Py compiled script (.rpyc) decompiler.",
    repo: 'CensoredUsername/unrpyc',
    homepage: 'https://github.com/CensoredUsername/unrpyc',
    releaseAssetPattern: '\\.zip$',
    sourceOnly: true,
    tags: ['renpy', 'rpyc', 'decompile', 'script', 'python'],
  },
  {
    id: 'rvpacker-txt-rs',
    name: 'rvpacker-txt-rs (RPG Maker XP/VX/VX Ace CLI)',
    kind: 'downloadable',
    description:
      'Headless Rust CLI to extract & write back RPG Maker XP (.rxdata), VX (.rvdata), VX Ace (.rvdata2), and RM2k/2k3 Ruby Marshal / binary data into structured `.txt` files.',
    repo: 'RPG-Maker-Translation-Tools/rvpacker-txt-rs',
    homepage: 'https://github.com/RPG-Maker-Translation-Tools/rvpacker-txt-rs',
    releaseAssetPattern: '(?:windows|win64|x86_64.*windows).*\\.(?:zip|exe)$',
    tags: ['rpgmaker', 'rgss', 'rgssad', 'rgss2a', 'rgss3a', 'rxdata', 'rvdata', 'rvdata2', 'extract', 'insert'],
  },
  {
    id: 'alice-tools',
    name: 'alice-tools (AliceSoft System 4 / AIN / AFA CLI)',
    kind: 'downloadable',
    description:
      'Headless CLI (alice) to inspect, unpack, edit, and rebuild AliceSoft System 3/4 archives (.afa/.ald), compiled scripts (.ain), and data containers (.ex).',
    repo: 'nunuhara/alice-tools',
    homepage: 'https://github.com/nunuhara/alice-tools',
    releaseAssetPattern: 'alice-tools-.*\\.zip$',
    tags: ['alicesoft', 'system4', 'ain', 'afa', 'ald', 'ex', 'unpack', 'repack', 'script'],
  },
  {
    id: 'sc3tools',
    name: 'sc3tools (MAGES. / 5pb. SCX / MSB CLI)',
    kind: 'downloadable',
    description:
      'Headless Rust CLI (sc3tools) by Committee of Zero to extract and replace text in MAGES./5pb. visual novel scripts (.scx, .msb).',
    repo: 'CommitteeOfZero/sc3tools',
    homepage: 'https://github.com/CommitteeOfZero/sc3tools',
    releaseAssetPattern: 'sc3tools.*\\.(?:exe|zip)$',
    tags: ['mages', '5pb', 'sc3', 'scx', 'msb', 'steinsgate', 'extract', 'insert', 'script'],
  },
  {
    id: 'assetripper',
    name: 'AssetRipper (Unity Read-Only Asset Export Reference)',
    kind: 'downloadable',
    description:
      'Open-source Unity asset extractor for inspecting serialized assets, AssetBundles, TextAssets, and MonoBehaviour layouts (read-only export reference; pair with UnityPy for writeback).',
    repo: 'AssetRipper/AssetRipper',
    homepage: 'https://github.com/AssetRipper/AssetRipper',
    releaseAssetPattern: 'AssetRipper_win_x64\\.zip$',
    tags: ['unity', 'assetbundle', 'unityfs', 'textasset', 'monobehaviour', 'utage', 'naninovel', 'unpack'],
  },
  {
    id: 'il2cppdumper',
    name: 'Il2CppDumper (Unity IL2CPP Metadata Recovery)',
    kind: 'downloadable',
    description:
      'Headless Unity IL2CPP dumper (GameAssembly.dll + global-metadata.dat -> dump.cs / DummyDll) for recovering script/MonoBehaviour class schemas without raw full-binary disassembly.',
    repo: 'Perfare/Il2CppDumper',
    homepage: 'https://github.com/Perfare/Il2CppDumper',
    releaseAssetPattern: 'Il2CppDumper-win-v.*\\.zip$',
    tags: ['unity', 'il2cpp', 'metadata', 'monobehaviour', 'dummydll', 'reverse'],
  },
  {
    id: 'python',
    name: 'Host Python 3',
    kind: 'host_probe',
    description: 'Host Python interpreter used for deterministic VN reverse-engineering, unpack/build_patch adapters, and font patching.',
    tags: ['runtime', 'python'],
  },
  {
    id: 'fonttools',
    name: 'Python fontTools',
    kind: 'host_probe',
    description: 'Python fontTools library for SFNT/TTF/TTC cmap inspection, glyph transplantation, and private font building.',
    tags: ['font', 'ttf', 'ttc', 'python'],
  },
  {
    id: 'unitypy',
    name: 'Python UnityPy',
    kind: 'host_probe',
    description: 'Optional Python UnityPy library for headless Unity AssetBundle / resources.assets TextAsset and Font inspection and repacking (pip install UnityPy).',
    tags: ['unity', 'assetbundle', 'unityfs', 'textasset', 'python'],
  },
  {
    id: 'mingw-x86',
    name: 'MinGW-w64 x86 (32-bit)',
    kind: 'host_probe',
    description: '32-bit MinGW-w64 C toolchain (i686-w64-mingw32-gcc) for compiling x86 Win32 proxy/hook DLLs.',
    tags: ['compiler', 'mingw', 'x86', 'win32', 'dll'],
  },
  {
    id: 'mingw-x64',
    name: 'MinGW-w64 x64 (64-bit)',
    kind: 'host_probe',
    description: '64-bit MinGW-w64 C toolchain (x86_64-w64-mingw32-gcc) for compiling x64 Win32 proxy/hook DLLs.',
    tags: ['compiler', 'mingw', 'x64', 'win64', 'dll'],
  },
]);

export const TOOL_DOWNLOAD_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'pypi.org',
  'files.pythonhosted.org',
]);

const SAFE_TOOL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DEFAULT_WEB_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_WEB_FETCH_MAX_RAW_BYTES = 512 * 1024;
const DEFAULT_WEB_FETCH_MAX_CHARS = 24_000;
const MAX_WEB_REDIRECTS = 5;

const TOOL_DOWNLOAD_TIMEOUT_MS = 60_000;
const TOOL_DOWNLOAD_MAX_BYTES = 128 * 1024 * 1024;
const DEFAULT_ZIP_MAX_FILES = 4096;
const DEFAULT_ZIP_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

export function resolveToolsCacheDir(homeDir?: string | null): string {
  const effectiveHome = homeDir && homeDir.trim() ? path.resolve(homeDir.trim()) : resolveHomeDir();
  return path.join(effectiveHome, 'tools');
}

function parseIpv6ToWords(rawIp: string): number[] | null {
  const zoneIdx = rawIp.indexOf('%');
  const ip = zoneIdx >= 0 ? rawIp.slice(0, zoneIdx) : rawIp;
  if (!ip) return null;

  let work = ip.toLowerCase();
  const lastColon = work.lastIndexOf(':');
  if (lastColon >= 0 && work.slice(lastColon + 1).includes('.')) {
    const ipv4Part = work.slice(lastColon + 1);
    if (net.isIPv4(ipv4Part) !== true) {
      return null;
    }
    const octets = ipv4Part.split('.').map((part) => Number(part));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblParts = work.split('::');
  if (dblParts.length > 2) return null;

  const parseGroups = (seg: string): number[] | null => {
    if (!seg) return [];
    const parts = seg.split(':');
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };

  if (dblParts.length === 1) {
    const words = parseGroups(dblParts[0]);
    return words && words.length === 8 ? words : null;
  }

  const left = parseGroups(dblParts[0]);
  const right = parseGroups(dblParts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function isBlockedIpLiteral(rawHost: string): boolean {
  const bare = rawHost.replace(/^\[|\]$/g, '');
  if (!bare) return false;

  // Reject any scoped IPv6 zone identifier unconditionally (link-local/interface-scoped)
  if (bare.includes('%')) {
    const unzoned = bare.split('%')[0];
    if (net.isIP(unzoned) !== 0) return true;
  }

  const ipType = net.isIP(bare);
  if (ipType === 4) {
    const octets = bare.split('.').map((p) => Number(p));
    return isBlockedIpv4(octets);
  }
  if (ipType === 6) {
    const words = parseIpv6ToWords(bare);
    if (!words) return true;

    const allZero = words.every((w) => w === 0);
    if (allZero) return true; // :: unspecified

    const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
    if (isLoopback) return true; // ::1

    if ((words[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((words[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast

    // IPv4-mapped IPv6 ::ffff:0:0/96
    const isIpv4Mapped = words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff;
    if (isIpv4Mapped) return true;

    // IPv4-compatible IPv6 ::/96
    const isIpv4Compat = words.slice(0, 6).every((w) => w === 0);
    if (isIpv4Compat) return true;
  }
  return false;
}

export function validatePublicHttpsUrl(rawUrl: string): URL {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    throw new Error('URL is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Only https:// URLs are allowed (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are prohibited');
  }
  const rawHost = parsed.hostname.toLowerCase();
  const normalizedHost = rawHost.replace(/\.+$/, '');
  if (!normalizedHost) {
    throw new Error('URL hostname is missing');
  }
  if (
    normalizedHost === 'localhost' ||
    normalizedHost === 'local' ||
    normalizedHost === 'internal' ||
    normalizedHost.endsWith('.localhost') ||
    normalizedHost.endsWith('.local') ||
    normalizedHost.endsWith('.internal')
  ) {
    throw new Error(`Private or local hostname is prohibited: ${normalizedHost}`);
  }
  if (isBlockedIpLiteral(normalizedHost)) {
    throw new Error(`Private/loopback/link-local/unspecified IP address is prohibited: ${normalizedHost}`);
  }
  return parsed;
}

export function validateToolDownloadUrl(rawUrl: string): URL {
  const parsed = validatePublicHttpsUrl(rawUrl);
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!TOOL_DOWNLOAD_ALLOWED_HOSTS.has(host)) {
    throw new Error(`Host "${host}" is not in the OSS tool download allowlist`);
  }
  return parsed;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function stripHtmlToReadableText(html: string): string {
  const withoutScripts = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(?:p|div|li|br|tr|td|th|h[1-6]|pre|blockquote|section|article|header|footer|hr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');

  return decodeHtmlEntities(withoutScripts)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function readResponseBufferBounded(
  res: Response,
  maxBytes: number,
  options: { failOnExceed: boolean }
): Promise<{ buffer: Buffer; truncated: boolean }> {
  const limit = Math.max(1, Math.floor(maxBytes));
  if (!res.body) {
    let rawBuf: Buffer;
    if (typeof res.arrayBuffer === 'function') {
      rawBuf = Buffer.from(await res.arrayBuffer());
    } else {
      rawBuf = Buffer.from(await res.text(), 'utf8');
    }
    if (rawBuf.length > limit) {
      if (options.failOnExceed) {
        throw new Error(`Response exceeded maximum size limit (${limit} bytes)`);
      }
      return { buffer: rawBuf.subarray(0, limit), truncated: true };
    }
    return { buffer: rawBuf, truncated: false };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > limit) {
        if (options.failOnExceed) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel errors
          }
          throw new Error(`Response exceeded maximum size limit (${limit} bytes)`);
        }
        const room = limit - total;
        if (room > 0) {
          chunks.push(value.subarray(0, room));
          total += room;
        }
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore lock release errors
    }
  }

  return { buffer: Buffer.concat(chunks, total), truncated };
}

function stripCrossHostAuthHeaders(headers: Record<string, string>): void {
  for (const key of Object.keys(headers)) {
    const low = key.toLowerCase();
    if (low === 'authorization' || low === 'x-api-key' || low === 'x-subscription-token') {
      delete headers[key];
    }
  }
}

async function fetchWithSafeRedirects(
  initialUrl: URL,
  validateUrl: (raw: string) => URL,
  fetchFn: typeof fetch,
  timeoutMs: number,
  headers: Record<string, string>,
  externalSignal?: AbortSignal,
  requestOptions?: { method?: 'GET' | 'POST'; body?: string }
): Promise<{ response: Response; finalUrl: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  const onParentAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason);
  } else {
    externalSignal?.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    let current = initialUrl;
    let activeHeaders = { ...headers };
    let method: 'GET' | 'POST' = requestOptions?.method ?? 'GET';
    let body: string | undefined = method === 'POST' ? requestOptions?.body : undefined;
    for (let hop = 0; hop <= MAX_WEB_REDIRECTS; hop++) {
      const res = await fetchFn(current.toString(), {
        method,
        ...(method === 'POST' && body !== undefined ? { body } : {}),
        headers: activeHeaders,
        redirect: 'manual',
        credentials: 'omit',
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        if (hop >= MAX_WEB_REDIRECTS) {
          throw new Error(`Exceeded maximum redirects (${MAX_WEB_REDIRECTS})`);
        }
        const location = res.headers.get('location');
        if (!location) {
          throw new Error(`HTTP ${res.status} redirect missing Location header`);
        }
        const nextResolved = new URL(location, current).toString();
        const nextUrl = validateUrl(nextResolved);
        if (nextUrl.hostname.toLowerCase() !== current.hostname.toLowerCase()) {
          stripCrossHostAuthHeaders(activeHeaders);
        }
        if (method === 'POST' && (res.status === 301 || res.status === 302 || res.status === 303)) {
          method = 'GET';
          body = undefined;
          delete activeHeaders['Content-Type'];
          delete activeHeaders['content-type'];
        }
        current = nextUrl;
        continue;
      }

      return { response: res, finalUrl: current.toString() };
    }
    throw new Error(`Exceeded maximum redirects (${MAX_WEB_REDIRECTS})`);
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onParentAbort);
  }
}

export async function fetchWebDocument(
  rawUrl: string,
  options: {
    maxChars?: number;
    maxRawBytes?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    getKnownSecrets?: () => Iterable<string>;
    signal?: AbortSignal;
  } = {}
): Promise<WebDocumentResult> {
  const validated = validatePublicHttpsUrl(rawUrl);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(500, Math.min(120_000, Math.floor(options.timeoutMs ?? DEFAULT_WEB_FETCH_TIMEOUT_MS)));
  const maxRawBytes = Math.max(1024, Math.floor(options.maxRawBytes ?? DEFAULT_WEB_FETCH_MAX_RAW_BYTES));
  const maxChars = Math.max(100, Math.floor(options.maxChars ?? DEFAULT_WEB_FETCH_MAX_CHARS));

  const headers: Record<string, string> = {
    'User-Agent': 'PaperCup-WebFetch/1.0',
    Accept: 'text/html, text/plain, application/json, application/xml;q=0.9, */*;q=0.8',
  };

  const { response, finalUrl } = await fetchWithSafeRedirects(
    validated,
    validatePublicHttpsUrl,
    fetchFn,
    timeoutMs,
    headers,
    options.signal
  );

  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status} fetching ${redactSecrets(finalUrl, options.getKnownSecrets?.())}`);
  }

  const contentType = response.headers.get('content-type') || '';
  const { buffer, truncated: rawTruncated } = await readResponseBufferBounded(response, maxRawBytes, {
    failOnExceed: false,
  });

  const rawText = buffer.toString('utf8');
  const processed = contentType.toLowerCase().includes('html')
    ? stripHtmlToReadableText(rawText)
    : rawText.replace(/\r\n/g, '\n');

  const redacted = redactSecrets(processed, options.getKnownSecrets?.());
  const charsTruncated = redacted.length > maxChars;
  const text = charsTruncated ? redacted.slice(0, maxChars) : redacted;

  return {
    url: validated.toString(),
    finalUrl: redactSecrets(finalUrl, options.getKnownSecrets?.()),
    status: response.status,
    contentType,
    text,
    truncated: rawTruncated || charsTruncated,
    rawBytes: buffer.length,
  };
}

const VALID_WEB_SEARCH_PROVIDERS: ReadonlySet<WebSearchProvider> = new Set([
  'auto',
  'duckduckgo',
  'bing',
  'github',
  'tavily',
  'brave',
  'serper',
]);

type ConcreteSearchProvider = Exclude<WebSearchProvider, 'auto'>;

interface ResolvedSearchConfig {
  provider: WebSearchProvider;
  tavilyApiKey?: string;
  braveApiKey?: string;
  serperApiKey?: string;
}

function normalizeSearchProvider(raw: unknown): WebSearchProvider | undefined {
  if (typeof raw !== 'string') return undefined;
  const low = raw.trim().toLowerCase() as WebSearchProvider;
  return VALID_WEB_SEARCH_PROVIDERS.has(low) ? low : undefined;
}

function resolveSearchConfigPaths(homeDir?: string | null): string[] {
  if (homeDir === null) return [];
  if (typeof homeDir === 'string' && homeDir.trim()) {
    const resolved = path.resolve(homeDir.trim());
    if (path.basename(resolved).toLowerCase() === '.papercup') {
      return [path.join(resolved, 'config.toml')];
    }
    return [path.join(resolved, '.papercup', 'config.toml'), path.join(resolved, 'config.toml')];
  }
  const effectiveHome = resolveHomeDir();
  if (path.basename(effectiveHome).toLowerCase() === '.papercup') {
    return [path.join(effectiveHome, 'config.toml')];
  }
  return [path.join(effectiveHome, '.papercup', 'config.toml'), path.join(effectiveHome, 'config.toml')];
}

function readSearchConfig(homeDir?: string | null, explicitProvider?: WebSearchProvider): ResolvedSearchConfig {
  let tomlSearch: Record<string, unknown> | undefined;
  for (const cand of resolveSearchConfigPaths(homeDir)) {
    if (isSymlinkPath(cand) || !fs.existsSync(cand)) continue;
    try {
      if (!fs.statSync(cand).isFile()) continue;
      const raw = fs.readFileSync(cand, 'utf8');
      const section = parseTomlSections(raw).search;
      if (section && Object.keys(section).length > 0) {
        tomlSearch = section;
        break;
      }
    } catch {
      // Ignore unreadable config file
    }
  }

  let provider: WebSearchProvider = 'auto';
  if (explicitProvider !== undefined) {
    const normalized = normalizeSearchProvider(explicitProvider);
    if (!normalized) {
      throw new Error(`Unsupported search provider "${explicitProvider}"`);
    }
    provider = normalized;
  } else {
    provider =
      normalizeSearchProvider(process.env.PAPERCUP_SEARCH_PROVIDER) ??
      normalizeSearchProvider(tomlSearch ? pickTomlString(tomlSearch, 'provider') : undefined) ??
      'auto';
  }

  const tavilyApiKey =
    process.env.TAVILY_API_KEY?.trim() || (tomlSearch ? pickTomlString(tomlSearch, 'tavily_api_key') : undefined);
  const braveApiKey =
    process.env.BRAVE_API_KEY?.trim() || (tomlSearch ? pickTomlString(tomlSearch, 'brave_api_key') : undefined);
  const serperApiKey =
    process.env.SERPER_API_KEY?.trim() || (tomlSearch ? pickTomlString(tomlSearch, 'serper_api_key') : undefined);

  return {
    provider,
    ...(tavilyApiKey ? { tavilyApiKey } : {}),
    ...(braveApiKey ? { braveApiKey } : {}),
    ...(serperApiKey ? { serperApiKey } : {}),
  };
}

function collectSearchSecrets(
  cfg: ResolvedSearchConfig,
  getKnownSecrets?: () => Iterable<string>
): string[] {
  const secrets = new Set<string>();
  if (getKnownSecrets) {
    for (const s of getKnownSecrets()) {
      if (typeof s === 'string' && s.trim()) secrets.add(s);
    }
  }
  for (const s of [
    cfg.tavilyApiKey,
    cfg.braveApiKey,
    cfg.serperApiKey,
    process.env.TAVILY_API_KEY,
    process.env.BRAVE_API_KEY,
    process.env.SERPER_API_KEY,
    process.env.GITHUB_TOKEN,
  ]) {
    if (typeof s === 'string' && s.trim()) {
      secrets.add(s.trim());
    }
  }
  return Array.from(secrets);
}

function cleanInlineHtml(raw: string): string {
  const noTags = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(noTags).replace(/\s+/g, ' ').trim();
}

function extractHtmlAttribute(tagHtml: string, attrName: string): string {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(tagHtml);
  if (!m) return '';
  return decodeHtmlEntities((m[1] ?? m[2] ?? m[3] ?? '').trim());
}

function tryValidatePublicHttpsUrl(rawUrl: string): URL | null {
  try {
    return validatePublicHttpsUrl(rawUrl);
  } catch {
    return null;
  }
}

function unwrapDuckDuckGoHref(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref).trim();
  if (!decoded) return '';
  const absCandidate = decoded.startsWith('//')
    ? `https:${decoded}`
    : decoded.startsWith('/')
      ? `https://duckduckgo.com${decoded}`
      : decoded;
  try {
    const parsed = new URL(absCandidate);
    const host = parsed.hostname.toLowerCase();
    if (host === 'duckduckgo.com' || host.endsWith('.duckduckgo.com')) {
      if (parsed.pathname.startsWith('/y.js')) return '';
      const uddg = parsed.searchParams.get('uddg');
      if (uddg && uddg.trim()) {
        return uddg.trim();
      }
    }
  } catch {
    return '';
  }
  return absCandidate;
}

function unwrapBingHref(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref).trim();
  if (!decoded) return '';
  try {
    const parsed = new URL(decoded);
    const host = parsed.hostname.toLowerCase();
    if ((host === 'bing.com' || host.endsWith('.bing.com')) && parsed.pathname.startsWith('/ck/a')) {
      const encodedU = parsed.searchParams.get('u');
      if (encodedU && encodedU.startsWith('a1') && encodedU.length > 2) {
        const b64 = encodedU.slice(2);
        const rawDecoded = Buffer.from(b64, 'base64url').toString('utf8').trim();
        if (/^https:\/\//i.test(rawDecoded)) {
          return rawDecoded;
        }
      }
    }
  } catch {
    return decoded;
  }
  return decoded;
}

function parseDuckDuckGoHtmlResults(html: string): WebSearchResultItem[] {
  const items: WebSearchResultItem[] = [];
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const matches: Array<{ index: number; end: number; attrs: string; inner: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null) {
    const attrs = m[1] || '';
    if (/\bresult__a\b/i.test(attrs)) {
      matches.push({ index: m.index, end: m.index + m[0].length, attrs, inner: m[2] || '' });
    }
  }

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].index : html.length;
    const chunk = html.slice(cur.end, nextStart);
    const rawHref = extractHtmlAttribute(cur.attrs, 'href');
    const url = unwrapDuckDuckGoHref(rawHref);
    const title = cleanInlineHtml(cur.inner);
    if (!url || !title) continue;

    const snipMatch =
      /class\s*=\s*(?:"[^"]*\bresult__snippet\b[^"]*"|'[^']*\bresult__snippet\b[^']*')[^>]*>([\s\S]*?)<\/(?:a|div|span|p)>/i.exec(
        chunk
      );
    const snippet = snipMatch ? cleanInlineHtml(snipMatch[1]) : '';
    items.push({ title, url, snippet, source: 'duckduckgo' });
  }
  return items;
}

function parseBingHtmlResults(html: string): WebSearchResultItem[] {
  const items: WebSearchResultItem[] = [];
  const blockRe = /<li\b[^>]*class\s*=\s*(?:"[^"]*\bb_algo\b[^"]*"|'[^']*\bb_algo\b[^']*')[^>]*>([\s\S]*?)<\/li>/gi;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = blockRe.exec(html)) !== null) {
    const block = blockMatch[1] || '';
    const h2Match = /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(block);
    const scope = h2Match ? h2Match[1] : block;
    const linkMatch = /<a\b([^>]*)>([\s\S]*?)<\/a>/i.exec(scope);
    if (!linkMatch) continue;

    const rawHref = extractHtmlAttribute(linkMatch[1] || '', 'href');
    const url = unwrapBingHref(rawHref);
    const title = cleanInlineHtml(linkMatch[2] || '');
    if (!url || !title) continue;

    const snipMatch =
      /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block) ||
      /<div\b[^>]*class\s*=\s*(?:"[^"]*\bb_snippet\b[^"]*"|'[^']*\bb_snippet\b[^']*')[^>]*>([\s\S]*?)<\/div>/i.exec(
        block
      );
    const snippet = snipMatch ? cleanInlineHtml(snipMatch[1]) : '';
    items.push({ title, url, snippet, source: 'bing' });
  }
  return items;
}

function sanitizeAndDedupeSearchResults(
  rawItems: WebSearchResultItem[],
  maxResults: number,
  secrets: string[]
): WebSearchResultItem[] {
  const out: WebSearchResultItem[] = [];
  const seenUrls = new Set<string>();

  for (const item of rawItems) {
    const validated = tryValidatePublicHttpsUrl(item.url);
    if (!validated) continue;
    const canonicalUrl = validated.toString();
    if (seenUrls.has(canonicalUrl)) continue;
    seenUrls.add(canonicalUrl);

    const cleanTitle = redactSecrets(cleanInlineHtml(item.title || canonicalUrl), secrets) || canonicalUrl;
    const cleanSnippet = redactSecrets(cleanInlineHtml(item.snippet || ''), secrets);
    const cleanUrl = redactSecrets(canonicalUrl, secrets);
    out.push({
      title: cleanTitle,
      url: cleanUrl,
      snippet: cleanSnippet,
      source: item.source,
    });
    if (out.length >= maxResults) break;
  }

  return out;
}

async function fetchSearchHttpText(
  rawUrl: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  headers: Record<string, string>,
  secrets: string[],
  signal?: AbortSignal,
  requestOptions?: { method?: 'GET' | 'POST'; body?: string }
): Promise<string> {
  const targetUrl = validatePublicHttpsUrl(rawUrl);
  const { response, finalUrl } = await fetchWithSafeRedirects(
    targetUrl,
    validatePublicHttpsUrl,
    fetchFn,
    timeoutMs,
    headers,
    signal,
    requestOptions
  );
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status} from ${redactSecrets(finalUrl, secrets)}`);
  }
  const { buffer } = await readResponseBufferBounded(response, DEFAULT_WEB_FETCH_MAX_RAW_BYTES, {
    failOnExceed: false,
  });
  return buffer.toString('utf8');
}

async function runSearchProvider(
  provider: ConcreteSearchProvider,
  query: string,
  maxResults: number,
  cfg: ResolvedSearchConfig,
  fetchFn: typeof fetch,
  timeoutMs: number,
  secrets: string[],
  signal?: AbortSignal
): Promise<WebSearchResultItem[]> {
  if (provider === 'tavily') {
    if (!cfg.tavilyApiKey) {
      throw new Error('Tavily search requires TAVILY_API_KEY or [search].tavily_api_key');
    }
    const raw = await fetchSearchHttpText(
      'https://api.tavily.com/search',
      fetchFn,
      timeoutMs,
      {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${cfg.tavilyApiKey}`,
        'User-Agent': 'PaperCup-WebSearch/1.0',
      },
      secrets,
      signal,
      {
        method: 'POST',
        body: JSON.stringify({
          api_key: cfg.tavilyApiKey,
          query,
          max_results: maxResults,
        }),
      }
    );
    const json = JSON.parse(raw);
    const rawResults = Array.isArray(json?.results) ? json.results : [];
    return rawResults.map((r: any) => ({
      title: String(r?.title || ''),
      url: String(r?.url || ''),
      snippet: String(r?.content || r?.snippet || ''),
      source: 'tavily',
    }));
  }

  if (provider === 'brave') {
    if (!cfg.braveApiKey) {
      throw new Error('Brave search requires BRAVE_API_KEY or [search].brave_api_key');
    }
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`;
    const raw = await fetchSearchHttpText(
      url,
      fetchFn,
      timeoutMs,
      {
        Accept: 'application/json',
        'X-Subscription-Token': cfg.braveApiKey,
        'User-Agent': 'PaperCup-WebSearch/1.0',
      },
      secrets,
      signal
    );
    const json = JSON.parse(raw);
    const rawResults = Array.isArray(json?.web?.results) ? json.web.results : [];
    return rawResults.map((r: any) => ({
      title: String(r?.title || ''),
      url: String(r?.url || ''),
      snippet: String(r?.description || r?.snippet || ''),
      source: 'brave',
    }));
  }

  if (provider === 'serper') {
    if (!cfg.serperApiKey) {
      throw new Error('Serper search requires SERPER_API_KEY or [search].serper_api_key');
    }
    const raw = await fetchSearchHttpText(
      'https://google.serper.dev/search',
      fetchFn,
      timeoutMs,
      {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-API-KEY': cfg.serperApiKey,
        'User-Agent': 'PaperCup-WebSearch/1.0',
      },
      secrets,
      signal,
      {
        method: 'POST',
        body: JSON.stringify({ q: query, num: maxResults }),
      }
    );
    const json = JSON.parse(raw);
    const rawResults = Array.isArray(json?.organic) ? json.organic : [];
    return rawResults.map((r: any) => ({
      title: String(r?.title || ''),
      url: String(r?.link || r?.url || ''),
      snippet: String(r?.snippet || ''),
      source: 'serper',
    }));
  }

  if (provider === 'duckduckgo') {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const html = await fetchSearchHttpText(
      url,
      fetchFn,
      timeoutMs,
      {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) PaperCup-WebSearch/1.0',
      },
      secrets,
      signal
    );
    return parseDuckDuckGoHtmlResults(html);
  }

  if (provider === 'bing') {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${maxResults}`;
    const html = await fetchSearchHttpText(
      url,
      fetchFn,
      timeoutMs,
      {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) PaperCup-WebSearch/1.0',
      },
      secrets,
      signal
    );
    return parseBingHtmlResults(html);
  }

  // github
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=${Math.min(maxResults, 20)}`;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'PaperCup-WebSearch/1.0',
  };
  const ghToken = process.env.GITHUB_TOKEN?.trim();
  if (ghToken) {
    headers.Authorization = `Bearer ${ghToken}`;
  }
  const raw = await fetchSearchHttpText(url, fetchFn, timeoutMs, headers, secrets, signal);
  const json = JSON.parse(raw);
  const rawItems = Array.isArray(json?.items) ? json.items : [];
  return rawItems.map((item: any) => {
    const stars = typeof item?.stargazers_count === 'number' ? item.stargazers_count : 0;
    const lang = typeof item?.language === 'string' && item.language.trim() ? `, ${item.language.trim()}` : '';
    const desc = typeof item?.description === 'string' && item.description.trim() ? item.description.trim() : 'GitHub repository';
    return {
      title: String(item?.full_name || item?.name || ''),
      url: String(item?.html_url || ''),
      snippet: `[stars=${stars}${lang}] ${desc}`,
      source: 'github',
    };
  });
}

/**
 * Search public web documents with optional paid providers (Tavily/Brave/Serper)
 * and zero-config free fallbacks (DuckDuckGo -> Bing -> GitHub).
 */
export async function searchWebDocuments(
  query: string,
  options: WebSearchOptions = {}
): Promise<WebSearchResponse> {
  const cleanedQuery = String(query ?? '').trim();
  if (!cleanedQuery) {
    throw new Error('Search query is required');
  }
  const maxResults = Math.max(1, Math.min(20, Math.floor(options.maxResults ?? 8)));
  const timeoutMs = Math.max(500, Math.min(120_000, Math.floor(options.timeoutMs ?? DEFAULT_WEB_FETCH_TIMEOUT_MS)));
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const cfg = readSearchConfig(options.homeDir, options.provider);
  const secrets = collectSearchSecrets(cfg, options.getKnownSecrets);

  const candidates: ConcreteSearchProvider[] =
    cfg.provider === 'auto'
      ? [
          ...(cfg.tavilyApiKey ? (['tavily'] as const) : []),
          ...(cfg.braveApiKey ? (['brave'] as const) : []),
          ...(cfg.serperApiKey ? (['serper'] as const) : []),
          'duckduckgo',
          'bing',
          'github',
        ]
      : [cfg.provider];

  const fallbackChain: string[] = [];
  const warnings: string[] = [];
  let succeededProvider: ConcreteSearchProvider | null = null;

  for (const prov of candidates) {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : new Error('Search aborted');
    }
    fallbackChain.push(prov);
    try {
      const rawItems = await runSearchProvider(
        prov,
        cleanedQuery,
        maxResults,
        cfg,
        fetchFn,
        timeoutMs,
        secrets,
        options.signal
      );
      const cleaned = sanitizeAndDedupeSearchResults(rawItems, maxResults, secrets);
      if (cleaned.length > 0) {
        const warningText = warnings.length > 0 ? redactSecrets(warnings.join('; '), secrets) : undefined;
        return {
          query: cleanedQuery,
          provider: prov,
          fallbackChain,
          results: cleaned,
          ...(warningText ? { warning: warningText } : {}),
        };
      }
      succeededProvider = prov;
      warnings.push(`${prov} returned 0 results`);
    } catch (err: any) {
      if (options.signal?.aborted) {
        throw err;
      }
      const msg = redactSecrets(String(err?.message || err), secrets);
      if (cfg.provider !== 'auto') {
        throw new Error(`Search failed (${prov}): ${msg}`);
      }
      warnings.push(`${prov} failed (${msg})`);
    }
  }

  if (succeededProvider) {
    return {
      query: cleanedQuery,
      provider: succeededProvider,
      fallbackChain,
      results: [],
      warning: redactSecrets(warnings.join('; '), secrets),
    };
  }

  throw new Error(redactSecrets(`All search providers failed (${fallbackChain.join(' -> ')}): ${warnings.join('; ')}`, secrets));
}

function validateSafeArchiveRelPath(rawName: string): { isDir: boolean; segments: string[]; relPosix: string } | null {
  if (rawName.includes('\0')) {
    throw new Error(`Unsafe archive entry contains null byte`);
  }
  if (rawName.startsWith('/') || rawName.startsWith('\\')) {
    throw new Error(`Unsafe archive entry has leading slash: ${rawName}`);
  }
  if (/^[A-Za-z]:/.test(rawName)) {
    throw new Error(`Unsafe archive entry has Windows drive prefix: ${rawName}`);
  }

  const isDir = rawName.endsWith('/') || rawName.endsWith('\\');
  const trimmed = rawName.replace(/[\\/]+$/, '');
  if (!trimmed || trimmed === '.') {
    return null;
  }

  const rawSegments = trimmed.split(/[\\/]+/);
  const segments: string[] = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw new Error(`Zip Slip path traversal rejected in archive entry: ${rawName}`);
    }
    if (process.platform === 'win32' && /[. ]$/.test(seg)) {
      throw new Error(`Unsafe Windows path segment in archive entry: ${rawName}`);
    }
    segments.push(seg);
  }
  if (segments.length === 0) return null;

  return {
    isDir,
    segments,
    relPosix: segments.join('/'),
  };
}

function ensureSafeAncestorDir(dirAbs: string, rootReal: string): void {
  const rel = path.relative(rootReal, dirAbs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Directory escapes extraction root: ${dirAbs}`);
  }
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = rootReal;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (isSymlinkPath(cur)) {
      throw new Error(`Refusing to traverse symlink inside extraction directory: ${cur}`);
    }
    if (!fs.existsSync(cur)) {
      fs.mkdirSync(cur);
    } else if (!fs.statSync(cur).isDirectory()) {
      throw new Error(`Expected directory at extraction path, found non-directory: ${cur}`);
    }
  }
}

export function extractZipSafely(
  zipBuf: Buffer,
  destDir: string,
  options: { maxFiles?: number; maxTotalBytes?: number } = {}
): ExtractZipResult {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('Invalid ZIP buffer: too short');
  }
  const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? DEFAULT_ZIP_MAX_FILES));
  const maxTotalBytes = Math.max(1, Math.floor(options.maxTotalBytes ?? DEFAULT_ZIP_MAX_TOTAL_BYTES));

  if (isSymlinkPath(destDir)) {
    throw new Error(`Refusing to extract into symlink destination: ${destDir}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  const destReal = realpathSafe(destDir);

  // Locate End of Central Directory (EOCD: 0x06054b50)
  const minEocdOffset = Math.max(0, zipBuf.length - 22 - 0xffff);
  let eocdOffset = -1;
  for (let pos = zipBuf.length - 22; pos >= minEocdOffset; pos--) {
    if (zipBuf.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = zipBuf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === zipBuf.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found');
  }

  const diskNumber = zipBuf.readUInt16LE(eocdOffset + 4);
  const cdDiskNumber = zipBuf.readUInt16LE(eocdOffset + 6);
  const diskEntries = zipBuf.readUInt16LE(eocdOffset + 8);
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdDiskNumber !== 0 || diskEntries !== totalEntries) {
    throw new Error('Unsupported multi-disk ZIP archive');
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('Unsupported ZIP64 archive');
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Invalid ZIP archive: Central Directory exceeds archive bounds');
  }
  if (totalEntries > maxFiles + 1024) {
    throw new Error(`ZIP archive entry count (${totalEntries}) exceeds safety limit`);
  }

  const extractedFiles: string[] = [];
  let fileCount = 0;
  let totalBytes = 0;
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdEnd || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid ZIP Central Directory header at offset ${cursor}`);
    }

    const flags = zipBuf.readUInt16LE(cursor + 8);
    const method = zipBuf.readUInt16LE(cursor + 10);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const externalAttrs = zipBuf.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdEnd) {
      throw new Error('Invalid ZIP Central Directory entry extends past Central Directory end');
    }

    const rawName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor = recordEnd;

    if ((flags & 0x01) !== 0) {
      throw new Error(`Encrypted ZIP entries are not supported: ${rawName}`);
    }

    const unixMode = (externalAttrs >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`Symlink entries in ZIP archives are prohibited: ${rawName}`);
    }

    const parsedPath = validateSafeArchiveRelPath(rawName);
    if (!parsedPath) continue;

    const targetAbs = path.resolve(destReal, ...parsedPath.segments);
    const relCheck = path.relative(destReal, targetAbs);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error(`Zip Slip path traversal rejected: ${rawName}`);
    }

    const isDosDir = (externalAttrs & 0x10) !== 0 && uncompressedSize === 0 && parsedPath.isDir;
    if (parsedPath.isDir || isDosDir) {
      ensureSafeAncestorDir(targetAbs, destReal);
      continue;
    }

    fileCount += 1;
    if (fileCount > maxFiles) {
      throw new Error(`ZIP archive exceeds maximum file count (${maxFiles})`);
    }
    if (uncompressedSize > maxTotalBytes || totalBytes + uncompressedSize > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`);
    }

    if (localHeaderOffset + 30 > cdOffset || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP Local File Header for entry: ${rawName}`);
    }
    const lfNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lfExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfNameLen + lfExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new Error(`ZIP entry data extends past Central Directory: ${rawName}`);
    }

    const compSlice = zipBuf.subarray(dataStart, dataEnd);
    const remainingBudget = maxTotalBytes - totalBytes;
    let outBuf: Buffer;
    if (method === 0) {
      if (compSlice.length !== uncompressedSize) {
        throw new Error(`ZIP stored entry size mismatch for ${rawName}`);
      }
      outBuf = compSlice;
    } else if (method === 8) {
      try {
        outBuf = zlib.inflateRawSync(compSlice, { maxOutputLength: remainingBudget });
      } catch (err: any) {
        throw new Error(`Failed to decompress ZIP entry "${rawName}": ${err?.message || err}`);
      }
      if (outBuf.length > remainingBudget) {
        throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`);
      }
      if (outBuf.length !== uncompressedSize) {
        throw new Error(`ZIP deflated entry size mismatch for ${rawName} (expected ${uncompressedSize}, got ${outBuf.length})`);
      }
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for entry: ${rawName}`);
    }

    ensureSafeAncestorDir(path.dirname(targetAbs), destReal);
    if (isSymlinkPath(targetAbs)) {
      throw new Error(`Refusing to overwrite symlink in extraction directory: ${targetAbs}`);
    }
    fs.writeFileSync(targetAbs, outBuf);
    totalBytes += outBuf.length;
    extractedFiles.push(parsedPath.relPosix);
  }

  return { files: extractedFiles, totalBytes };
}

function assertValidToolId(toolId: string): string {
  const cleaned = String(toolId ?? '').trim();
  if (!SAFE_TOOL_ID_RE.test(cleaned) || cleaned.includes('..')) {
    throw new Error(`Invalid toolId "${toolId}": must match ${SAFE_TOOL_ID_RE.source}`);
  }
  return cleaned;
}

function sanitizeRelativeEntryPath(rawRel: string): string {
  const parsed = validateSafeArchiveRelPath(String(rawRel ?? '').trim());
  if (!parsed || parsed.isDir) {
    throw new Error(`Invalid entryRel path: ${rawRel}`);
  }
  return parsed.relPosix;
}

function registryPathForToolsDir(toolsDir: string): string {
  return path.join(toolsDir, 'registry.json');
}

function readToolRegistry(toolsDir: string): ToolRegistry {
  const regPath = registryPathForToolsDir(toolsDir);
  const empty: ToolRegistry = { schema: 1, updatedAt: new Date(0).toISOString(), tools: {} };
  if (isSymlinkPath(toolsDir) || isSymlinkPath(regPath) || !fs.existsSync(regPath)) {
    return empty;
  }
  try {
    const st = fs.statSync(regPath);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return empty;
    const raw = fs.readFileSync(regPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== 1 || !parsed.tools || typeof parsed.tools !== 'object') {
      return empty;
    }
    const tools: Record<string, InstalledToolEntry> = {};
    for (const [id, val] of Object.entries(parsed.tools as Record<string, unknown>)) {
      if (!SAFE_TOOL_ID_RE.test(id) || id.includes('..')) continue;
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      if (
        typeof rec.url === 'string' &&
        typeof rec.sha256 === 'string' &&
        typeof rec.entryRel === 'string' &&
        typeof rec.installedAt === 'string' &&
        typeof rec.bytes === 'number' &&
        (rec.kind === 'zip' || rec.kind === 'single_file')
      ) {
        tools[id] = {
          toolId: id,
          url: rec.url,
          sha256: rec.sha256,
          bytes: rec.bytes,
          entryRel: rec.entryRel,
          installedAt: rec.installedAt,
          kind: rec.kind,
        };
      }
    }
    return {
      schema: 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : empty.updatedAt,
      tools,
    };
  } catch {
    return empty;
  }
}

function writeToolRegistryAtomic(toolsDir: string, registry: ToolRegistry): void {
  fs.mkdirSync(toolsDir, { recursive: true });
  const regPath = registryPathForToolsDir(toolsDir);
  if (isSymlinkPath(regPath)) {
    throw new Error(`Refusing to write symlinked tool registry: ${regPath}`);
  }
  const tmpPath = path.join(toolsDir, `.registry.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, JSON.stringify(registry, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, regPath);
}

function pickExtractedEntry(files: string[], toolId: string, requestedEntryRel?: string): string {
  if (requestedEntryRel && requestedEntryRel.trim()) {
    const wanted = sanitizeRelativeEntryPath(requestedEntryRel);
    const exact = files.find((f) => f === wanted) || files.find((f) => f.toLowerCase() === wanted.toLowerCase());
    if (!exact) {
      throw new Error(`Requested entryRel "${wanted}" was not found inside extracted archive`);
    }
    return exact;
  }

  if (files.length === 1) {
    return files[0];
  }

  const lowerId = toolId.toLowerCase();
  const baseCandidates = [lowerId, `${lowerId}.exe`, `${lowerId}.py`, `${lowerId}.bat`, `${lowerId}.sh`];
  for (const cand of baseCandidates) {
    const hit = files.find((f) => path.posix.basename(f).toLowerCase() === cand);
    if (hit) return hit;
  }

  const execHit = files.find((f) => /\.(?:exe|py|bat|cmd|sh)$/i.test(f));
  if (execHit) return execHit;

  return files[0];
}

function looksLikeZipArchive(buf: Buffer, urlObj: URL): boolean {
  if (buf.length >= 4 && (buf.readUInt32LE(0) === 0x04034b50 || buf.readUInt32LE(0) === 0x06054b50)) {
    return true;
  }
  return urlObj.pathname.toLowerCase().endsWith('.zip');
}

const SAFE_GITHUB_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export async function resolveGithubLatestReleaseAsset(
  repo: string,
  options: { assetPattern?: string; fetchImpl?: typeof fetch; signal?: AbortSignal } = {}
): Promise<ResolvedGithubReleaseAsset> {
  const cleanedRepo = String(repo ?? '').trim();
  if (!SAFE_GITHUB_REPO_RE.test(cleanedRepo) || cleanedRepo.includes('..')) {
    throw new Error(`Invalid GitHub repository "${repo}": expected "owner/name"`);
  }

  const apiUrl = validateToolDownloadUrl(`https://api.github.com/repos/${cleanedRepo}/releases/latest`);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'PaperCup-ToolCache/1.0',
  };
  const ghToken = process.env.GITHUB_TOKEN?.trim();
  if (ghToken) {
    headers.Authorization = `Bearer ${ghToken}`;
  }

  const { response } = await fetchWithSafeRedirects(
    apiUrl,
    validateToolDownloadUrl,
    fetchFn,
    DEFAULT_WEB_FETCH_TIMEOUT_MS,
    headers,
    options.signal
  );

  if (response.status === 404) {
    throw new Error(
      `No published GitHub release found for "${cleanedRepo}" (HTTP 404). Use vn_re_lookup/web_fetch for source-only repositories or provide an explicit download URL.`
    );
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`GitHub releases API returned HTTP ${response.status} for "${cleanedRepo}"`);
  }

  const { buffer } = await readResponseBufferBounded(response, DEFAULT_WEB_FETCH_MAX_RAW_BYTES, {
    failOnExceed: true,
  });

  let releaseData: any;
  try {
    releaseData = JSON.parse(buffer.toString('utf8'));
  } catch (err: any) {
    throw new Error(`Invalid JSON from GitHub releases API for "${cleanedRepo}": ${err?.message || err}`);
  }

  const tagName = typeof releaseData?.tag_name === 'string' && releaseData.tag_name.trim()
    ? releaseData.tag_name.trim()
    : 'latest';
  const rawAssets: Array<{ name: string; browser_download_url: string; size?: number }> = Array.isArray(releaseData?.assets)
    ? releaseData.assets.filter(
        (a: any) => a && typeof a.name === 'string' && typeof a.browser_download_url === 'string'
      )
    : [];

  if (rawAssets.length === 0) {
    throw new Error(
      `GitHub release "${tagName}" for "${cleanedRepo}" has no downloadable assets. Inspect the repository via vn_re_lookup or pass an explicit url.`
    );
  }

  let selected: { name: string; browser_download_url: string; size?: number } | undefined;
  if (options.assetPattern && options.assetPattern.trim()) {
    let re: RegExp;
    try {
      re = new RegExp(options.assetPattern.trim(), 'i');
    } catch (err: any) {
      throw new Error(`Invalid release assetPattern "${options.assetPattern}": ${err?.message || err}`);
    }
    selected = rawAssets.find((a) => re.test(a.name));
  }
  if (!selected) {
    selected = rawAssets.find((a) => /\.zip$/i.test(a.name));
  }
  if (!selected) {
    selected = rawAssets.find((a) => /\.(?:exe|py)$/i.test(a.name));
  }
  if (!selected) {
    const names = rawAssets.slice(0, 8).map((a) => a.name).join(', ');
    throw new Error(
      `No matching release asset (.zip/.exe/.py) found in "${cleanedRepo}@${tagName}". Available assets: ${names}`
    );
  }

  const validatedAssetUrl = validateToolDownloadUrl(selected.browser_download_url);
  return {
    url: validatedAssetUrl.toString(),
    assetName: selected.name,
    tagName,
    ...(typeof selected.size === 'number' && Number.isFinite(selected.size) ? { size: selected.size } : {}),
  };
}

export async function installToolFromUrl(params: {
  toolId: string;
  url: string;
  sha256?: string;
  entryRel?: string;
  homeDir?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<InstalledToolLocation> {
  const toolId = assertValidToolId(params.toolId);
  const validatedUrl = validateToolDownloadUrl(params.url);
  const fetchFn = params.fetchImpl ?? globalThis.fetch;

  if (params.sha256 !== undefined && params.sha256.trim() !== '') {
    if (!/^[a-f0-9]{64}$/i.test(params.sha256.trim())) {
      throw new Error(`Invalid sha256 digest format: expected 64 hex characters`);
    }
  }

  const { response, finalUrl } = await fetchWithSafeRedirects(
    validatedUrl,
    validateToolDownloadUrl,
    fetchFn,
    TOOL_DOWNLOAD_TIMEOUT_MS,
    {
      'User-Agent': 'PaperCup-ToolCache/1.0',
      Accept: 'application/octet-stream, application/zip, */*',
    },
    params.signal
  );

  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status} downloading tool "${toolId}" from ${finalUrl}`);
  }

  const contentLenRaw = response.headers.get('content-length');
  if (contentLenRaw) {
    const contentLen = Number(contentLenRaw);
    if (Number.isFinite(contentLen) && contentLen > TOOL_DOWNLOAD_MAX_BYTES) {
      throw new Error(`Tool download Content-Length (${contentLen}) exceeds 128 MiB cap`);
    }
  }

  const { buffer } = await readResponseBufferBounded(response, TOOL_DOWNLOAD_MAX_BYTES, {
    failOnExceed: true,
  });

  const actualSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  if (params.sha256 && params.sha256.trim()) {
    const expected = params.sha256.trim().toLowerCase();
    if (actualSha256 !== expected) {
      throw new Error(`SHA-256 mismatch for "${toolId}": expected ${expected}, got ${actualSha256}`);
    }
  }

  const toolsDir = resolveToolsCacheDir(params.homeDir);
  if (isSymlinkPath(toolsDir)) {
    throw new Error(`Refusing to use symlinked tools cache directory: ${toolsDir}`);
  }
  fs.mkdirSync(toolsDir, { recursive: true });
  const toolsReal = realpathSafe(toolsDir);
  const toolDir = path.join(toolsReal, toolId);
  const stageDir = path.join(toolsReal, `.stage-${toolId}-${process.pid}-${Date.now()}`);
  const backupDir = path.join(toolsReal, `.prev-${toolId}-${process.pid}-${Date.now()}`);

  fs.mkdirSync(stageDir, { recursive: true });

  let entryRel: string;
  let kind: 'zip' | 'single_file';
  try {
    if (looksLikeZipArchive(buffer, validatedUrl)) {
      kind = 'zip';
      const extracted = extractZipSafely(buffer, stageDir);
      if (extracted.files.length === 0) {
        throw new Error(`ZIP archive for "${toolId}" contained no files`);
      }
      entryRel = pickExtractedEntry(extracted.files, toolId, params.entryRel);
    } else {
      kind = 'single_file';
      if (params.entryRel && params.entryRel.trim()) {
        entryRel = sanitizeRelativeEntryPath(params.entryRel);
      } else {
        const urlBase = path.posix.basename(validatedUrl.pathname || '') || toolId;
        const safeBase = urlBase.replace(/[^A-Za-z0-9._-]/g, '_') || toolId;
        entryRel = safeBase === '.' || safeBase === '..' ? toolId : safeBase;
      }
      const targetStageFile = path.resolve(stageDir, ...entryRel.split('/'));
      const stageRel = path.relative(stageDir, targetStageFile);
      if (!stageRel || stageRel.startsWith('..') || path.isAbsolute(stageRel)) {
        throw new Error(`Invalid entryRel outside tool stage directory: ${entryRel}`);
      }
      fs.mkdirSync(path.dirname(targetStageFile), { recursive: true });
      fs.writeFileSync(targetStageFile, buffer);
    }

    const stagedEntryAbs = path.resolve(stageDir, ...entryRel.split('/'));
    if (isSymlinkPath(stagedEntryAbs) || !fs.existsSync(stagedEntryAbs) || !fs.statSync(stagedEntryAbs).isFile()) {
      throw new Error(`Resolved tool entry is not a regular file: ${entryRel}`);
    }

    if (process.platform !== 'win32') {
      try {
        if (!/\.(?:txt|md|json|xml|ini|dll)$/i.test(stagedEntryAbs)) {
          fs.chmodSync(stagedEntryAbs, 0o755);
        }
      } catch {
        // ignore chmod failures on filesystems without POSIX permissions
      }
    }

    if (isSymlinkPath(toolDir)) {
      throw new Error(`Refusing to overwrite symlinked tool directory: ${toolDir}`);
    }

    let movedPrev = false;
    if (fs.existsSync(toolDir)) {
      fs.renameSync(toolDir, backupDir);
      movedPrev = true;
    }
    try {
      fs.renameSync(stageDir, toolDir);
    } catch (swapErr) {
      if (movedPrev && fs.existsSync(backupDir) && !fs.existsSync(toolDir)) {
        try {
          fs.renameSync(backupDir, toolDir);
        } catch {
          // ignore rollback error
        }
      }
      throw swapErr;
    }
    if (movedPrev && fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } finally {
    if (fs.existsSync(stageDir)) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }

  const entryAbs = path.resolve(toolDir, ...entryRel.split('/'));
  const entry: InstalledToolEntry = {
    toolId,
    url: validatedUrl.toString(),
    sha256: actualSha256,
    bytes: buffer.length,
    entryRel,
    installedAt: new Date().toISOString(),
    kind,
  };

  const registry = readToolRegistry(toolsReal);
  registry.tools[toolId] = entry;
  registry.updatedAt = new Date().toISOString();
  writeToolRegistryAtomic(toolsReal, registry);

  return { entry, toolDir, entryAbs };
}

function resolveValidatedLocation(toolsDir: string, entry: InstalledToolEntry): InstalledToolLocation | null {
  if (!SAFE_TOOL_ID_RE.test(entry.toolId) || entry.toolId.includes('..')) return null;
  const toolDir = path.join(toolsDir, entry.toolId);
  if (isSymlinkPath(toolsDir) || isSymlinkPath(toolDir) || !fs.existsSync(toolDir)) {
    return null;
  }
  const rel = sanitizeRelativeEntryPath(entry.entryRel);
  const entryAbs = path.resolve(toolDir, ...rel.split('/'));
  const relCheck = path.relative(toolDir, entryAbs);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return null;
  }
  if (isSymlinkPath(entryAbs) || !fs.existsSync(entryAbs)) {
    return null;
  }
  try {
    if (!fs.statSync(entryAbs).isFile()) return null;
  } catch {
    return null;
  }
  return { entry, toolDir, entryAbs };
}

const UNMANAGED_EXEC_EXT_RE = /\.(?:exe|bat|cmd|py|sh)$/i;
const UNMANAGED_SCAN_MAX_DEPTH = 3;
const UNMANAGED_SCAN_MAX_FILES = 32;

function pickPrimaryUnmanagedExecutable(
  dirName: string,
  subDirReal: string,
  executables: string[],
  regularFiles: string[]
): string | null {
  const pool = executables.length > 0 ? executables : regularFiles;
  if (pool.length === 0) return null;

  const normDir = dirName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const depthOf = (absPath: string): number => {
    const rel = path.relative(subDirReal, absPath);
    return rel ? rel.split(path.sep).length : 0;
  };
  const sortedPool = [...pool].sort((a, b) => {
    const da = depthOf(a);
    const db = depthOf(b);
    return da !== db ? da - db : a.localeCompare(b);
  });

  if (executables.length > 0) {
    const sortedExecs = [...executables].sort((a, b) => {
      const da = depthOf(a);
      const db = depthOf(b);
      return da !== db ? da - db : a.localeCompare(b);
    });
    const exactStem = sortedExecs.find((f) => {
      const stem = path.basename(f, path.extname(f)).toLowerCase();
      return stem === dirName.toLowerCase() || (normDir && stem.replace(/[^a-z0-9]/g, '') === normDir);
    });
    if (exactStem) return exactStem;

    const firstExe = sortedExecs.find((f) => f.toLowerCase().endsWith('.exe'));
    if (firstExe) return firstExe;

    return sortedExecs[0];
  }

  return sortedPool[0];
}

export function listUnmanagedToolDirs(homeDir?: string | null): UnmanagedToolLocation[] {
  const toolsDir = resolveToolsCacheDir(homeDir);
  if (isSymlinkPath(toolsDir) || !fs.existsSync(toolsDir)) {
    return [];
  }
  const toolsReal = realpathSafe(toolsDir);
  const registry = readToolRegistry(toolsReal);
  const registeredLower = new Set(Object.keys(registry.tools).map((k) => k.toLowerCase()));

  let dirEntries: fs.Dirent[];
  try {
    dirEntries = fs.readdirSync(toolsReal, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: UnmanagedToolLocation[] = [];
  for (const ent of dirEntries) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isDirectory()) {
      continue;
    }
    if (registeredLower.has(ent.name.toLowerCase())) {
      continue;
    }
    const subDir = path.join(toolsReal, ent.name);
    if (isSymlinkPath(subDir)) continue;
    const subDirReal = realpathSafe(subDir);
    const subRel = path.relative(toolsReal, subDirReal);
    if (!subRel || subRel.startsWith('..') || path.isAbsolute(subRel)) {
      continue;
    }

    const executables: string[] = [];
    const regularFiles: string[] = [];
    let scannedCount = 0;

    const walk = (curDir: string, depth: number): void => {
      if (scannedCount >= UNMANAGED_SCAN_MAX_FILES || depth > UNMANAGED_SCAN_MAX_DEPTH) {
        return;
      }
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(curDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const item of entries) {
        if (scannedCount >= UNMANAGED_SCAN_MAX_FILES) break;
        if (item.isSymbolicLink()) continue;
        const full = path.join(curDir, item.name);
        if (isSymlinkPath(full)) continue;
        const relCheck = path.relative(subDirReal, full);
        if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          continue;
        }
        if (item.isDirectory()) {
          if (depth < UNMANAGED_SCAN_MAX_DEPTH) {
            walk(full, depth + 1);
          }
          continue;
        }
        if (item.isFile()) {
          scannedCount += 1;
          regularFiles.push(full);
          if (UNMANAGED_EXEC_EXT_RE.test(item.name)) {
            executables.push(full);
          }
        }
      }
    };

    walk(subDirReal, 0);
    const entryAbs = pickPrimaryUnmanagedExecutable(ent.name, subDirReal, executables, regularFiles);
    if (!entryAbs) continue;

    out.push({
      toolId: ent.name,
      toolDir: subDirReal,
      entryAbs,
      executables,
      unmanaged: true,
    });
  }

  return out.sort((a, b) => a.toolId.localeCompare(b.toolId));
}

export function listInstalledTools(homeDir?: string | null): InstalledToolLocation[] {
  const toolsDir = resolveToolsCacheDir(homeDir);
  if (isSymlinkPath(toolsDir) || !fs.existsSync(toolsDir)) {
    return [];
  }
  const toolsReal = realpathSafe(toolsDir);
  const registry = readToolRegistry(toolsReal);
  const out: InstalledToolLocation[] = [];
  for (const id of Object.keys(registry.tools).sort()) {
    const loc = resolveValidatedLocation(toolsReal, registry.tools[id]);
    if (loc) out.push(loc);
  }
  return out;
}

export function locateTool(toolId: string, homeDir?: string | null): InstalledToolLocation | null {
  const raw = String(toolId ?? '').trim();
  if (!raw || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw) || raw.includes('..')) {
    throw new Error(`Invalid toolId "${toolId}": must match ${SAFE_TOOL_ID_RE.source}`);
  }
  const toolsDir = resolveToolsCacheDir(homeDir);
  if (isSymlinkPath(toolsDir) || !fs.existsSync(toolsDir)) {
    return null;
  }
  const toolsReal = realpathSafe(toolsDir);
  const registry = readToolRegistry(toolsReal);
  const exactEntry = registry.tools[raw] || registry.tools[raw.toLowerCase()];
  if (exactEntry) {
    const resolved = resolveValidatedLocation(toolsReal, exactEntry);
    if (resolved) return resolved;
  }

  const lowerWanted = raw.toLowerCase();
  const regKey = Object.keys(registry.tools).find((k) => k.toLowerCase() === lowerWanted);
  if (regKey) {
    const resolved = resolveValidatedLocation(toolsReal, registry.tools[regKey]);
    if (resolved) return resolved;
  }

  const unmanaged = listUnmanagedToolDirs(homeDir).find((u) => u.toolId.toLowerCase() === lowerWanted);
  if (unmanaged) {
    try {
      const st = fs.statSync(unmanaged.entryAbs);
      const entryRel = path.relative(unmanaged.toolDir, unmanaged.entryAbs).replace(/\\/g, '/');
      return {
        entry: {
          toolId: unmanaged.toolId,
          url: '',
          sha256: 'unmanaged',
          bytes: st.size,
          entryRel,
          installedAt: st.mtime.toISOString(),
          kind: 'single_file',
        },
        toolDir: unmanaged.toolDir,
        entryAbs: unmanaged.entryAbs,
        unmanaged: true,
      };
    } catch {
      return null;
    }
  }

  const bound = resolveBoundToolDirectory(raw, homeDir);
  if (!bound) return null;

  try {
    const st = fs.statSync(bound.entryAbs);
    const entryRel = path.relative(bound.dir, bound.entryAbs).replace(/\\/g, '/');
    return {
      entry: {
        toolId: lowerWanted,
        url: '',
        sha256: 'unmanaged',
        bytes: st.size,
        entryRel,
        installedAt: st.mtime.toISOString(),
        kind: 'single_file',
      },
      toolDir: bound.dir,
      entryAbs: bound.entryAbs,
      unmanaged: true,
      boundLocal: true,
    };
  } catch {
    return null;
  }
}

function tryExecProbe(cmd: string, args: string[], env?: NodeJS.ProcessEnv): { ok: boolean; stdout: string } {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      env: env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: stdout.trim() };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function probePythonHost(explicitPython?: string): HostToolProbe {
  const candidates = [
    explicitPython?.trim(),
    config.pythonPath,
    process.platform === 'win32' ? 'python' : 'python3',
    process.platform === 'win32' ? 'py' : 'python',
  ].filter((v): v is string => Boolean(v && v.trim()));

  const seen = new Set<string>();
  for (const cand of candidates) {
    const key = cand.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const res = tryExecProbe(cand, ['-c', 'import sys; print(sys.executable); print(sys.version.split()[0])']);
    if (res.ok && res.stdout) {
      const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      return {
        id: 'python',
        available: true,
        path: lines[0] || cand,
        version: lines[1] || undefined,
      };
    }
  }
  return {
    id: 'python',
    available: false,
    detail: 'No usable Python 3 interpreter found in config.pythonPath or PATH',
  };
}

function collectMingwProbeCandidates(arch: 'x86' | 'x64'): string[] {
  const exeNames =
    arch === 'x64'
      ? ['x86_64-w64-mingw32-gcc.exe', 'gcc.exe']
      : ['i686-w64-mingw32-gcc.exe', 'gcc.exe'];

  const list: string[] = [];
  if (process.platform === 'win32') {
    if (arch === 'x64') {
      list.push(
        'C:\\msys64\\ucrt64\\bin\\gcc.exe',
        'C:\\msys64\\mingw64\\bin\\gcc.exe',
        'D:\\msys64\\ucrt64\\bin\\gcc.exe',
        'D:\\msys64\\mingw64\\bin\\gcc.exe',
        'C:\\mingw64\\bin\\gcc.exe',
        'C:\\TDM-GCC-64\\bin\\gcc.exe'
      );
    } else {
      list.push(
        'C:\\msys64\\mingw32\\bin\\gcc.exe',
        'D:\\msys64\\mingw32\\bin\\gcc.exe',
        'C:\\msys64\\mingw64\\bin\\i686-w64-mingw32-gcc.exe',
        'C:\\msys64\\ucrt64\\bin\\i686-w64-mingw32-gcc.exe',
        'C:\\mingw32\\bin\\gcc.exe',
        'C:\\mingw32\\bin\\i686-w64-mingw32-gcc.exe',
        'C:\\TDM-GCC-32\\bin\\gcc.exe'
      );
    }
    const userProfile = process.env.USERPROFILE || os.homedir();
    if (userProfile) {
      const scoopShims = path.join(userProfile, 'scoop', 'shims');
      for (const exe of exeNames) {
        list.push(path.join(scoopShims, exe));
      }
    }
    list.push(...exeNames);
  } else {
    list.push(arch === 'x64' ? 'x86_64-w64-mingw32-gcc' : 'i686-w64-mingw32-gcc');
  }

  return Array.from(new Set(list));
}

function probeMingwArch(arch: 'x86' | 'x64'): HostToolProbe {
  const id = arch === 'x64' ? 'mingw-x64' : 'mingw-x86';
  const candidates = collectMingwProbeCandidates(arch);
  for (const cand of candidates) {
    if (path.isAbsolute(cand) && !fs.existsSync(cand)) continue;
    const env = path.isAbsolute(cand)
      ? { ...process.env, PATH: `${path.dirname(cand)}${path.delimiter}${process.env.PATH || process.env.Path || ''}` }
      : process.env;
    const dumpRes = tryExecProbe(cand, ['-dumpmachine'], env);
    if (!dumpRes.ok) continue;
    const machine = dumpRes.stdout.toLowerCase();
    const matches =
      arch === 'x64'
        ? machine.startsWith('x86_64') && (process.platform === 'win32' || machine.includes('mingw'))
        : /^(?:i[3-6]86|x86(?!_64))/.test(machine) && (process.platform === 'win32' || machine.includes('mingw'));
    if (!matches) continue;

    const verRes = tryExecProbe(cand, ['-dumpversion'], env);
    return {
      id,
      available: true,
      path: cand,
      version: verRes.ok && verRes.stdout ? verRes.stdout : undefined,
      detail: dumpRes.stdout,
    };
  }
  return {
    id,
    available: false,
    detail: `No ${arch} MinGW-w64 gcc compiler found`,
  };
}

export function probeUnityPyHost(pythonPath?: string): HostToolProbe {
  const pythonProbe = probePythonHost(pythonPath);
  if (!pythonProbe.available || !pythonProbe.path) {
    return {
      id: 'unitypy',
      available: false,
      detail: 'Python unavailable',
    };
  }
  const res = tryExecProbe(pythonProbe.path, ['-c', 'import UnityPy; print(getattr(UnityPy, "__version__", "installed"))']);
  return res.ok
    ? {
        id: 'unitypy',
        available: true,
        path: pythonProbe.path,
        version: res.stdout || 'installed',
      }
    : {
        id: 'unitypy',
        available: false,
        path: pythonProbe.path,
        detail: 'UnityPy package not importable (pip install UnityPy)',
      };
}

const HOST_TOOLING_CACHE_TTL_MS = 60_000;
const hostToolingCache = new Map<string, { report: HostToolingProbeReport; cachedAt: number }>();

export function probeHostTooling(options: { pythonPath?: string; forceRefresh?: boolean } = {}): HostToolingProbeReport {
  const cacheKey = (options.pythonPath ?? '').trim();
  if (!options.forceRefresh) {
    const cached = hostToolingCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < HOST_TOOLING_CACHE_TTL_MS) {
      return {
        checkedAt: cached.report.checkedAt,
        probes: cached.report.probes.map((p) => ({ ...p })),
        ...(cached.report.optionalProbes
          ? { optionalProbes: cached.report.optionalProbes.map((p) => ({ ...p })) }
          : {}),
      };
    }
  }

  const pythonProbe = probePythonHost(options.pythonPath);
  let fonttoolsProbe: HostToolProbe;
  let unitypyProbe: HostToolProbe;
  if (pythonProbe.available && pythonProbe.path) {
    const ftRes = tryExecProbe(pythonProbe.path, ['-c', 'import fontTools; print(getattr(fontTools, "__version__", "installed"))']);
    fonttoolsProbe = ftRes.ok
      ? {
          id: 'fonttools',
          available: true,
          path: pythonProbe.path,
          version: ftRes.stdout || 'installed',
        }
      : {
          id: 'fonttools',
          available: false,
          path: pythonProbe.path,
          detail: 'fontTools package not importable (pip install fonttools)',
        };
    const upRes = tryExecProbe(pythonProbe.path, ['-c', 'import UnityPy; print(getattr(UnityPy, "__version__", "installed"))']);
    unitypyProbe = upRes.ok
      ? {
          id: 'unitypy',
          available: true,
          path: pythonProbe.path,
          version: upRes.stdout || 'installed',
        }
      : {
          id: 'unitypy',
          available: false,
          path: pythonProbe.path,
          detail: 'UnityPy package not importable (pip install UnityPy)',
        };
  } else {
    fonttoolsProbe = {
      id: 'fonttools',
      available: false,
      detail: 'Python unavailable',
    };
    unitypyProbe = {
      id: 'unitypy',
      available: false,
      detail: 'Python unavailable',
    };
  }

  const mingwX86 = probeMingwArch('x86');
  const mingwX64 = probeMingwArch('x64');

  const report: HostToolingProbeReport = {
    checkedAt: new Date().toISOString(),
    probes: [pythonProbe, fonttoolsProbe, mingwX86, mingwX64],
    optionalProbes: [unitypyProbe],
  };
  hostToolingCache.set(cacheKey, { report, cachedAt: Date.now() });
  return {
    checkedAt: report.checkedAt,
    probes: report.probes.map((p) => ({ ...p })),
    optionalProbes: report.optionalProbes ? report.optionalProbes.map((p) => ({ ...p })) : undefined,
  };
}

/* ========================= Custom Bindings & Shared Stage-2 / Archive Helpers ========================= */

export const CUSTOM_BINDINGS_FILENAME = 'custom-bindings.json';

export const TOOL_BINDING_GROUP_MAP: Record<string, string> = {
  'garbro-cli': 'garbro',
  'garbro-gui': 'garbro',
  'garbro-mod': 'garbro',
  vntextpatch: 'vntextpatch',
  'freemote-psb': 'freemote',
  freemote: 'freemote',
  unrpyc: 'unrpyc',
  'rvpacker-txt-rs': 'rvpacker-txt-rs',
  rvpacker: 'rvpacker-txt-rs',
};

export const TOOL_PROVIDER_EXECUTABLES: Record<string, string[]> = {
  'garbro-cli': ['GARbro.Console.exe', 'GARbro.CLI.exe'],
  'garbro-gui': ['GARbro.GUI.exe', 'GARbro.exe'],
  vntextpatch: ['VNTextPatch.exe'],
  'freemote-psb': ['PsbDecompile.exe', 'FreeMote.PsbDecompile.exe'],
  unrpyc: ['unrpyc.py'],
  'rvpacker-txt-rs': ['rvpacker-txt-rs.exe', 'rvpacker-txt-rs-cli.exe'],
};

export const GROUP_REQUIRED_EXECUTABLES: Record<string, string[]> = {
  garbro: ['GARbro.Console.exe', 'GARbro.CLI.exe', 'GARbro.GUI.exe', 'GARbro.exe'],
  vntextpatch: ['VNTextPatch.exe'],
  freemote: ['PsbDecompile.exe', 'FreeMote.PsbDecompile.exe'],
  unrpyc: ['unrpyc.py'],
  'rvpacker-txt-rs': ['rvpacker-txt-rs.exe', 'rvpacker-txt-rs-cli.exe'],
};

const TOOL_PREFERRED_EXECUTABLES: Record<string, string[]> = {
  'garbro-cli': ['GARbro.Console.exe', 'GARbro.CLI.exe', 'GARbro.GUI.exe', 'GARbro.exe'],
  'garbro-gui': ['GARbro.GUI.exe', 'GARbro.exe', 'GARbro.Console.exe', 'GARbro.CLI.exe'],
  'garbro-mod': ['GARbro.Console.exe', 'GARbro.CLI.exe', 'GARbro.GUI.exe', 'GARbro.exe'],
  'freemote-psb': ['PsbDecompile.exe', 'FreeMote.PsbDecompile.exe'],
  freemote: ['PsbDecompile.exe', 'FreeMote.PsbDecompile.exe'],
  vntextpatch: ['VNTextPatch.exe'],
  unrpyc: ['unrpyc.py'],
  'rvpacker-txt-rs': ['rvpacker-txt-rs.exe', 'rvpacker-txt-rs-cli.exe'],
};

const INSTALLER_FILENAME_RE = /(?:^|[-_. ])(setup|installer|unins\d+)(?:[-_. ]|$)/i;

export function isInstallerFileName(filePathOrName: string): boolean {
  const base = path.basename(String(filePathOrName ?? '').trim());
  if (!/\.(?:exe|msi|bat|cmd|py|sh)$/i.test(base)) return false;
  return INSTALLER_FILENAME_RE.test(base) || /(?:setup|installer)/i.test(base);
}

export function resolveCustomBindingGroupKey(toolId: string): string | null {
  return TOOL_BINDING_GROUP_MAP[String(toolId ?? '').trim().toLowerCase()] ?? null;
}

const NON_SCRIPT_MEDIA_EXTS = new Set([
  '.ogg', '.wav', '.mp3', '.flac', '.opus', '.m4a', '.aac', '.wma', '.oga', '.ac3',
  '.png', '.jpg', '.jpeg', '.bmp', '.gif', '.webp', '.tga', '.tlg', '.dds', '.tif', '.tiff', '.psd', '.ico', '.cur', '.ani', '.bpg', '.avif',
  '.mp4', '.mkv', '.avi', '.wmv', '.mpg', '.mpeg', '.webm', '.ogv', '.mov', '.flv',
]);

export interface WalkBoundedFilesOptions {
  maxFiles?: number;
  maxDepth?: number;
  skipNames?: Set<string>;
  /** Skip unambiguous audio/image/video media files so media-heavy trees never consume traversal budget. */
  skipMedia?: boolean;
  /** Visit these top-level subdirectory names first at depth 0 before remaining entries. */
  priorityDirs?: readonly string[];
}

export function walkBoundedFiles(
  rootDir: string,
  options: WalkBoundedFilesOptions = {}
): Array<{ abs: string; rel: string; size: number }> {
  const maxFiles = options.maxFiles ?? 8192;
  const maxDepth = options.maxDepth ?? 16;
  const skipNames = options.skipNames ?? new Set(['.git', '.papercup', 'node_modules']);
  const skipMedia = Boolean(options.skipMedia);
  const priorityRank = new Map<string, number>();
  if (options.priorityDirs?.length) {
    options.priorityDirs.forEach((name, idx) => {
      const key = name.toLowerCase();
      if (!priorityRank.has(key)) priorityRank.set(key, idx);
    });
  }
  if (isSymlinkPath(rootDir) || !fs.existsSync(rootDir)) return [];
  let rootSt: fs.Stats;
  try {
    rootSt = fs.statSync(rootDir);
  } catch {
    return [];
  }
  if (!rootSt.isDirectory()) return [];

  const baseReal = realpathSafe(rootDir);
  const nonMedia: Array<{ abs: string; rel: string; size: number }> = [];
  const media: Array<{ abs: string; rel: string; size: number }> = [];
  const maxVisitedEntries = Math.max(maxFiles * 16, 200_000);
  let visitedEntries = 0;

  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth || nonMedia.length >= maxFiles || visitedEntries >= maxVisitedEntries) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => {
        if (depth === 0 && priorityRank.size > 0) {
          const ra = a.isDirectory() ? priorityRank.get(a.name.toLowerCase()) : undefined;
          const rb = b.isDirectory() ? priorityRank.get(b.name.toLowerCase()) : undefined;
          if (ra !== undefined || rb !== undefined) {
            if (ra === undefined) return 1;
            if (rb === undefined) return -1;
            if (ra !== rb) return ra - rb;
          }
        }
        return a.name.localeCompare(b.name);
      });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (nonMedia.length >= maxFiles || visitedEntries >= maxVisitedEntries) break;
      visitedEntries++;
      if (skipNames.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (isSymlinkPath(full)) continue;
      if (ent.isDirectory()) {
        visit(full, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        const isMedia = NON_SCRIPT_MEDIA_EXTS.has(ext);
        if (isMedia && (skipMedia || media.length >= maxFiles)) {
          continue;
        }
        const resolved = realpathSafe(full);
        const relCheck = path.relative(baseReal, resolved);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
        try {
          const st = fs.statSync(full);
          const item = {
            abs: full,
            rel: path.relative(rootDir, full).replace(/\\/g, '/'),
            size: st.size,
          };
          if (isMedia) {
            media.push(item);
          } else {
            nonMedia.push(item);
          }
        } catch {
          // ignore unreadable file
        }
      }
    }
  };

  visit(rootDir, 0);
  if (skipMedia || media.length === 0) return nonMedia;
  const remaining = Math.max(0, maxFiles - nonMedia.length);
  return remaining > 0 ? [...nonMedia, ...media.slice(0, remaining)] : nonMedia;
}

export function readHeadHex(filePath: string, bytes = 8): string {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(bytes);
      const n = fs.readSync(fd, buf, 0, bytes, 0);
      return buf.subarray(0, n).toString('hex').toLowerCase();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function formatHumanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

/**
 * Safely read `<homeDir>/tools/custom-bindings.json` (rejecting symlinks and ignoring corrupt JSON).
 */
export function readCustomToolBindingDirs(
  homeDir?: string | null
): Record<string, { dir: string; updatedAt?: string }> {
  const toolsDir = resolveToolsCacheDir(homeDir);
  if (isSymlinkPath(toolsDir)) return {};
  const filePath = path.join(toolsDir, CUSTOM_BINDINGS_FILENAME);
  if (isSymlinkPath(filePath) || !fs.existsSync(filePath)) return {};
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return {};
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      parsed.schema !== 1 ||
      !parsed.bindings ||
      typeof parsed.bindings !== 'object' ||
      Array.isArray(parsed.bindings)
    ) {
      return {};
    }
    const out: Record<string, { dir: string; updatedAt?: string }> = {};
    for (const [k, val] of Object.entries(parsed.bindings as Record<string, unknown>)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      if (typeof rec.dir === 'string' && rec.dir.trim()) {
        out[k] = {
          dir: rec.dir.trim(),
          ...(typeof rec.updatedAt === 'string' && rec.updatedAt.trim()
            ? { updatedAt: rec.updatedAt.trim() }
            : {}),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Resolve a custom-bound local tool directory and its non-installer executables for a tool ID.
 */
export function resolveBoundToolDirectory(
  toolId: string,
  homeDir?: string | null
): { groupKey: string; dir: string; entryAbs: string; executables: string[] } | null {
  const normId = String(toolId ?? '').trim().toLowerCase();
  const groupKey = resolveCustomBindingGroupKey(normId);
  if (!groupKey) return null;

  const bindings = readCustomToolBindingDirs(homeDir);
  const rawDir = bindings[groupKey]?.dir;
  if (!rawDir) return null;

  const absDir = path.resolve(rawDir);
  if (isSymlinkPath(absDir) || !fs.existsSync(absDir)) return null;
  let st: fs.Stats;
  try {
    st = fs.statSync(absDir);
  } catch {
    return null;
  }
  if (!st.isDirectory()) return null;

  const dirReal = realpathSafe(absDir);
  const files = walkBoundedFiles(dirReal, { maxFiles: 512, maxDepth: 6 });
  const depthOf = (absPath: string): number => {
    const rel = path.relative(dirReal, absPath);
    return rel ? rel.split(path.sep).length : 0;
  };
  const executables = files
    .filter((f) => {
      const base = path.posix.basename(f.rel);
      return UNMANAGED_EXEC_EXT_RE.test(base) && !isInstallerFileName(base);
    })
    .map((f) => f.abs)
    .sort((a, b) => {
      const da = depthOf(a);
      const db = depthOf(b);
      return da !== db ? da - db : a.localeCompare(b);
    });

  if (executables.length === 0) return null;

  const preferred = TOOL_PREFERRED_EXECUTABLES[normId] ?? GROUP_REQUIRED_EXECUTABLES[groupKey] ?? [];
  let entryAbs: string | null = null;
  for (const name of preferred) {
    const nameLower = name.toLowerCase();
    const hit = executables.find((exe) => path.basename(exe).toLowerCase() === nameLower);
    if (hit) {
      entryAbs = hit;
      break;
    }
  }
  if (!entryAbs) {
    entryAbs = pickPrimaryUnmanagedExecutable(groupKey, dirReal, executables, []) ?? executables[0];
  }

  return {
    groupKey,
    dir: dirReal,
    entryAbs,
    executables,
  };
}

export function findExecutableInRoot(rootDir: string, wantedNames: string[]): string | null {
  if (!rootDir || isSymlinkPath(rootDir) || !fs.existsSync(rootDir)) return null;
  const wantedLower = wantedNames.map((n) => n.toLowerCase());
  const files = walkBoundedFiles(rootDir, { maxFiles: 512, maxDepth: 6 });
  for (const name of wantedLower) {
    const exact = files.find(
      (f) => path.posix.basename(f.rel).toLowerCase() === name && !isInstallerFileName(f.rel)
    );
    if (exact) return exact.abs;
  }
  return null;
}

export function findExecutableInToolDir(loc: InstalledToolLocation | null, wantedNames: string[]): string | null {
  if (!loc) return null;
  return findExecutableInRoot(loc.toolDir, wantedNames);
}

export function hasOnlyInstallerInCache(loc: InstalledToolLocation | null, wantedNames: string[]): boolean {
  if (!loc) return false;
  if (findExecutableInToolDir(loc, wantedNames)) return false;
  const files = walkBoundedFiles(loc.toolDir, { maxFiles: 64, maxDepth: 4 });
  return files.some((f) => isInstallerFileName(f.rel));
}

export function listAllowedExecutablesInDir(rootDir: string, allowedNames: string[]): string[] {
  const allowedLower = new Set(allowedNames.map((n) => n.toLowerCase()));
  const files = walkBoundedFiles(rootDir, { maxFiles: 512, maxDepth: 6 });
  const matched: string[] = [];
  for (const f of files) {
    const base = path.posix.basename(f.rel);
    if (allowedLower.has(base.toLowerCase()) && !isInstallerFileName(base)) {
      matched.push(f.abs);
    }
  }
  return matched;
}

export function resolveOssToolExecutableWithBinding(
  groupKey: string,
  cacheLocs: Array<InstalledToolLocation | null>,
  wantedNames: string[],
  customBindings: Record<string, { dir: string; updatedAt?: string }>
): {
  exe: string | null;
  source?: 'cache' | 'custom_dir';
  customBoundDir?: string;
  installWarning?: string;
} {
  const bound = customBindings[groupKey]?.dir;
  if (bound) {
    const boundExe = findExecutableInRoot(bound, wantedNames);
    if (boundExe) {
      return {
        exe: boundExe,
        source: 'custom_dir',
        customBoundDir: bound,
      };
    }
  }
  for (const loc of cacheLocs) {
    if (!loc || loc.boundLocal) continue;
    const cachedExe = findExecutableInToolDir(loc, wantedNames);
    if (cachedExe) {
      return {
        exe: cachedExe,
        source: 'cache',
        ...(bound ? { customBoundDir: bound } : {}),
      };
    }
  }
  let installWarning: string | undefined;
  if (bound) {
    installWarning = `已绑定的本机目录不可用或缺少目标可执行文件：${bound}`;
  } else if (cacheLocs.some((loc) => loc && !loc.boundLocal && hasOnlyInstallerInCache(loc, wantedNames))) {
    installWarning =
      '当前缓存仅包含安装向导 (setup.exe) 而非便携可执行文件；请点击「一键安装」获取 GARbro Mod 便携版，或点击「绑定本机目录」指定已解压文件夹。';
  }
  return {
    exe: null,
    ...(bound ? { customBoundDir: bound } : {}),
    ...(installWarning ? { installWarning } : {}),
  };
}

export interface HeadlessOssToolReadiness {
  id: 'garbro-cli' | 'freemote-psb' | 'vntextpatch' | 'unrpyc' | 'rvpacker-txt-rs';
  installed: boolean;
  source?: 'custom_dir' | 'cache';
  executablePath?: string;
  customBoundDir?: string;
  installWarning?: string;
}

export function listHeadlessOssToolReadiness(homeDir?: string | null): HeadlessOssToolReadiness[] {
  const effectiveHome = homeDir === undefined ? resolveHomeDir() : homeDir;
  const customBindings = readCustomToolBindingDirs(effectiveHome);

  const specs: Array<{
    id: HeadlessOssToolReadiness['id'];
    groupKey: string;
    cacheLocs: Array<InstalledToolLocation | null>;
  }> = [
    {
      id: 'garbro-cli',
      groupKey: 'garbro',
      cacheLocs: [locateTool('garbro-mod', effectiveHome), locateTool('garbro-cli', effectiveHome)],
    },
    {
      id: 'freemote-psb',
      groupKey: 'freemote',
      cacheLocs: [locateTool('freemote', effectiveHome)],
    },
    {
      id: 'vntextpatch',
      groupKey: 'vntextpatch',
      cacheLocs: [locateTool('vntextpatch', effectiveHome)],
    },
    {
      id: 'unrpyc',
      groupKey: 'unrpyc',
      cacheLocs: [locateTool('unrpyc', effectiveHome)],
    },
    {
      id: 'rvpacker-txt-rs',
      groupKey: 'rvpacker-txt-rs',
      cacheLocs: [locateTool('rvpacker-txt-rs', effectiveHome)],
    },
  ];

  return specs.map((spec) => {
    const res = resolveOssToolExecutableWithBinding(
      spec.groupKey,
      spec.cacheLocs,
      TOOL_PROVIDER_EXECUTABLES[spec.id],
      customBindings
    );
    return {
      id: spec.id,
      installed: Boolean(res.exe),
      ...(res.source ? { source: res.source } : {}),
      ...(res.exe ? { executablePath: res.exe } : {}),
      ...(res.customBoundDir ? { customBoundDir: res.customBoundDir } : {}),
      ...(res.installWarning ? { installWarning: res.installWarning } : {}),
    };
  });
}

export const VNTEXTPATCH_SCRIPT_EXTS = new Set([
  '.cst',
  '.asb',
  '.ss',
  '.mjo',
  '.ybn',
  '.ws2',
  '.seen',
  '.org',
  '.mes',
  '.bs5',
  '.s',
  '.msc',
  '.src',
]);

export const RGSS_MARSHAL_EXTS = new Set(['.rxdata', '.rvdata', '.rvdata2']);

export interface PayloadFormatCounts {
  kag_ks: number;
  renpy_rpy: number;
  renpy_rpyc: number;
  psb_scn: number;
  artemis_ast: number;
  vntextpatch_scripts: number;
  rgss_marshal: number;
  rvpacker_txt: number;
  json_scripts: number;
  plain_txt: number;
  unknown_binary: number;
}

export interface PayloadDetectionReport {
  hasUnpackedFiles: boolean;
  totalFiles: number;
  counts: PayloadFormatCounts;
  dominantFormat: string;
  needsSecondaryDecode: 'freemote-psb' | 'unrpyc' | 'vntextpatch' | 'rvpacker-txt-rs' | null;
  readyForBuiltinClassify: boolean;
  sampleScriptPaths: string[];
}

export function detectStage2Payload(workspace: string): PayloadDetectionReport {
  const wsPaths = resolveWorkspacePaths(workspace);
  const counts: PayloadFormatCounts = {
    kag_ks: 0,
    renpy_rpy: 0,
    renpy_rpyc: 0,
    psb_scn: 0,
    artemis_ast: 0,
    vntextpatch_scripts: 0,
    rgss_marshal: 0,
    rvpacker_txt: 0,
    json_scripts: 0,
    plain_txt: 0,
    unknown_binary: 0,
  };
  const emptyResult: PayloadDetectionReport = {
    hasUnpackedFiles: false,
    totalFiles: 0,
    counts,
    dominantFormat: 'none',
    needsSecondaryDecode: null,
    readyForBuiltinClassify: false,
    sampleScriptPaths: [],
  };

  if (isSymlinkPath(wsPaths.unpackedDir) || !fs.existsSync(wsPaths.unpackedDir)) {
    return emptyResult;
  }

  const files = walkBoundedFiles(wsPaths.unpackedDir, {
    maxFiles: 32768,
    skipNames: new Set(['.git']),
    priorityDirs: ['vntextpatch_json', 'psb_json', 'rvpacker_txt'],
  });
  const sampleScriptPaths: string[] = [];
  let totalFiles = 0;

  for (const f of files) {
    const base = path.posix.basename(f.rel);
    if (base.startsWith('.papercup-') || base === '.skill-manifest.json' || base === '_papercup_import.json') {
      continue;
    }
    totalFiles++;
    const ext = path.posix.extname(f.rel).toLowerCase();
    const recordSample = () => {
      if (sampleScriptPaths.length < 12) sampleScriptPaths.push(f.rel);
    };

    if (ext === '.ks') {
      counts.kag_ks++;
      recordSample();
    } else if (ext === '.rpy') {
      counts.renpy_rpy++;
      recordSample();
    } else if (ext === '.rpyc') {
      counts.renpy_rpyc++;
      recordSample();
    } else if (ext === '.ast') {
      counts.artemis_ast++;
      recordSample();
    } else if (ext === '.json') {
      counts.json_scripts++;
      recordSample();
    } else if (ext === '.txt') {
      if (f.rel.toLowerCase().startsWith('rvpacker_txt/')) {
        counts.rvpacker_txt++;
      } else {
        counts.plain_txt++;
      }
      recordSample();
    } else if (RGSS_MARSHAL_EXTS.has(ext)) {
      counts.rgss_marshal++;
      recordSample();
    } else if (ext === '.scn' || ext === '.psb' || ext === '.mdf') {
      counts.psb_scn++;
      recordSample();
    } else if (VNTEXTPATCH_SCRIPT_EXTS.has(ext)) {
      counts.vntextpatch_scripts++;
      recordSample();
    } else if (['.bin', '.dat', '.m'].includes(ext)) {
      const head = readHeadHex(f.abs, 4);
      if (head === '50534200' || head === '6d646600') {
        counts.psb_scn++;
      } else {
        counts.unknown_binary++;
      }
      recordSample();
    }
  }

  const ranked: Array<[string, number]> = [
    ['kag_ks', counts.kag_ks],
    ['renpy_rpy', counts.renpy_rpy],
    ['renpy_rpyc', counts.renpy_rpyc],
    ['psb_scn', counts.psb_scn],
    ['artemis_ast', counts.artemis_ast],
    ['vntextpatch_scripts', counts.vntextpatch_scripts],
    ['rgss_marshal', counts.rgss_marshal],
    ['rvpacker_txt', counts.rvpacker_txt],
    ['json_scripts', counts.json_scripts],
    ['plain_txt', counts.plain_txt],
    ['unknown_binary', counts.unknown_binary],
  ];
  ranked.sort((a, b) => b[1] - a[1]);
  const dominantFormat = ranked[0][1] > 0 ? ranked[0][0] : totalFiles > 0 ? 'assets_only' : 'none';

  let needsSecondaryDecode: PayloadDetectionReport['needsSecondaryDecode'] = null;
  if (counts.psb_scn > 0 && counts.json_scripts === 0) {
    needsSecondaryDecode = 'freemote-psb';
  } else if (counts.renpy_rpyc > 0 && counts.renpy_rpy === 0) {
    needsSecondaryDecode = 'unrpyc';
  } else if (counts.rgss_marshal > 0 && counts.rvpacker_txt === 0) {
    needsSecondaryDecode = 'rvpacker-txt-rs';
  } else if (counts.vntextpatch_scripts > 0 && counts.json_scripts === 0) {
    needsSecondaryDecode = 'vntextpatch';
  }

  return {
    hasUnpackedFiles: totalFiles > 0,
    totalFiles,
    counts,
    dominantFormat,
    needsSecondaryDecode,
    readyForBuiltinClassify:
      counts.kag_ks > 0 ||
      counts.renpy_rpy > 0 ||
      counts.plain_txt > 0 ||
      counts.rvpacker_txt > 0 ||
      counts.artemis_ast > 0 ||
      counts.json_scripts > 0,
    sampleScriptPaths,
  };
}

const GARBRO_ARCHIVE_EXTENSIONS = new Set([
  '.pfs',
  '.int',
  '.xp3',
  '.rpa',
  '.nsa',
  '.sar',
  '.arc',
  '.ypf',
  '.pck',
  '.pac',
  '.pak',
  '.pack',
  '.gxp',
  '.epk',
  '.fpk',
  '.vfs',
  '.cpk',
  '.mpk',
  '.ald',
  '.afa',
  '.pf8',
  '.pf2',
  '.wolf',
  '.unity3d',
  '.bundle',
]);

const MEDIA_ARCHIVE_NAME_RE =
  /(^|[\W_])(voice|vo\d*|bgm|se|sound|audio|movie|video|op|ed|cg|ev|bg|stand|chara|ch|face|image|img|graphic|gfx|grp|thumb)([\W_\d]|$)/i;
const SCRIPT_PRIORITY_ARCHIVE_NAME_RE =
  /(^|[\W_])(script|scene|scenario|scr|scn|text|txt|msg|message|adv|story|data|patch|update|sys|system|main|exec|bin)([\W_\d]|$)/i;

export type GarbroArchiveCategory = 'script_priority' | 'general' | 'media';

export interface CandidateArchiveForGarbro {
  rel: string;
  abs: string;
  size: number;
  category: GarbroArchiveCategory;
}

export function collectTargetArchivePaths(
  workspace: string,
  archiveHits: ArchiveHit[]
): string[] {
  const seenReal = new Set<string>();
  const out: string[] = [];

  const pushIfValid = (absPath: string) => {
    if (!absPath || isSymlinkPath(absPath) || !fs.existsSync(absPath)) return;
    let st: fs.Stats;
    try {
      st = fs.statSync(absPath);
    } catch {
      return;
    }
    if (!st.isFile() || st.size <= 0) return;
    const real = realpathSafe(absPath);
    if (seenReal.has(real)) return;
    seenReal.add(real);
    out.push(absPath);
  };

  for (const hit of archiveHits) {
    if (path.extname(hit.path).toLowerCase() === '.exe' && hit.kind !== 'pe-zip') continue;
    pushIfValid(path.join(workspace, hit.path));
  }

  const scanned = walkBoundedFiles(workspace, {
    maxFiles: 2000,
    maxDepth: 5,
    skipNames: new Set(['.git', '.papercup', 'node_modules', 'savedata']),
  });

  const extraByExt = scanned
    .filter((f) => GARBRO_ARCHIVE_EXTENSIONS.has(path.posix.extname(f.rel).toLowerCase()))
    .sort((a, b) => b.size - a.size);
  for (const item of extraByExt) {
    pushIfValid(item.abs);
  }

  if (out.length === 0) {
    const fallbackDatBin = scanned
      .filter((f) => {
        const ext = path.posix.extname(f.rel).toLowerCase();
        return (ext === '.dat' || ext === '.bin') && f.size >= 64 * 1024;
      })
      .sort((a, b) => b.size - a.size);
    for (const item of fallbackDatBin) {
      pushIfValid(item.abs);
    }
  }

  return out;
}

function classifyGarbroArchiveCategory(filePathOrName: string): GarbroArchiveCategory {
  const base = path.basename(filePathOrName);
  const isScriptPriority = SCRIPT_PRIORITY_ARCHIVE_NAME_RE.test(base);
  const isMedia = !isScriptPriority && MEDIA_ARCHIVE_NAME_RE.test(base);
  return isScriptPriority ? 'script_priority' : isMedia ? 'media' : 'general';
}

const ARCHIVE_SUFFIX_SEARCH_SKIP_DIRS = new Set([
  '.papercup',
  '.git',
  'node_modules',
  '.papercup_backup',
  'papercup_backup',
]);

function resolveRelativeSegmentsInDir(
  rootReal: string,
  baseDirAbs: string,
  segments: readonly string[],
  caseInsensitive: boolean
): { abs: string; rel: string; size: number } | null {
  let cur = baseDirAbs;
  for (let i = 0; i < segments.length; i++) {
    const wanted = segments[i];
    const wantedKey = caseInsensitive ? wanted.toLowerCase() : wanted;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return null;
    }
    const isLast = i === segments.length - 1;
    let matchedName: string | null = null;
    for (const ent of entries) {
      const entKey = caseInsensitive ? ent.name.toLowerCase() : ent.name;
      if (entKey !== wantedKey) continue;
      const candAbs = path.join(cur, ent.name);
      if (isSymlinkPath(candAbs)) continue;
      if (isLast ? ent.isFile() : ent.isDirectory()) {
        matchedName = ent.name;
        break;
      }
    }
    if (!matchedName) return null;
    cur = path.join(cur, matchedName);
  }

  let st: fs.Stats;
  try {
    st = fs.statSync(cur);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const realTarget = realpathSafe(cur);
  const relCheck = path.relative(rootReal, realTarget);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return null;
  }
  return {
    abs: realTarget,
    rel: relCheck.replace(/\\/g, '/'),
    size: st.size,
  };
}

export interface ResolveExplicitArchivesOptions {
  maxDepth?: number;
  caseInsensitive?: boolean;
}

export interface ResolveExplicitArchivesResult {
  targets: CandidateArchiveForGarbro[];
  autoResolved: Array<{ requested: string; resolved: string }>;
}

/**
 * Resolve explicit caller-supplied archive paths against `<workspace>`:
 * 1) Exact direct path `<workspace>/<rel>` (symlink-safe, stays inside workspace).
 * 2) Bounded depth-limited (`<= maxDepth`, default `3`, skipping `.papercup`/`.git`/`node_modules`)
 *    relative suffix search inside `<workspace>` for `/<rel>` (case-insensitive on Windows):
 *    - Unique match (1 file): auto-resolves to that workspace-relative path.
 *    - Ambiguous match (>1 files): throws listing all candidate workspace-relative paths.
 *    - Zero matches: throws naming the missing requested path and any discovered archive candidates.
 */
export function resolveExplicitArchivesForGarbro(
  workspace: string,
  requestedArchives: readonly string[],
  discoveredCandidates: readonly CandidateArchiveForGarbro[] = [],
  options: ResolveExplicitArchivesOptions = {}
): ResolveExplicitArchivesResult {
  const wsReal = realpathSafe(workspace);
  const maxDepth = Math.max(0, Math.min(6, Math.floor(options.maxDepth ?? 3)));
  const caseInsensitive = options.caseInsensitive ?? process.platform === 'win32';
  const fold = (s: string) => (caseInsensitive ? s.toLowerCase() : s);

  const discoveredByReal = new Map<string, CandidateArchiveForGarbro>();
  for (const cand of discoveredCandidates) {
    try {
      discoveredByReal.set(realpathSafe(cand.abs), cand);
    } catch {
      // ignore unreachable candidate
    }
  }

  // Lazily enumerate subdirectory roots at depth 1..maxDepth once across all requested archives.
  let nestedDirs: string[] | null = null;
  const getNestedDirs = (): string[] => {
    if (nestedDirs !== null) return nestedDirs;
    const dirs: string[] = [];
    const walkDirs = (dirAbs: string, depth: number) => {
      if (depth >= maxDepth) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        if (ARCHIVE_SUFFIX_SEARCH_SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        const full = path.join(dirAbs, ent.name);
        if (isSymlinkPath(full)) continue;
        const realSub = realpathSafe(full);
        const relCheck = path.relative(wsReal, realSub);
        if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
        dirs.push(realSub);
        walkDirs(realSub, depth + 1);
      }
    };
    walkDirs(wsReal, 0);
    nestedDirs = dirs;
    return dirs;
  };

  const toCandidate = (hit: { abs: string; rel: string; size: number }): CandidateArchiveForGarbro => {
    const existing = discoveredByReal.get(hit.abs);
    if (existing) return existing;
    return {
      rel: hit.rel,
      abs: hit.abs,
      size: hit.size,
      category: classifyGarbroArchiveCategory(hit.abs),
    };
  };

  const matchedByReal = new Map<string, CandidateArchiveForGarbro>();
  const autoResolved: Array<{ requested: string; resolved: string }> = [];

  for (const rawReq of requestedArchives) {
    const trimmed = String(rawReq ?? '').trim();
    if (!trimmed) continue;
    if (trimmed.includes('\x00')) {
      throw new Error(`指定的封包路径不合法：${rawReq}`);
    }
    const cleanReq = trimmed.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (
      !cleanReq ||
      /^[A-Za-z]:/.test(cleanReq) ||
      cleanReq.split('/').some((seg) => seg === '..' || seg === '.')
    ) {
      throw new Error(`指定的封包路径不合法或越界工作区：${rawReq}`);
    }
    const segs = cleanReq.split('/').filter(Boolean);

    // 1. Direct path at `<workspace>/<rel>`
    const directHit = resolveRelativeSegmentsInDir(wsReal, wsReal, segs, caseInsensitive);
    if (directHit) {
      matchedByReal.set(directHit.abs, toCandidate(directHit));
      continue;
    }

    // 2. Bounded depth-limited (`<= maxDepth`) relative suffix search inside `<workspace>` for `/<rel>`
    const suffixHitsByReal = new Map<string, { abs: string; rel: string; size: number }>();
    for (const subDir of getNestedDirs()) {
      const hit = resolveRelativeSegmentsInDir(wsReal, subDir, segs, caseInsensitive);
      if (hit && !suffixHitsByReal.has(hit.abs)) {
        suffixHitsByReal.set(hit.abs, hit);
      }
    }

    const suffixHits = Array.from(suffixHitsByReal.values()).sort((a, b) => a.rel.localeCompare(b.rel));
    if (suffixHits.length === 1) {
      const only = suffixHits[0];
      matchedByReal.set(only.abs, toCandidate(only));
      if (fold(only.rel) !== fold(cleanReq)) {
        autoResolved.push({ requested: trimmed, resolved: only.rel });
      }
      continue;
    }

    if (suffixHits.length > 1) {
      const candList = suffixHits.map((h) => h.rel).join('、');
      throw new Error(
        `指定的封包路径「${trimmed}」在工作区子目录中命中了多个候选文件（共 ${suffixHits.length} 个），存在歧义，请显式指定完整的工作区相对路径：${candList}`
      );
    }

    const availableDesc = discoveredCandidates
      .slice(0, 20)
      .map((c) => `${c.rel} (${formatHumanBytes(c.size)}, ${c.category})`)
      .join('、');
    throw new Error(
      availableDesc
        ? `指定的封包文件不存在（工作区根目录及 ${maxDepth} 层子目录内均未找到「${trimmed}」）。当前工作区已发现的候选封包：${availableDesc}`
        : `指定的封包文件不存在（工作区根目录及 ${maxDepth} 层子目录内均未找到「${trimmed}」）。请先核对封包在工作区中的实际相对路径。`
    );
  }

  return {
    targets: Array.from(matchedByReal.values()),
    autoResolved,
  };
}

export function listCandidateArchivesForGarbro(
  workspace: string,
  options: {
    homeDir?: string | null;
    detection?: { container: { archiveHits: ArchiveHit[] } };
    archiveHits?: ArchiveHit[];
    includeMedia?: boolean;
  } = {}
): CandidateArchiveForGarbro[] {
  const effectiveHome = options.homeDir === undefined ? resolveHomeDir() : options.homeDir;
  const archiveHits =
    options.archiveHits ??
    options.detection?.container.archiveHits ??
    scanWorkspace(workspace, effectiveHome).hits;

  const absPaths = collectTargetArchivePaths(workspace, archiveHits);
  const items: CandidateArchiveForGarbro[] = [];

  for (const absPath of absPaths) {
    let size = 0;
    try {
      size = fs.statSync(absPath).size;
    } catch {
      continue;
    }
    const category = classifyGarbroArchiveCategory(absPath);
    items.push({
      rel: path.relative(workspace, absPath).replace(/\\/g, '/'),
      abs: absPath,
      size,
      category,
    });
  }

  const hasNonMedia = items.some((it) => it.category !== 'media');
  const filtered =
    options.includeMedia || !hasNonMedia
      ? items
      : items.filter((it) => it.category !== 'media');

  const rank: Record<GarbroArchiveCategory, number> = {
    script_priority: 0,
    general: 1,
    media: 2,
  };
  filtered.sort((a, b) => {
    if (rank[a.category] !== rank[b.category]) {
      return rank[a.category] - rank[b.category];
    }
    if (a.size !== b.size) return a.size - b.size;
    return a.rel.localeCompare(b.rel);
  });

  return filtered;
}

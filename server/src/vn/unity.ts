/**
 * Unity Visual Novel deep fingerprint triage + pure-Node loose script engine
 * (Naninovel `.nani`, Utage / generic CSV·TSV scenario tables, Ink `.ink.json`)
 * plus safe isolated wrapper for the optional `UnityPy` asset bridge.
 *
 * Pure TypeScript using Node standard modules only (`AGENTS.md` #2).
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { sha256Hex, staysInside } from './archives.js';
import type { TrackName } from './classify.js';
import {
  buildInstallBatchScripts,
  mergeLocalizedUiAssetsIntoPatchDir,
  mergePatchedFontsIntoPatchDir,
  type PatchArtifactEntry,
} from './patch.js';
import { isSymlinkPath, realpathSafe } from './profile.js';

const execFileAsync = promisify(execFile);

export const UNITY_LOOSE_FORMATS = ['naninovel', 'utage_table', 'ink_json'] as const;
export type UnityLooseScriptFormat = (typeof UNITY_LOOSE_FORMATS)[number];
export type UnityBackend = 'mono' | 'il2cpp' | 'unknown';
export type UnityVnFramework = 'utage' | 'naninovel' | 'fungus' | 'ink' | 'yarn';
export type UnityFontTier = 'tmp_sdf_static' | 'legacy_font' | 'mixed_tmp_and_legacy' | 'unknown';
export type UnityLocalizationTier =
  | 'direct_loose'
  | 'assetbundle_unitypy'
  | 'il2cpp_needs_triage'
  | 'encrypted_manual_triage';

export interface UnityLooseScriptInfo {
  relPath: string;
  format: UnityLooseScriptFormat;
}

export interface UnityDetectionResult {
  engine: 'unity';
  gameRootRel: string;
  dataDirRel: string;
  defaultExe: string | null;
  unityVersion: string | null;
  unityMajor: number | null;
  backend: UnityBackend;
  il2cppMetadataRel: string | null;
  il2cppMetadataEncrypted: boolean;
  frameworks: UnityVnFramework[];
  hasAddressables: boolean;
  plainUnityFsBundles: string[];
  suspiciousEncryptedBundles: string[];
  looseScripts: UnityLooseScriptInfo[];
  fontTier: UnityFontTier;
  hasTextMeshPro: boolean;
  bundledLooseFonts: string[];
  fontGuidance: string;
  tier: UnityLocalizationTier;
  triageSummary: string;
}

export interface UnityCorpusRow {
  id: string;
  file: string;
  line: number;
  scene: string;
  speaker: string;
  kind: 'say' | 'choice' | 'name' | 'system';
  track: TrackName;
  source: string;
}

export interface UnityTranslatedRow extends Partial<UnityCorpusRow> {
  id: string;
  file: string;
  source: string;
  target?: string;
  translation?: string;
}

export interface UnityLoosePatchManifest {
  schema: 1;
  format: 'papercup-delta-patch';
  created_at: string;
  engine: 'unity';
  strategy: 'loose_override';
  changed_files: string[];
  artifacts: PatchArtifactEntry[];
}

export interface UnityLoosePatchResult {
  patchDir: string;
  manifestPath: string;
  manifest: UnityLoosePatchManifest;
  artifacts: PatchArtifactEntry[];
  changedFiles: string[];
  changedSlots: number;
  installScript: string;
  uninstallScript: string;
}

export class UnityAmbiguousRootError extends Error {
  readonly candidates: string[];

  constructor(candidates: string[]) {
    super(
      `发现多个 Unity 游戏目录候选：[${candidates.join(', ')}]；请将工作区直接指向单个游戏目录以避免误匹配。`
    );
    this.name = 'UnityAmbiguousRootError';
    this.candidates = candidates;
  }
}

const IL2CPP_METADATA_MAGIC = Buffer.from([0xaf, 0x1b, 0xb1, 0xfa]); // 0xFAB11BAF little-endian
const UNITY_VERSION_RE = /\b((?:5|20[12]\d|600\d)\.\d+\.\d+[a-z]\d+)\b/;
const UNITY_SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.papercup',
  '.papercup_backup',
  'papercup_backup',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'patch',
  'backup',
  'backups',
  'build',
  'results',
  'work',
  'release',
  'unpacked',
]);
const UNITY_SKIP_EXES = new Set([
  'unitycrashhandler64.exe',
  'unitycrashhandler32.exe',
  'crashreportclient.exe',
  'unins000.exe',
  'uninstall.exe',
  'setup.exe',
]);
const BUNDLE_EXTS = new Set(['.bundle', '.unity3d', '.ab', '.assetbundle']);
const FONT_EXTS = new Set(['.ttf', '.otf', '.ttc']);
const MAX_BFS_DEPTH = 3;
const MAX_BFS_DIRS = 512;
const MAX_STREAMING_SCAN = 2048;

function toPosix(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function readHeadBytes(filePath: string, maxBytes: number): Buffer {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    const len = Math.min(maxBytes, Math.max(0, st.size));
    if (len === 0) return Buffer.alloc(0);
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, n);
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function extractUnityVersionFromFile(filePath: string): string | null {
  const head = readHeadBytes(filePath, 4096);
  if (head.length === 0) return null;
  const ascii = head.toString('latin1');
  const m = UNITY_VERSION_RE.exec(ascii);
  return m ? m[1] : null;
}

function parseUnityMajor(version: string | null): number | null {
  if (!version) return null;
  const first = version.split('.')[0];
  const n = Number.parseInt(first, 10);
  return Number.isFinite(n) ? n : null;
}

function findUnityDataDirInCandidate(dir: string): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return null;
  }

  const dataDirs = entries.filter(
    (e) => e.isDirectory() && /_Data$/i.test(e.name) && !isSymlinkPath(path.join(dir, e.name))
  );
  if (dataDirs.length === 0) return null;

  const hasUnityPlayer = entries.some(
    (e) => e.isFile() && e.name.toLowerCase() === 'unityplayer.dll' && !isSymlinkPath(path.join(dir, e.name))
  );

  for (const d of dataDirs) {
    const absData = path.join(dir, d.name);
    const hasCore =
      fs.existsSync(path.join(absData, 'globalgamemanagers')) ||
      fs.existsSync(path.join(absData, 'data.unity3d')) ||
      fs.existsSync(path.join(absData, 'resources.assets')) ||
      fs.existsSync(path.join(absData, 'Managed')) ||
      fs.existsSync(path.join(absData, 'il2cpp_data')) ||
      fs.existsSync(path.join(absData, 'StreamingAssets'));
    if (hasCore || hasUnityPlayer) {
      return absData;
    }
  }
  return null;
}

function locateUnityGameRoot(workspace: string): { rootAbs: string; dataAbs: string } | null {
  const ws = realpathSafe(workspace);
  const queue: Array<{ dir: string; depth: number }> = [{ dir: ws, depth: 0 }];
  let visited = 0;
  let foundDepth: number | null = null;
  const matches: Array<{ rootAbs: string; dataAbs: string }> = [];

  while (queue.length > 0 && visited < MAX_BFS_DIRS) {
    const cur = queue.shift()!;
    if (foundDepth !== null && cur.depth > foundDepth) break;
    visited += 1;

    const dataAbs = findUnityDataDirInCandidate(cur.dir);
    if (dataAbs) {
      foundDepth = cur.depth;
      matches.push({ rootAbs: cur.dir, dataAbs });
      continue;
    }

    if (cur.depth >= MAX_BFS_DEPTH) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const low = ent.name.toLowerCase();
      if (low.startsWith('.') || UNITY_SKIP_DIRS.has(low) || /_data$/i.test(low)) continue;
      const full = path.join(cur.dir, ent.name);
      if (isSymlinkPath(full)) continue;
      queue.push({ dir: full, depth: cur.depth + 1 });
    }
  }

  if (matches.length === 0) return null;
  if (matches.length > 1) {
    const cands = matches.map((m) => toPosix(path.relative(ws, m.rootAbs)) || '.').sort();
    throw new UnityAmbiguousRootError(cands);
  }
  return matches[0];
}

function readAssemblyNames(dataAbs: string): string[] {
  const names = new Set<string>();
  const managedDir = path.join(dataAbs, 'Managed');
  if (!isSymlinkPath(managedDir) && fs.existsSync(managedDir)) {
    try {
      for (const ent of fs.readdirSync(managedDir, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.toLowerCase().endsWith('.dll')) {
          names.add(ent.name);
        }
      }
    } catch {
      // ignore
    }
  }
  // Unity 2019+ emits ScriptingAssemblies.json in BOTH Mono and IL2CPP builds!
  const scriptingJson = path.join(dataAbs, 'ScriptingAssemblies.json');
  if (!isSymlinkPath(scriptingJson) && fs.existsSync(scriptingJson)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(scriptingJson, 'utf8').replace(/^\uFEFF/, '')) as {
        names?: unknown;
      };
      if (Array.isArray(parsed?.names)) {
        for (const n of parsed.names) {
          if (typeof n === 'string' && n.trim()) names.add(n.trim());
        }
      }
    } catch {
      // ignore malformed json
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

function looksLikeUtageScenarioTable(filePath: string): boolean {
  const head = readHeadBytes(filePath, 4096);
  if (head.length === 0 || head.includes(0x00)) return false;
  const text = head.toString('utf8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('//'));
  if (lines.length < 2) return false;
  const delim = filePath.toLowerCase().endsWith('.tsv') ? '\t' : ',';
  const headerCells = parseDelimitedLine(lines[0], delim).map((c) => c.trim().toLowerCase());
  if (headerCells.length < 2) return false;
  const hasTextCol = headerCells.some((c) => c === 'text' || c === 'japanese' || c === 'ja' || c === 'dialogue');
  const hasCommandOrArg = headerCells.some(
    (c) => c === 'command' || c === 'arg1' || c === 'speaker' || c === 'character' || c === 'name'
  );
  return hasTextCol && hasCommandOrArg;
}

function looksLikeInkJson(filePath: string): boolean {
  const head = readHeadBytes(filePath, 4096);
  if (head.length === 0 || head.includes(0x00)) return false;
  const text = head.toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (!text.startsWith('{')) return false;
  return text.includes('"inkVersion"') && text.includes('"root"');
}

function buildFontGuidance(
  fontTier: UnityFontTier,
  unityVersion: string | null,
  unityMajor: number | null,
  backend: UnityBackend
): string {
  const verLabel = unityVersion || (unityMajor ? `Unity ${unityMajor}` : 'Unknown Unity version');
  if (fontTier === 'tmp_sdf_static' || fontTier === 'mixed_tmp_and_legacy') {
    const tmpTag =
      unityMajor && unityMajor >= 6000
        ? 'Unity 6 (u6000)'
        : unityMajor && unityMajor >= 2022
          ? 'Unity 2022+'
          : unityMajor && unityMajor >= 2019
            ? 'Unity 2019–2021 (u2019)'
            : 'Unity 2018 or earlier';
    const bepHint =
      backend === 'il2cpp'
        ? 'BepInEx 6 (IL2CPP) + 匹配版本的 TMP_FontAsset Fallback AssetBundle'
        : 'BepInEx 5 (Mono) + 匹配版本的 TMP_FontAsset Fallback AssetBundle';
    return `检测到 TextMeshPro (TMP_FontAsset, ${verLabel})：静态 SDF 图集缺中文字形无法通过普通 .ttf 补字修复，需配置 Dynamic Fallback 或 ${bepHint}（目标版本组：${tmpTag}）`;
  }
  if (fontTier === 'legacy_font') {
    return `检测到 Legacy TTF/OTF 字体（${verLabel}）：可直接用 vn_patch_font 补字或通过 UnityPy 替换 Font 资产。`;
  }
  return `未在元数据中明确确认字库类型（${verLabel}）：实机冒烟若出现中文字形豆腐块，请用 UnityPy inspect 检查是否存在 TMP_FontAsset。`;
}

/**
 * Detect Unity Visual Novel project layout, scripting backend (Mono vs IL2CPP),
 * Unity version, VN frameworks, loose plaintext scripts, bundle encryption,
 * and Legacy vs TextMeshPro font triage.
 */
export function detectUnityProject(workspace: string): UnityDetectionResult | null {
  const ws = realpathSafe(workspace);
  const located = locateUnityGameRoot(ws);
  if (!located) return null;

  const { rootAbs, dataAbs } = located;
  const gameRootRel = toPosix(path.relative(ws, rootAbs)) || '.';
  const dataDirRel = toPosix(path.relative(ws, dataAbs));
  const dataNameBase = path.basename(dataAbs).replace(/_Data$/i, '').toLowerCase();

  // Pick primary game executable
  let defaultExe: string | null = null;
  try {
    const exes = fs
      .readdirSync(rootAbs, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.exe') && !UNITY_SKIP_EXES.has(e.name.toLowerCase()))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
    const exactMatch = exes.find((name) => name.slice(0, -4).toLowerCase() === dataNameBase);
    const chosen = exactMatch ?? exes[0] ?? null;
    if (chosen) {
      defaultExe = toPosix(path.relative(ws, path.join(rootAbs, chosen)));
    }
  } catch {
    // ignore
  }

  // Scripting backend: Mono vs IL2CPP
  const managedAssembly = path.join(dataAbs, 'Managed', 'Assembly-CSharp.dll');
  const gameAssemblyDll = path.join(rootAbs, 'GameAssembly.dll');
  const metadataPath = path.join(dataAbs, 'il2cpp_data', 'Metadata', 'global-metadata.dat');
  let backend: UnityBackend = 'unknown';
  let il2cppMetadataRel: string | null = null;
  let il2cppMetadataEncrypted = false;

  if (!isSymlinkPath(metadataPath) && fs.existsSync(metadataPath)) {
    backend = 'il2cpp';
    il2cppMetadataRel = toPosix(path.relative(ws, metadataPath));
    const head4 = readHeadBytes(metadataPath, 4);
    il2cppMetadataEncrypted = head4.length < 4 || !head4.equals(IL2CPP_METADATA_MAGIC);
  } else if (!isSymlinkPath(gameAssemblyDll) && fs.existsSync(gameAssemblyDll)) {
    backend = 'il2cpp';
  } else if (!isSymlinkPath(managedAssembly) && fs.existsSync(managedAssembly)) {
    backend = 'mono';
  } else if (fs.existsSync(path.join(dataAbs, 'Managed'))) {
    backend = 'mono';
  }

  // Unity version from globalgamemanagers / data.unity3d / resources.assets
  let unityVersion: string | null = null;
  for (const cand of ['globalgamemanagers', 'data.unity3d', 'resources.assets', 'sharedassets0.assets']) {
    const p = path.join(dataAbs, cand);
    if (!isSymlinkPath(p) && fs.existsSync(p)) {
      unityVersion = extractUnityVersionFromFile(p);
      if (unityVersion) break;
    }
  }

  // Framework & TMP markers from assemblies + metadata
  const assemblies = readAssemblyNames(dataAbs);
  const asmLower = assemblies.map((a) => a.toLowerCase());
  const frameworkSet = new Set<UnityVnFramework>();
  if (asmLower.some((a) => a.startsWith('utage') || a.includes('.utage'))) frameworkSet.add('utage');
  if (asmLower.some((a) => a.includes('naninovel'))) frameworkSet.add('naninovel');
  if (asmLower.some((a) => a === 'fungus.dll' || a.startsWith('fungus.'))) frameworkSet.add('fungus');
  if (asmLower.some((a) => a.includes('ink-engine') || a === 'ink.dll')) frameworkSet.add('ink');
  if (asmLower.some((a) => a.includes('yarnspinner'))) frameworkSet.add('yarn');

  let hasTextMeshPro = asmLower.some((a) => a.includes('textmeshpro'));
  if (!hasTextMeshPro) {
    for (const cand of ['globalgamemanagers', 'resources.assets']) {
      const p = path.join(dataAbs, cand);
      if (!isSymlinkPath(p) && fs.existsSync(p)) {
        const chunk = readHeadBytes(p, 512 * 1024).toString('latin1');
        if (chunk.includes('TMP_FontAsset') || chunk.includes('Unity.TextMeshPro')) {
          hasTextMeshPro = true;
          break;
        }
      }
    }
  }

  // Scan StreamingAssets for loose scripts, Addressables, AssetBundles, and bundled fonts
  const streamingDir = path.join(dataAbs, 'StreamingAssets');
  let hasAddressables = false;
  const plainUnityFsBundles: string[] = [];
  const suspiciousEncryptedBundles: string[] = [];
  const looseScripts: UnityLooseScriptInfo[] = [];
  const bundledLooseFonts: string[] = [];

  if (!isSymlinkPath(streamingDir) && fs.existsSync(streamingDir) && fs.statSync(streamingDir).isDirectory()) {
    let seen = 0;
    const walkStreaming = (cur: string, depth: number): void => {
      if (depth > 8 || seen >= MAX_STREAMING_SCAN) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const ent of entries) {
        if (seen >= MAX_STREAMING_SCAN) return;
        const full = path.join(cur, ent.name);
        if (isSymlinkPath(full)) continue;
        const low = ent.name.toLowerCase();
        if (ent.isDirectory()) {
          if (low.startsWith('.') || UNITY_SKIP_DIRS.has(low)) continue;
          walkStreaming(full, depth + 1);
          continue;
        }
        if (!ent.isFile()) continue;
        seen += 1;

        const relFromWs = toPosix(path.relative(ws, full));
        const ext = path.extname(low);

        if (
          (low === 'catalog.json' || low === 'catalog.bin' || low === 'settings.json') &&
          relFromWs.toLowerCase().includes('/streamingassets/aa/')
        ) {
          hasAddressables = true;
        }

        if (FONT_EXTS.has(ext)) {
          bundledLooseFonts.push(relFromWs);
          continue;
        }

        if (low.endsWith('.nani')) {
          frameworkSet.add('naninovel');
          looseScripts.push({ relPath: relFromWs, format: 'naninovel' });
          continue;
        }

        if (low.endsWith('.ink.json') || (ext === '.json' && looksLikeInkJson(full))) {
          frameworkSet.add('ink');
          looseScripts.push({ relPath: relFromWs, format: 'ink_json' });
          continue;
        }

        if (low.endsWith('.tsv') || low.endsWith('.csv')) {
          if (looksLikeUtageScenarioTable(full)) {
            frameworkSet.add('utage');
            looseScripts.push({ relPath: relFromWs, format: 'utage_table' });
            continue;
          }
        }

        if (low.endsWith('.yarn')) {
          frameworkSet.add('yarn');
          continue;
        }

        // Check AssetBundle headers
        const head = readHeadBytes(full, 16);
        const headAscii = head.subarray(0, 8).toString('ascii');
        if (headAscii.startsWith('UnityFS') || headAscii.startsWith('UnityWeb') || headAscii.startsWith('UnityRaw')) {
          if (!unityVersion) {
            unityVersion = extractUnityVersionFromFile(full);
          }
          if (plainUnityFsBundles.length < 32) {
            plainUnityFsBundles.push(relFromWs);
          }
        } else if (BUNDLE_EXTS.has(ext) && head.length >= 8) {
          if (suspiciousEncryptedBundles.length < 16) {
            suspiciousEncryptedBundles.push(relFromWs);
          }
        }
      }
    };
    walkStreaming(streamingDir, 0);
  }

  // Also check top-level data.unity3d as plain UnityFS container
  const dataUnity3d = path.join(dataAbs, 'data.unity3d');
  if (!isSymlinkPath(dataUnity3d) && fs.existsSync(dataUnity3d)) {
    const head = readHeadBytes(dataUnity3d, 8).toString('ascii');
    if (head.startsWith('UnityFS')) {
      const rel = toPosix(path.relative(ws, dataUnity3d));
      if (!plainUnityFsBundles.includes(rel)) plainUnityFsBundles.unshift(rel);
    }
  }

  const unityMajor = parseUnityMajor(unityVersion);
  const frameworks = [...frameworkSet].sort();

  let fontTier: UnityFontTier = 'unknown';
  if (hasTextMeshPro && bundledLooseFonts.length > 0) {
    fontTier = 'mixed_tmp_and_legacy';
  } else if (hasTextMeshPro) {
    fontTier = 'tmp_sdf_static';
  } else if (bundledLooseFonts.length > 0) {
    fontTier = 'legacy_font';
  }
  const fontGuidance = buildFontGuidance(fontTier, unityVersion, unityMajor, backend);

  // Localization tier classification
  let tier: UnityLocalizationTier;
  let triageSummary: string;
  if (looseScripts.length > 0) {
    tier = 'direct_loose';
    triageSummary = `发现 ${looseScripts.length} 个 StreamingAssets 外置明文剧本（${[...new Set(looseScripts.map((s) => s.format))].join('/')}），可直接走纯 Node 零依赖无损提取与增量写回，无需反汇编。`;
  } else if (il2cppMetadataEncrypted || (suspiciousEncryptedBundles.length > 0 && plainUnityFsBundles.length === 0)) {
    tier = 'encrypted_manual_triage';
    triageSummary = il2cppMetadataEncrypted
      ? '检测到 IL2CPP global-metadata.dat 非标准魔数（已加密/混淆），严禁盲目全量反汇编 GameAssembly.dll；请先经 vn_re_trace 或人工分析确认解密点或转用运行时文本拦截。'
      : `检测到 ${suspiciousEncryptedBundles.length} 个非 UnityFS 加密 AssetBundle，请先核验自定义封包头或通过逆向工具定位解密逻辑。`;
  } else if (
    plainUnityFsBundles.length > 0 ||
    fs.existsSync(path.join(dataAbs, 'resources.assets')) ||
    fs.existsSync(path.join(dataAbs, 'sharedassets0.assets'))
  ) {
    tier = backend === 'il2cpp' && frameworks.includes('utage') ? 'il2cpp_needs_triage' : 'assetbundle_unitypy';
    triageSummary =
      tier === 'il2cpp_needs_triage'
        ? 'IL2CPP + Utage 项目：先用 UnityPy inspect 检查 TextAsset 与 MonoBehaviour，如缺少 TypeTree 再用 Il2CppDumper 恢复结构定义（勿盲目反汇编 GameAssembly.dll）。'
        : '存在未加密 UnityFS AssetBundle / resources.assets：优先用 UnityPy (unity_assets.py inspect/extract-text/patch-text) 读写 TextAsset，复杂结构可辅以 AssetRipper 只读导出定位。';
  } else {
    tier = backend === 'il2cpp' ? 'il2cpp_needs_triage' : 'assetbundle_unitypy';
    triageSummary = '常规 Unity 布局：请先使用 UnityPy inspect 或 AssetRipper 定位剧本资产所在容器。';
  }

  return {
    engine: 'unity',
    gameRootRel,
    dataDirRel,
    defaultExe,
    unityVersion,
    unityMajor,
    backend,
    il2cppMetadataRel,
    il2cppMetadataEncrypted,
    frameworks,
    hasAddressables,
    plainUnityFsBundles,
    suspiciousEncryptedBundles,
    looseScripts,
    fontTier,
    hasTextMeshPro,
    bundledLooseFonts,
    fontGuidance,
    tier,
    triageSummary,
  };
}

/* ========================= Pure-Node Loose Script Parsers & Lossless Rewriters ========================= */

function splitLinesPreservingEol(text: string): { lines: string[]; eol: '\r\n' | '\n'; hasTrailingEol: boolean } {
  const eol: '\r\n' | '\n' = text.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingEol = text.endsWith('\n');
  const norm = text.replace(/\r\n/g, '\n');
  const lines = hasTrailingEol ? norm.slice(0, -1).split('\n') : norm.split('\n');
  return { lines, eol, hasTrailingEol };
}

function escapeSingleLineSource(val: string): string {
  return val.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\\n');
}

function unescapeSingleLineTarget(val: string): string {
  return val.replace(/\\n/g, '\n');
}

function unescapeQuoted(raw: string): string {
  return raw.replace(/\\(["\\])/g, '$1');
}

function escapeQuoted(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const NANI_SPEAKER_RE = /^(\s*)([A-Za-z0-9_.-]{1,40}):(\s+)(.+)$/;
const NANI_CHOICE_QUOTED_RE = /^(\s*@choice\s+")((?:\\.|[^"\\])*)(".*)$/i;

export interface ParsedNaninovelSlot {
  id: string;
  file: string;
  line: number;
  scene: string;
  speaker: string;
  kind: 'say' | 'choice';
  track: TrackName;
  source: string;
  lineIndex: number;
  slotType: 'dialogue' | 'choice_quoted' | 'print_quoted';
}

function parseNaninovelSlots(fileRel: string, text: string): {
  slots: ParsedNaninovelSlot[];
  lines: string[];
  eol: '\r\n' | '\n';
  hasTrailingEol: boolean;
} {
  const { lines, eol, hasTrailingEol } = splitLinesPreservingEol(text);
  const slots: ParsedNaninovelSlot[] = [];
  let currentScene = '';

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith(';')) continue;
    if (trimmed.startsWith('#')) {
      currentScene = trimmed.slice(1).trim();
      continue;
    }

    // @choice "Choice text" ...
    const choiceMatch = NANI_CHOICE_QUOTED_RE.exec(raw);
    if (choiceMatch) {
      const content = unescapeQuoted(choiceMatch[2]).trim();
      if (content) {
        slots.push({
          id: `${fileRel}::L${i + 1}::choice`,
          file: fileRel,
          line: i + 1,
          scene: currentScene,
          speaker: '',
          kind: 'choice',
          track: 'ui',
          source: escapeSingleLineSource(content),
          lineIndex: i,
          slotType: 'choice_quoted',
        });
      }
      continue;
    }

    // @print "Text" ... or @print text:"Text" ...
    const printMatch = /^(\s*@print\s+(?:text:)?)(")((?:\\.|[^"\\])*)(")(.*)$/i.exec(raw);
    if (printMatch) {
      const content = unescapeQuoted(printMatch[3]).trim();
      if (content) {
        slots.push({
          id: `${fileRel}::L${i + 1}::print`,
          file: fileRel,
          line: i + 1,
          scene: currentScene,
          speaker: '',
          kind: 'say',
          track: 'scenario',
          source: escapeSingleLineSource(content),
          lineIndex: i,
          slotType: 'print_quoted',
        });
      }
      continue;
    }

    // Skip all other @commands
    if (trimmed.startsWith('@')) continue;

    // Generic dialogue / narration line
    const spkMatch = NANI_SPEAKER_RE.exec(raw);
    if (spkMatch) {
      const speaker = spkMatch[2];
      const dialogue = spkMatch[4].trim();
      if (dialogue) {
        slots.push({
          id: `${fileRel}::L${i + 1}::say`,
          file: fileRel,
          line: i + 1,
          scene: currentScene,
          speaker,
          kind: 'say',
          track: 'scenario',
          source: escapeSingleLineSource(dialogue),
          lineIndex: i,
          slotType: 'dialogue',
        });
      }
    } else {
      slots.push({
        id: `${fileRel}::L${i + 1}::say`,
        file: fileRel,
        line: i + 1,
        scene: currentScene,
        speaker: '',
        kind: 'say',
        track: 'scenario',
        source: escapeSingleLineSource(trimmed),
        lineIndex: i,
        slotType: 'dialogue',
      });
    }
  }

  return { slots, lines, eol, hasTrailingEol };
}

export function extractNaninovelNani(fileRel: string, text: string): UnityCorpusRow[] {
  const { slots } = parseNaninovelSlots(fileRel, text);
  return slots.map((s) => ({
    id: s.id,
    file: s.file,
    line: s.line,
    scene: s.scene,
    speaker: s.speaker,
    kind: s.kind,
    track: s.track,
    source: s.source,
  }));
}

export function applyNaninovelNani(
  fileRel: string,
  text: string,
  translationsById: ReadonlyMap<string, string>
): { updatedText: string; changedCount: number } {
  const { slots, lines, eol, hasTrailingEol } = parseNaninovelSlots(fileRel, text);
  const outLines = [...lines];
  let changed = 0;

  for (const slot of slots) {
    const target = translationsById.get(slot.id);
    if (target === undefined || target === slot.source) continue;
    const raw = outLines[slot.lineIndex];
    const cleanTarget = target.replace(/\r?\n/g, '\\n');

    if (slot.slotType === 'choice_quoted') {
      const m = NANI_CHOICE_QUOTED_RE.exec(raw);
      if (!m) continue;
      outLines[slot.lineIndex] = `${m[1]}${escapeQuoted(cleanTarget)}${m[3]}`;
      changed += 1;
    } else if (slot.slotType === 'print_quoted') {
      const m = /^(\s*@print\s+(?:text:)?)(")((?:\\.|[^"\\])*)(")(.*)$/i.exec(raw);
      if (!m) continue;
      outLines[slot.lineIndex] = `${m[1]}"${escapeQuoted(cleanTarget)}"${m[5]}`;
      changed += 1;
    } else {
      const spk = NANI_SPEAKER_RE.exec(raw);
      if (spk) {
        outLines[slot.lineIndex] = `${spk[1]}${spk[2]}:${spk[3]}${cleanTarget}`;
      } else {
        const leadingWs = /^(\s*)/.exec(raw)?.[1] ?? '';
        outLines[slot.lineIndex] = `${leadingWs}${cleanTarget}`;
      }
      changed += 1;
    }
  }

  if (changed === 0) return { updatedText: text, changedCount: 0 };
  return {
    updatedText: outLines.join(eol) + (hasTrailingEol ? eol : ''),
    changedCount: changed,
  };
}

/* --- Utage / Generic RFC-4180 CSV & TSV Scenario Tables --- */

function parseDelimitedLine(line: string, delim: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"' && cur.length === 0) {
      inQuotes = true;
    } else if (ch === delim) {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

interface ParsedCsvRow {
  cells: string[];
  lineNumber: number;
}

function parseRfc4180Records(text: string, delim: string): {
  records: ParsedCsvRow[];
  eol: '\r\n' | '\n';
  hasTrailingEol: boolean;
  hasBom: boolean;
} {
  const hasBom = text.startsWith('\ufeff');
  const body = hasBom ? text.slice(1) : text;
  const eol: '\r\n' | '\n' = body.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingEol = body.endsWith('\n');

  const records: ParsedCsvRow[] = [];
  let curCells: string[] = [];
  let curVal = '';
  let inQuotes = false;
  let lineNum = 1;
  let rowStartLine = 1;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < body.length && body[i + 1] === '"') {
          curVal += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') lineNum += 1;
        curVal += ch;
      }
      continue;
    }

    if (ch === '"' && curVal.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === delim) {
      curCells.push(curVal);
      curVal = '';
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && i + 1 < body.length && body[i + 1] === '\n') {
        i += 1;
      }
      curCells.push(curVal);
      records.push({ cells: curCells, lineNumber: rowStartLine });
      curCells = [];
      curVal = '';
      lineNum += 1;
      rowStartLine = lineNum;
      continue;
    }
    curVal += ch;
  }

  if (curCells.length > 0 || curVal.length > 0) {
    curCells.push(curVal);
    records.push({ cells: curCells, lineNumber: rowStartLine });
  }

  return { records, eol, hasTrailingEol, hasBom };
}

function serializeCsvCell(val: string, delim: string): string {
  if (val.includes(delim) || val.includes('"') || val.includes('\n') || val.includes('\r')) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

const UTAGE_CHOICE_COMMANDS = new Set(['selection', 'selectionclick', 'choice']);
const UTAGE_NON_TEXT_COMMANDS = new Set([
  'bg',
  'bgm',
  'se',
  'voice',
  'character',
  'characteroff',
  'sprite',
  'spriteoff',
  'fadein',
  'fadeout',
  'wait',
  'jump',
  'stopbgm',
  'stopse',
  'stopvoice',
  'movie',
  'video',
  'param',
  'if',
  'elseif',
  'else',
  'endif',
  'endscenario',
  'pageset',
]);

interface UtageCellSlot {
  id: string;
  recordIdx: number;
  colIdx: number;
  line: number;
  scene: string;
  speaker: string;
  kind: 'say' | 'choice' | 'name';
  track: TrackName;
  source: string;
}

function parseUtageTableSlots(fileRel: string, text: string): {
  delim: string;
  records: ParsedCsvRow[];
  eol: '\r\n' | '\n';
  hasTrailingEol: boolean;
  hasBom: boolean;
  slots: UtageCellSlot[];
} {
  const delim = fileRel.toLowerCase().endsWith('.tsv') ? '\t' : ',';
  const { records, eol, hasTrailingEol, hasBom } = parseRfc4180Records(text, delim);
  const slots: UtageCellSlot[] = [];

  // Locate header row (first non-empty, non-comment row)
  let headerIdx = -1;
  let cmdCol = -1;
  let arg1Col = -1;
  let textCol = -1;
  let speakerCol = -1;

  for (let r = 0; r < records.length; r += 1) {
    const first = (records[r].cells[0] ?? '').trim();
    if (!first && records[r].cells.every((c) => !c.trim())) continue;
    if (first.startsWith('//')) continue;
    const cols = records[r].cells.map((c) => c.trim().toLowerCase());
    textCol = cols.findIndex((c) => c === 'text' || c === 'japanese' || c === 'ja' || c === 'dialogue');
    cmdCol = cols.findIndex((c) => c === 'command');
    arg1Col = cols.findIndex((c) => c === 'arg1');
    speakerCol = cols.findIndex((c) => c === 'speaker' || c === 'character' || c === 'name');
    if (textCol >= 0) {
      headerIdx = r;
    }
    break;
  }

  if (headerIdx < 0 || textCol < 0) {
    return { delim, records, eol, hasTrailingEol, hasBom, slots };
  }

  let currentScene = '';
  for (let r = headerIdx + 1; r < records.length; r += 1) {
    const cells = records[r].cells;
    const first = (cells[0] ?? '').trim();
    if (first.startsWith('//')) continue;
    if (cells.every((c) => !c.trim())) continue;

    const cmd = cmdCol >= 0 ? (cells[cmdCol] ?? '').trim() : '';
    const cmdLow = cmd.toLowerCase();
    const arg1 = arg1Col >= 0 ? (cells[arg1Col] ?? '').trim() : '';
    const spkExplicit = speakerCol >= 0 ? (cells[speakerCol] ?? '').trim() : '';
    const rawText = (cells[textCol] ?? '').trim();

    if (first.startsWith('*')) {
      currentScene = first.slice(1).trim();
    }

    if (!rawText) continue;
    if (cmdLow && UTAGE_NON_TEXT_COMMANDS.has(cmdLow)) continue;

    if (UTAGE_CHOICE_COMMANDS.has(cmdLow)) {
      slots.push({
        id: `${fileRel}::R${r}::C${textCol}::choice`,
        recordIdx: r,
        colIdx: textCol,
        line: records[r].lineNumber,
        scene: currentScene,
        speaker: '',
        kind: 'choice',
        track: 'ui',
        source: escapeSingleLineSource(rawText),
      });
      continue;
    }

    // Dialogue row (blank Command in Utage, or Text/PageCtrl command)
    const nameCol = speakerCol >= 0 ? speakerCol : !cmdLow && arg1Col >= 0 ? arg1Col : -1;
    const speaker = spkExplicit || (!cmdLow ? arg1 : '');

    if (nameCol >= 0 && speaker) {
      slots.push({
        id: `${fileRel}::R${r}::C${nameCol}::name`,
        recordIdx: r,
        colIdx: nameCol,
        line: records[r].lineNumber,
        scene: currentScene,
        speaker: '',
        kind: 'name',
        track: 'ui',
        source: escapeSingleLineSource(speaker),
      });
    }

    slots.push({
      id: `${fileRel}::R${r}::C${textCol}::say`,
      recordIdx: r,
      colIdx: textCol,
      line: records[r].lineNumber,
      scene: currentScene,
      speaker,
      kind: 'say',
      track: 'scenario',
      source: escapeSingleLineSource(rawText),
    });
  }

  return { delim, records, eol, hasTrailingEol, hasBom, slots };
}

export function extractUtageTable(
  fileRel: string,
  text: string,
  seenNames?: Set<string>
): UnityCorpusRow[] {
  const { slots } = parseUtageTableSlots(fileRel, text);
  const localSeen = seenNames ?? new Set<string>();
  const rows: UnityCorpusRow[] = [];
  for (const s of slots) {
    if (s.kind === 'name') {
      if (localSeen.has(s.source)) continue;
      localSeen.add(s.source);
    }
    rows.push({
      id: s.id,
      file: fileRel,
      line: s.line,
      scene: s.scene,
      speaker: s.speaker,
      kind: s.kind,
      track: s.track,
      source: s.source,
    });
  }
  return rows;
}

export function applyUtageTable(
  fileRel: string,
  text: string,
  translationsById: ReadonlyMap<string, string>,
  nameTranslationsBySource?: ReadonlyMap<string, string>
): { updatedText: string; changedCount: number } {
  const { delim, records, eol, hasTrailingEol, hasBom, slots } = parseUtageTableSlots(fileRel, text);
  const mutable = records.map((r) => [...r.cells]);
  let changed = 0;

  for (const s of slots) {
    let target = translationsById.get(s.id);
    if (target === undefined && s.kind === 'name' && nameTranslationsBySource) {
      target = nameTranslationsBySource.get(s.source);
    }
    if (target === undefined || target === s.source) continue;
    mutable[s.recordIdx][s.colIdx] = unescapeSingleLineTarget(target);
    changed += 1;
  }

  if (changed === 0) return { updatedText: text, changedCount: 0 };
  const body =
    mutable.map((cells) => cells.map((c) => serializeCsvCell(c, delim)).join(delim)).join(eol) +
    (hasTrailingEol ? eol : '');
  return {
    updatedText: (hasBom ? '\ufeff' : '') + body,
    changedCount: changed,
  };
}

/* --- Ink Compiled `.ink.json` --- */

interface InkTextSlot {
  id: string;
  pathSegments: Array<string | number>;
  scene: string;
  source: string;
  leadingWs: string;
  trailingWs: string;
}

function collectInkSlots(rootObj: Record<string, unknown>, fileRel: string): InkTextSlot[] {
  const slots: InkTextSlot[] = [];
  const rootVal = rootObj.root;
  if (!Array.isArray(rootVal)) return slots;

  const walk = (node: unknown, segs: Array<string | number>, scene: string): void => {
    if (typeof node === 'string') {
      if (!node.startsWith('^')) return;
      const payload = node.slice(1);
      if (!payload.trim()) return;
      const leadMatch = /^(\s*)/.exec(payload);
      const trailMatch = /(\s*)$/.exec(payload);
      const leadingWs = leadMatch ? leadMatch[1] : '';
      const trailingWs = trailMatch ? trailMatch[1] : '';
      const core = payload.slice(leadingWs.length, payload.length - trailingWs.length);
      if (!core) return;
      const ptr = segs.map(String).join('/');
      slots.push({
        id: `${fileRel}::ink::${ptr}`,
        pathSegments: [...segs],
        scene,
        source: escapeSingleLineSource(core),
        leadingWs,
        trailingWs,
      });
      return;
    }

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], [...segs, i], scene);
      }
      return;
    }

    if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      for (const [k, v] of Object.entries(rec)) {
        // Skip Ink structural directive properties (diverts, flags, variable references, choice targets)
        if (k === '->' || k === '^->' || k === '^var' || k === 'VAR?' || k === 'VAR=' || k === 'CNT?' || k === 'x()' || k === 'f()' || k === '*' || k === '#f' || k === '#n') {
          continue;
        }
        const nextScene = k === 'global decl' ? scene : k;
        walk(v, [...segs, k], nextScene);
      }
    }
  };

  walk(rootVal, ['root'], '');
  return slots;
}

export function extractInkJson(fileRel: string, text: string): UnityCorpusRow[] {
  const parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.root)) return [];
  const slots = collectInkSlots(parsed, fileRel);
  return slots.map((s, idx) => ({
    id: s.id,
    file: fileRel,
    line: idx + 1,
    scene: s.scene,
    speaker: '',
    kind: 'say',
    track: 'scenario',
    source: s.source,
  }));
}

export function applyInkJson(
  fileRel: string,
  text: string,
  translationsById: ReadonlyMap<string, string>
): { updatedText: string; changedCount: number } {
  const hasBom = text.startsWith('\ufeff');
  const parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.root)) {
    return { updatedText: text, changedCount: 0 };
  }
  const slots = collectInkSlots(parsed, fileRel);
  let changed = 0;

  for (const slot of slots) {
    const target = translationsById.get(slot.id);
    if (target === undefined || target === slot.source) continue;
    let cur: unknown = parsed;
    for (let i = 0; i < slot.pathSegments.length - 1; i += 1) {
      cur = (cur as Record<string | number, unknown>)[slot.pathSegments[i]];
    }
    const lastKey = slot.pathSegments[slot.pathSegments.length - 1];
    const restored = `^${slot.leadingWs}${unescapeSingleLineTarget(target)}${slot.trailingWs}`;
    (cur as Record<string | number, unknown>)[lastKey] = restored;
    changed += 1;
  }

  if (changed === 0) return { updatedText: text, changedCount: 0 };
  return {
    updatedText: (hasBom ? '\ufeff' : '') + JSON.stringify(parsed, null, 2) + '\n',
    changedCount: changed,
  };
}

/* ========================= Unified Loose Script Extract & Delta Patch Builder ========================= */

export function extractUnityLooseCorpus(workspace: string): {
  detection: UnityDetectionResult;
  rows: UnityCorpusRow[];
  scenarioCount: number;
  uiCount: number;
} {
  const ws = realpathSafe(workspace);
  const detection = detectUnityProject(ws);
  if (!detection) {
    throw new Error(`未在工作区检测到 Unity 项目：${ws}`);
  }
  if (detection.looseScripts.length === 0) {
    throw new Error('当前 Unity 项目未发现 StreamingAssets 外置明文剧本（.nani / Utage CSV·TSV / .ink.json）。');
  }

  const rows: UnityCorpusRow[] = [];
  const seenNames = new Set<string>();

  for (const script of detection.looseScripts) {
    const absPath = staysInside(ws, script.relPath);
    const text = fs.readFileSync(absPath, 'utf8');
    if (script.format === 'naninovel') {
      rows.push(...extractNaninovelNani(script.relPath, text));
    } else if (script.format === 'utage_table') {
      rows.push(...extractUtageTable(script.relPath, text, seenNames));
    } else if (script.format === 'ink_json') {
      rows.push(...extractInkJson(script.relPath, text));
    }
  }

  const scenarioCount = rows.filter((r) => r.track === 'scenario').length;
  const uiCount = rows.length - scenarioCount;
  return { detection, rows, scenarioCount, uiCount };
}

export function buildUnityLoosePatch(
  workspace: string,
  translatedRows: readonly UnityTranslatedRow[],
  outPatchDir: string
): UnityLoosePatchResult {
  const ws = realpathSafe(workspace);
  const detection = detectUnityProject(ws);
  if (!detection) {
    throw new Error(`未在工作区检测到 Unity 项目：${ws}`);
  }

  const byFile = new Map<string, Map<string, string>>();
  const nameMap = new Map<string, string>();

  for (const row of translatedRows) {
    const rel = toPosix(String(row.file || ''));
    const id = String(row.id || '').trim();
    const source = typeof row.source === 'string' ? row.source : '';
    const target =
      typeof row.target === 'string' && row.target !== ''
        ? row.target
        : typeof row.translation === 'string' && row.translation !== ''
          ? row.translation
          : source;
    if (!rel || !id || target === source) continue;

    let fileMap = byFile.get(rel.toLowerCase());
    if (!fileMap) {
      fileMap = new Map<string, string>();
      byFile.set(rel.toLowerCase(), fileMap);
    }
    fileMap.set(id, target);
    if (row.kind === 'name' && source) {
      nameMap.set(source, target);
    }
  }

  const absOut = path.resolve(outPatchDir);
  if (isSymlinkPath(absOut)) {
    throw new Error(`补丁输出目录不能是符号链接：${absOut}`);
  }
  fs.mkdirSync(absOut, { recursive: true });

  const artifacts: PatchArtifactEntry[] = [];
  const changedFiles: string[] = [];
  let changedSlots = 0;

  for (const script of detection.looseScripts) {
    const fileMap = byFile.get(script.relPath.toLowerCase()) ?? new Map<string, string>();
    if (fileMap.size === 0 && (script.format !== 'utage_table' || nameMap.size === 0)) {
      continue;
    }
    const absSrc = staysInside(ws, script.relPath);
    const origText = fs.readFileSync(absSrc, 'utf8');
    let res: { updatedText: string; changedCount: number };
    if (script.format === 'naninovel') {
      res = applyNaninovelNani(script.relPath, origText, fileMap);
    } else if (script.format === 'utage_table') {
      res = applyUtageTable(script.relPath, origText, fileMap, nameMap);
    } else {
      res = applyInkJson(script.relPath, origText, fileMap);
    }
    if (res.changedCount <= 0) continue;

    const patchRel = `files/${script.relPath}`;
    const dstPath = staysInside(absOut, patchRel);
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    const buf = Buffer.from(res.updatedText, 'utf8');
    fs.writeFileSync(dstPath, buf);
    artifacts.push({
      kind: 'replace_file',
      patch_rel: patchRel,
      install_rel: script.relPath,
      action: 'replace',
      sha256: sha256Hex(buf),
      bytes: buf.length,
    });
    changedFiles.push(script.relPath);
    changedSlots += res.changedCount;
  }

  if (artifacts.length === 0) {
    throw new Error('没有检测到发生变化的 Unity 外置剧本条目，拒绝生成空补丁。');
  }

  const addedFonts = mergePatchedFontsIntoPatchDir(ws, absOut, artifacts);
  if (addedFonts.length > 0) {
    artifacts.push(...addedFonts);
  }
  const addedUiAssets = mergeLocalizedUiAssetsIntoPatchDir(ws, absOut, artifacts);
  if (addedUiAssets.length > 0) {
    artifacts.push(...addedUiAssets);
  }

  const createdAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const manifest: UnityLoosePatchManifest = {
    schema: 1,
    format: 'papercup-delta-patch',
    created_at: createdAt,
    engine: 'unity',
    strategy: 'loose_override',
    changed_files: changedFiles,
    artifacts,
  };
  const manifestPath = path.join(absOut, 'patch_manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const { installBat, uninstallBat } = buildInstallBatchScripts(artifacts);
  const installScript = path.join(absOut, 'install_patch.bat');
  const uninstallScript = path.join(absOut, 'uninstall_patch.bat');
  fs.writeFileSync(installScript, installBat, 'ascii');
  fs.writeFileSync(uninstallScript, uninstallBat, 'ascii');

  return {
    patchDir: absOut,
    manifestPath,
    manifest,
    artifacts,
    changedFiles,
    changedSlots,
    installScript,
    uninstallScript,
  };
}

/* ========================= Isolated UnityPy Bridge Helper ========================= */

export function resolveUnityAssetsScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, 'scripts', 'unity_assets.py'),
    path.resolve(here, '..', '..', 'src', 'vn', 'scripts', 'unity_assets.py'),
    path.resolve(process.cwd(), 'src', 'vn', 'scripts', 'unity_assets.py'),
    path.resolve(process.cwd(), 'server', 'src', 'vn', 'scripts', 'unity_assets.py'),
  ];
  for (const cand of candidates) {
    if (!isSymlinkPath(cand) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return realpathSafe(cand);
    }
  }
  throw new Error('unity_assets.py helper script not found.');
}

export interface UnityPyHelperResult {
  ok: boolean;
  code?: string;
  message?: string;
  data?: Record<string, unknown>;
}

/**
 * Invoke the isolated `unity_assets.py` helper (`inspect` | `extract-text` | `patch-text`).
 * Returns structured `{ ok: false, code: 'UNITYPY_NOT_INSTALLED', message }` cleanly when
 * `UnityPy` is not installed on the host Python interpreter.
 */
export async function runUnityAssetsHelper(
  action: 'inspect' | 'extract-text' | 'patch-text',
  args: string[],
  options: { pythonPath?: string; timeoutMs?: number } = {}
): Promise<UnityPyHelperResult> {
  const scriptPath = resolveUnityAssetsScriptPath();
  const pyBin = (options.pythonPath || config.pythonPath || 'python').trim();
  const fullArgs = ['-B', scriptPath, action, ...args];
  try {
    const res = await execFileAsync(pyBin, fullArgs, {
      timeout: options.timeoutMs ?? 120_000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      shell: false,
    });
    const stdout = String(res.stdout ?? '').trim();
    const parsed = stdout ? (JSON.parse(stdout) as Record<string, unknown>) : {};
    if (parsed.ok === false) {
      return {
        ok: false,
        code: typeof parsed.code === 'string' ? parsed.code : 'UNITY_HELPER_ERROR',
        message: typeof parsed.message === 'string' ? parsed.message : 'unity_assets.py returned ok=false',
        data: parsed,
      };
    }
    return { ok: true, data: parsed };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const rawOut = String(e.stdout ?? '').trim();
    if (rawOut.startsWith('{')) {
      try {
        const parsed = JSON.parse(rawOut) as Record<string, unknown>;
        return {
          ok: false,
          code: typeof parsed.code === 'string' ? parsed.code : 'UNITY_HELPER_ERROR',
          message: typeof parsed.message === 'string' ? parsed.message : rawOut,
          data: parsed,
        };
      } catch {
        // fall through
      }
    }
    return {
      ok: false,
      code: 'UNITY_HELPER_EXEC_FAILED',
      message: String(e.stderr || e.message || err).trim().slice(0, 800),
    };
  }
}

export function formatUnityDetectionLines(det: UnityDetectionResult): string[] {
  const lines: string[] = [];
  const metaParts: string[] = [
    ...(det.gameRootRel !== '.' ? [`gameRoot=${det.gameRootRel}`] : []),
    `data=${det.dataDirRel}`,
    `backend=${det.backend}`,
    `version=${det.unityVersion || 'unknown'}`,
    ...(det.defaultExe ? [`exe=${det.defaultExe}`] : []),
    ...(det.hasAddressables ? ['addressables=true'] : []),
    ...(det.il2cppMetadataEncrypted ? ['il2cppMetadata=ENCRYPTED'] : []),
  ];
  lines.push(`unity_meta  ${metaParts.join('  ')}`);

  if (det.frameworks.length > 0 || det.looseScripts.length > 0) {
    const fwPart = det.frameworks.length > 0 ? `frameworks=[${det.frameworks.join(', ')}]` : 'frameworks=[]';
    const loosePart = `looseScripts=${det.looseScripts.length}`;
    const bundlePart = `unityFsBundles=${det.plainUnityFsBundles.length}`;
    const encPart = det.suspiciousEncryptedBundles.length > 0 ? `  encryptedBundles=${det.suspiciousEncryptedBundles.length}` : '';
    lines.push(`unity_framework  ${fwPart}  ${loosePart}  ${bundlePart}${encPart}`);
  }

  lines.push(`unity_font_triage  tier=${det.fontTier}  hasTMP=${det.hasTextMeshPro}  ${det.fontGuidance}`);
  lines.push(`unity_tier  ${det.tier}  ${det.triageSummary}`);
  return lines;
}

export function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

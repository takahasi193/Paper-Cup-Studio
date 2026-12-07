/**
 * Pure Node.js standard-library VN Localization Workbench core engine.
 *
 * Responsibilities:
 * - Two-stage engine & payload detection (Stage 1 container archives/EXE -> Stage 2 unpacked scripts)
 * - Declarative 3-mode OSS reverse-engineering ToolProvider registry (headless / assisted_gui / manual_import)
 * - Safe external unpacked directory import (never mutates source; rejects symlinks & self-overlap)
 * - Deterministic character roster form preparation & bilingual corpus query/edit with QA refresh
 * - Valid UTF-8 release ZIP packaging, smoke frame/folder safety resolvers, and packaging LLM prompt builders
 */

import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  BUILTIN_ARCHIVE_KINDS,
  detectEngineFingerprintHints,
  scanWorkspace,
  type ArchiveHit,
  type EngineFingerprintHint,
} from './archives.js';
import { TRACKS, manifestTrackCount, writeClassification, type TrackName } from './classify.js';
import { classifyVnScripts, extractVnRoster, unpackVnArchives } from './core.js';
import { inspectPrimaryGameExe } from './patch.js';
import {
  insideWorkspace,
  isSymlinkPath,
  loadProfile,
  loadProfileMemory,
  realpathSafe,
  resolveHomeDir,
  resolveWorkspaceControlPattern,
  type LocalizationProfile,
} from './profile.js';
import { qaReport, type QaFinding } from './qa.js';
import {
  createCharacterConfirmationForm,
  listChatForms,
  readCharacterRoster,
  type CharacterRosterExtractionResult,
  type CharacterRosterStore,
  type ChatFormRecord,
} from './roster.js';
import { extractStructuredUnpackedCorpus } from './structured-extract.js';
import { detectRpgMakerProject } from './rpgmaker.js';
import {
  detectRgssProject,
  stageTranslatedRvpackerTxtDir,
} from './rgss.js';
import { detectUnityProject } from './unity.js';
import {
  CURATED_VN_TOOLS,
  CUSTOM_BINDINGS_FILENAME,
  GROUP_REQUIRED_EXECUTABLES,
  RGSS_MARSHAL_EXTS,
  TOOL_PROVIDER_EXECUTABLES,
  VNTEXTPATCH_SCRIPT_EXTS,
  collectTargetArchivePaths,
  detectStage2Payload,
  findExecutableInRoot,
  formatHumanBytes,
  hasOnlyInstallerInCache,
  installToolFromUrl,
  isInstallerFileName,
  listAllowedExecutablesInDir,
  listCandidateArchivesForGarbro as listCandidateArchivesForGarbroShared,
  listInstalledTools,
  locateTool,
  probeHostTooling,
  readCustomToolBindingDirs,
  readHeadHex,
  resolveCustomBindingGroupKey,
  resolveExplicitArchivesForGarbro,
  resolveGithubLatestReleaseAsset,
  resolveOssToolExecutableWithBinding,
  resolveToolsCacheDir,
  walkBoundedFiles,
  type CandidateArchiveForGarbro,
  type GarbroArchiveCategory,
  type HostToolingProbeReport,
  type InstalledToolLocation,
  type PayloadDetectionReport,
  type PayloadFormatCounts,
} from './toolbox.js';
import {
  WORKSPACE_ACCEPTANCE_REL,
  WORKSPACE_BATCHES_MANIFEST_REL,
  WORKSPACE_BUILD_REL,
  WORKSPACE_DEFAULT_RELEASE_REL,
  WORKSPACE_PATCH_GUIDE_REL,
  WORKSPACE_PATCH_MANIFEST_REL,
  WORKSPACE_PATCH_REL,
  WORKSPACE_RELEASE_REL,
  WORKSPACE_UNPACKED_REL,
  resolveWorkspacePaths,
} from './workspace-paths.js';

const execFileAsync = promisify(execFile);

const MAX_STAGE2_FILES = 8192;
const MAX_STAGE2_DEPTH = 16;
const MAX_IMPORT_FILES = 8192;
const MAX_IMPORT_BYTES = 512 * 1024 * 1024;
const MAX_TOOL_RUN_TIMEOUT_MS = 120_000;
const MAX_FREEMOTE_FILES_PER_RUN = 500;
const MAX_ZIP_FILES = 4096;
const MAX_ZIP_TOTAL_BYTES = 256 * 1024 * 1024;

export class WorkbenchError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400
  ) {
    super(message);
    this.name = 'WorkbenchError';
  }
}

export interface ContainerDetectionReport {
  engineId: string | null;
  engineName: string | null;
  engineKnown: boolean;
  confidence: 'high' | 'medium' | 'low';
  archiveHits: ArchiveHit[];
  fingerprintHints: EngineFingerprintHint[];
  primaryExe: {
    name: string | null;
    rel: string | null;
    arch: 'x86' | 'x64' | 'unknown';
    size: number;
  };
  unknownCount: number;
  unpackedSummary: {
    exists: boolean;
    fileCount: number;
    totalBytes: number;
    importedSource?: string;
  };
}

export {
  detectStage2Payload,
  resolveCustomBindingGroupKey,
  type CandidateArchiveForGarbro,
  type GarbroArchiveCategory,
  type PayloadDetectionReport,
  type PayloadFormatCounts,
};

export interface WorkbenchDetectionReport {
  checkedAt: string;
  container: ContainerDetectionReport;
  payload: PayloadDetectionReport;
  hostTooling: HostToolingProbeReport;
}

export type ToolExecutionMode = 'headless' | 'assisted_gui' | 'manual_import';
export type ToolStage = 'unpack_archive' | 'decode_script';

export interface WorkbenchToolProvider {
  id: string;
  name: string;
  stage: ToolStage;
  executionMode: ToolExecutionMode;
  description: string;
  supportedEngines: string[];
  priority: number;
  recommended: boolean;
  recommendedReason?: string;
  curatedToolId?: string;
  installed: boolean;
  installable: boolean;
  executablePath?: string;
  source?: 'builtin' | 'cache' | 'custom_dir';
  customBoundDir?: string;
  bindable?: boolean;
  installWarning?: string;
  guideSteps?: string[];
}

export interface WorkbenchCorpusRow {
  id: string;
  track: TrackName;
  file: string;
  line: number;
  scene: string;
  speaker: string;
  kind: string;
  source: string;
  target: string;
  translated: boolean;
  qaIssues: QaFinding[];
}

export interface WorkbenchCorpusResponse {
  total: number;
  filteredTotal: number;
  page: number;
  pageSize: number;
  stats: {
    total: number;
    translated: number;
    untranslated: number;
    qaIssues: number;
  };
  rows: WorkbenchCorpusRow[];
}

export interface WorkbenchReleaseSummary {
  patchManifestExists: boolean;
  patchFileCount: number;
  artifacts: Array<{
    target: string;
    kind: string;
    bytes: number;
  }>;
  acceptanceOk: boolean | null;
  acceptanceSummary: string | null;
  guideMarkdown: string;
  guideSource: string | null;
  zipFiles: Array<{
    name: string;
    rel: string;
    bytes: number;
    updatedAt: string;
  }>;
}

function defaultFallbackProfile(): LocalizationProfile {
  return {
    narrativePov: 'source',
    playerAddress: '',
    mixedRules: '',
    sourceLang: 'ja',
    targetLang: 'zh-CN',
    maxLenRatio: 2.2,
    maxLenAbs: 0,
    requireGlossary: false,
    residueCheck: true,
    requireCharacterConfirmation: true,
    glossaryFile: '',
    personaFile: '',
  };
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (isSymlinkPath(filePath) || !fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 8 * 1024 * 1024) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function atomicWriteText(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  if (isSymlinkPath(targetPath)) {
    throw new WorkbenchError(`拒绝写入符号链接：${path.basename(targetPath)}`, 403);
  }
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    if (fs.existsSync(tmp)) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }
}

function atomicWriteBuffer(targetPath: string, buf: Buffer): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  if (isSymlinkPath(targetPath)) {
    throw new WorkbenchError(`拒绝写入符号链接：${path.basename(targetPath)}`, 403);
  }
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    if (fs.existsSync(tmp)) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }
}

function resolveEngineDisplayName(engineId: string | null, hints: EngineFingerprintHint[]): string | null {
  if (!engineId) return null;
  const matchedHint = hints.find((h) => h.engine.toLowerCase() === engineId.toLowerCase());
  if (matchedHint) return matchedHint.displayName;
  const names: Record<string, string> = {
    kirikiri: 'KiriKiri / KAG',
    renpy: "Ren'Py",
    nscripter: 'NScripter',
    'pe-zip': 'PE+ZIP Bundle',
    'rpgmaker-mv': 'RPG Maker MV',
    'rpgmaker-mz': 'RPG Maker MZ',
    'rpgmaker-xp': 'RPG Maker XP (RGSS)',
    'rpgmaker-vx': 'RPG Maker VX (RGSS2)',
    'rpgmaker-vxace': 'RPG Maker VX Ace (RGSS3)',
    unity: 'Unity',
    siglus: 'SiglusEngine',
    reallive: 'RealLive',
    artemis: 'Artemis Engine',
    bgi: 'BGI / Ethornell',
    majiro: 'Majiro',
    yuris: 'YU-RIS',
    qlie: 'QLIE',
    alicesoft: 'AliceSoft System 4',
    catsystem2: 'CatSystem2',
  };
  return names[engineId.toLowerCase()] ?? engineId;
}

function summarizeUnpackedDir(workspace: string): ContainerDetectionReport['unpackedSummary'] {
  const wsPaths = resolveWorkspacePaths(workspace);
  const unpackedDir = wsPaths.unpackedDir;
  if (isSymlinkPath(unpackedDir) || !fs.existsSync(unpackedDir)) {
    return { exists: false, fileCount: 0, totalBytes: 0 };
  }
  const files = walkBoundedFiles(unpackedDir, {
    skipNames: new Set(['.git']),
  });
  let fileCount = 0;
  let totalBytes = 0;
  for (const f of files) {
    const base = path.posix.basename(f.rel);
    if (base.startsWith('.papercup-') || base === '.skill-manifest.json' || base === '_papercup_import.json') {
      continue;
    }
    fileCount++;
    totalBytes += f.size;
  }
  const importMeta = readJsonSafe<{ sourceDir?: string }>(path.join(unpackedDir, 'imported', '_papercup_import.json'));
  return {
    exists: true,
    fileCount,
    totalBytes,
    ...(importMeta?.sourceDir ? { importedSource: importMeta.sourceDir } : {}),
  };
}

/**
 * Run two-stage detection:
 * Stage 1 inspects workspace archives, primary EXE, and engine fingerprint hints.
 * Stage 2 inspects `.papercup/tmp/unpacked/` script payload formats.
 */
export function detectWorkbenchPipeline(
  workspace: string,
  options: { homeDir?: string | null; pythonPath?: string } = {}
): WorkbenchDetectionReport {
  const effectiveHome = options.homeDir === undefined ? resolveHomeDir() : options.homeDir;
  const scan = scanWorkspace(workspace, effectiveHome);
  const fingerprintHints = detectEngineFingerprintHints(scan);
  const exeInfo = inspectPrimaryGameExe(workspace, { homeDir: effectiveHome });
  let exeSize = 0;
  if (exeInfo.exeRel) {
    try {
      exeSize = fs.statSync(path.join(workspace, exeInfo.exeRel)).size;
    } catch {
      exeSize = 0;
    }
  }

  let engineId: string | null = null;
  let engineKnown = false;
  let confidence: 'high' | 'medium' | 'low' = 'low';

  if (scan.hits.length > 0) {
    engineId = scan.hits[0].engine.toLowerCase();
    engineKnown = true;
    confidence = 'high';
  } else {
    let rpgmDet: ReturnType<typeof detectRpgMakerProject> = null;
    try {
      rpgmDet = detectRpgMakerProject(workspace, { scanPluginClues: false });
    } catch {
      rpgmDet = null;
    }
    if (rpgmDet) {
      engineId = rpgmDet.engine.toLowerCase();
      engineKnown = true;
      confidence = 'high';
    } else {
      let rgssDet: ReturnType<typeof detectRgssProject> = null;
      try {
        rgssDet = detectRgssProject(workspace);
      } catch {
        rgssDet = null;
      }
      if (rgssDet) {
        engineId = rgssDet.engine.toLowerCase();
        engineKnown = true;
        confidence = 'high';
      } else {
        let unityDet: ReturnType<typeof detectUnityProject> = null;
        try {
          unityDet = detectUnityProject(workspace);
        } catch {
          unityDet = null;
        }
        if (unityDet) {
          engineId = unityDet.engine.toLowerCase();
          engineKnown = true;
          confidence = 'high';
        } else if (fingerprintHints.length > 0) {
          engineId = fingerprintHints[0].engine.toLowerCase();
          engineKnown = true;
          confidence = fingerprintHints[0].confidence;
        }
      }
    }
  }

  const container: ContainerDetectionReport = {
    engineId,
    engineName: resolveEngineDisplayName(engineId, fingerprintHints),
    engineKnown,
    confidence,
    archiveHits: scan.hits,
    fingerprintHints,
    primaryExe: {
      name: exeInfo.exeRel ? path.posix.basename(exeInfo.exeRel) : null,
      rel: exeInfo.exeRel,
      arch: exeInfo.arch,
      size: exeSize,
    },
    unknownCount: scan.unknownTotal,
    unpackedSummary: summarizeUnpackedDir(workspace),
  };

  const payload = detectStage2Payload(workspace);
  const hostTooling = probeHostTooling({ pythonPath: options.pythonPath });

  return {
    checkedAt: new Date().toISOString(),
    container,
    payload,
    hostTooling,
  };
}

interface CustomBindingEntry {
  dir: string;
  updatedAt: string;
}

interface CustomBindingsStore {
  schema: 1;
  bindings: Record<string, CustomBindingEntry>;
}

export interface BoundToolExecutablesEntry {
  groupKey: string;
  dir: string;
  updatedAt?: string;
  executables: string[];
}

function resolveCustomBindingsPath(homeDir: string | null): string {
  return path.join(resolveToolsCacheDir(homeDir), CUSTOM_BINDINGS_FILENAME);
}

export function readWorkbenchCustomBindings(homeDir: string | null = resolveHomeDir()): Record<string, CustomBindingEntry> {
  const dirs = readCustomToolBindingDirs(homeDir);
  const out: Record<string, CustomBindingEntry> = {};
  for (const [k, v] of Object.entries(dirs)) {
    out[k] = {
      dir: v.dir,
      updatedAt: v.updatedAt ?? '',
    };
  }
  return out;
}

/**
 * Read custom-bound local tool directories and their whitelisted non-installer executables
 * from `<homeDir>/tools/custom-bindings.json` (rejecting symlinks).
 */
export function resolveBoundToolExecutables(
  homeDir: string | null = resolveHomeDir()
): Record<string, BoundToolExecutablesEntry> {
  const bindings = readCustomToolBindingDirs(homeDir);
  const out: Record<string, BoundToolExecutablesEntry> = {};
  for (const [groupKey, entry] of Object.entries(bindings)) {
    const allowed = GROUP_REQUIRED_EXECUTABLES[groupKey];
    if (!allowed) continue;
    const absDir = path.resolve(entry.dir);
    if (isSymlinkPath(absDir) || !fs.existsSync(absDir)) continue;
    try {
      if (!fs.statSync(absDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const realDir = realpathSafe(absDir);
    const executables = listAllowedExecutablesInDir(realDir, allowed);
    out[groupKey] = {
      groupKey,
      dir: realDir,
      ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
      executables,
    };
  }
  return out;
}

function writeWorkbenchCustomBindings(homeDir: string | null, bindings: Record<string, CustomBindingEntry>): void {
  const toolsDir = resolveToolsCacheDir(homeDir);
  if (isSymlinkPath(toolsDir)) {
    throw new WorkbenchError('开源工具缓存目录包含符号链接，拒绝写入绑定配置。', 403);
  }
  fs.mkdirSync(toolsDir, { recursive: true });
  const targetPath = resolveCustomBindingsPath(homeDir);
  if (isSymlinkPath(targetPath)) {
    throw new WorkbenchError('自定义工具绑定配置为符号链接，拒绝写入。', 403);
  }
  const payload: CustomBindingsStore = { schema: 1, bindings };
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

export function bindWorkbenchLocalToolDir(params: {
  toolId: string;
  dirPath: string;
  homeDir?: string | null;
}): {
  ok: boolean;
  toolId: string;
  bindingGroup: string;
  boundDir: string;
  detectedExecutables: string[];
} {
  const effectiveHome = params.homeDir === undefined ? resolveHomeDir() : params.homeDir;
  const groupKey = resolveCustomBindingGroupKey(params.toolId);
  if (!groupKey || !GROUP_REQUIRED_EXECUTABLES[groupKey]) {
    throw new WorkbenchError(`工具 ${params.toolId} 不支持绑定本机目录。`, 400);
  }
  const rawDir = String(params.dirPath ?? '').trim();
  if (!rawDir) {
    throw new WorkbenchError('请提供本机工具目录路径。', 400);
  }
  const absDir = path.resolve(rawDir);
  if (isSymlinkPath(absDir)) {
    throw new WorkbenchError('拒绝绑定符号链接目录。', 403);
  }
  if (!fs.existsSync(absDir)) {
    throw new WorkbenchError(`本机工具目录不存在：${absDir}`, 404);
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(absDir);
  } catch (err: any) {
    throw new WorkbenchError(`无法读取目录：${err?.message ?? String(err)}`, 400);
  }
  if (!st.isDirectory()) {
    throw new WorkbenchError('所选路径不是目录，请选择包含工具可执行文件的文件夹。', 400);
  }
  const realDir = realpathSafe(absDir);
  const requiredNames = GROUP_REQUIRED_EXECUTABLES[groupKey];
  const detectedExecutables = listAllowedExecutablesInDir(realDir, requiredNames);
  if (detectedExecutables.length === 0) {
    const files = walkBoundedFiles(realDir, { maxFiles: 128, maxDepth: 3 });
    if (files.some((f) => isInstallerFileName(f.rel))) {
      throw new WorkbenchError(
        `所选目录仅包含安装向导（如 setup.exe），请先完成安装或解压便携压缩包，再选择包含 ${requiredNames.join(' / ')} 的目录。`,
        400
      );
    }
    throw new WorkbenchError(
      `所选目录中未检测到有效工具可执行文件（需要包含：${requiredNames.join(' / ')}）。`,
      400
    );
  }

  const current = readWorkbenchCustomBindings(effectiveHome);
  current[groupKey] = {
    dir: realDir,
    updatedAt: new Date().toISOString(),
  };
  writeWorkbenchCustomBindings(effectiveHome, current);

  return {
    ok: true,
    toolId: params.toolId,
    bindingGroup: groupKey,
    boundDir: realDir,
    detectedExecutables: detectedExecutables.map((p) => path.basename(p)),
  };
}

export function unbindWorkbenchLocalToolDir(params: {
  toolId: string;
  homeDir?: string | null;
}): {
  ok: boolean;
  toolId: string;
  bindingGroup: string;
} {
  const effectiveHome = params.homeDir === undefined ? resolveHomeDir() : params.homeDir;
  const groupKey = resolveCustomBindingGroupKey(params.toolId);
  if (!groupKey) {
    throw new WorkbenchError(`工具 ${params.toolId} 不支持解绑。`, 400);
  }
  const current = readWorkbenchCustomBindings(effectiveHome);
  if (current[groupKey]) {
    delete current[groupKey];
    writeWorkbenchCustomBindings(effectiveHome, current);
  }
  return {
    ok: true,
    toolId: params.toolId,
    bindingGroup: groupKey,
  };
}

export function listCandidateArchivesForGarbro(
  workspace: string,
  options: { homeDir?: string | null; detection?: WorkbenchDetectionReport; includeMedia?: boolean } = {}
): Array<{ rel: string; abs: string; size: number; category: 'script_priority' | 'general' | 'media' }> {
  return listCandidateArchivesForGarbroShared(workspace, options);
}

/**
 * List declarative 3-mode ToolProviders sorted by stage, recommendation, and priority.
 */
export function listWorkbenchToolProviders(
  workspace: string,
  options: { homeDir?: string | null; detection?: WorkbenchDetectionReport } = {}
): WorkbenchToolProvider[] {
  const effectiveHome = options.homeDir === undefined ? resolveHomeDir() : options.homeDir;
  const detection = options.detection ?? detectWorkbenchPipeline(workspace, { homeDir: effectiveHome });
  const wsPaths = resolveWorkspacePaths(workspace);
  const unpackedDisplay = wsPaths.unpackedDir;

  const hasBuiltinArchiveHit = detection.container.archiveHits.some((h) => BUILTIN_ARCHIVE_KINDS.has(h.kind));
  const engine = detection.container.engineId ?? '';
  const isBuiltinDirectRpgMaker = engine === 'rpgmaker-mv' || engine === 'rpgmaker-mz';
  const customBindings = readCustomToolBindingDirs(effectiveHome);

  const resolveExecutableWithBinding = (
    groupKey: string,
    cacheLocs: Array<InstalledToolLocation | null>,
    wantedNames: string[]
  ) => resolveOssToolExecutableWithBinding(groupKey, cacheLocs, wantedNames, customBindings);

  const garbroModLoc = locateTool('garbro-mod', effectiveHome);
  const garbroCliLoc = locateTool('garbro-cli', effectiveHome);
  const garbroConsoleRes = resolveExecutableWithBinding(
    'garbro',
    [garbroModLoc, garbroCliLoc],
    TOOL_PROVIDER_EXECUTABLES['garbro-cli']
  );
  const garbroGuiRes = resolveExecutableWithBinding(
    'garbro',
    [garbroModLoc, garbroCliLoc],
    TOOL_PROVIDER_EXECUTABLES['garbro-gui']
  );

  const freemoteLoc = locateTool('freemote', effectiveHome);
  const freemoteRes = resolveExecutableWithBinding(
    'freemote',
    [freemoteLoc],
    TOOL_PROVIDER_EXECUTABLES['freemote-psb']
  );

  const vntextpatchLoc = locateTool('vntextpatch', effectiveHome);
  const vntextpatchRes = resolveExecutableWithBinding(
    'vntextpatch',
    [vntextpatchLoc],
    TOOL_PROVIDER_EXECUTABLES.vntextpatch
  );

  const unrpycLoc = locateTool('unrpyc', effectiveHome);
  const unrpycRes = resolveExecutableWithBinding(
    'unrpyc',
    [unrpycLoc],
    TOOL_PROVIDER_EXECUTABLES.unrpyc
  );
  const rvpackerLoc = locateTool('rvpacker-txt-rs', effectiveHome);
  const rvpackerRes = resolveExecutableWithBinding(
    'rvpacker-txt-rs',
    [rvpackerLoc],
    TOOL_PROVIDER_EXECUTABLES['rvpacker-txt-rs']
  );
  const pythonReady = detection.hostTooling.probes.some((p) => p.id === 'python' && p.available);

  const garbroConsoleExe = garbroConsoleRes.exe;
  const garbroGuiExe = garbroGuiRes.exe;
  const freemoteExe = freemoteRes.exe;
  const vntextpatchExe = vntextpatchRes.exe;
  const unrpycScript = unrpycRes.exe;
  const rvpackerExe = rvpackerRes.exe;
  let rgssLooseDetected = false;
  try {
    rgssLooseDetected = Boolean(detectRgssProject(workspace));
  } catch {
    rgssLooseDetected = false;
  }

  const providers: WorkbenchToolProvider[] = [
    {
      id: 'builtin-node-unpack',
      name: 'Paper Cup 内置解包器 (XP3 / RPA / NSA / PE+ZIP / RGSS)',
      stage: 'unpack_archive',
      executionMode: 'headless',
      description: '零外部依赖的纯 Node 确定性解包器，直接输出到工作台隔离解包区。',
      supportedEngines: ['kirikiri', 'renpy', 'nscripter', 'pe-zip', 'rpgmaker-xp', 'rpgmaker-vx', 'rpgmaker-vxace'],
      priority: hasBuiltinArchiveHit ? 100 : 40,
      recommended: hasBuiltinArchiveHit,
      ...(hasBuiltinArchiveHit ? { recommendedReason: '命中内置支持封包，静默一键解包最快最稳' } : {}),
      installed: true,
      installable: false,
      source: 'builtin',
      bindable: false,
    },
    {
      id: 'garbro-cli',
      name: 'GARbro Console (通用静默解包)',
      stage: 'unpack_archive',
      executionMode: 'headless',
      description: '开源 200+ 种视觉小说封包通用命令行解包器，支持 CatSystem2 / Artemis / Siglus / BGI / Majiro / YU-RIS 等商业引擎。',
      supportedEngines: ['*'],
      priority: !hasBuiltinArchiveHit && !isBuiltinDirectRpgMaker ? (garbroConsoleExe ? 90 : 88) : 75,
      recommended: !hasBuiltinArchiveHit && !isBuiltinDirectRpgMaker,
      ...(!hasBuiltinArchiveHit && !isBuiltinDirectRpgMaker
        ? {
            recommendedReason: garbroConsoleExe
              ? '内置解包未命中，优先使用 GARbro 命令行静默提取'
              : '内置解包未命中，建议一键安装 GARbro Mod 便携版或绑定本机 GARbro 目录',
          }
        : {}),
      curatedToolId: 'garbro-mod',
      installed: Boolean(garbroConsoleExe),
      installable: true,
      bindable: true,
      ...(garbroConsoleRes.source ? { source: garbroConsoleRes.source } : {}),
      ...(garbroConsoleRes.customBoundDir ? { customBoundDir: garbroConsoleRes.customBoundDir } : {}),
      ...(garbroConsoleRes.installWarning ? { installWarning: garbroConsoleRes.installWarning } : {}),
      ...(garbroConsoleExe ? { executablePath: garbroConsoleExe } : {}),
    },
    {
      id: 'garbro-gui',
      name: 'GARbro 图形界面 (引导解包 + 目录回扫)',
      stage: 'unpack_archive',
      executionMode: 'assisted_gui',
      description: '一键拉起开源 GARbro 桌面窗口（适合加密参数配置或仅勾选脚本目录解包，避免导出数 GB 语音 CG）。',
      supportedEngines: ['*'],
      priority: !hasBuiltinArchiveHit && !garbroConsoleExe ? 85 : 60,
      recommended: false,
      curatedToolId: 'garbro-mod',
      installed: Boolean(garbroGuiExe),
      installable: true,
      bindable: true,
      ...(garbroGuiRes.source ? { source: garbroGuiRes.source } : {}),
      ...(garbroGuiRes.customBoundDir ? { customBoundDir: garbroGuiRes.customBoundDir } : {}),
      ...(garbroGuiRes.installWarning ? { installWarning: garbroGuiRes.installWarning } : {}),
      ...(garbroGuiExe ? { executablePath: garbroGuiExe } : {}),
      guideSteps: [
        '点击「拉起工具」打开 GARbro 窗口，拖入或打开游戏封包文件。',
        `在提取对话中将输出路径设置为工作台隔离解包区：${unpackedDisplay}`,
        '仅勾选脚本/数据目录提取完成后，回到本页点击「重新扫描解包目录」。',
      ],
    },
    {
      id: 'manual-import-dir',
      name: '外部已解包目录导入 (万能兜底)',
      stage: 'unpack_archive',
      executionMode: 'manual_import',
      description: '如果你已使用 KrkrExtract、AssetRipper 等外部工具解好包，直接选择该文件夹安全复制进工作台隔离区（绝不修改源目录）。',
      supportedEngines: ['*'],
      priority: 50,
      recommended: false,
      installed: true,
      installable: false,
      bindable: false,
    },
    {
      id: 'freemote-psb',
      name: 'FreeMote PsbDecompile (PSB / .scn 脚本解码)',
      stage: 'decode_script',
      executionMode: 'headless',
      description: '将 KiriKiri + E-mote/PSB 引擎解出的二进制 .scn / .psb 脚本批量反编译为可读 JSON，便于文本提取。',
      supportedEngines: ['kirikiri', 'psb', 'emote'],
      priority: detection.payload.needsSecondaryDecode === 'freemote-psb' ? 100 : 50,
      recommended: detection.payload.needsSecondaryDecode === 'freemote-psb' || detection.payload.counts.psb_scn > 0,
      ...(detection.payload.counts.psb_scn > 0
        ? { recommendedReason: `检测到 ${detection.payload.counts.psb_scn} 个 PSB/.scn 脚本，需二次解码为 JSON` }
        : {}),
      curatedToolId: 'freemote',
      installed: Boolean(freemoteExe),
      installable: true,
      bindable: true,
      ...(freemoteRes.source ? { source: freemoteRes.source } : {}),
      ...(freemoteRes.customBoundDir ? { customBoundDir: freemoteRes.customBoundDir } : {}),
      ...(freemoteRes.installWarning ? { installWarning: freemoteRes.installWarning } : {}),
      ...(freemoteExe ? { executablePath: freemoteExe } : {}),
    },
    {
      id: 'vntextpatch',
      name: 'VNTextPatch (商业二进制脚本 JSON 提取)',
      stage: 'decode_script',
      executionMode: 'headless',
      description:
        '支持 CatSystem2 (.cst)、Artemis (.ast/.asb)、Siglus (.ss)、BGI、Majiro (.mjo)、YU-RIS (.ybn)、AdvHD (.ws2)、RealLive 等几十种商业脚本提取为结构化 JSON（第 3 步可直接入库）。',
      supportedEngines: ['catsystem2', 'artemis', 'siglus', 'bgi', 'majiro', 'yuris', 'reallive', 'qlie', 'softpal'],
      priority:
        detection.payload.needsSecondaryDecode === 'vntextpatch' ||
        detection.payload.counts.vntextpatch_scripts > 0
          ? 100
          : detection.payload.counts.artemis_ast > 0 && detection.payload.counts.json_scripts === 0
            ? 68
            : 55,
      recommended:
        detection.payload.needsSecondaryDecode === 'vntextpatch' ||
        detection.payload.counts.vntextpatch_scripts > 0,
      ...(detection.payload.counts.vntextpatch_scripts > 0
        ? {
            recommendedReason: `检测到 ${detection.payload.counts.vntextpatch_scripts} 个二进制脚本（如 .cst / .asb / .mjo），可直接提取为 JSON`,
          }
        : {}),
      curatedToolId: 'vntextpatch',
      installed: Boolean(vntextpatchExe),
      installable: true,
      bindable: true,
      ...(vntextpatchRes.source ? { source: vntextpatchRes.source } : {}),
      ...(vntextpatchRes.customBoundDir ? { customBoundDir: vntextpatchRes.customBoundDir } : {}),
      ...(vntextpatchRes.installWarning ? { installWarning: vntextpatchRes.installWarning } : {}),
      ...(vntextpatchExe ? { executablePath: vntextpatchExe } : {}),
    },
    {
      id: 'unrpyc',
      name: "unrpyc (Ren'Py .rpyc 反编译)",
      stage: 'decode_script',
      executionMode: 'headless',
      description: "将已解包的 Ren'Py 编译脚本 (.rpyc) 批量反编译为明文 .rpy，供后续剧情与界面分轨提取。",
      supportedEngines: ['renpy'],
      priority: detection.payload.needsSecondaryDecode === 'unrpyc' || engine === 'renpy' ? 95 : 45,
      recommended: detection.payload.needsSecondaryDecode === 'unrpyc' || detection.payload.counts.renpy_rpyc > 0,
      ...(detection.payload.counts.renpy_rpyc > 0
        ? {
            recommendedReason: pythonReady
              ? `检测到 ${detection.payload.counts.renpy_rpyc} 个 .rpyc 文件，可直接反编译为 .rpy`
              : `检测到 ${detection.payload.counts.renpy_rpyc} 个 .rpyc 文件（需本机 Python 3）`,
          }
        : {}),
      curatedToolId: 'unrpyc',
      installed: Boolean(unrpycScript),
      installable: true,
      bindable: true,
      ...(unrpycRes.source ? { source: unrpycRes.source } : {}),
      ...(unrpycRes.customBoundDir ? { customBoundDir: unrpycRes.customBoundDir } : {}),
      ...(unrpycRes.installWarning ? { installWarning: unrpycRes.installWarning } : {}),
      ...(unrpycScript ? { executablePath: unrpycScript } : {}),
    },
    {
      id: 'rvpacker-txt-rs',
      name: 'rvpacker-txt-rs (RPG Maker XP / VX / VX Ace 文本读写)',
      stage: 'decode_script',
      executionMode: 'headless',
      description:
        '无头 Rust CLI，负责将 RPG Maker XP/VX/VX Ace 的 Ruby Marshal 二进制数据（.rxdata/.rvdata/.rvdata2）双向提取/写回为结构化 <#> .txt（默认跳过 Scripts.* 避免破坏 Ruby 脚本）。',
      supportedEngines: ['rpgmaker-xp', 'rpgmaker-vx', 'rpgmaker-vxace'],
      priority:
        detection.payload.needsSecondaryDecode === 'rvpacker-txt-rs' ||
        detection.payload.counts.rgss_marshal > 0 ||
        rgssLooseDetected
          ? 100
          : 50,
      recommended:
        detection.payload.needsSecondaryDecode === 'rvpacker-txt-rs' ||
        detection.payload.counts.rgss_marshal > 0 ||
        rgssLooseDetected,
      ...(detection.payload.counts.rgss_marshal > 0 || rgssLooseDetected
        ? {
            recommendedReason:
              detection.payload.counts.rgss_marshal > 0
                ? `检测到 ${detection.payload.counts.rgss_marshal} 个 Ruby Marshal (.rxdata/.rvdata/.rvdata2) 文件，可直接无头提取为 .txt`
                : '检测到 RPG Maker XP/VX/VX Ace 工程，可直接无头提取 Ruby Marshal 文本',
          }
        : {}),
      curatedToolId: 'rvpacker-txt-rs',
      installed: Boolean(rvpackerExe),
      installable: true,
      bindable: true,
      ...(rvpackerRes.source ? { source: rvpackerRes.source } : {}),
      ...(rvpackerRes.customBoundDir ? { customBoundDir: rvpackerRes.customBoundDir } : {}),
      ...(rvpackerRes.installWarning ? { installWarning: rvpackerRes.installWarning } : {}),
      ...(rvpackerExe ? { executablePath: rvpackerExe } : {}),
    },
  ];

  // Keep listInstalledTools referenced cleanly for future extensibility checks
  void listInstalledTools;

  const stageOrder: Record<ToolStage, number> = { unpack_archive: 0, decode_script: 1 };
  return providers.sort((a, b) => {
    if (stageOrder[a.stage] !== stageOrder[b.stage]) {
      return stageOrder[a.stage] - stageOrder[b.stage];
    }
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return b.priority - a.priority;
  });
}

/**
 * Install a curated open-source reverse-engineering tool into the isolated `<homeDir>/tools` cache.
 */
export async function installWorkbenchCuratedTool(
  toolId: string,
  options: { homeDir?: string | null; fetchImpl?: typeof fetch; signal?: AbortSignal } = {}
): Promise<{
  toolId: string;
  installed: InstalledToolLocation;
}> {
  const effectiveHome = options.homeDir === undefined ? resolveHomeDir() : options.homeDir;
  const spec = CURATED_VN_TOOLS.find((t) => t.id === toolId && t.kind === 'downloadable');
  if (!spec) {
    throw new WorkbenchError(`未知或不可下载的开源工具：${toolId}`, 404);
  }

  let resolvedUrl = spec.defaultUrl ?? '';
  let entryRel = spec.defaultEntryRel;

  if (!resolvedUrl && spec.repo) {
    if (spec.sourceOnly) {
      resolvedUrl = `https://codeload.github.com/${spec.repo}/zip/HEAD`;
    } else {
      try {
        const asset = await resolveGithubLatestReleaseAsset(spec.repo, {
          assetPattern: spec.releaseAssetPattern,
          fetchImpl: options.fetchImpl,
          signal: options.signal,
        });
        resolvedUrl = asset.url;
      } catch (err) {
        if (toolId === 'unrpyc') {
          resolvedUrl = `https://codeload.github.com/${spec.repo}/zip/HEAD`;
        } else {
          throw new WorkbenchError(
            `获取 ${spec.name} 最新 Release 资产失败：${err instanceof Error ? err.message : String(err)}`,
            502
          );
        }
      }
    }
  }

  if (!resolvedUrl) {
    throw new WorkbenchError(`工具 ${toolId} 未配置可用下载地址。`, 400);
  }

  let resolvedAssetName = '';
  try {
    resolvedAssetName = path.posix.basename(new URL(resolvedUrl).pathname);
  } catch {
    resolvedAssetName = path.basename(resolvedUrl);
  }
  if (isInstallerFileName(resolvedAssetName)) {
    throw new WorkbenchError(
      `工具 ${spec.name} 解析到的发布包为安装向导 (${resolvedAssetName})，无法作为便携工具直接执行。请改用便携版工具或点击「绑定本机目录」指定已解压文件夹。`,
      422
    );
  }

  const installed = await installToolFromUrl({
    toolId: spec.id,
    url: resolvedUrl,
    entryRel,
    homeDir: effectiveHome,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  });

  const expectedGroup = resolveCustomBindingGroupKey(spec.id);
  if (expectedGroup && GROUP_REQUIRED_EXECUTABLES[expectedGroup]) {
    if (hasOnlyInstallerInCache(installed, GROUP_REQUIRED_EXECUTABLES[expectedGroup])) {
      try {
        fs.rmSync(installed.toolDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      throw new WorkbenchError(
        `压缩包内仅包含安装向导（setup/installer），未检测到便携执行文件（${GROUP_REQUIRED_EXECUTABLES[expectedGroup].join(' / ')}）。请点击「绑定本机目录」指定本地安装/解压后的文件夹。`,
        422
      );
    }
  }

  return { toolId: spec.id, installed };
}

function isPathInsideOrEqual(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertToolExecutableAllowed(
  providerId: string,
  exePath: string,
  homeDir: string | null,
  customBoundDir?: string
): string {
  if (isInstallerFileName(exePath)) {
    throw new WorkbenchError('禁止执行安装向导文件（setup / installer）。', 403);
  }
  if (isSymlinkPath(exePath) || !fs.existsSync(exePath)) {
    throw new WorkbenchError('工具可执行文件不存在或为符号链接。', 404);
  }
  const exeReal = realpathSafe(exePath);
  const allowedBasenames = TOOL_PROVIDER_EXECUTABLES[providerId];
  if (allowedBasenames && !allowedBasenames.some((n) => n.toLowerCase() === path.basename(exeReal).toLowerCase())) {
    throw new WorkbenchError(`不允许执行未在白名单中的工具文件名：${path.basename(exeReal)}`, 403);
  }

  const toolsDir = resolveToolsCacheDir(homeDir);
  if (!isSymlinkPath(toolsDir) && fs.existsSync(toolsDir)) {
    const cacheReal = realpathSafe(toolsDir);
    if (isPathInsideOrEqual(cacheReal, exeReal)) {
      return exeReal;
    }
  }

  if (customBoundDir && !isSymlinkPath(customBoundDir) && fs.existsSync(customBoundDir)) {
    try {
      if (fs.statSync(customBoundDir).isDirectory()) {
        const boundReal = realpathSafe(customBoundDir);
        if (isPathInsideOrEqual(boundReal, exeReal)) {
          return exeReal;
        }
      }
    } catch {
      // fall through to rejection
    }
  }

  throw new WorkbenchError('拒绝执行缓存或已绑定本机目录之外的工具路径。', 403);
}

/**
 * Run a headless tool provider (`builtin-node-unpack`, `garbro-cli`, `freemote-psb`, `unrpyc`).
 */
export async function runWorkbenchHeadlessTool(params: {
  workspace: string;
  toolId: string;
  homeDir?: string | null;
  pythonPath?: string;
  archives?: string[];
  includeMedia?: boolean;
  includeScripts?: boolean;
  maxArchives?: number;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  toolId: string;
  summary: string;
  outputDir: string;
  payload: PayloadDetectionReport;
  extractedArchives?: string[];
  skippedMediaCount?: number;
}> {
  const effectiveHome = params.homeDir === undefined ? resolveHomeDir() : params.homeDir;
  const wsPaths = resolveWorkspacePaths(params.workspace);
  const providers = listWorkbenchToolProviders(params.workspace, { homeDir: effectiveHome });
  const provider = providers.find((p) => p.id === params.toolId);
  if (!provider) {
    throw new WorkbenchError(`未找到工具路由：${params.toolId}`, 404);
  }
  if (provider.executionMode !== 'headless') {
    throw new WorkbenchError(`工具 ${params.toolId} 不是静默自动化模式（当前模式：${provider.executionMode}）。`, 400);
  }

  if (params.toolId === 'builtin-node-unpack') {
    const summary = await unpackVnArchives(params.workspace, { homeDir: effectiveHome }, params.signal);
    return {
      ok: true,
      toolId: params.toolId,
      summary,
      outputDir: wsPaths.unpackedDir,
      payload: detectStage2Payload(params.workspace),
    };
  }

  if (!provider.installed || !provider.executablePath) {
    throw new WorkbenchError(`工具 ${provider.name} 尚未安装，请先点击「一键安装」或「绑定本机目录」。`, 400);
  }
  const exeReal = assertToolExecutableAllowed(
    params.toolId,
    provider.executablePath,
    effectiveHome,
    provider.customBoundDir
  );

  if (params.toolId === 'garbro-cli') {
    const detection = detectWorkbenchPipeline(params.workspace, { homeDir: effectiveHome });
    const outDir = path.join(wsPaths.unpackedDir, 'garbro');
    fs.mkdirSync(outDir, { recursive: true });
    const allCandidates = listCandidateArchivesForGarbro(params.workspace, {
      homeDir: effectiveHome,
      detection,
      includeMedia: true,
    });

    const maxArchives = Math.max(1, Math.floor(params.maxArchives ?? 24));
    let targets: CandidateArchiveForGarbro[];
    let skippedMediaCount = 0;

    const explicitArchives = (params.archives ?? []).map((a) => String(a ?? '').trim()).filter(Boolean);
    if (explicitArchives.length > 0) {
      let resolved: ReturnType<typeof resolveExplicitArchivesForGarbro>;
      try {
        resolved = resolveExplicitArchivesForGarbro(params.workspace, explicitArchives, allCandidates);
      } catch (err: any) {
        throw new WorkbenchError(String(err?.message || err), 400);
      }
      if (resolved.targets.length === 0) {
        throw new WorkbenchError(`指定的封包未匹配到任何有效文件：${explicitArchives.join(', ')}`, 400);
      }
      targets = resolved.targets.slice(0, maxArchives);
    } else {
      if (allCandidates.length === 0) {
        throw new WorkbenchError('工作区未检测到可交给 GARbro CLI 的封包文件，建议使用 GARbro 图形界面或手动导入。', 400);
      }
      const filteredCandidates = listCandidateArchivesForGarbro(params.workspace, {
        homeDir: effectiveHome,
        detection,
        includeMedia: Boolean(params.includeMedia),
      });
      skippedMediaCount = Math.max(
        0,
        allCandidates.filter((c) => c.category === 'media').length -
          filteredCandidates.filter((c) => c.category === 'media').length
      );
      targets = filteredCandidates.slice(0, maxArchives);
    }

    const logs: string[] = [];
    const extractedArchives: string[] = [];
    let succeededCount = 0;
    let firstErrorMessage = '';
    for (const item of targets) {
      const arc = item.abs;
      const relArc = item.rel;
      const safeRelNoExt = relArc
        .split('/')
        .filter((seg) => seg && seg !== '.' && seg !== '..')
        .join('/')
        .replace(/\.[^/.]+$/, '');
      const arcOut = path.join(outDir, safeRelNoExt || path.basename(arc, path.extname(arc)));
      fs.mkdirSync(arcOut, { recursive: true });
      try {
        const { stdout, stderr } = await execFileAsync(exeReal, ['x', '-y', '-o', arcOut, arc], {
          cwd: path.dirname(exeReal),
          timeout: MAX_TOOL_RUN_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          signal: params.signal,
        });
        succeededCount++;
        extractedArchives.push(relArc);
        logs.push(`${relArc}: ${(stdout || stderr || 'ok').trim().slice(0, 200)}`);
      } catch (err: any) {
        const msg = err?.stderr || err?.message || String(err);
        if (!firstErrorMessage) firstErrorMessage = `${relArc}: ${String(msg).trim().slice(0, 240)}`;
        logs.push(`${relArc} [跳过/失败]: ${String(msg).trim().slice(0, 160)}`);
      }
    }
    if (succeededCount === 0) {
      throw new WorkbenchError(`GARbro CLI 提取失败：${firstErrorMessage || '所有候选封包均未能提取。'}`, 500);
    }
    const skippedNote =
      skippedMediaCount > 0 ? `（已跳过 ${skippedMediaCount} 个语音/BGM/CG 等媒体大包）` : '';
    const extractedNote = `已提取列表：${extractedArchives.join(', ')}`;
    return {
      ok: true,
      toolId: params.toolId,
      summary: `GARbro CLI 已提取 ${succeededCount}/${targets.length} 个封包到 ${WORKSPACE_UNPACKED_REL}/garbro${skippedNote}。\n${extractedNote}\n${logs.join('\n')}`,
      outputDir: outDir,
      payload: detectStage2Payload(params.workspace),
      extractedArchives,
      skippedMediaCount,
    };
  }

  if (params.toolId === 'freemote-psb') {
    if (!fs.existsSync(wsPaths.unpackedDir)) {
      throw new WorkbenchError('尚未生成解包目录，请先完成容器解包或导入已解包目录。', 400);
    }
    const files = walkBoundedFiles(wsPaths.unpackedDir, {
      skipNames: new Set(['.git', 'psb_json']),
      skipMedia: true,
    });
    const targets = files
      .filter((f) => {
        const ext = path.posix.extname(f.rel).toLowerCase();
        if (ext === '.scn' || ext === '.psb' || ext === '.mdf') return true;
        if (['.bin', '.dat'].includes(ext)) {
          const head = readHeadHex(f.abs, 4);
          return head === '50534200' || head === '6d646600';
        }
        return false;
      })
      .slice(0, MAX_FREEMOTE_FILES_PER_RUN);
    if (targets.length === 0) {
      throw new WorkbenchError('解包目录中未找到 PSB / .scn 文件。', 400);
    }

    const outDir = path.join(wsPaths.unpackedDir, 'psb_json');
    fs.mkdirSync(outDir, { recursive: true });
    let converted = 0;
    for (const item of targets) {
      const destSubdir = path.dirname(path.join(outDir, item.rel));
      fs.mkdirSync(destSubdir, { recursive: true });
      // FreeMote PsbDecompile writes <stem>.json / <stem>.resx.json next to its input path rather than cwd.
      // Stage a temporary input copy inside destSubdir so outputs land directly in psb_json/ without polluting unpacked/.
      const stagedInput = path.join(destSubdir, path.basename(item.abs));
      const needsStage = realpathSafe(path.dirname(item.abs)) !== realpathSafe(destSubdir);
      if (needsStage) {
        if (isSymlinkPath(stagedInput)) {
          throw new WorkbenchError(`安全拦截：暂存路径为符号链接（${item.rel}）。`, 403);
        }
        fs.copyFileSync(item.abs, stagedInput);
      }
      try {
        await execFileAsync(exeReal, [needsStage ? stagedInput : item.abs], {
          cwd: destSubdir,
          timeout: MAX_TOOL_RUN_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024,
          signal: params.signal,
        });
      } finally {
        if (needsStage && !isSymlinkPath(stagedInput) && fs.existsSync(stagedInput)) {
          try {
            fs.rmSync(stagedInput, { force: true });
          } catch {
            // ignore cleanup error
          }
        }
      }
      converted++;
    }
    return {
      ok: true,
      toolId: params.toolId,
      summary: `FreeMote 已尝试反编译 ${converted} 个 PSB/.scn 脚本到 ${WORKSPACE_UNPACKED_REL}/psb_json。`,
      outputDir: outDir,
      payload: detectStage2Payload(params.workspace),
    };
  }

  if (params.toolId === 'unrpyc') {
    if (!fs.existsSync(wsPaths.unpackedDir)) {
      throw new WorkbenchError('尚未生成解包目录，请先解包 RPA 或导入目录。', 400);
    }
    const host = probeHostTooling({ pythonPath: params.pythonPath });
    const pyProbe = host.probes.find((p) => p.id === 'python');
    if (!pyProbe?.available || !pyProbe.path) {
      throw new WorkbenchError('未检测到本机 Python 3，无法运行 unrpyc。请在设置或 PATH 中配置 Python。', 400);
    }
    const { stdout, stderr } = await execFileAsync(pyProbe.path, [exeReal, wsPaths.unpackedDir], {
      cwd: path.dirname(exeReal),
      timeout: MAX_TOOL_RUN_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      signal: params.signal,
    });
    return {
      ok: true,
      toolId: params.toolId,
      summary: (`unrpyc 反编译完成。\n${stdout || stderr || ''}`).trim(),
      outputDir: wsPaths.unpackedDir,
      payload: detectStage2Payload(params.workspace),
    };
  }

  if (params.toolId === 'vntextpatch') {
    if (!fs.existsSync(wsPaths.unpackedDir)) {
      throw new WorkbenchError('尚未生成解包目录，请先完成容器解包或导入已解包目录。', 400);
    }
    const files = walkBoundedFiles(wsPaths.unpackedDir, {
      skipNames: new Set(['.git', 'node_modules', 'vntextpatch_json', 'psb_json']),
      skipMedia: true,
    });
    const targets = files.filter((f) => {
      const ext = path.posix.extname(f.rel).toLowerCase();
      return VNTEXTPATCH_SCRIPT_EXTS.has(ext) || ext === '.ast';
    });
    if (targets.length === 0) {
      throw new WorkbenchError(
        '解包目录中未找到可由 VNTextPatch 提取的脚本文件（.cst / .asb / .ast / .mjo / .ybn / .ws2 / .ss 等）。',
        400
      );
    }

    const outDir = path.join(wsPaths.unpackedDir, 'vntextpatch_json');
    fs.mkdirSync(outDir, { recursive: true });

    const dirGroups = new Map<
      string,
      {
        srcDir: string;
        relDir: string;
        items: Array<{ abs: string; rel: string; size: number }>;
      }
    >();
    for (const item of targets) {
      const srcDir = path.dirname(item.abs);
      const relDirRaw = path.posix.dirname(item.rel);
      const relDir = relDirRaw === '.' ? '' : relDirRaw;
      let group = dirGroups.get(srcDir);
      if (!group) {
        group = { srcDir, relDir, items: [] };
        dirGroups.set(srcDir, group);
      }
      group.items.push(item);
    }

    const orderedGroups = Array.from(dirGroups.values())
      .sort((a, b) => b.items.length - a.items.length)
      .slice(0, 16);

    const logs: string[] = [];
    for (const group of orderedGroups) {
      const destSubdir = group.relDir ? path.join(outDir, group.relDir) : outDir;
      fs.mkdirSync(destSubdir, { recursive: true });

      const dirExtensions = new Set<string>();
      for (const f of walkBoundedFiles(group.srcDir, {
        maxFiles: 4096,
        maxDepth: 6,
        skipNames: new Set(['.git', 'node_modules', 'vntextpatch_json', 'psb_json']),
      })) {
        const base = path.posix.basename(f.rel);
        if (base.startsWith('.')) continue;
        dirExtensions.add(path.posix.extname(f.rel).toLowerCase());
      }

      if (dirExtensions.size === 1) {
        try {
          const { stdout, stderr } = await execFileAsync(exeReal, ['extractlocal', group.srcDir, destSubdir], {
            cwd: destSubdir,
            timeout: MAX_TOOL_RUN_TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
            signal: params.signal,
          });
          logs.push(
            `${group.relDir || '.'} (${group.items.length} files): ${(stdout || stderr || 'ok').trim().slice(0, 200)}`
          );
        } catch (err: any) {
          const msg = err?.stderr || err?.stdout || err?.message || String(err);
          logs.push(`${group.relDir || '.'} [警告]: ${String(msg).trim().slice(0, 180)}`);
        }
      } else {
        let converted = 0;
        for (const item of group.items.slice(0, 200)) {
          const baseNoExt = path.basename(item.abs, path.extname(item.abs));
          const outJsonFile = path.join(destSubdir, `${baseNoExt}.json`);
          try {
            await execFileAsync(exeReal, ['extractlocal', item.abs, outJsonFile], {
              cwd: destSubdir,
              timeout: MAX_TOOL_RUN_TIMEOUT_MS,
              maxBuffer: 2 * 1024 * 1024,
              signal: params.signal,
            });
            converted++;
          } catch (err: any) {
            const msg = err?.stderr || err?.message || String(err);
            logs.push(`${item.rel} [跳过]: ${String(msg).trim().slice(0, 120)}`);
          }
        }
        logs.push(`${group.relDir || '.'}: 按单文件提取完成 ${converted}/${group.items.length} 个`);
      }
    }

    const jsonFiles = walkBoundedFiles(outDir, { skipNames: new Set(['.git']) }).filter((f) =>
      f.rel.toLowerCase().endsWith('.json')
    );
    if (jsonFiles.length === 0) {
      throw new WorkbenchError(
        `VNTextPatch 未生成任何 .json 文本文件，请确认脚本格式或查看执行输出：\n${logs.join('\n') || '（无输出）'}`,
        500
      );
    }

    return {
      ok: true,
      toolId: params.toolId,
      summary: `VNTextPatch 已提取 ${jsonFiles.length} 个 JSON 文本文件到 ${WORKSPACE_UNPACKED_REL}/vntextpatch_json。\n${logs.join('\n')}`,
      outputDir: outDir,
      payload: detectStage2Payload(params.workspace),
    };
  }

  if (params.toolId === 'rvpacker-txt-rs') {
    let inputRoot: string | null = null;
    if (!isSymlinkPath(wsPaths.unpackedDir) && fs.existsSync(wsPaths.unpackedDir)) {
      const unpackedFiles = walkBoundedFiles(wsPaths.unpackedDir, {
        skipNames: new Set(['.git', 'rvpacker_txt']),
        skipMedia: true,
      });
      const firstMarshal = unpackedFiles.find((f) => RGSS_MARSHAL_EXTS.has(path.posix.extname(f.rel).toLowerCase()));
      if (firstMarshal) {
        const parentDir = path.dirname(firstMarshal.abs);
        inputRoot = path.basename(parentDir).toLowerCase() === 'data' ? path.dirname(parentDir) : parentDir;
      }
    }
    if (!inputRoot) {
      const rgssDet = detectRgssProject(params.workspace);
      if (rgssDet?.layout === 'loose') {
        const wsReal = realpathSafe(params.workspace);
        inputRoot =
          rgssDet.gameRootRel && rgssDet.gameRootRel !== '.'
            ? path.join(wsReal, ...rgssDet.gameRootRel.split('/'))
            : wsReal;
      } else if (rgssDet?.layout === 'archive') {
        throw new WorkbenchError(
          `检测到未解包的 RGSS 封包（${rgssDet.archiveRel}），请先执行 vn_unpack 解包后再运行 rvpacker-txt-rs。`,
          400
        );
      }
    }
    if (!inputRoot) {
      throw new WorkbenchError(
        `在 ${WORKSPACE_UNPACKED_REL}/ 与工作区根目录均未找到 Ruby Marshal 数据文件（.rxdata / .rvdata / .rvdata2）。`,
        400
      );
    }

    const outDir = path.join(wsPaths.unpackedDir, 'rvpacker_txt');
    fs.mkdirSync(outDir, { recursive: true });
    const args = ['read', '-i', inputRoot, '-o', outDir, '-d', 'allow'];
    if (!params.includeScripts) {
      args.push('--skip-files', 'scripts');
    }

    const logs: string[] = [];
    try {
      const { stdout, stderr } = await execFileAsync(exeReal, args, {
        cwd: path.dirname(exeReal),
        timeout: MAX_TOOL_RUN_TIMEOUT_MS,
        signal: params.signal,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      const outText = `${stdout || ''}\n${stderr || ''}`.trim();
      if (outText) logs.push(outText.slice(0, 1200));
    } catch (err) {
      const e = err as { message?: string; stdout?: string; stderr?: string };
      const detail = `${e.stderr || ''}\n${e.stdout || ''}\n${e.message || ''}`.trim().slice(0, 1200);
      throw new WorkbenchError(`rvpacker-txt-rs read 执行失败：${detail}`, 500);
    }

    const txtFiles = walkBoundedFiles(outDir, { skipNames: new Set(['.git']) }).filter((f) =>
      f.rel.toLowerCase().endsWith('.txt')
    );
    if (txtFiles.length === 0) {
      throw new WorkbenchError(
        `rvpacker-txt-rs read 未提取出任何 .txt 文件。\n${logs.join('\n') || '（无输出）'}`,
        500
      );
    }

    return {
      ok: true,
      toolId: params.toolId,
      summary: `rvpacker-txt-rs 已提取 ${txtFiles.length} 个 .txt 文本文件到 ${WORKSPACE_UNPACKED_REL}/rvpacker_txt（${params.includeScripts ? '含 Scripts' : '已安全跳过 Scripts'}）。\n${logs.join('\n')}`.trim(),
      outputDir: outDir,
      payload: detectStage2Payload(params.workspace),
    };
  }

  throw new WorkbenchError(`暂不支持直接执行工具 ${params.toolId}。`, 400);
}

function hasSecondaryDecodedOutput(unpackedDir: string): boolean {
  if (isSymlinkPath(unpackedDir) || !fs.existsSync(unpackedDir)) return false;
  const checks: Array<{ subdir: string; match: (relLower: string) => boolean }> = [
    {
      subdir: 'vntextpatch_json',
      match: (relLower) => relLower.endsWith('.json') || relLower.endsWith('.jsonl'),
    },
    {
      subdir: 'psb_json',
      match: (relLower) => relLower.endsWith('.json') && !relLower.endsWith('.resx.json'),
    },
    {
      subdir: 'rvpacker_txt',
      match: (relLower) => relLower.endsWith('.txt'),
    },
  ];
  for (const { subdir, match } of checks) {
    const dir = path.join(unpackedDir, subdir);
    if (isSymlinkPath(dir) || !fs.existsSync(dir)) continue;
    const files = walkBoundedFiles(dir, {
      maxFiles: 64,
      maxDepth: 8,
      skipNames: new Set(['.git', 'node_modules']),
      skipMedia: true,
    });
    if (files.some((f) => f.size > 0 && match(f.rel.toLowerCase()))) {
      return true;
    }
  }
  return false;
}

/**
 * Run structured Stage 2 -> Stage 3 extraction first (for secondary-decoded VNTextPatch JSON,
 * FreeMote PSB JSON, rvpacker-txt-rs outputs — even when utility `.ks` scripts coexist — or
 * Artemis `.ast` when built-in `.ks`/`.rpy` scripts are absent), falling back cleanly to `classifyVnScripts`.
 */
export async function runWorkbenchStructuredOrBuiltinExtract(
  workspace: string,
  options: { homeDir?: string | null; engine?: string } = {}
): Promise<string> {
  const wsPaths = resolveWorkspacePaths(workspace);
  const payload = detectStage2Payload(workspace);
  const hasSecondaryDecoded = hasSecondaryDecodedOutput(wsPaths.unpackedDir);
  if (hasSecondaryDecoded || (payload.counts.kag_ks === 0 && payload.counts.renpy_rpy === 0)) {
    const structured = extractStructuredUnpackedCorpus(workspace, { engine: options.engine });
    if (structured && structured.classification.lines.length > 0) {
      const written = writeClassification(workspace, WORKSPACE_BUILD_REL, structured.classification);
      const sourceLabels: Record<typeof structured.sourceKind, string> = {
        vntextpatch_json: 'VNTextPatch 结构化 JSON',
        psb_json: 'FreeMote PSB 反编译 JSON',
        artemis_ast: 'Artemis (.ast) 脚本 AST',
        rvpacker_txt: 'rvpacker-txt-rs 结构化 .txt',
      };
      return [
        `已完成结构化文本分轨提取（来源：${sourceLabels[structured.sourceKind]}，引擎：${structured.classification.engine}）`,
        `读取文件：${structured.fileCount} 个`,
        `剧情轨：${structured.classification.scenario.length} 条 | 界面/选项轨：${structured.classification.ui.length} 条`,
        `清单摘要：${written.digest.slice(0, 12)}`,
      ].join('\n');
    }
  }

  return classifyVnScripts(workspace, {
    homeDir: options.homeDir,
    engine: options.engine,
  });
}

function assertSafeWorkspaceDirForInsert(
  workspace: string,
  rawPath: string,
  label: string,
  options: { mustExist?: boolean } = {}
): string {
  const cleaned = String(rawPath ?? '').trim();
  if (!cleaned) {
    throw new WorkbenchError(`${label} 不能为空。`, 400);
  }
  const wsAbs = path.resolve(workspace);
  const wsReal = realpathSafe(workspace);
  const rawAbs = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(wsReal, cleaned);

  if (isSymlinkPath(rawAbs)) {
    throw new WorkbenchError(`安全拦截：${label} 不能是符号链接（${cleaned}）。`, 403);
  }

  for (const baseRoot of [wsReal, wsAbs]) {
    const lexRel = path.relative(baseRoot, rawAbs);
    if (lexRel && !lexRel.startsWith('..') && !path.isAbsolute(lexRel)) {
      let cur = baseRoot;
      for (const seg of lexRel.split(path.sep).filter(Boolean)) {
        cur = path.join(cur, seg);
        if (isSymlinkPath(cur)) {
          throw new WorkbenchError(`安全拦截：${label} 路径包含符号链接（${cleaned}）。`, 403);
        }
      }
    }
  }

  const resolved = insideWorkspace(workspace, cleaned);
  if (!resolved) {
    throw new WorkbenchError(`安全拦截：${label} 必须位于工作区内（${cleaned}）。`, 403);
  }
  if (isSymlinkPath(resolved)) {
    throw new WorkbenchError(`安全拦截：${label} 不能是符号链接（${cleaned}）。`, 403);
  }
  if (options.mustExist) {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new WorkbenchError(`${label} 不存在或不是目录：${cleaned}`, 400);
    }
  } else if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
    throw new WorkbenchError(`${label} 必须是目录：${cleaned}`, 400);
  }
  return resolved;
}

/**
 * Run `VNTextPatch.exe insertlocal` safely against workspace directories, writing ONLY inside `.papercup/tmp/`.
 */
export async function runVnTextPatchInsert(params: {
  workspace: string;
  sourceDir: string;
  jsonDir: string;
  outDir?: string;
  homeDir?: string | null;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  outputDir: string;
  outputRel: string;
  insertedFiles: number;
  summary: string;
}> {
  const effectiveHome = params.homeDir === undefined ? resolveHomeDir() : params.homeDir;
  const providers = listWorkbenchToolProviders(params.workspace, { homeDir: effectiveHome });
  const provider = providers.find((p) => p.id === 'vntextpatch');
  if (!provider || !provider.installed || !provider.executablePath) {
    throw new WorkbenchError(
      '工具 VNTextPatch 尚未安装或未绑定本机目录，请先点击「一键安装」或「绑定本机目录」配置 VNTextPatch.exe。',
      400
    );
  }
  const exeReal = assertToolExecutableAllowed(
    'vntextpatch',
    provider.executablePath,
    effectiveHome,
    provider.customBoundDir
  );

  const wsPaths = resolveWorkspacePaths(params.workspace);
  if (isSymlinkPath(wsPaths.papercupDir) || isSymlinkPath(wsPaths.tmpDir)) {
    throw new WorkbenchError('安全拦截：.papercup/tmp 目录包含符号链接，拒绝写入。', 403);
  }

  const sourceDirResolved = assertSafeWorkspaceDirForInsert(params.workspace, params.sourceDir, 'sourceDir', {
    mustExist: true,
  });
  const jsonDirResolved = assertSafeWorkspaceDirForInsert(params.workspace, params.jsonDir, 'jsonDir', {
    mustExist: true,
  });
  const rawOutDir = (params.outDir ?? '').trim() || '.papercup/tmp/vntextpatch_rebuilt';
  const outDirResolved = assertSafeWorkspaceDirForInsert(params.workspace, rawOutDir, 'outDir', {
    mustExist: false,
  });

  const tmpBaseResolved = insideWorkspace(params.workspace, '.papercup/tmp') ?? path.resolve(wsPaths.tmpDir);
  const relToTmp = path.relative(tmpBaseResolved, outDirResolved);
  if (!relToTmp || relToTmp.startsWith('..') || path.isAbsolute(relToTmp)) {
    throw new WorkbenchError(
      `安全拦截：outDir 必须严格位于 .papercup/tmp/ 子目录下，禁止写入原游戏目录或 .papercup/data/results/（收到：${rawOutDir}）。`,
      403
    );
  }

  const sourceFiles = walkBoundedFiles(sourceDirResolved, {
    maxFiles: 4096,
    maxDepth: 6,
    skipNames: new Set(['.git', 'node_modules']),
  }).filter((f) => !path.posix.basename(f.rel).startsWith('.'));
  if (sourceFiles.length === 0) {
    throw new WorkbenchError('sourceDir 中未找到任何待回写的原始脚本文件。', 400);
  }

  const jsonFiles = walkBoundedFiles(jsonDirResolved, {
    maxFiles: 4096,
    maxDepth: 6,
    skipNames: new Set(['.git', 'node_modules']),
  }).filter((f) => path.posix.extname(f.rel).toLowerCase() === '.json');
  if (jsonFiles.length === 0) {
    throw new WorkbenchError('jsonDir 中未找到任何 .json 译文脚本文件。', 400);
  }

  fs.mkdirSync(outDirResolved, { recursive: true });

  const dirExtensions = new Set(sourceFiles.map((f) => path.posix.extname(f.rel).toLowerCase()));
  const logs: string[] = [];

  if (dirExtensions.size === 1) {
    try {
      const { stdout, stderr } = await execFileAsync(
        exeReal,
        ['insertlocal', sourceDirResolved, jsonDirResolved, outDirResolved],
        {
          cwd: outDirResolved,
          timeout: MAX_TOOL_RUN_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          signal: params.signal,
        }
      );
      logs.push(`insertlocal dir (${sourceFiles.length} files): ${(stdout || stderr || 'ok').trim().slice(0, 240)}`);
    } catch (err: any) {
      const msg = err?.stderr || err?.stdout || err?.message || String(err);
      logs.push(`insertlocal dir [警告]: ${String(msg).trim().slice(0, 240)}`);
    }
  } else {
    const jsonByRelNoExt = new Map<string, string>();
    const jsonByBaseNoExt = new Map<string, string>();
    for (const jf of jsonFiles) {
      const relNoExt = jf.rel.replace(/\.[^/.]+$/, '').toLowerCase();
      const baseNoExt = path.posix.basename(jf.rel, path.posix.extname(jf.rel)).toLowerCase();
      if (!jsonByRelNoExt.has(relNoExt)) jsonByRelNoExt.set(relNoExt, jf.abs);
      if (!jsonByBaseNoExt.has(baseNoExt)) jsonByBaseNoExt.set(baseNoExt, jf.abs);
    }

    let converted = 0;
    for (const srcItem of sourceFiles.slice(0, 200)) {
      const srcRelNoExt = srcItem.rel.replace(/\.[^/.]+$/, '').toLowerCase();
      const srcBaseNoExt = path.posix.basename(srcItem.rel, path.posix.extname(srcItem.rel)).toLowerCase();
      const matchedJson = jsonByRelNoExt.get(srcRelNoExt) ?? jsonByBaseNoExt.get(srcBaseNoExt);
      if (!matchedJson) {
        logs.push(`${srcItem.rel} [跳过]: 未找到匹配的 JSON 文件`);
        continue;
      }
      const outFile = path.join(outDirResolved, ...srcItem.rel.split('/'));
      if (isSymlinkPath(outFile)) {
        throw new WorkbenchError(`安全拦截：输出路径不能是符号链接（${srcItem.rel}）。`, 403);
      }
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      try {
        await execFileAsync(exeReal, ['insertlocal', srcItem.abs, matchedJson, outFile], {
          cwd: path.dirname(outFile),
          timeout: MAX_TOOL_RUN_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024,
          signal: params.signal,
        });
        converted++;
      } catch (err: any) {
        const msg = err?.stderr || err?.message || String(err);
        logs.push(`${srcItem.rel} [跳过]: ${String(msg).trim().slice(0, 140)}`);
      }
    }
    logs.push(`混合扩展名按单文件回写完成：${converted}/${sourceFiles.length} 个`);
  }

  const writtenFiles = walkBoundedFiles(outDirResolved, {
    maxFiles: 4096,
    maxDepth: 6,
    skipNames: new Set(['.git']),
  }).filter((f) => !path.posix.basename(f.rel).startsWith('.'));

  if (writtenFiles.length === 0) {
    throw new WorkbenchError(
      `VNTextPatch insertlocal 未写出任何输出文件，请检查输入脚本与 JSON 格式。\n${logs.slice(0, 12).join('\n') || '（无输出）'}`,
      500
    );
  }

  const wsReal = realpathSafe(params.workspace);
  const outputRel = path.relative(wsReal, outDirResolved).replace(/\\/g, '/');
  const rawSummary = `VNTextPatch insertlocal 已写出 ${writtenFiles.length} 个回写脚本到 ${outputRel}。\n${logs.slice(0, 12).join('\n')}`.trim();
  const summary = rawSummary.length > 2000 ? `${rawSummary.slice(0, 1997)}...` : rawSummary;

  return {
    ok: true,
    outputDir: outDirResolved,
    outputRel,
    insertedFiles: writtenFiles.length,
    summary,
  };
}

/**
 * Run `rvpacker-txt-rs write` safely against workspace directories, staging translated `.txt`
 * into `<outDir>/translation/` and writing rebuilt `.rxdata`/`.rvdata`/`.rvdata2` ONLY inside `.papercup/tmp/`.
 */
export async function runRvpackerTxtInsert(params: {
  workspace: string;
  sourceDir: string;
  txtDir: string;
  outDir?: string;
  includeScripts?: boolean;
  translatedById?: ReadonlyMap<string, string>;
  homeDir?: string | null;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  outputDir: string;
  outputRel: string;
  insertedFiles: number;
  summary: string;
}> {
  const effectiveHome = params.homeDir === undefined ? resolveHomeDir() : params.homeDir;
  const providers = listWorkbenchToolProviders(params.workspace, { homeDir: effectiveHome });
  const provider = providers.find((p) => p.id === 'rvpacker-txt-rs');
  if (!provider || !provider.installed || !provider.executablePath) {
    throw new WorkbenchError(
      '工具 rvpacker-txt-rs 尚未安装或未绑定本机目录，请先安装或绑定 rvpacker-txt-rs.exe。',
      400
    );
  }
  const exeReal = assertToolExecutableAllowed(
    'rvpacker-txt-rs',
    provider.executablePath,
    effectiveHome,
    provider.customBoundDir
  );

  const wsPaths = resolveWorkspacePaths(params.workspace);
  if (isSymlinkPath(wsPaths.papercupDir) || isSymlinkPath(wsPaths.tmpDir)) {
    throw new WorkbenchError('安全拦截：.papercup/tmp 目录包含符号链接，拒绝写入。', 403);
  }

  const sourceDirResolved = assertSafeWorkspaceDirForInsert(params.workspace, params.sourceDir, 'sourceDir', {
    mustExist: true,
  });
  const txtDirResolved = assertSafeWorkspaceDirForInsert(params.workspace, params.txtDir, 'txtDir', {
    mustExist: true,
  });
  const rawOutDir = (params.outDir ?? '').trim() || '.papercup/tmp/rvpacker_rebuilt';
  const outDirResolved = assertSafeWorkspaceDirForInsert(params.workspace, rawOutDir, 'outDir', {
    mustExist: false,
  });

  const tmpBaseResolved = insideWorkspace(params.workspace, '.papercup/tmp') ?? path.resolve(wsPaths.tmpDir);
  const relToTmp = path.relative(tmpBaseResolved, outDirResolved);
  if (!relToTmp || relToTmp.startsWith('..') || path.isAbsolute(relToTmp)) {
    throw new WorkbenchError(
      `安全拦截：outDir 必须严格位于 .papercup/tmp/ 子目录下，禁止写入原游戏目录或 .papercup/data/results/（收到：${rawOutDir}）。`,
      403
    );
  }

  fs.mkdirSync(outDirResolved, { recursive: true });
  const translationStageDir = path.join(outDirResolved, 'translation');
  const srcTranslationSubdir = path.join(txtDirResolved, 'translation');
  const effectiveSrcTxtDir =
    !isSymlinkPath(srcTranslationSubdir) &&
    fs.existsSync(srcTranslationSubdir) &&
    fs.statSync(srcTranslationSubdir).isDirectory()
      ? srcTranslationSubdir
      : txtDirResolved;

  stageTranslatedRvpackerTxtDir(
    effectiveSrcTxtDir,
    translationStageDir,
    params.translatedById ?? new Map<string, string>()
  );

  const args = ['write', '-i', sourceDirResolved, '-o', outDirResolved];
  if (!params.includeScripts) {
    args.push('--skip-files', 'scripts');
  }

  const logs: string[] = [];
  try {
    const { stdout, stderr } = await execFileAsync(exeReal, args, {
      cwd: path.dirname(exeReal),
      timeout: MAX_TOOL_RUN_TIMEOUT_MS,
      signal: params.signal,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    const outText = `${stdout || ''}\n${stderr || ''}`.trim();
    if (outText) logs.push(outText.slice(0, 1200));
  } catch (err) {
    const e = err as { message?: string; stdout?: string; stderr?: string };
    const detail = `${e.stderr || ''}\n${e.stdout || ''}\n${e.message || ''}`.trim().slice(0, 1200);
    throw new WorkbenchError(`rvpacker-txt-rs write 执行失败：${detail}`, 500);
  }

  const compiledOutDir = path.join(outDirResolved, 'output');
  const scanDir =
    !isSymlinkPath(compiledOutDir) && fs.existsSync(compiledOutDir) && fs.statSync(compiledOutDir).isDirectory()
      ? compiledOutDir
      : outDirResolved;
  const writtenFiles = walkBoundedFiles(scanDir, { skipNames: new Set(['.git', 'translation']) });
  if (writtenFiles.length === 0) {
    throw new WorkbenchError(
      `rvpacker-txt-rs write 未写出任何数据文件，请检查输入目录与 .txt 译文格式。\n${logs.join('\n') || '（无输出）'}`,
      500
    );
  }

  const wsReal = realpathSafe(params.workspace);
  const outputRel = path.relative(wsReal, scanDir).replace(/\\/g, '/');
  const summary = `rvpacker-txt-rs write 已写出 ${writtenFiles.length} 个编译数据文件到 ${outputRel}。\n${logs.join('\n')}`.trim();
  return {
    ok: true,
    outputDir: scanDir,
    outputRel,
    insertedFiles: writtenFiles.length,
    summary: summary.length > 2000 ? `${summary.slice(0, 1997)}...` : summary,
  };
}

/**
 * Launch an `assisted_gui` tool (e.g. GARbro.exe) detached with clear guidance pointing to `.papercup/tmp/unpacked/`.
 */
export function launchWorkbenchAssistedGuiTool(params: {
  workspace: string;
  toolId: string;
  homeDir?: string | null;
}): {
  launched: boolean;
  toolId: string;
  executablePath: string;
  outputDir: string;
  guideSteps: string[];
} {
  const effectiveHome = params.homeDir === undefined ? resolveHomeDir() : params.homeDir;
  const wsPaths = resolveWorkspacePaths(params.workspace);
  const providers = listWorkbenchToolProviders(params.workspace, { homeDir: effectiveHome });
  const provider = providers.find((p) => p.id === params.toolId);
  if (!provider) {
    throw new WorkbenchError(`未找到工具：${params.toolId}`, 404);
  }
  if (provider.executionMode !== 'assisted_gui') {
    throw new WorkbenchError(`工具 ${params.toolId} 不是图形引导模式。`, 400);
  }
  if (!provider.installed || !provider.executablePath) {
    throw new WorkbenchError(`工具 ${provider.name} 尚未安装，请先点击「一键安装」或「绑定本机目录」。`, 400);
  }

  const exeReal = assertToolExecutableAllowed(
    params.toolId,
    provider.executablePath,
    effectiveHome,
    provider.customBoundDir
  );
  fs.mkdirSync(wsPaths.unpackedDir, { recursive: true });

  const detection = detectWorkbenchPipeline(params.workspace, { homeDir: effectiveHome });
  const targetArchives = collectTargetArchivePaths(params.workspace, detection.container.archiveHits);
  const args = targetArchives.length > 0 ? [targetArchives[0]] : [params.workspace];

  const child = spawn(exeReal, args, {
    cwd: path.dirname(exeReal),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();

  return {
    launched: true,
    toolId: params.toolId,
    executablePath: exeReal,
    outputDir: wsPaths.unpackedDir,
    guideSteps: provider.guideSteps ?? [
      `请将外部工具解包输出保存到：${wsPaths.unpackedDir}`,
      '完成后回到工作台点击「重新扫描解包目录」。',
    ],
  };
}

/**
 * Safely copy an external unpacked directory into `.papercup/tmp/unpacked/imported/`.
 * Never mutates `sourceDir`. Rejects symlinks, missing dirs, and recursive self-overlap.
 */
export function importExternalUnpackedDir(
  workspace: string,
  sourceDir: string
): {
  ok: boolean;
  sourceDir: string;
  destDir: string;
  fileCount: number;
  totalBytes: number;
  payload: PayloadDetectionReport;
} {
  const rawSource = String(sourceDir ?? '').trim();
  if (!rawSource) {
    throw new WorkbenchError('请提供需要导入的已解包目录路径。', 400);
  }
  if (isSymlinkPath(rawSource)) {
    throw new WorkbenchError('安全拦截：拒绝从符号链接目录导入。', 403);
  }
  if (!fs.existsSync(rawSource)) {
    throw new WorkbenchError(`导入目录不存在：${rawSource}`, 404);
  }
  const srcStat = fs.statSync(rawSource);
  if (!srcStat.isDirectory()) {
    throw new WorkbenchError(`导入路径不是目录：${rawSource}`, 400);
  }

  const srcReal = realpathSafe(rawSource);
  const wsReal = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(workspace);
  const destDir = path.join(wsPaths.unpackedDir, 'imported');
  fs.mkdirSync(wsPaths.unpackedDir, { recursive: true });
  const unpackedReal = realpathSafe(wsPaths.unpackedDir);
  const papercupReal = fs.existsSync(wsPaths.papercupDir) ? realpathSafe(wsPaths.papercupDir) : path.resolve(wsPaths.papercupDir);

  if (srcReal === wsReal || isPathInsideOrEqual(srcReal, unpackedReal) || isPathInsideOrEqual(papercupReal, srcReal)) {
    throw new WorkbenchError('安全拦截：导入源目录不能包含工作区本身或 .papercup 内部暂存区，请指定独立的已解包目录。', 400);
  }

  const collected: Array<{ abs: string; rel: string; size: number }> = [];
  let totalBytes = 0;

  const walkSource = (dir: string, depth: number) => {
    if (depth > MAX_STAGE2_DEPTH) {
      throw new WorkbenchError(`导入目录层级过深（超过 ${MAX_STAGE2_DEPTH} 层）。`, 400);
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === '.papercup') continue;
      const full = path.join(dir, ent.name);
      if (isSymlinkPath(full)) {
        throw new WorkbenchError(`安全拦截：导入目录包含符号链接「${ent.name}」。`, 403);
      }
      if (ent.isDirectory()) {
        walkSource(full, depth + 1);
      } else if (ent.isFile()) {
        const resolved = realpathSafe(full);
        if (!isPathInsideOrEqual(srcReal, resolved)) {
          throw new WorkbenchError(`安全拦截：文件「${ent.name}」逃逸源目录。`, 403);
        }
        const st = fs.statSync(full);
        if (collected.length + 1 > MAX_IMPORT_FILES) {
          throw new WorkbenchError(`导入文件数量超过上限（${MAX_IMPORT_FILES} 个），请仅选择脚本与文本目录。`, 400);
        }
        if (totalBytes + st.size > MAX_IMPORT_BYTES) {
          throw new WorkbenchError(`导入总大小超过上限（512 MiB），请勿把语音或视频大包一起导入。`, 400);
        }
        totalBytes += st.size;
        collected.push({
          abs: full,
          rel: path.relative(srcReal, resolved).replace(/\\/g, '/'),
          size: st.size,
        });
      }
    }
  };

  walkSource(srcReal, 0);
  if (collected.length === 0) {
    throw new WorkbenchError('所选目录中没有可导入的普通文件。', 400);
  }

  const stageDir = path.join(wsPaths.unpackedDir, `.import-stage-${process.pid}-${Date.now()}`);
  const backupDir = path.join(wsPaths.unpackedDir, `.import-prev-${process.pid}-${Date.now()}`);
  fs.mkdirSync(stageDir, { recursive: true });

  try {
    for (const f of collected) {
      const target = path.join(stageDir, ...f.rel.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(f.abs, target);
    }
    const meta = {
      schema: 1,
      importedAt: new Date().toISOString(),
      sourceDir: srcReal,
      fileCount: collected.length,
      totalBytes,
    };
    fs.writeFileSync(path.join(stageDir, '_papercup_import.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');

    if (fs.existsSync(destDir)) {
      fs.renameSync(destDir, backupDir);
    }
    fs.renameSync(stageDir, destDir);
    if (fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (err) {
    if (!fs.existsSync(destDir) && fs.existsSync(backupDir)) {
      try {
        fs.renameSync(backupDir, destDir);
      } catch {
        // ignore restore error
      }
    }
    if (fs.existsSync(stageDir)) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
    throw err;
  }

  return {
    ok: true,
    sourceDir: srcReal,
    destDir,
    fileCount: collected.length,
    totalBytes,
    payload: detectStage2Payload(workspace),
  };
}

/**
 * Prepare or reuse the character confirmation form deterministically for Stage 3.
 */
export function prepareWorkbenchRosterForm(workspace: string): {
  extracted: CharacterRosterExtractionResult;
  form: ChatFormRecord | null;
  roster: CharacterRosterStore | null;
} {
  const extracted = extractVnRoster(workspace);
  const forms = listChatForms(workspace);
  const existingRoster = readCharacterRoster(workspace);

  const pendingMatch = forms.find(
    (f) => f.kind === 'character_roster' && f.status === 'pending' && f.classifyDigest === extracted.classifyDigest
  );
  if (pendingMatch) {
    return { extracted, form: pendingMatch, roster: existingRoster };
  }

  if (extracted.status === 'locked' && existingRoster?.status === 'locked') {
    const submittedMatch = forms.find(
      (f) => f.kind === 'character_roster' && f.status === 'submitted' && f.classifyDigest === extracted.classifyDigest
    );
    return { extracted, form: submittedMatch ?? null, roster: existingRoster };
  }

  const activeCandidates = extracted.characters.filter((c) => !c.dismissed);
  if (activeCandidates.length === 0) {
    return { extracted, form: null, roster: existingRoster };
  }

  const form = createCharacterConfirmationForm(workspace, {
    title: '角色译名确认表',
    description: '请核对或修改以下出场角色的固定中文译名与称呼备注；提交后将锁定角色名册并同步至术语表。',
    characters: activeCandidates.map((c) => ({
      id: c.id,
      sourceName: c.sourceName,
      defaultTarget: c.existingTarget || c.sourceName,
      speakerIds: c.speakerIds,
      aliases: c.existingAliases,
      gender: c.existingGender || 'unknown',
      note: c.existingNote,
    })),
    excludedNames: extracted.dismissedNames,
  });

  return {
    extracted,
    form,
    roster: readCharacterRoster(workspace),
  };
}

function readJsonlRowsSafe(filePath: string): Array<Record<string, unknown>> {
  if (isSymlinkPath(filePath) || !fs.existsSync(filePath)) return [];
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 64 * 1024 * 1024) return [];
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const out: Array<Record<string, unknown>> = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const parsed = JSON.parse(t);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          out.push(parsed as Record<string, unknown>);
        }
      } catch {
        // skip malformed line
      }
    }
    return out;
  } catch {
    return [];
  }
}

function loadCorpusQaContext(workspace: string, homeDir: string | null) {
  const loaded = loadProfile(workspace);
  const profile = loaded.profile ?? defaultFallbackProfile();
  let glossary: Record<string, string> = {};
  try {
    glossary = loadProfileMemory(workspace, homeDir, profile).glossary;
  } catch {
    glossary = {};
  }
  const controlPattern = resolveWorkspaceControlPattern(workspace, homeDir);
  return { profile, glossary, controlPattern };
}

function collectTargetOverlayMap(workspace: string): Map<string, string> {
  const wsPaths = resolveWorkspacePaths(workspace);
  const map = new Map<string, string>();

  // 1) Checked-in batch outputs (.papercup/tmp/work/out/*.jsonl)
  if (!isSymlinkPath(wsPaths.workOutDir) && fs.existsSync(wsPaths.workOutDir)) {
    try {
      const files = fs
        .readdirSync(wsPaths.workOutDir)
        .filter((f) => f.endsWith('.jsonl'))
        .sort();
      for (const file of files) {
        for (const rec of readJsonlRowsSafe(path.join(wsPaths.workOutDir, file))) {
          if (typeof rec.id === 'string' && typeof rec.target === 'string') {
            map.set(rec.id, rec.target);
          }
        }
      }
    } catch {
      // ignore unreadable work/out dir
    }
  }

  // 2) Merged results (.papercup/data/results/*.jsonl) take precedence
  for (const track of TRACKS) {
    const resPath = wsPaths.resultsTrackFile(track);
    for (const rec of readJsonlRowsSafe(resPath)) {
      if (typeof rec.id === 'string' && typeof rec.target === 'string') {
        map.set(rec.id, rec.target);
      }
    }
  }

  return map;
}

/**
 * Query bilingual corpus rows with translation status and deterministic QA findings.
 */
export function queryWorkbenchCorpus(
  workspace: string,
  options: {
    track?: 'all' | TrackName;
    filter?: 'all' | 'translated' | 'untranslated' | 'qa_issue';
    search?: string;
    page?: number;
    pageSize?: number;
    homeDir?: string | null;
  } = {}
): WorkbenchCorpusResponse {
  const effectiveHome = options.homeDir === undefined ? resolveHomeDir() : options.homeDir;
  const wsPaths = resolveWorkspacePaths(workspace);
  const targetMap = collectTargetOverlayMap(workspace);
  const { profile, glossary, controlPattern } = loadCorpusQaContext(workspace, effectiveHome);

  const trackWanted = options.track && options.track !== 'all' ? [options.track] : [...TRACKS];
  const allRows: WorkbenchCorpusRow[] = [];

  for (const track of trackWanted) {
    const buildFile = wsPaths.buildTrackFile(track);
    const records = readJsonlRowsSafe(buildFile);
    for (const rec of records) {
      const id = String(rec.id ?? '');
      if (!id) continue;
      const source = String(rec.source ?? '');
      const target = targetMap.get(id) ?? '';
      const translated = target.trim().length > 0;
      const qaIssues = translated
        ? qaReport(source, target, profile, glossary, { controlPattern }).findings
        : [];
      allRows.push({
        id,
        track,
        file: String(rec.file ?? ''),
        line: Number(rec.line ?? 0),
        scene: String(rec.scene ?? ''),
        speaker: String(rec.speaker ?? ''),
        kind: String(rec.kind ?? 'say'),
        source,
        target,
        translated,
        qaIssues,
      });
    }
  }

  const stats = {
    total: allRows.length,
    translated: allRows.filter((r) => r.translated).length,
    untranslated: allRows.filter((r) => !r.translated).length,
    qaIssues: allRows.filter((r) => r.qaIssues.length > 0).length,
  };

  const filterMode = options.filter ?? 'all';
  const q = (options.search ?? '').trim().toLowerCase();
  const filtered = allRows.filter((r) => {
    if (filterMode === 'translated' && !r.translated) return false;
    if (filterMode === 'untranslated' && r.translated) return false;
    if (filterMode === 'qa_issue' && r.qaIssues.length === 0) return false;
    if (q) {
      const hit =
        r.id.toLowerCase().includes(q) ||
        r.file.toLowerCase().includes(q) ||
        r.speaker.toLowerCase().includes(q) ||
        r.source.toLowerCase().includes(q) ||
        r.target.toLowerCase().includes(q);
      if (!hit) return false;
    }
    return true;
  });

  const pageSize = Math.max(1, Math.min(200, Math.floor(options.pageSize ?? 50)));
  const page = Math.max(1, Math.floor(options.page ?? 1));
  const start = (page - 1) * pageSize;

  return {
    total: allRows.length,
    filteredTotal: filtered.length,
    page,
    pageSize,
    stats,
    rows: filtered.slice(start, start + pageSize),
  };
}

function upsertJsonlRowTarget(filePath: string, row: Record<string, unknown>, target: string): void {
  const existing = readJsonlRowsSafe(filePath);
  const id = String(row.id ?? '');
  let found = false;
  const updated = existing.map((rec) => {
    if (String(rec.id ?? '') === id) {
      found = true;
      return { ...rec, target };
    }
    return rec;
  });
  if (!found) {
    updated.push({ ...row, target });
  }
  const serialized = updated.map((r) => JSON.stringify(r)).join('\n') + (updated.length ? '\n' : '');
  atomicWriteText(filePath, serialized);
}

/**
 * Update a single translated row inline in results / batch output and return refreshed QA findings.
 */
export function updateWorkbenchCorpusRow(
  workspace: string,
  params: { id: string; track: TrackName; target: string; homeDir?: string | null }
): {
  ok: boolean;
  row: WorkbenchCorpusRow;
} {
  const id = String(params.id ?? '').trim();
  if (!id) throw new WorkbenchError('缺少语料行 ID。', 400);
  if (params.track !== 'scenario' && params.track !== 'ui') {
    throw new WorkbenchError(`无效轨道：${String(params.track)}`, 400);
  }
  const cleanTarget = String(params.target ?? '').replace(/\r?\n/g, ' ').trim();
  const wsPaths = resolveWorkspacePaths(workspace);
  const buildFile = wsPaths.buildTrackFile(params.track);
  const buildRows = readJsonlRowsSafe(buildFile);
  const baseRow = buildRows.find((r) => String(r.id ?? '') === id);
  if (!baseRow) {
    throw new WorkbenchError(`在 ${params.track} 轨道中未找到语料行 ${id}。`, 404);
  }

  // Update results/<track>.jsonl (creating/upserting cleanly)
  const resultsFile = wsPaths.resultsTrackFile(params.track);
  upsertJsonlRowTarget(resultsFile, baseRow, cleanTarget);

  // Also keep matching batch out file in sync if present
  const batchManifest = readJsonSafe<{ batches?: Array<{ batch_id: string; ids?: string[] }> }>(
    wsPaths.batchesManifestFile
  );
  if (batchManifest?.batches) {
    const matchedBatch = batchManifest.batches.find((b) => Array.isArray(b.ids) && b.ids.includes(id));
    if (matchedBatch) {
      const batchOutPath = wsPaths.batchOutFile(matchedBatch.batch_id);
      if (fs.existsSync(batchOutPath) && !isSymlinkPath(batchOutPath)) {
        upsertJsonlRowTarget(batchOutPath, baseRow, cleanTarget);
      }
    }
  }

  const effectiveHome = params.homeDir === undefined ? resolveHomeDir() : params.homeDir;
  const { profile, glossary, controlPattern } = loadCorpusQaContext(workspace, effectiveHome);
  const source = String(baseRow.source ?? '');
  const translated = cleanTarget.length > 0;
  const qaIssues = translated
    ? qaReport(source, cleanTarget, profile, glossary, { controlPattern }).findings
    : [];

  return {
    ok: true,
    row: {
      id,
      track: params.track,
      file: String(baseRow.file ?? ''),
      line: Number(baseRow.line ?? 0),
      scene: String(baseRow.scene ?? ''),
      speaker: String(baseRow.speaker ?? ''),
      kind: String(baseRow.kind ?? 'say'),
      source,
      target: cleanTarget,
      translated,
      qaIssues,
    },
  };
}

/**
 * Resolve a smoke screenshot inside `.papercup/tmp/smoke/frames` or `.papercup/tmp/smoke/failures`.
 */
export function resolveSafeSmokeFramePath(workspace: string, kind: string, filename: string): string {
  if (kind !== 'frames' && kind !== 'failures') {
    throw new WorkbenchError('无效的截图目录类型。', 400);
  }
  const cleanName = String(filename ?? '').trim();
  if (!/^[A-Za-z0-9._-]+\.(?:png|jpe?g|webp)$/i.test(cleanName) || cleanName.includes('..')) {
    throw new WorkbenchError('非法的截图文件名。', 400);
  }
  const wsPaths = resolveWorkspacePaths(workspace);
  const baseDir = kind === 'frames' ? wsPaths.smokeFramesDir : wsPaths.smokeFailuresDir;
  if (isSymlinkPath(baseDir) || !fs.existsSync(baseDir)) {
    throw new WorkbenchError('截图目录不存在。', 404);
  }
  const baseReal = realpathSafe(baseDir);
  const candidate = path.join(baseReal, cleanName);
  if (isSymlinkPath(candidate) || !fs.existsSync(candidate)) {
    throw new WorkbenchError('截图文件不存在。', 404);
  }
  const candReal = realpathSafe(candidate);
  if (!isPathInsideOrEqual(baseReal, candReal) || !fs.statSync(candReal).isFile()) {
    throw new WorkbenchError('拒绝访问越界或非法截图路径。', 403);
  }
  return candReal;
}

/**
 * Resolve an allowlisted workspace folder (`workspace | unpacked | patch | release`).
 */
export function resolveSafeWorkbenchFolder(workspace: string, target: string): string {
  const wsPaths = resolveWorkspacePaths(workspace);
  const map: Record<string, string> = {
    workspace: wsPaths.root,
    unpacked: wsPaths.unpackedDir,
    patch: wsPaths.patchDir,
    release: wsPaths.releaseDir,
  };
  const resolved = map[String(target ?? '').trim()];
  if (!resolved) {
    throw new WorkbenchError(`不允许打开的目录标识：${target}`, 400);
  }
  if (isSymlinkPath(resolved)) {
    throw new WorkbenchError('拒绝打开符号链接目录。', 403);
  }
  fs.mkdirSync(resolved, { recursive: true });
  return realpathSafe(resolved);
}

/**
 * Build a valid UTF-8 ZIP package from `<workspace>/patch/` + release guide into `.papercup/data/release/`.
 */
export function buildReleaseZip(workspace: string): {
  zipPath: string;
  zipRel: string;
  fileCount: number;
  totalBytes: number;
} {
  const wsPaths = resolveWorkspacePaths(workspace);
  if (isSymlinkPath(wsPaths.patchDir) || !fs.existsSync(wsPaths.patchDir)) {
    throw new WorkbenchError('尚未生成 patch/ 补丁目录，请先由封包 LLM 执行回装与生成。', 400);
  }

  const patchFiles = walkBoundedFiles(wsPaths.patchDir, {
    maxFiles: MAX_ZIP_FILES,
    maxDepth: MAX_STAGE2_DEPTH,
    skipNames: new Set(['.git']),
  });
  if (patchFiles.length === 0) {
    throw new WorkbenchError('patch/ 目录为空，没有可打包的补丁文件。', 400);
  }

  const entries: Array<{ zipName: string; data: Buffer }> = [];
  let totalRawBytes = 0;

  for (const f of patchFiles) {
    if (f.rel.endsWith('.tmp')) continue;
    totalRawBytes += f.size;
    if (totalRawBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new WorkbenchError('补丁文件总大小超出 256 MiB 打包限制。', 400);
    }
    entries.push({
      zipName: `patch/${f.rel}`,
      data: fs.readFileSync(f.abs),
    });
  }

  if (!isSymlinkPath(wsPaths.patchGuideFile) && fs.existsSync(wsPaths.patchGuideFile) && fs.statSync(wsPaths.patchGuideFile).isFile()) {
    entries.push({
      zipName: '补丁说明.md',
      data: fs.readFileSync(wsPaths.patchGuideFile),
    });
  } else if (
    !isSymlinkPath(wsPaths.defaultReleaseFile) &&
    fs.existsSync(wsPaths.defaultReleaseFile) &&
    fs.statSync(wsPaths.defaultReleaseFile).isFile()
  ) {
    entries.push({
      zipName: 'README.md',
      data: fs.readFileSync(wsPaths.defaultReleaseFile),
    });
  }

  if (entries.length === 0) {
    throw new WorkbenchError('没有找到可打入 ZIP 的有效补丁文件。', 400);
  }

  const lfhChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let localOffset = 0;

  for (const item of entries) {
    const compressed = zlib.deflateRawSync(item.data);
    const crc = zlib.crc32(item.data) >>> 0;
    const nameBuf = Buffer.from(item.zipName, 'utf8');
    const flagBits = 0x800; // UTF-8 filename

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flagBits, 6);
    lfh.writeUInt16LE(8, 8); // DEFLATE
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x0021, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(item.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    lfhChunks.push(lfh, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flagBits, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0x0021, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(item.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(localOffset >>> 0, 42);
    cdChunks.push(cd, nameBuf);

    localOffset += lfh.length + nameBuf.length + compressed.length;
  }

  const cdBlob = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBlob.length, 12);
  eocd.writeUInt32LE(localOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  const zipBuf = Buffer.concat([...lfhChunks, cdBlob, eocd]);
  const baseName = (path.basename(realpathSafe(workspace)) || 'papercup').replace(/[^A-Za-z0-9._-]+/g, '-');
  const zipFileName = `${baseName}-patch.zip`;
  const zipPath = path.join(wsPaths.releaseDir, zipFileName);
  atomicWriteBuffer(zipPath, zipBuf);

  return {
    zipPath,
    zipRel: `${WORKSPACE_RELEASE_REL}/${zipFileName}`,
    fileCount: entries.length,
    totalBytes: zipBuf.length,
  };
}

/**
 * Read patch artifacts, acceptance record, release notes, and built ZIP bundles.
 */
export function readWorkbenchReleaseSummary(workspace: string): WorkbenchReleaseSummary {
  const wsPaths = resolveWorkspacePaths(workspace);
  const patchManifest = readJsonSafe<{
    artifacts?: Array<{ target?: string; kind?: string; bytes?: number }>;
  }>(wsPaths.patchManifestFile);

  const artifacts = Array.isArray(patchManifest?.artifacts)
    ? patchManifest!.artifacts.map((a) => ({
        target: String(a.target ?? ''),
        kind: String(a.kind ?? 'file'),
        bytes: Number(a.bytes ?? 0),
      }))
    : [];

  const acceptance = readJsonSafe<{ ok?: boolean; summary?: string }>(wsPaths.acceptanceFile);

  let guideMarkdown = '';
  let guideSource: string | null = null;
  for (const [abs, rel] of [
    [wsPaths.patchGuideFile, WORKSPACE_PATCH_GUIDE_REL],
    [wsPaths.defaultReleaseFile, WORKSPACE_DEFAULT_RELEASE_REL],
  ] as const) {
    if (!isSymlinkPath(abs) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      try {
        guideMarkdown = fs.readFileSync(abs, 'utf8');
        guideSource = rel;
        break;
      } catch {
        // try next guide candidate
      }
    }
  }

  const zipFiles: WorkbenchReleaseSummary['zipFiles'] = [];
  if (!isSymlinkPath(wsPaths.releaseDir) && fs.existsSync(wsPaths.releaseDir)) {
    try {
      for (const name of fs.readdirSync(wsPaths.releaseDir).sort()) {
        if (!name.toLowerCase().endsWith('.zip')) continue;
        const full = path.join(wsPaths.releaseDir, name);
        if (isSymlinkPath(full)) continue;
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        zipFiles.push({
          name,
          rel: `${WORKSPACE_RELEASE_REL}/${name}`,
          bytes: st.size,
          updatedAt: st.mtime.toISOString(),
        });
      }
    } catch {
      // ignore unreadable release dir
    }
  }

  return {
    patchManifestExists: Boolean(patchManifest),
    patchFileCount: artifacts.length,
    artifacts,
    acceptanceOk: acceptance ? Boolean(acceptance.ok) : null,
    acceptanceSummary: acceptance?.summary ?? null,
    guideMarkdown,
    guideSource,
    zipFiles,
  };
}

/**
 * Build a concise, structured prompt for the Packaging LLM (Stage 5: pack + smoke test).
 */
export function buildPackAndSmokePrompt(input: {
  workspace: string;
  detection: WorkbenchDetectionReport;
  corpusStats?: { total: number; translated: number; untranslated: number; qaIssues: number } | null;
}): string {
  const engineLabel = input.detection.container.engineName || input.detection.container.engineId || '未知引擎';
  const exeName = input.detection.container.primaryExe.name || '未知主程序';
  const exeArch = input.detection.container.primaryExe.arch;
  const stats = input.corpusStats;
  const corpusLine = stats
    ? `当前语料共 ${stats.total} 条（已译 ${stats.translated} 条，未译 ${stats.untranslated} 条，QA 告警 ${stats.qaIssues} 条）。`
    : '请先检查工作区译文与提取清单状态。';

  return [
    `请作为封包工程师，为当前工作区执行第 5 步「统一封包回装与隔离沙箱真机冒烟验收」：`,
    `- 游戏目录：${input.workspace}`,
    `- 识别引擎：${engineLabel}（主程序：${exeName}, 架构：${exeArch}）`,
    `- 解包区：${WORKSPACE_UNPACKED_REL}/（阶段 2 主导格式：${input.detection.payload.dominantFormat}，共 ${input.detection.payload.totalFiles} 个文件）`,
    `- ${corpusLine}`,
    ``,
    `请严格遵循以下优先策略与安全不变量：`,
    `1. 优先复用内置标准封包原语：若当前引擎直接支持 \`vn_apply\` + \`vn_writeback\`（生成 \`${WORKSPACE_PATCH_REL}/\` 增量补丁）或已具备 \`schema: 2\` 适配器（\`vn_adapter_run\`），优先走标准确定性路径；`,
    `2. 仅当封包加密、文本格式特殊或存在字体/编码缺字限制时，编写或更新 \`schema: 2\` 适配器 / Win32 代理 Hook（并通过 \`vn_adapter_verify\` 静态与编码探针门禁）；`,
    `3. 严禁修改、覆盖或删除原游戏目录中的任何原始文件或存档；`,
    `4. 产出补丁后，务必调用 \`vn_smoke_test\` 在隔离硬链接沙箱中启动真机运行并核验中文渲染截图。`,
  ].join('\n');
}

/**
 * Build a concise, structured prompt for the Packaging LLM (Stage 6: acceptance + release guide).
 */
export function buildReleasePackagePrompt(input: {
  workspace: string;
  detection: WorkbenchDetectionReport;
  releaseSummary: WorkbenchReleaseSummary;
}): string {
  const engineLabel = input.detection.container.engineName || input.detection.container.engineId || '未知引擎';
  return [
    `请作为封包与发布负责人，为当前工作区执行第 6 步「最终验收与补丁发布说明生成」：`,
    `- 游戏目录：${input.workspace}`,
    `- 引擎类型：${engineLabel}`,
    `- 当前补丁清单：${input.releaseSummary.patchManifestExists ? `已存在（${input.releaseSummary.patchFileCount} 个产物）` : `尚未找到 ${WORKSPACE_PATCH_MANIFEST_REL}（如缺失请先补全补丁生成）`}`,
    ``,
    `请按顺序完成：`,
    `1. 运行 \`vn_accept\` 验证隔离补丁与冒烟验收状态；`,
    `2. 调用 \`vn_release\`（并同步完善工作区根目录的 \`${WORKSPACE_PATCH_GUIDE_REL}\`）生成清晰完整的安装说明、覆盖路径、卸载恢复方式、字体/编码提示、已知限制及个人学习/AI 辅助翻译声明；`,
    `3. 完成后汇报所有产物路径与核验结论（用户随后可在工作台一键打包为 ZIP）。`,
  ].join('\n');
}

export function extractWorkbenchSummaryCounts(workspace: string): {
  scenarioTotal: number;
  uiTotal: number;
  batchesTotal: number;
} {
  const scenarioTotal = manifestTrackCount(workspace, 'scenario') ?? 0;
  const uiTotal = manifestTrackCount(workspace, 'ui') ?? 0;
  const batchesManifest = readJsonSafe<{ batches?: unknown[] }>(
    path.join(workspace, WORKSPACE_BATCHES_MANIFEST_REL)
  );
  const batchesTotal = Array.isArray(batchesManifest?.batches) ? batchesManifest!.batches.length : 0;
  return { scenarioTotal, uiTotal, batchesTotal };
}

export function ensureDefaultWorkbenchProfile(workspace: string): void {
  const loaded = loadProfile(workspace);
  if (loaded.configured) return;
  const wsPaths = resolveWorkspacePaths(workspace);
  const content = [
    '[vn.localization]',
    'narrative_pov = "source"',
    'source_lang = "ja"',
    'target_lang = "zh-CN"',
    'residue_check = true',
    'require_glossary = false',
    'require_character_confirmation = true',
    '',
  ].join('\n');
  atomicWriteText(wsPaths.profileTomlFile, content);
}

export const WORKBENCH_CONSTANTS = {
  WORKSPACE_ACCEPTANCE_REL,
  WORKSPACE_PATCH_MANIFEST_REL,
  WORKSPACE_RELEASE_REL,
  WORKSPACE_UNPACKED_REL,
};

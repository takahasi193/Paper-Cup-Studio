/**
 * Pre-translate Chinese probe generation, custom-skill / built-in RPG Maker probe patching,
 * and pre-translate smoke gate checks.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  SKILL_MANIFEST,
  findUnpackManifests,
  resolveEngineJson,
  runPythonScript,
  scanWorkspace,
  skillBinding,
} from '../archives.js';
import { applyResults, readManifest } from '../classify.js';
import { loadPatchedFontManifest, resolvePatchedFontFile } from '../fonts.js';
import {
  displayRel,
  isSymlinkPath,
  readJsonSafe,
  realpathSafe,
  renderJsonl,
  safeIsDir,
  safeIsFile,
  sha256Hex,
  staysInside,
} from '../fs-safe.js';
import {
  assertNoDestructiveShrinkReplace,
  buildApplyPythonEnv,
  buildPatchIni,
  collectSkillCustomEncodings,
  detectChangedEntriesInManifestDir,
  inspectPrimaryGameExe,
  isBackupOrNonOriginalArchiveRel,
  probeSourceEncoding,
  readSkillEncodingHint,
  readSkillRuntimeCharsetHint,
  resolvePatchEncodingAndHook,
  snapshotFiles,
  stageDirectWorkspaceSubset,
  validateWritebackSourceArchive,
  type PatchHookMeta,
  type PatchManifest,
} from '../patch.js';
import {
  loadWorkspacePatchConfig,
  normalizeGbkCompatText,
  resolveWorkspaceControlPattern,
  type LocalizationProfile,
  type ProjectMemory,
} from '../profile.js';
import { resolveWorkspaceProvider } from '../adapters/registry.js';
import {
  RPGMAKER_CONTROL_PATTERN,
  buildRpgMakerPatchBundle,
  extractRpgMakerCorpus,
  type RpgMakerOverrideRow,
} from '../rpgmaker.js';
import { SKILL_RUNTIME_SCRIPTS, hashSkillTextContent } from '../skill-registry.js';
import {
  getSmokeConfigState,
  readPreTranslateSmokeRecord,
  type PreTranslateSmokeProbeInfo,
  type PreTranslateSmokeRecord,
} from '../smoke-config.js';
import { chooseProxyDllName, resolvePrebuiltProxyDll } from '../win32-proxy.js';
import { copyTreeRecursive, resolveReadyDirectSkill, unlinkBaksRecursive } from '../workflow.js';
import { resolveWorkspacePaths } from '../workspace-paths.js';
import {
  SmokeError,
  createSmokeRunId,
  isoNowSeconds,
  readJsonlObjectsSafe,
  safeRmDir,
  toPosix,
} from './rules.js';

/* ========================= Pre-Translate Custom-Skill Smoke Probe & Gate ========================= */

export interface ActiveCustomSkillInfo {
  engine: string;
  skillName: string;
  pipeline: 'skill' | 'direct';
  skillDir: string;
  engineJson: Record<string, unknown>;
  applyPy?: string;
  repackPy?: string;
  skillDigest: string;
  hasUnpackedManifests: boolean;
}

export interface PreTranslateSmokeGateResult {
  allowed: boolean;
  skipped: boolean;
  skipReason?: 'non_windows' | 'smoke_disabled' | 'builtin_engine' | 'override';
  activeSkill?: ActiveCustomSkillInfo;
  record?: PreTranslateSmokeRecord | null;
  reason?: string;
}

function stableCanonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableCanonicalize(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = stableCanonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function computeCustomSkillDigest(
  engine: string,
  skillDir: string,
  engineJson: Record<string, unknown> | null
): string {
  const ej = engineJson ?? {};
  const metaPayload = stableCanonicalize({
    engine: engine.trim().toLowerCase(),
    pipeline: ej.pipeline ?? null,
    encoding: ej.encoding ?? null,
    writeback: ej.writeback ?? null,
    custom_encodings: ej.custom_encodings ?? null,
    direct_root: ej.direct_root ?? null,
    control_pattern: ej.control_pattern ?? null,
    classify: ej.classify ?? null,
    'skill-sha256': ej['skill-sha256'] ?? null,
    'unpack-sha256': ej['unpack-sha256'] ?? null,
    'repack-sha256': ej['repack-sha256'] ?? null,
    'extract-sha256': ej['extract-sha256'] ?? null,
    'apply-sha256': ej['apply-sha256'] ?? null,
  });
  const scriptHashes: Record<string, string> = {};
  for (const script of SKILL_RUNTIME_SCRIPTS) {
    const p = path.join(skillDir, script);
    if (!safeIsFile(p)) continue;
    try {
      const buf = fs.readFileSync(p);
      scriptHashes[script] = buf.includes(0x00) ? sha256Hex(buf) : hashSkillTextContent(buf);
    } catch {
      // ignore unreadable script
    }
  }
  return sha256Hex(Buffer.from(JSON.stringify({ meta: metaPayload, scripts: scriptHashes }), 'utf8'));
}

export function resolveActiveCustomSkillForPreTranslateSmoke(
  workspace: string,
  homeDir?: string | null
): ActiveCustomSkillInfo | null {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const resolvedHome = homeDir ?? null;
  const fallbackEngine = String(readManifest(ws)?.engine || '').trim().toLowerCase();

  const buildCustomSkillInfo = (
    engine: string,
    pipeline: 'skill' | 'direct',
    skillDir: string,
    skillName: string | undefined,
    engineJson: Record<string, unknown> | null,
    hasUnpackedManifests: boolean
  ): ActiveCustomSkillInfo => {
    const ej = engineJson ?? {};
    const applyCand = path.join(skillDir, 'apply.py');
    const repackCand = path.join(skillDir, 'repack.py');
    return {
      engine,
      skillName: skillName || `engine-${engine}`,
      pipeline,
      skillDir,
      engineJson: ej,
      ...(safeIsFile(applyCand) ? { applyPy: applyCand } : {}),
      ...(safeIsFile(repackCand) ? { repackPy: repackCand } : {}),
      skillDigest: computeCustomSkillDigest(engine, skillDir, ej),
      hasUnpackedManifests,
    };
  };

  const assertBindingNotMismatch = (engine: string, binding: ReturnType<typeof skillBinding>) => {
    if (binding.state === 'mismatch') {
      const detail = binding.errors?.length ? `（${binding.errors.join('；')}）` : '';
      throw new SmokeError(`${engine} 的技能 SHA-256 完整性校验失败${detail}。`);
    }
  };

  if (safeIsDir(wsPaths.unpackedDir)) {
    const manifests = findUnpackManifests(wsPaths.unpackedDir);
    if (manifests.length > 0) {
      const skillManifestPath = manifests.find((m) => path.basename(m) === SKILL_MANIFEST);
      if (!skillManifestPath) return null;
      const parsed = readJsonSafe<Record<string, unknown>>(skillManifestPath);
      const manifestEngine =
        typeof parsed?.engine === 'string' && parsed.engine.trim()
          ? parsed.engine.trim().toLowerCase()
          : fallbackEngine;
      if (!manifestEngine) {
        throw new SmokeError('检测到自定义技能解包清单（.skill-manifest.json），但缺少 engine 标识。');
      }
      const binding = skillBinding(ws, resolvedHome, manifestEngine);
      assertBindingNotMismatch(manifestEngine, binding);
      if (binding.state !== 'ready' || !binding.directory) {
        throw new SmokeError(`未找到引擎 ${manifestEngine} 的就绪自定义技能目录。`);
      }
      return buildCustomSkillInfo(
        manifestEngine,
        'skill',
        binding.directory,
        binding.skillName,
        resolveEngineJson(ws, manifestEngine, resolvedHome),
        true
      );
    }
  }

  const directSkill = resolveReadyDirectSkill(ws, resolvedHome, fallbackEngine);
  if (directSkill) {
    const binding = skillBinding(ws, resolvedHome, directSkill.engine);
    if (binding.state !== 'ready' || !binding.directory) {
      throw new SmokeError(`未找到 direct 引擎 ${directSkill.engine} 的就绪技能目录。`);
    }
    return buildCustomSkillInfo(directSkill.engine, 'direct', binding.directory, binding.skillName, directSkill.profile, false);
  }

  if (fallbackEngine) {
    const prof = resolveEngineJson(ws, fallbackEngine, resolvedHome);
    if (prof && String(prof.pipeline || '').trim().toLowerCase() === 'skill') {
      const binding = skillBinding(ws, resolvedHome, fallbackEngine);
      assertBindingNotMismatch(fallbackEngine, binding);
      if (binding.state === 'ready' && binding.directory) {
        return buildCustomSkillInfo(fallbackEngine, 'skill', binding.directory, binding.skillName, prof, false);
      }
    }
  }

  return null;
}

function isStandaloneSpeakerProbeRow(
  row: Record<string, unknown>,
  nextRow: Record<string, unknown> | undefined
): boolean {
  if (!nextRow) return false;
  const curFile = String(row.file || '');
  const nextFile = String(nextRow.file || '');
  if (curFile !== nextFile) return false;
  const s = String(row.source || '').trim();
  if (!s || s.length > 12) return false;
  if (/^[「『（(]/.test(s)) return false;
  if (/[。！？!?…]/.test(s)) return false;
  const nextSource = String(nextRow.source || '').trim();
  return /^[「『]/.test(nextSource);
}

const TEST_TEMPLATE_SCRIPT_WORDS = new Set(['dummy', 'test', 'sample', 'debug', 'template', 'tests', 'samples']);

export function isTestOrTemplateScriptPath(fileRel: string): boolean {
  const norm = fileRel.replace(/\\/g, '/').trim();
  if (!norm) return false;
  const tokenized = norm
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
  const tokens = tokenized.split(/[^a-z]+/).filter(Boolean);
  return tokens.some((tok) => TEST_TEMPLATE_SCRIPT_WORDS.has(tok));
}

const NON_DIALOGUE_CONFIG_EXTS = new Set(['.csv', '.xml', '.ini', '.cfg', '.json', '.toml', '.tsv']);

export function isNonDialogueConfigPath(fileRel: string): boolean {
  const norm = fileRel.replace(/\\/g, '/').trim().toLowerCase();
  if (!norm) return false;
  const ext = path.posix.extname(norm);
  if (NON_DIALOGUE_CONFIG_EXTS.has(ext)) return true;
  if (/(?:^|\/)config\//.test(norm)) return true;
  if (norm.includes('nametable')) return true;
  return false;
}

export function pickPreTranslateProbeRows(
  workspace: string,
  maxRows = 3
): {
  track: 'scenario' | 'ui';
  rows: Array<Record<string, unknown>>;
} {
  const wsPaths = resolveWorkspacePaths(workspace);
  const limit = Math.max(1, Math.floor(maxRows || 1));

  const pickFromRows = (
    rows: Array<Record<string, unknown>>,
    skipTestTemplate: boolean,
    skipConfig: boolean
  ): Array<Record<string, unknown>> => {
    const rawValid = rows.filter((r) => typeof r.source === 'string' && r.source.trim().length > 0);
    if (!rawValid.length) return [];
    const afterTest = skipTestTemplate
      ? rawValid.filter((r) => !isTestOrTemplateScriptPath(String(r.file || '')))
      : rawValid;
    if (!afterTest.length) return [];
    const valid = skipConfig
      ? afterTest.filter((r) => !isNonDialogueConfigPath(String(r.file || '')))
      : afterTest;
    if (!valid.length) return [];

    const nonName = valid.filter((r) => String(r.kind || '').toLowerCase() !== 'name');
    const nonNameBase = nonName.length > 0 ? nonName : valid;

    // Filter out standalone short speaker rows (even when kind !== 'name') using original valid order.
    const nonSpeaker = valid.filter(
      (r, idx) => String(r.kind || '').toLowerCase() !== 'name' && !isStandaloneSpeakerProbeRow(r, valid[idx + 1])
    );
    const candPool = nonSpeaker.length > 0 ? nonSpeaker : nonNameBase;

    const sayRows = candPool.filter((r) => String(r.kind || '').toLowerCase() === 'say');
    const pool = sayRows.length > 0 ? sayRows : candPool;

    const isQuotedOrDialogue = (s: string) => /^[「『]/.test(s) || s.length >= 8;
    const isClean = (s: string) => !/[\r\n]/.test(s) && !/[\[\]<>⟦⟧]/.test(s);

    let anchorIdx = pool.findIndex((r) => {
      const s = String(r.source || '').trim();
      return isClean(s) && isQuotedOrDialogue(s);
    });
    if (anchorIdx < 0) {
      anchorIdx = pool.findIndex((r) => isQuotedOrDialogue(String(r.source || '').trim()));
    }
    if (anchorIdx < 0) {
      anchorIdx = pool.findIndex((r) => {
        const s = String(r.source || '').trim();
        return s.length >= 4 && isClean(s);
      });
    }
    if (anchorIdx < 0) {
      anchorIdx = pool.findIndex((r) => String(r.source || '').trim().length >= 4);
    }
    if (anchorIdx < 0) anchorIdx = 0;

    const anchorFile = String(pool[anchorIdx].file || '');
    const selected: Array<Record<string, unknown>> = [pool[anchorIdx]];
    for (let i = anchorIdx + 1; i < pool.length && selected.length < limit; i++) {
      const cand = pool[i];
      if (String(cand.file || '') !== anchorFile) break;
      selected.push(cand);
    }
    return selected;
  };

  const scenarioRows = readJsonlObjectsSafe(wsPaths.buildTrackFile('scenario'));
  const uiRows = readJsonlObjectsSafe(wsPaths.buildTrackFile('ui'));

  for (const skipConfig of [true, false]) {
    for (const skipTestTemplate of [true, false]) {
      const scenarioPick = pickFromRows(scenarioRows, skipTestTemplate, skipConfig);
      if (scenarioPick.length > 0) {
        return { track: 'scenario', rows: scenarioPick };
      }
      const uiPick = pickFromRows(uiRows, skipTestTemplate, skipConfig);
      if (uiPick.length > 0) {
        return { track: 'ui', rows: uiPick };
      }
    }
  }

  throw new SmokeError(
    '工作区 .papercup/data/build/{scenario,ui}.jsonl 中没有可用于前置冒烟测试的文本行；请先运行 vn_classify。'
  );
}

export function pickPreTranslateProbeRow(workspace: string): {
  track: 'scenario' | 'ui';
  row: Record<string, unknown>;
} {
  const picked = pickPreTranslateProbeRows(workspace, 1);
  return { track: picked.track, row: picked.rows[0] };
}

export function buildPreTranslateProbeTarget(
  source: string,
  targetEncoding: string,
  controlPattern?: string
): string {
  const encLow = targetEncoding.trim().toLowerCase();
  const useCp932Safe = encLow === 'cp932';
  const primaryProbe = useCp932Safe ? '[PCUP] 中文漢化測試' : '[PCUP] 中文探针：你读懂这句已经生效';
  const secondaryProbe = useCp932Safe ? '漢化' : '探针';
  const fallbackProbe = useCp932Safe ? '漢化測試' : '中文探针已生效';

  let prefix = '';
  let suffix = '';
  let core = source;
  const quotePairs: Array<[string, string]> = [
    ['「', '」'],
    ['『', '』'],
  ];
  for (const [open, close] of quotePairs) {
    if (core.startsWith(open) && core.endsWith(close) && core.length > open.length + close.length) {
      prefix = open;
      suffix = close;
      core = core.slice(open.length, -close.length);
      break;
    }
  }

  const patternSources: string[] = [
    '\\\\[nrt]',
    '⟦[^⟧]+⟧',
    '\\[[^\\]]+\\]',
    '<[^>]+>',
    '%(?:\\d+\\$)?[-+ #0]*(?:\\d+)?(?:\\.\\d+)?[sdifuxXo]',
  ];
  if (controlPattern && controlPattern.trim()) {
    try {
      new RegExp(controlPattern, 'g');
      patternSources.unshift(`(?:${controlPattern})`);
    } catch {
      // ignore invalid custom control pattern
    }
  }
  const combinedRe = new RegExp(patternSources.join('|'), 'g');
  const tokens: Array<{ start: number; end: number; text: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = combinedRe.exec(core)) !== null) {
    if (match[0].length === 0) {
      combinedRe.lastIndex += 1;
      continue;
    }
    tokens.push({ start: match.index, end: match.index + match[0].length, text: match[0] });
  }

  let rebuiltCore = '';
  if (tokens.length === 0) {
    rebuiltCore = primaryProbe;
  } else {
    let cursor = 0;
    let placedProbe = false;
    const parts: string[] = [];
    for (const tok of tokens) {
      const gap = core.slice(cursor, tok.start);
      if (gap.trim().length > 0) {
        parts.push(placedProbe ? secondaryProbe : primaryProbe);
        placedProbe = true;
      }
      parts.push(tok.text);
      cursor = tok.end;
    }
    const trailing = core.slice(cursor);
    if (trailing.trim().length > 0 || !placedProbe) {
      parts.push(placedProbe ? secondaryProbe : primaryProbe);
    }
    rebuiltCore = parts.join('');
  }

  let result = `${prefix}${rebuiltCore}${suffix}`;
  if (result === source) {
    result =
      tokens.length === 0
        ? `${prefix}${fallbackProbe}${suffix}`
        : `${prefix}${fallbackProbe}${tokens.map((t) => t.text).join('')}${suffix}`;
  }
  return result;
}

function applyProxyFontManifestToHook(
  ws: string,
  hook: PatchHookMeta,
  targetEncoding: string,
  exeInfo: { exeRel: string | null; arch: 'x86' | 'x64' | 'unknown' }
): PatchHookMeta {
  const manifest = loadPatchedFontManifest(ws);
  const proxyEntry = manifest?.entries?.find((e) => {
    if (e.requires_proxy_load !== true) return false;
    const installRel = toPosix(String(e.install_rel || ''));
    if (!installRel) return false;
    try {
      staysInside('.', installRel);
    } catch {
      return false;
    }
    return Boolean(resolvePatchedFontFile(ws, e));
  });
  if (!proxyEntry) return hook;

  const installRel = toPosix(String(proxyEntry.install_rel || ''));
  const targetExe = hook.target_exe || exeInfo.exeRel || null;
  const targetArch =
    hook.target_arch && hook.target_arch !== 'unknown' ? hook.target_arch : exeInfo.arch;
  const rawExePosix = targetExe ? toPosix(targetExe) : '';
  const rawExeDir = rawExePosix ? toPosix(path.posix.dirname(rawExePosix)) : '';
  const exeDirPosix = rawExeDir && rawExeDir !== '.' ? rawExeDir : '';
  const fontFileRel = exeDirPosix ? path.posix.relative(exeDirPosix, installRel) : installRel;
  const isCp932 = targetEncoding.trim().toLowerCase() === 'cp932';

  return {
    ...hook,
    needed: true,
    mode: 'win32_proxy',
    phase: hook.phase || 'phase1_config_ready',
    config_file: hook.config_file || 'papercup_patch.ini',
    target_exe: targetExe,
    target_arch: targetArch,
    font_file: fontFileRel,
    font_name: proxyEntry.private_family || 'PCupFont',
    force_font_name: true,
    ...(isCp932
      ? {
          codepage: 0,
          charset: 0,
          enable_width_compat: false,
        }
      : {}),
  };
}

function overlayPatchedFontsIntoDir(workspace: string, overlayDir: string): number {
  const manifest = loadPatchedFontManifest(workspace);
  if (!manifest?.entries?.length) return 0;
  let overlaid = 0;
  for (const entry of manifest.entries) {
    const installRel = toPosix(String(entry.install_rel || ''));
    if (!installRel) continue;
    try {
      staysInside('.', installRel);
    } catch {
      continue;
    }
    const srcFile = resolvePatchedFontFile(workspace, entry);
    if (!srcFile) continue;
    const dstFull = path.join(overlayDir, installRel);
    const relOut = path.relative(overlayDir, dstFull);
    if (!relOut || relOut.startsWith('..') || path.isAbsolute(relOut)) continue;
    fs.mkdirSync(path.dirname(dstFull), { recursive: true });
    fs.copyFileSync(srcFile, dstFull);
    overlaid++;
  }
  return overlaid;
}

function mirrorLastProbeArtifacts(params: {
  workspace: string;
  probeJsonlPath: string;
  overlayDir: string;
  probeInfo: PreTranslateSmokeProbeInfo;
  activeSkill: ActiveCustomSkillInfo;
  targetEncoding: string;
}): string {
  const wsPaths = resolveWorkspacePaths(params.workspace);
  const lastDir = wsPaths.smokeLastProbeDir;
  safeRmDir(lastDir);
  fs.mkdirSync(lastDir, { recursive: true });
  if (fs.existsSync(params.probeJsonlPath)) {
    fs.copyFileSync(params.probeJsonlPath, path.join(lastDir, 'probe.jsonl'));
  }
  copyTreeRecursive(params.overlayDir, path.join(lastDir, 'overlay'));
  const relDir = displayRel(lastDir, params.workspace);
  const metaPayload = {
    schema: 1,
    createdAt: isoNowSeconds(),
    engine: params.activeSkill.engine,
    skillName: params.activeSkill.skillName,
    pipeline: params.activeSkill.pipeline,
    skillDigest: params.activeSkill.skillDigest,
    targetEncoding: params.targetEncoding,
    savedProbeDir: relDir,
    probe: { ...params.probeInfo, savedProbeDir: relDir },
  };
  fs.writeFileSync(path.join(lastDir, 'meta.json'), JSON.stringify(metaPayload, null, 2) + '\n', 'utf8');
  return relDir;
}

export interface BuiltinRpgMakerPreTranslateProbe {
  engine: string;
  manifestPath: string;
  patchDir: string;
  probeRoot?: string;
  artifacts: PatchManifest['artifacts'];
  probeInfo: PreTranslateSmokeProbeInfo;
  hook: PatchHookMeta;
  cleanup: () => void;
}

/**
 * Prepares an isolated pre-translate probe patch bundle under `.papercup/tmp/smoke/` for
 * built-in RPG Maker MV / MZ workspaces. Reuses `buildRpgMakerPatchBundle` so staged
 * `vn_patch_font` patched fonts and `vn-ui-localize` localized UI images (auto-re-encrypted
 * to `.rpgmvp`/`.png_` when encrypted) are verified together before burning full batch tokens,
 * without touching `.papercup/data/vn/results/` or `last_patch.json`.
 */
export function prepareBuiltinRpgMakerPreTranslateProbe(
  workspace: string,
  profile: LocalizationProfile
): BuiltinRpgMakerPreTranslateProbe | null {
  const ws = realpathSafe(workspace);
  const resolved = resolveWorkspaceProvider(ws, { engine: 'rpgmaker' });
  if (!resolved || resolved.match.kind !== 'rpgmaker') return null;

  const wsPaths = resolveWorkspacePaths(ws);
  let track: 'scenario' | 'ui' = 'scenario';
  let probeRows: Array<Record<string, unknown>> = [];
  try {
    const picked = pickPreTranslateProbeRows(ws, 3);
    track = picked.track;
    probeRows = picked.rows;
  } catch {
    const ext = extractRpgMakerCorpus(ws);
    const pool = ext.scenarioRows.length > 0 ? ext.scenarioRows : ext.uiRows;
    track = ext.scenarioRows.length > 0 ? 'scenario' : 'ui';
    probeRows = pool.slice(0, 3).map((r) => ({ ...r }));
  }

  if (probeRows.length === 0) {
    throw new SmokeError('RPG Maker 工程中未提取到可用于批译前冒烟探针的文本行。');
  }

  const probeRoot = path.join(wsPaths.smokeTmpDir, createSmokeRunId('probe-rpgm'));
  const patchDir = path.join(probeRoot, 'patch');
  fs.mkdirSync(patchDir, { recursive: true });
  const cleanup = () => safeRmDir(probeRoot);

  try {
    const overrideRows: RpgMakerOverrideRow[] = probeRows.map((row) => {
      const src = String(row.source || '');
      const target = buildPreTranslateProbeTarget(src, 'utf-8', RPGMAKER_CONTROL_PATTERN);
      return {
        id: String(row.id || ''),
        file: String(row.file || ''),
        source: src,
        target,
        kind: String(row.kind || 'say'),
        track,
      };
    });

    const emptyMemory: ProjectMemory = { glossary: {}, persona: {}, lessons: [], personaErrors: [] };
    const probeProfile: LocalizationProfile = { ...profile, maxLenRatio: 0, maxLenAbs: 0 };
    const built = buildRpgMakerPatchBundle(ws, probeProfile, emptyMemory, {
      dest: patchDir,
      overrideRows,
      skipLastPatchMeta: true,
      force: true,
    });

    const primary = overrideRows[0];
    const primaryLine =
      typeof probeRows[0]?.line === 'number' && Number.isFinite(probeRows[0].line as number)
        ? (probeRows[0].line as number)
        : 1;
    const additionalProbes = overrideRows.slice(1).map((m, idx) => ({
      id: m.id || `probe_${idx + 1}`,
      file: m.file,
      line:
        typeof probeRows[idx + 1]?.line === 'number' && Number.isFinite(probeRows[idx + 1].line as number)
          ? (probeRows[idx + 1].line as number)
          : idx + 2,
      source: m.source,
      target: m.target,
    }));

    const probeInfo: PreTranslateSmokeProbeInfo = {
      engine: resolved.match.engine,
      track,
      id: primary.id || 'probe_0',
      file: primary.file,
      line: primaryLine,
      source: primary.source,
      target: primary.target,
      targetEncoding: 'utf-8',
      ...(additionalProbes.length > 0 ? { additionalProbes } : {}),
    };

    return {
      engine: resolved.match.engine,
      manifestPath: built.manifest_path,
      patchDir: built.patch_dir,
      probeRoot,
      artifacts: built.artifacts,
      probeInfo,
      hook: built.hook,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export async function preparePreTranslateProbeOverlay(
  workspace: string,
  profile: LocalizationProfile,
  activeSkill: ActiveCustomSkillInfo,
  options: {
    homeDir?: string | null;
    proxyBinDir?: string | null;
    signal?: AbortSignal;
  } = {}
): Promise<{
  overlayDir: string;
  probeInfo: PreTranslateSmokeProbeInfo;
  hook: PatchHookMeta;
  usedProxyDll?: string;
  cleanup: () => void;
}> {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const { track, rows: probeRows } = pickPreTranslateProbeRows(ws, 3);
  const primaryRow = probeRows[0];
  const rawSource = String(primaryRow.source || '');
  const rowId = String(primaryRow.id || 'probe_0');
  const rowFile = String(primaryRow.file || '');
  const rowLine = typeof primaryRow.line === 'number' && Number.isFinite(primaryRow.line) ? primaryRow.line : 1;

  const probeRoot = path.join(wsPaths.smokeTmpDir, createSmokeRunId('probe'));
  const overlayDir = path.join(probeRoot, 'overlay');
  fs.mkdirSync(overlayDir, { recursive: true });
  const cleanup = () => safeRmDir(probeRoot);

  try {
    const patchConfig = loadWorkspacePatchConfig(ws);
    const exeInfo = inspectPrimaryGameExe(ws, { homeDir: options.homeDir ?? null });
    const controlPattern =
      resolveWorkspaceControlPattern(ws, options.homeDir ?? null, activeSkill.engine) ?? undefined;
    const allowedCustomEncodings = collectSkillCustomEncodings(activeSkill.engineJson);
    const encHint = readSkillEncodingHint(activeSkill.engineJson);

    const buildMutRows = (targetEncoding: string) =>
      probeRows.map((row) => {
        const src = String(row.source || '');
        const probeTarget = buildPreTranslateProbeTarget(src, targetEncoding, controlPattern);
        const effTarget =
          targetEncoding.toLowerCase() === 'gbk' ? normalizeGbkCompatText(probeTarget) : probeTarget;
        return { ...row, track, target: effTarget, ok: true };
      });

    const buildProbeInfo = (
      mutRows: Array<Record<string, unknown>>,
      targetEncoding: string
    ): PreTranslateSmokeProbeInfo => {
      const additionalProbes = mutRows.slice(1).map((m, idx) => ({
        id: String(m.id || `probe_${idx + 1}`),
        file: String(m.file || ''),
        line: typeof m.line === 'number' && Number.isFinite(m.line) ? m.line : 1,
        source: String(m.source || ''),
        target: String(m.target || ''),
      }));
      return {
        track,
        id: rowId,
        file: rowFile,
        line: rowLine,
        source: rawSource,
        target: String(mutRows[0]?.target || ''),
        targetEncoding,
        ...(additionalProbes.length > 0 ? { additionalProbes } : {}),
      };
    };

    const stageHookIntoOverlay = (
      resolvedHook: PatchHookMeta,
      targetEncoding: string,
      strategy: 'direct_file_replace' | 'archive_replace'
    ): string | undefined => {
      if (!resolvedHook.needed || patchConfig.hookMode === 'none') return undefined;
      const targetExeRel = toPosix(resolvedHook.target_exe || exeInfo.exeRel || '');
      const rawExeDir = targetExeRel ? toPosix(path.posix.dirname(targetExeRel)) : '';
      const exeDirPosix = rawExeDir && rawExeDir !== '.' ? rawExeDir : '';
      const absExe = targetExeRel ? path.join(ws, ...targetExeRel.split('/')) : null;
      const proxyDllName = chooseProxyDllName(absExe, patchConfig.proxyDll);
      const effectiveHook: PatchHookMeta = {
        ...resolvedHook,
        proxy_dll: proxyDllName,
      };
      const iniRel = exeDirPosix ? `${exeDirPosix}/papercup_patch.ini` : 'papercup_patch.ini';
      const iniPath = path.join(overlayDir, ...iniRel.split('/'));
      fs.mkdirSync(path.dirname(iniPath), { recursive: true });
      fs.writeFileSync(
        iniPath,
        buildPatchIni({
          engine: activeSkill.engine,
          strategy,
          targetLang: profile.targetLang,
          targetEncoding,
          hook: effectiveHook,
        }),
        'utf8'
      );

      const resolvedProxy = resolvePrebuiltProxyDll(
        resolvedHook.target_arch ?? exeInfo.arch ?? 'unknown',
        proxyDllName,
        { binDir: options.proxyBinDir }
      );
      if (!resolvedProxy) return undefined;
      const proxyRel = exeDirPosix ? `${exeDirPosix}/${proxyDllName}` : proxyDllName;
      const proxyDst = path.join(overlayDir, ...proxyRel.split('/'));
      fs.mkdirSync(path.dirname(proxyDst), { recursive: true });
      fs.copyFileSync(resolvedProxy.path, proxyDst);
      return proxyDllName;
    };

    const finalizeProbeOverlay = (
      strategy: 'direct_file_replace' | 'archive_replace',
      resolved: { hook: PatchHookMeta; targetEncoding: string },
      mutRows: Array<Record<string, unknown>>,
      probeJsonl: string
    ) => {
      overlayPatchedFontsIntoDir(ws, overlayDir);
      const effectiveHook = applyProxyFontManifestToHook(ws, resolved.hook, resolved.targetEncoding, exeInfo);
      const usedProxyDll = stageHookIntoOverlay(effectiveHook, resolved.targetEncoding, strategy);
      const probeInfo = buildProbeInfo(mutRows, resolved.targetEncoding);
      probeInfo.savedProbeDir = mirrorLastProbeArtifacts({
        workspace: ws,
        probeJsonlPath: probeJsonl,
        overlayDir,
        probeInfo,
        activeSkill,
        targetEncoding: resolved.targetEncoding,
      });
      return {
        overlayDir,
        probeInfo,
        hook: effectiveHook,
        ...(usedProxyDll ? { usedProxyDll } : {}),
        cleanup,
      };
    };

    if (activeSkill.pipeline === 'direct') {
      if (!activeSkill.applyPy) {
        throw new SmokeError(`direct 技能 ${activeSkill.engine} 缺少 apply.py，无法生成前置微改测试补丁。`);
      }
      const directRel = String(activeSkill.engineJson.direct_root || '.').trim().replace(/\\/g, '/');
      if (directRel && directRel !== '.' && isBackupOrNonOriginalArchiveRel(directRel)) {
        throw new SmokeError(
          `拒绝生成前置冒烟补丁：direct 技能的 direct_root「${directRel}」位于内部临时或备份目录，请重新执行 vn_learn_skill。`
        );
      }
      const sourceDirectRoot = !directRel || directRel === '.' ? ws : path.resolve(ws, directRel);
      const relCheck = path.relative(ws, sourceDirectRoot);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck) || !safeIsDir(sourceDirectRoot)) {
        throw new SmokeError(`direct 技能目标目录无效或越界：${directRel}`);
      }

      const explicitTargets = new Set<string>();
      for (const r of probeRows) {
        const rf = String(r.file || '').trim();
        if (rf) explicitTargets.add(rf);
      }
      const stageDirectRoot = path.join(probeRoot, 'direct');
      stageDirectWorkspaceSubset(sourceDirectRoot, stageDirectRoot, explicitTargets);

      const sourceEncoding = probeSourceEncoding(stageDirectRoot, [{ rows: probeRows }], encHint);
      const resolved = resolvePatchEncodingAndHook({
        engineKind: 'direct',
        sourceEncoding,
        profile,
        patchConfig,
        exeInfo,
        allowCustomEncoding: true,
        allowedCustomEncodings,
        runtimeCharset: readSkillRuntimeCharsetHint(activeSkill.engineJson),
      });

      const mutRows = buildMutRows(resolved.targetEncoding);
      const probeJsonl = path.join(probeRoot, 'probe.jsonl');
      fs.writeFileSync(probeJsonl, renderJsonl(mutRows), 'utf8');

      const preSnap = snapshotFiles(stageDirectRoot, new Set());
      await runPythonScript(
        activeSkill.applyPy,
        [probeJsonl, stageDirectRoot],
        stageDirectRoot,
        undefined,
        options.signal,
        buildApplyPythonEnv(ws, wsPaths.fontsDataDir, resolved.targetEncoding, patchConfig.customOptions)
      );
      unlinkBaksRecursive(stageDirectRoot);
      const postSnap = snapshotFiles(stageDirectRoot, new Set());

      const changedRels: string[] = [];
      for (const [rel, meta] of postSnap.entries()) {
        const before = preSnap.get(rel);
        if (!before || before.size !== meta.size || before.sha256 !== meta.sha256) {
          changedRels.push(rel);
        }
      }
      if (!changedRels.length) {
        throw new SmokeError('批译前探针写回后未检测到任何变更文件，apply.py 未生效。');
      }

      const prefixRel = directRel && directRel !== '.' ? toPosix(directRel).replace(/\/+$/, '') : '';
      for (const rel of changedRels) {
        staysInside('.', rel);
        const installRel = prefixRel ? `${prefixRel}/${rel}` : rel;
        const srcFull = path.join(stageDirectRoot, rel);
        const dstFull = path.join(overlayDir, installRel);
        fs.mkdirSync(path.dirname(dstFull), { recursive: true });
        fs.copyFileSync(srcFull, dstFull);
      }

      return finalizeProbeOverlay('direct_file_replace', resolved, mutRows, probeJsonl);
    }

    // Skill-based archive pipeline
    if (isSymlinkPath(wsPaths.unpackedDir) || !fs.existsSync(wsPaths.unpackedDir)) {
      throw new SmokeError('批译前探针冒烟测试需要先存在 .papercup/tmp/unpacked/ 解包目录；请先运行 vn_unpack。');
    }
    const stagedUnpacked = path.join(probeRoot, 'unpacked');
    copyTreeRecursive(wsPaths.unpackedDir, stagedUnpacked);
    const manifests = findUnpackManifests(stagedUnpacked);
    const skillManifests = manifests.filter((m) => path.basename(m) === SKILL_MANIFEST);
    if (!skillManifests.length) {
      throw new SmokeError('批译前探针冒烟测试未找到 .skill-manifest.json，请先通过 vn_unpack 解包。');
    }
    if (!activeSkill.repackPy) {
      throw new SmokeError(`自定义技能 ${activeSkill.engine} 缺少 repack.py，无法组装前置测试封包。`);
    }

    let applyRoot = stagedUnpacked;
    if (rowFile && !fs.existsSync(path.join(stagedUnpacked, rowFile))) {
      for (const m of skillManifests) {
        const cand = path.dirname(m);
        if (fs.existsSync(path.join(cand, rowFile))) {
          applyRoot = cand;
          break;
        }
      }
    }

    const sourceEncoding = probeSourceEncoding(applyRoot, [{ rows: probeRows }], encHint);
    const resolved = resolvePatchEncodingAndHook({
      engineKind: 'skill',
      sourceEncoding,
      profile,
      patchConfig,
      exeInfo,
      allowCustomEncoding: Boolean(activeSkill.applyPy),
      allowedCustomEncodings,
      runtimeCharset: readSkillRuntimeCharsetHint(activeSkill.engineJson),
    });

    const mutRows = buildMutRows(resolved.targetEncoding);
    const probeJsonl = path.join(probeRoot, 'probe.jsonl');
    fs.writeFileSync(probeJsonl, renderJsonl(mutRows), 'utf8');

    const preSnapshots = new Map<string, Map<string, { size: number; sha256: string }>>();
    for (const m of skillManifests) {
      const mDir = path.dirname(m);
      preSnapshots.set(mDir, snapshotFiles(mDir));
    }

    if (activeSkill.applyPy) {
      await runPythonScript(
        activeSkill.applyPy,
        [probeJsonl, applyRoot],
        applyRoot,
        undefined,
        options.signal,
        buildApplyPythonEnv(ws, wsPaths.fontsDataDir, resolved.targetEncoding, patchConfig.customOptions)
      );
    } else {
      const permissiveMem: ProjectMemory = { glossary: {}, persona: {}, lessons: [], personaErrors: [] };
      const probeProfile: LocalizationProfile = { ...profile, maxLenRatio: 0, maxLenAbs: 0 };
      applyResults(ws, applyRoot, mutRows, probeProfile, permissiveMem, track, {
        allowPartial: true,
        encoding: resolved.targetEncoding,
        controlPattern,
        homeDir: options.homeDir ?? null,
      });
    }
    unlinkBaksRecursive(stagedUnpacked);

    const detectedOriginal = scanWorkspace(ws, options.homeDir ?? null).hits.filter(
      (h) => !isBackupOrNonOriginalArchiveRel(h.path)
    );
    let repackedCount = 0;
    for (const m of skillManifests) {
      const mName = path.basename(m);
      const mDir = path.dirname(m);
      const mData = JSON.parse(fs.readFileSync(m, 'utf8')) as Record<string, unknown>;
      const preSnap = preSnapshots.get(mDir) ?? new Map();
      const changed = detectChangedEntriesInManifestDir(mDir, mData, preSnap);
      if (!changed.length) continue;

      const orig = String(mData.source || '');
      const relArchive = validateWritebackSourceArchive(ws, orig, mName, mData, detectedOriginal);
      const targetArchive = path.join(overlayDir, relArchive);
      fs.mkdirSync(path.dirname(targetArchive), { recursive: true });
      await runPythonScript(activeSkill.repackPy, [mDir, targetArchive], mDir, undefined, options.signal);
      const wsOrigArchive = path.join(ws, ...relArchive.split('/'));
      if (safeIsFile(wsOrigArchive)) {
        assertNoDestructiveShrinkReplace(
          {
            action: 'replace',
            targetRel: relArchive,
            originalBytes: fs.statSync(wsOrigArchive).size,
            replacementBytes: fs.statSync(targetArchive).size,
            contextLabel: 'vn_smoke_test(preTranslateProbe)',
          },
          (msg) => new SmokeError(msg)
        );
      }
      repackedCount += 1;
    }

    if (repackedCount === 0) {
      throw new SmokeError('批译前探针写回后未检测到任何封包变更，写回脚本未生效。');
    }

    return finalizeProbeOverlay('archive_replace', resolved, mutRows, probeJsonl);
  } catch (err) {
    cleanup();
    throw err;
  }
}

export function checkPreTranslateSmokeGate(
  workspace: string,
  options: {
    homeDir?: string | null;
    platform?: NodeJS.Platform;
    allowSkipPreTranslateSmoke?: boolean;
  } = {}
): PreTranslateSmokeGateResult {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return { allowed: true, skipped: true, skipReason: 'non_windows' };
  }
  const ws = realpathSafe(workspace);
  const smokeCfg = getSmokeConfigState(ws, options.homeDir).effective;
  if (!smokeCfg.enabled) {
    return { allowed: true, skipped: true, skipReason: 'smoke_disabled' };
  }
  const activeSkill = resolveActiveCustomSkillForPreTranslateSmoke(ws, options.homeDir);
  if (!activeSkill) {
    return { allowed: true, skipped: true, skipReason: 'builtin_engine' };
  }
  if (options.allowSkipPreTranslateSmoke) {
    return { allowed: true, skipped: true, skipReason: 'override', activeSkill };
  }

  const record = readPreTranslateSmokeRecord(ws);
  if (!record) {
    return {
      allowed: false,
      skipped: false,
      activeSkill,
      record: null,
      reason: `自定义技能「${activeSkill.engine}」已启用运行时冒烟门禁，全量批译前必须先运行一次批译前探针冒烟：请先调用 vn_smoke_live 或 vn_smoke_test(preTranslateProbe=true) 验证重封包与编码真机可加载后再执行 vn_translate_batches。`,
    };
  }
  if (record.skillDigest !== activeSkill.skillDigest || record.engine !== activeSkill.engine) {
    return {
      allowed: false,
      skipped: false,
      activeSkill,
      record,
      reason: `自定义技能「${activeSkill.engine}」脚本或配置在最近一次前置冒烟后已发生变更（技能摘要不匹配），请重新运行 vn_smoke_test(preTranslateProbe=true) 通过后再执行 vn_translate_batches。`,
    };
  }
  if (!record.ok) {
    const errRules = record.errorRules?.length ? record.errorRules.join(', ') : 'unknown';
    return {
      allowed: false,
      skipped: false,
      activeSkill,
      record,
      reason: `自定义技能「${activeSkill.engine}」批译前探针冒烟测试未通过（${errRules}）；请先排查修复技能写回/重封包或编码问题并重新通过 vn_smoke_live 或 vn_smoke_test(preTranslateProbe=true) 后再开始全量批译。`,
    };
  }
  return {
    allowed: true,
    skipped: false,
    activeSkill,
    record,
  };
}

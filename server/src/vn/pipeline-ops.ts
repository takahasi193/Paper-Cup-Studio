/**
 * L2 deterministic VN pipeline operations for legacy/builtin engines:
 * - Archive unpacking (`unpackVnArchives`)
 * - Script classification & extraction (`classifyVnScripts`)
 * - Legacy/builtin patch writeback (`writebackLegacyOrBuiltinPatch`)
 *
 * Strictly layered below `adapter.ts`, `oracles.ts`, and `core.ts` to keep Cluster A acyclic.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  BUILTIN_ARCHIVE_KINDS,
  COMPOSE_MANIFEST,
  NSA_MANIFEST,
  PEZIP_MANIFEST,
  RGSS_MANIFEST,
  RPA_MANIFEST,
  SKILL_MANIFEST,
  XP3_MANIFEST,
  collectedNamesInUnpacked,
  findUnpackManifests,
  loadProjectHarnessEngineJson,
  resolveEngineJson,
  runPythonScript,
  scanWorkspace,
  skillBinding,
  unpackNsa,
  unpackPeZip,
  unpackRgss,
  unpackRpa,
  unpackXp3,
} from './archives.js';
import {
  classifyUnpacked,
  readManifest,
  resolveClassifyProfileForUnpacked,
  writeClassification,
} from './classify.js';
import { resolveReadyDirectSkill } from './fs-ops.js';
import {
  displayRel,
  insideWorkspace,
  readJsonObjectSafe,
  realpathSafe,
  resolveHomeDir,
  safeIsDir,
  safeIsFile,
} from './fs-safe.js';
import { buildPatchBundle } from './patch.js';
import {
  loadProfile,
  loadProfileMemory,
  readiness,
  type LocalizationProfile,
  type ProjectMemory,
} from './profile.js';
import {
  RPGMAKER_ARCHIVE_KIND,
  detectRpgMakerProject,
  isRpgMakerEngine,
} from './project-detect.js';
import {
  buildRpgMakerPatchBundle,
  extractRpgMakerToWorkspace,
  unpackRpgMakerEncryptedUiImages,
} from './rpgmaker.js';
import { extractStructuredUnpackedCorpus } from './structured-extract.js';
import type { Classification, TextLine } from './types.js';
import {
  BINARY_CLASSIFY_EXTS,
  buildUnpackNoMatchGuidance,
  runSkillExtractRows,
} from './workflow.js';
import {
  WORKSPACE_BUILD_REL,
  WORKSPACE_UNPACKED_REL,
  resolveWorkspacePaths,
} from './workspace-paths.js';

export class VnDispatchError extends Error {}

export function resolveContext(cwd: string): { workspace: string; homeDir: string | null } {
  return { workspace: realpathSafe(cwd), homeDir: resolveHomeDir() };
}

export function requireReadyLocalization(workspace: string, homeDir: string | null): {
  profile: LocalizationProfile;
  memory: ProjectMemory;
  quality: 'ok' | 'unreviewed' | 'degraded';
} {
  const loaded = loadProfile(workspace);
  if (!loaded.configured) {
    throw new VnDispatchError('未配置本地化 profile；先在工作区 papercup.toml 写入 [vn.localization]。');
  }
  if (loaded.errors.length || !loaded.profile) {
    throw new VnDispatchError(`本地化 profile 不合法：${loaded.errors.join('；')}`);
  }
  const memory = loadProfileMemory(workspace, homeDir, loaded.profile);
  const state = readiness(loaded.profile, memory);
  if (!state.ready) {
    throw new VnDispatchError(`本地化记忆未就绪：${state.reasons.join('；')}`);
  }
  return { profile: loaded.profile, memory, quality: state.quality };
}

function claimUnpackDir(outDir: string, srcArchive: string): Set<string> {
  if (!fs.existsSync(outDir)) return new Set();
  if (!fs.statSync(outDir).isDirectory()) throw new VnDispatchError(`解包目标不是目录：${outDir}`);
  if (!fs.readdirSync(outDir).length) return new Set();
  for (const mName of [SKILL_MANIFEST, COMPOSE_MANIFEST, RPA_MANIFEST, XP3_MANIFEST, PEZIP_MANIFEST, NSA_MANIFEST, RGSS_MANIFEST]) {
    const mp = path.join(outDir, mName);
    if (!safeIsFile(mp)) continue;
    const data = readJsonObjectSafe(mp);
    if (!data) break;
    const src = typeof data.source === 'string' ? data.source : '';
    if (!src || realpathSafe(src) !== realpathSafe(srcArchive)) {
      throw new VnDispatchError(`目标目录属于另一个封包：${outDir}（${src}）。换一个 --dest，或先清空。`);
    }
    const items = Array.isArray(data.files) ? data.files : Array.isArray(data.entries) ? data.entries : [];
    const files = (items as Array<Record<string, unknown>>)
      .map((item) => String(item.path || item.name || ''))
      .filter(Boolean);
    return new Set(files);
  }
  throw new VnDispatchError(`目标目录非空且没有封包清单：${outDir}。换一个 --dest，或先清空。`);
}

function pruneStaleFiles(root: string, staleNames: Set<string>): number {
  let removed = 0;
  for (const name of [...staleNames].sort()) {
    const cand = insideWorkspace(root, name);
    if (cand && safeIsFile(cand)) {
      fs.rmSync(cand, { force: true });
      removed++;
    }
  }
  return removed;
}

function assertBindingNotMismatch(engine: string, binding: ReturnType<typeof skillBinding>): void {
  if (binding.state !== 'mismatch') return;
  const detail = binding.errors?.length ? `（${binding.errors.join('；')}）` : '';
  throw new VnDispatchError(`${engine} 的技能 SHA-256 完整性校验失败，拒绝执行 extract.py${detail}。`);
}

function appendExtractedRows(
  target: { lines: TextLine[]; scenario: TextLine[]; ui: TextLine[]; files: string[] },
  extraRows: TextLine[]
): void {
  target.lines.push(...extraRows);
  const fileSet = new Set(target.files);
  for (const row of extraRows) {
    (row.kind === 'say' ? target.scenario : target.ui).push(row);
    fileSet.add(row.file);
  }
  target.files = Array.from(fileSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const BUILTIN_UNPACKERS: Record<string, (src: string, outDir: string) => string[]> = {
  rpa: unpackRpa,
  xp3: unpackXp3,
  'pe-zip': unpackPeZip,
  nsa: unpackNsa,
  rgss: (src, outDir) => {
    unpackRgss(src, outDir);
    return collectedNamesInUnpacked(outDir, RGSS_MANIFEST);
  },
};

export async function unpackVnArchives(
  cwd: string,
  options: { engine?: string; dest?: string; archive?: string; homeDir?: string | null } = {},
  signal?: AbortSignal
): Promise<string> {
  const ctx = resolveContext(cwd);
  const workspace = ctx.workspace;
  const homeDir = options.homeDir !== undefined ? options.homeDir : ctx.homeDir;
  const engineArg = (options.engine ?? '').trim().toLowerCase();
  const destArg = (options.dest ?? '').trim();
  const archiveArg = (options.archive ?? '').trim();

  const scan = scanWorkspace(workspace, homeDir);
  const candidateHits = scan.hits.filter((h) => {
    if (BUILTIN_ARCHIVE_KINDS.has(h.kind)) return true;
    const binding = skillBinding(workspace, homeDir, h.engine, h.kind);
    return binding.state === 'ready' || binding.state === 'mismatch';
  });
  let directSkipped = 0;
  const availableHits = candidateHits.filter((h) => {
    if (BUILTIN_ARCHIVE_KINDS.has(h.kind) && h.extra?.override_builtin !== 1) return true;
    const prof = resolveEngineJson(workspace, h.engine, homeDir);
    if (String(prof?.pipeline || '').trim().toLowerCase() === 'direct') {
      directSkipped++;
      return false;
    }
    return true;
  });
  let hits = availableHits;
  if (engineArg) hits = hits.filter((h) => h.engine === engineArg);
  if (archiveArg) {
    const wantedAbs = path.isAbsolute(archiveArg) ? realpathSafe(archiveArg) : realpathSafe(path.join(workspace, archiveArg));
    const exact = hits.filter((h) => realpathSafe(path.join(workspace, h.path)) === wantedAbs);
    hits = exact.length ? exact : hits.filter((h) => path.basename(h.path) === path.basename(archiveArg));
  }
  if (!hits.length) {
    if (directSkipped > 0 && availableHits.length === 0) {
      throw new VnDispatchError('检测到 direct 直抽/直写技能，无需运行 vn_unpack，请直接调用 vn_classify。');
    }
    const rpgm = detectRpgMakerProject(workspace, { scanPluginClues: false });
    if (
      rpgm &&
      (!engineArg || engineArg === rpgm.engine || engineArg === 'rpgmaker' || engineArg === RPGMAKER_ARCHIVE_KIND) &&
      rpgm.hasEncryptedImages &&
      rpgm.hasEncryptionKey
    ) {
      const wsPathsLocal = resolveWorkspacePaths(workspace);
      let outDir = path.join(wsPathsLocal.unpackedDir, 'rpgmaker_img');
      if (destArg) {
        const customDest = insideWorkspace(workspace, destArg);
        if (!customDest) {
          throw new VnDispatchError(`解包目标目录必须在工作区内：${destArg}`);
        }
        outDir = customDest;
      }
      const res = unpackRpgMakerEncryptedUiImages(workspace, outDir);
      return [
        `已透明解密 ${rpgm.displayName} 加密图片资源：${res.unpackedCount} 张 PNG -> ${displayRel(res.unpackedDir, workspace)}${res.skippedCount > 0 ? `（跳过 ${res.skippedCount} 个非标准/超限文件）` : ''}`,
        `后续可直接用内置技能 vn-ui-localize 扫描 ${displayRel(res.unpackedDir, workspace)}，构包（vn_writeback）时会自动重新加密为 ${rpgm.variant === 'mz' ? '.png_' : '.rpgmvp'}。`,
      ].join('\n');
    }
    throw new VnDispatchError(
      buildUnpackNoMatchGuidance({
        availableHits,
        engineArg,
        archiveArg,
        unknownFiles: scan.unknown,
      })
    );
  }

  let destBase: string | null = null;
  if (destArg) {
    destBase = insideWorkspace(workspace, destArg);
    if (!destBase) {
      throw new VnDispatchError(`解包目标目录必须在工作区内：${destArg}`);
    }
  }
  const wsPaths = resolveWorkspacePaths(workspace);
  const lines: string[] = [];

  for (const hit of hits) {
    const src = path.join(workspace, hit.path);
    const relNoExt = hit.path.replace(/\.[^.]+$/, '');
    const outDir = !destBase ? path.join(wsPaths.unpackedDir, relNoExt) : hits.length === 1 ? destBase : path.join(destBase, relNoExt);
    const prevNames = claimUnpackDir(outDir, src);

    let names: string[];
    const overrideBinding = skillBinding(workspace, homeDir, hit.engine, hit.kind);
    const useOverrideSkill = Boolean(
      (hit.extra?.override_builtin === 1 || overrideBinding.overrideBuiltin) &&
        (overrideBinding.state === 'ready' || overrideBinding.state === 'mismatch')
    );
    const builtinUnpack = !useOverrideSkill ? BUILTIN_UNPACKERS[hit.kind] : undefined;
    if (builtinUnpack) {
      names = builtinUnpack(src, outDir);
    } else {
      const binding = overrideBinding;
      if (binding.state === 'mismatch') throw new VnDispatchError(`${hit.engine} 的技能与画像哈希不一致，拒绝解包。`);
      if (binding.state !== 'ready' || !binding.directory) throw new VnDispatchError(`${hit.engine} 没有可执行解包器。`);
      fs.mkdirSync(outDir, { recursive: true });
      await runPythonScript(path.join(binding.directory, 'unpack.py'), [realpathSafe(src), realpathSafe(outDir)], outDir, undefined, signal);
      names = collectedNamesInUnpacked(outDir, SKILL_MANIFEST);
      const manifest = {
        version: 'skill',
        source: realpathSafe(src),
        engine: hit.engine,
        files: names.map((name) => ({ name })),
      };
      fs.writeFileSync(path.join(outDir, SKILL_MANIFEST), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    }

    const nameSet = new Set(names);
    const stale = new Set([...prevNames].filter((n) => !nameSet.has(n)));
    const removed = pruneStaleFiles(outDir, stale);
    const suffix = removed ? `；清理 ${removed} 个已移除条目` : '';
    lines.push(`已解包 ${hit.path} -> ${outDir}（${names.length} 个文件${suffix}）`);
  }
  return lines.join('\n');
}

export async function classifyVnScripts(
  cwd: string,
  options: { unpacked?: string; out?: string; engine?: string; report?: string; homeDir?: string | null; extraEnv?: Record<string, string> }
): Promise<string> {
  const ctx = resolveContext(cwd);
  const workspace = ctx.workspace;
  const homeDir = options.homeDir !== undefined ? options.homeDir : ctx.homeDir;
  const extractEnv: Record<string, string> = {
    PAPERCUP_EXTRACT_MODE: 'source',
    ...(options.extraEnv ?? {}),
  };
  const wsPaths = resolveWorkspacePaths(workspace);
  const rawUnpacked = (options.unpacked ?? '').trim();
  const outArg = (options.out ?? '').trim() || WORKSPACE_BUILD_REL;
  const projHarness = loadProjectHarnessEngineJson(workspace, homeDir);
  const explicitEngineProf = options.engine ? resolveEngineJson(workspace, options.engine, homeDir) : null;
  let directCandidate: Record<string, unknown> | null =
    explicitEngineProf && String(explicitEngineProf.pipeline || '').trim().toLowerCase() === 'direct'
      ? explicitEngineProf
      : projHarness && String(projHarness.pipeline || '').trim().toLowerCase() === 'direct'
        ? projHarness
        : null;

  let unpackedArg = rawUnpacked || WORKSPACE_UNPACKED_REL;
  if (!rawUnpacked || rawUnpacked === WORKSPACE_UNPACKED_REL) {
    const defaultUnpackedAbs = insideWorkspace(workspace, WORKSPACE_UNPACKED_REL);
    if (!defaultUnpackedAbs || !fs.existsSync(defaultUnpackedAbs)) {
      if (!directCandidate) {
        const dynamicDirect = resolveReadyDirectSkill(workspace, homeDir, options.engine ?? '');
        if (dynamicDirect) directCandidate = dynamicDirect.profile;
      }
      if (directCandidate) {
        unpackedArg = String(directCandidate.direct_root || '.').trim() || '.';
      } else if (
        !rawUnpacked &&
        (!options.engine || isRpgMakerEngine(options.engine) || options.engine.trim().toLowerCase() === 'rpgmaker')
      ) {
        const rpgm = detectRpgMakerProject(workspace, { scanPluginClues: false });
        if (rpgm) {
          const outChecked = insideWorkspace(workspace, outArg);
          if (!outChecked) throw new VnDispatchError('输出目录必须在工作区内。');
          const extracted = extractRpgMakerToWorkspace(workspace, {
            outDir: outArg,
            reportDest: options.report || null,
          });
          const lines = [
            `分类完成：引擎 ${extracted.engine}（${extracted.detection.displayName}）；剧情 ${extracted.scenarioRows.length} 条；界面 ${extracted.uiRows.length} 条。`,
            `剧情：${displayRel(extracted.scenarioPath, workspace)}`,
            `界面：${displayRel(extracted.uiPath, workspace)}`,
            `清单：${displayRel(extracted.manifestPath, workspace)}`,
          ];
          if (options.report) lines.push(`报告：${displayRel(path.resolve(workspace, options.report), workspace)}`);
          if (extracted.warnings.length) lines.push('警告：', ...extracted.warnings.map((w) => `- ${w}`));
          return lines.join('\n');
        }
      }
    }
  }
  if (!unpackedArg || !outArg) throw new VnDispatchError('vn classify 需要 --unpacked 与 --out。');
  const unpacked = insideWorkspace(workspace, unpackedArg);
  const out = insideWorkspace(workspace, outArg);
  if (!unpacked) throw new VnDispatchError('解包目录必须在工作区内。');
  if (!out) throw new VnDispatchError('输出目录必须在工作区内。');
  const { engine, profile } = resolveClassifyProfileForUnpacked(
    workspace,
    homeDir,
    options.engine ?? (typeof directCandidate?.name === 'string' ? directCandidate.name : ''),
    unpacked
  );
  const resolvedEngine = (engine || (typeof profile?.name === 'string' ? profile.name : '')).trim().toLowerCase();
  const binding = resolvedEngine ? skillBinding(workspace, homeDir, resolvedEngine) : { state: 'absent' as const };
  assertBindingNotMismatch(resolvedEngine, binding);
  const resolvedPipeline = String(profile?.pipeline || '').trim().toLowerCase();
  const classifyCfg =
    profile && profile.classify && typeof profile.classify === 'object' && !Array.isArray(profile.classify)
      ? (profile.classify as Record<string, unknown>)
      : null;
  const classifyCfgExts = Array.isArray(classifyCfg?.extensions)
    ? classifyCfg.extensions.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)
    : [];
  const classifyCfgTags =
    classifyCfg?.tags && typeof classifyCfg.tags === 'object' && !Array.isArray(classifyCfg.tags)
      ? Object.keys(classifyCfg.tags as Record<string, unknown>)
      : [];
  const classifyCfgAttrs = Array.isArray(classifyCfg?.text_attrs) ? classifyCfg.text_attrs.filter(Boolean) : [];
  const onlyBinaryClassifyExts =
    Boolean(classifyCfg) &&
    !String(classifyCfg?.profile || '').trim() &&
    classifyCfgTags.length === 0 &&
    classifyCfgAttrs.length === 0 &&
    classifyCfgExts.length > 0 &&
    classifyCfgExts.every((ext) => BINARY_CLASSIFY_EXTS.has(ext));
  const hasClassifyRule = Boolean(classifyCfg) && !onlyBinaryClassifyExts;
  const extractPyPath =
    binding.state === 'ready' && binding.directory ? path.join(binding.directory, 'extract.py') : '';
  const hasExtractPy = Boolean(extractPyPath && safeIsFile(extractPyPath));

  let usedCustomExtractPy = false;
  let res: Classification;
  if (
    (resolvedPipeline === 'direct' || resolvedPipeline === 'skill') &&
    binding.state === 'ready' &&
    hasExtractPy &&
    !hasClassifyRule
  ) {
    let extractDirs: string[] = [unpacked];
    if (resolvedPipeline === 'skill' && !fs.existsSync(path.join(unpacked, SKILL_MANIFEST))) {
      const nestedManifests = findUnpackManifests(unpacked).filter((m) => path.basename(m) === SKILL_MANIFEST);
      if (nestedManifests.length > 0) {
        extractDirs = Array.from(new Set(nestedManifests.map((m) => path.dirname(m))));
      }
    }
    const seenIds = new Set<string>();
    const extraRows: Awaited<ReturnType<typeof runSkillExtractRows>> = [];
    for (const dir of extractDirs) {
      extraRows.push(...(await runSkillExtractRows(dir, extractPyPath, seenIds, undefined, extractEnv)));
    }
    if (extraRows.length > 0) usedCustomExtractPy = true;
    res = { engine: resolvedEngine, profile: resolvedPipeline, warnings: [], files: [], lines: [], scenario: [], ui: [] };
    appendExtractedRows(res, extraRows);
  } else {
    res = classifyUnpacked(unpacked, { engine: resolvedEngine || engine, engineProfile: profile });
    if (res.engine) {
      const resBinding = skillBinding(workspace, homeDir, res.engine);
      assertBindingNotMismatch(res.engine, resBinding);
      if (resBinding.state === 'ready' && resBinding.directory) {
        const extractPy = path.join(resBinding.directory, 'extract.py');
        if (safeIsFile(extractPy)) {
          const extraRows = await runSkillExtractRows(
            unpacked,
            extractPy,
            new Set(res.lines.map((l) => l.id)),
            undefined,
            extractEnv
          );
          if (extraRows.length) {
            usedCustomExtractPy = true;
            appendExtractedRows(res, extraRows);
          }
        }
      }
    }
  }

  const isDefaultUnpacked =
    realpathSafe(unpacked) === realpathSafe(wsPaths.unpackedDir) ||
    (!rawUnpacked && unpackedArg === WORKSPACE_UNPACKED_REL);
  if (isDefaultUnpacked && !usedCustomExtractPy && res.lines.length === 0) {
    const structured = extractStructuredUnpackedCorpus(workspace, {
      engine: resolvedEngine || options.engine,
    });
    if (structured && structured.classification.lines.length > 0) {
      res = structured.classification;
    }
  }
  const sysText = profile?.system_text;
  if (sysText && typeof sysText === 'object' && !Array.isArray(sysText)) {
    const rasterUi = (sysText as Record<string, unknown>).raster_ui;
    if (Array.isArray(rasterUi)) {
      const list = rasterUi.map((item) => String(item || '').trim()).filter(Boolean);
      if (list.length) {
        res.warnings.push(`检测到图片型界面素材（${list.join('、')}）；按当前引擎技能规范暂不翻译图片内文字，系统文本与界面文案已纳入界面轨。`);
      }
    }
  }

  const written = writeClassification(workspace, out, res, options.report || null);
  const lines = [
    `分类完成：引擎 ${res.engine || '未识别'}（${res.profile}）；剧情 ${res.scenario.length} 条；界面 ${res.ui.length} 条。`,
    `剧情：${displayRel(written.scenario, workspace)}`,
    `界面：${displayRel(written.ui, workspace)}`,
    `清单：${displayRel(written.manifest, workspace)}`,
  ];
  if (written.report) lines.push(`报告：${displayRel(written.report, workspace)}`);
  if (res.warnings.length) lines.push('警告：', ...res.warnings.map((w) => `- ${w}`));
  return lines.join('\n');
}

/**
 * Legacy / builtin patch writeback (RPG Maker MV/MZ or `buildPatchBundle`).
 * Called directly by `adapter.ts`, `oracles.ts`, and as the non-v2 path of `writebackVnCopy`.
 */
export async function writebackLegacyOrBuiltinPatch(
  cwd: string,
  options: { dest?: string; unpacked?: string; encoding?: string; force?: boolean; homeDir?: string | null } = {},
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const ctx = resolveContext(cwd);
  const workspace = ctx.workspace;
  const homeDir = options.homeDir !== undefined ? options.homeDir : ctx.homeDir;
  const { profile, memory } = requireReadyLocalization(workspace, homeDir);
  const wsPaths = resolveWorkspacePaths(workspace);
  const manifestMeta = readManifest(workspace);
  const manifestEngine = String(manifestMeta?.engine || '').trim().toLowerCase();
  const hasExplicitUnpacked = Boolean(options.unpacked && options.unpacked.trim());
  const hasDefaultUnpacked = safeIsDir(wsPaths.unpackedDir);
  if (
    !hasExplicitUnpacked &&
    (isRpgMakerEngine(manifestEngine) ||
      (!hasDefaultUnpacked && Boolean(detectRpgMakerProject(workspace, { scanPluginClues: false }))))
  ) {
    const outcome = buildRpgMakerPatchBundle(workspace, profile, memory, {
      dest: options.dest || null,
      force: Boolean(options.force),
    });
    return { ok: true, ...outcome };
  }
  const outcome = await buildPatchBundle(workspace, profile, memory, {
    homeDir,
    dest: options.dest || null,
    unpackedRoot: options.unpacked || null,
    encoding: options.encoding || null,
    force: Boolean(options.force),
    signal,
  });
  return { ok: true, ...outcome };
}

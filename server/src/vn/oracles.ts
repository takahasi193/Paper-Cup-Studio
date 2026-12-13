/**
 * Dual Oracles for v2 GameAdapter verification:
 *   - Oracle 1 (`verifyAdapterStatic`): builds a clean original-game view (overlaying
 *     `.papercup_backup/` originals when present), validates corpus extraction sanity,
 *     generates deterministic variable-length Chinese probe patches, applies them in an
 *     isolated sandbox, re-extracts, and verifies mutated probe rows + untouched neighbors.
 *   - Oracle 2 (`runRuntimeSmokeOracle`): thin engine-agnostic wrapper over `runSmokeTest`
 *     for real process launch, screenshot capture, and crash diagnostics.
 *
 * Pure TypeScript using Node standard modules only.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  computeSafeSubdirRel,
  defaultFallbackLocalizationProfile,
  extractComposedCorpusRows,
  mergePostBuildPatchAssets,
  parseAdapterExtractStdoutMeta,
  parseAndValidateCorpusJsonl,
  prefixManifestHookPathsForGameRel,
  runAdapterCommand,
  runAdapterExtractToWorkspace,
  runComposedAdapterBuildPatch,
  validateControlPatternField,
  validatePatchManifestBundle,
  type AdapterCorpusRow,
  type AdapterRowOwner,
  type ResolvedGameAdapter,
} from './adapter.js';
import {
  CONTAINER_BACKUP_SUBDIR,
  CONTAINER_PATCH_PS1_NAME,
  applyContainerPatchesToDir,
  deriveContainerPatchId,
  listContainerBackupFiles,
  restoreAsarContainerPatch,
  type ContainerPatchSpec,
} from './container-patch.js';
import {
  loadProjectHarnessEngineJson,
  projectHarnessDir,
} from './archives.js';
import {
  atomicWriteFile,
  hashFileSha256,
  readJsonObjectSafe,
  readJsonlRecords,
  renderJsonl,
  safeIsDir,
  safeIsFile,
  sha256Hex,
  staysInside,
  toPosixRel as toPosix,
} from './fs-safe.js';
import { writebackLegacyOrBuiltinPatch } from './pipeline-ops.js';
import {
  buildInstallBatchScripts,
  type PatchArtifactEntry,
} from './patch-utils.js';
import {
  auditAdapterFontCoverage as auditBaseAdapterFontCoverage,
  type AdapterFontArtifactRef,
  type AuditAdapterFontCoverageOptions,
} from './fonts.js';
import {
  displayRel,
  isSymlinkPath,
  loadProfile,
  loadWorkspacePatchConfig,
  realpathSafe,
  resolveWorkspaceControlPattern,
} from './profile.js';
import { extractControls } from './qa.js';
import {
  isNonDialogueConfigPath,
  runSmokeTest,
  type SmokeExecutionDriver,
  type SmokeFinding,
  type SmokeMode,
  type SmokeReport,
  type SmokeVisionBridge,
} from './smoke.js';
import { resolveWorkspacePaths } from './workspace-paths.js';

const execFileAsync = promisify(execFile);

export type SmokeVisionAdapter = SmokeVisionBridge;
export { type AdapterFontArtifactRef };

const FONT_FALLBACK_SCOPE_TAG = '[scope: static_font_file_scan_only]';
const WEB_OR_SFNT_FONT_EXTS = new Set(['.ttf', '.otf', '.ttc', '.woff', '.woff2']);
const FONT_BRIDGE_JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const FONT_BRIDGE_JS_NAME_RE = /(?:font|glyph|gamefont|cjk|zh[-_]?font|text[-_]?render)/i;
const FONT_BRIDGE_JS_CONTENT_RE =
  /(?:@font-face|\bFontFace\b|document\.fonts|Graphics\.loadFont|FontManager\.load|standardFontFace|fallbackFont|gamefont\.css)/i;
const CSS_FONT_FALLBACK_CONTENT_RE = /(?:@font-face|font-family\s*:|url\s*\()/i;
const MAX_FONT_STRATEGY_INSPECT_BYTES = 256 * 1024;
const INSTALLER_SANDBOX_MAX_DIRECT_COPY_BYTES = 64 * 1024 * 1024;
const LARGE_REPLACE_ARCHIVE_WARN_BYTES = 100 * 1024 * 1024;
const XCOPY_HAZARD_RE = /(?:^|[\s&|()])xcopy(?:\s|$)/im;

function readBoundedPatchArtifactText(probePatchDir: string, patchRel: string): string | null {
  if (!probePatchDir || !patchRel) return null;
  try {
    const absPatchDir = path.resolve(probePatchDir);
    if (!safeIsDir(absPatchDir)) return null;
    const candidate = staysInside(absPatchDir, patchRel);
    if (!safeIsFile(candidate)) return null;
    const st = fs.statSync(candidate);
    if (st.size <= 0 || st.size > MAX_FONT_STRATEGY_INSPECT_BYTES) return null;
    return fs.readFileSync(candidate, 'utf8');
  } catch {
    return null;
  }
}

function hasCssOrPluginFontFallbackStrategy(
  probePatchDir: string,
  artifacts: ReadonlyArray<AdapterFontArtifactRef>
): boolean {
  if (!artifacts.length) return false;
  let hasCssArtifact = false;
  let hasCssFallbackContent = false;
  let hasBundledFontArtifact = false;
  let hasFontBridgeJs = false;

  for (const art of artifacts) {
    const installRel = (art.install_rel || '').replace(/\\/g, '/').trim();
    const patchRel = (art.patch_rel || '').replace(/\\/g, '/').trim();
    const targetRel = installRel || patchRel;
    if (!targetRel) continue;
    const ext = path.posix.extname(targetRel).toLowerCase();
    const base = path.posix.basename(targetRel).toLowerCase();

    if (WEB_OR_SFNT_FONT_EXTS.has(ext)) {
      hasBundledFontArtifact = true;
    }

    if (ext === '.css') {
      hasCssArtifact = true;
      const cssText = readBoundedPatchArtifactText(probePatchDir, patchRel);
      if (cssText && CSS_FONT_FALLBACK_CONTENT_RE.test(cssText)) {
        hasCssFallbackContent = true;
      }
    }

    if (FONT_BRIDGE_JS_EXTS.has(ext)) {
      if (FONT_BRIDGE_JS_NAME_RE.test(base)) {
        hasFontBridgeJs = true;
      } else {
        const jsText = readBoundedPatchArtifactText(probePatchDir, patchRel);
        if (jsText && FONT_BRIDGE_JS_CONTENT_RE.test(jsText)) {
          hasFontBridgeJs = true;
        }
      }
    }
  }

  return (hasCssArtifact && (hasBundledFontArtifact || hasCssFallbackContent)) || hasFontBridgeJs;
}

function formatFactualFontWarning(rawWarning: string): string {
  let out = rawWarning
    .replace(
      /请使用\s*vn_patch_font\s*补字\/重映射/g,
      '可选方案包括通过 CSS/插件字体回退、随补丁提供含简体字形的替换字体，或按需参考 vn_patch_font 补字/重映射'
    )
    .replace(
      /请使用\s*vn_patch_font\s*补全字形后再随补丁打包/g,
      '可选方案包括通过 CSS/插件字体回退、更换含完整简体字形的字体，或按需参考 vn_patch_font 补全字形'
    )
    .replace(
      /请调用\s*vn_patch_font/g,
      '可选方案包括通过 CSS/插件字体回退、随补丁提供含简体字形的替换字体，或按需参考 vn_patch_font'
    )
    .replace(
      /并通过\s*vn_patch_font\s*为所有被引用的字重分别补字打包/g,
      '可按需核实其余字重，或结合 CSS/插件回退与 vn_patch_font 处理'
    )
    .replace(/请(?:先)?(?:调用|使用)\s*vn_patch_font/g, '可按需参考 vn_patch_font');

  if (!out.includes(FONT_FALLBACK_SCOPE_TAG)) {
    out = `${FONT_FALLBACK_SCOPE_TAG} ${out}`;
  }
  return out;
}

/**
 * Oracle-level font coverage audit wrapping `fonts.ts` `auditAdapterFontCoverage`:
 * recognizes CSS/plugin fallback font delivery in `artifacts` (e.g. `gamefont.css` +
 * bundled `.ttf`/`.otf`/`.woff2` or font bridge JS) to avoid false missing-glyph warnings,
 * and ensures all remaining advisories are factual with explicit static scan scope.
 */
export function auditAdapterFontCoverage(
  cleanViewDir: string,
  probePatchDir: string,
  artifacts: ReadonlyArray<AdapterFontArtifactRef>,
  targetLang = 'zh-CN',
  options?: AuditAdapterFontCoverageOptions
): string[] {
  const rawWarnings = auditBaseAdapterFontCoverage(
    cleanViewDir,
    probePatchDir,
    artifacts,
    targetLang,
    options
  );
  if (!rawWarnings.length) return [];

  const hasCssOrPluginFallback = hasCssOrPluginFontFallbackStrategy(probePatchDir, artifacts);
  const filtered = hasCssOrPluginFallback
    ? rawWarnings.filter((w) => {
        const isBundledMissingGlyph =
          (w.includes('内置字体') || w.includes('解包目录发现字体')) &&
          (w.includes('简体中文缺字') || w.includes('简体探针字符'));
        const isSingleWeightHint = w.includes('多字重字体完整性提示');
        return !isBundledMissingGlyph && !isSingleWeightHint;
      })
    : rawWarnings;

  return filtered.map(formatFactualFontWarning);
}

function assertSafeInstallerBatchFile(batPath: string, label: string): string {
  if (!safeIsFile(batPath)) {
    throw new OracleError(`Oracle 1 失败：补丁缺少合法的 ${label}（非符号链接普通文件）`);
  }
  const raw = fs.readFileSync(batPath);
  if (raw.length === 0) {
    throw new OracleError(`Oracle 1 失败：${label} 为空文件`);
  }
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] > 0x7e) {
      throw new OracleError(
        `Oracle 1 失败：${label} 包含非 ASCII 字节 0x${raw[i].toString(16)}，在中文/日文 Windows cmd 下易乱码或执行失败`
      );
    }
  }
  const text = raw.toString('ascii');
  if (/chcp\s+65001/i.test(text)) {
    throw new OracleError(`Oracle 1 失败：${label} 禁止使用 chcp 65001`);
  }
  if (XCOPY_HAZARD_RE.test(text)) {
    throw new OracleError(
      `Oracle 1 失败：${label} 包含不安全的 xcopy 调用（单文件 xcopy /Y /I 在部分 Windows 环境下易触发文件/目录歧义或阻塞），请改用平台托管的安全安装脚本（copy /Y / Copy-Item）`
    );
  }
  return text;
}

async function verifyPatchInstallerRoundtrip(params: {
  cleanViewDir: string;
  probePatchDir: string;
  artifacts: readonly PatchArtifactEntry[];
  containerPatches?: readonly ContainerPatchSpec[];
  tmpRoot: string;
  isCustomInstaller: boolean;
  /** Optional subdirectory prefix when artifacts are already prefixed relative to a parent root above cleanViewDir. */
  mountSubdirRel?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const {
    cleanViewDir,
    probePatchDir,
    artifacts,
    containerPatches = [],
    tmpRoot,
    isCustomInstaller,
    mountSubdirRel,
    signal,
  } = params;
  const installBatPath = path.join(probePatchDir, 'install_patch.bat');
  const uninstallBatPath = path.join(probePatchDir, 'uninstall_patch.bat');

  assertSafeInstallerBatchFile(installBatPath, 'install_patch.bat');
  assertSafeInstallerBatchFile(uninstallBatPath, 'uninstall_patch.bat');
  if (containerPatches.length > 0 && !isCustomInstaller) {
    assertSafeInstallerBatchFile(path.join(probePatchDir, CONTAINER_PATCH_PS1_NAME), CONTAINER_PATCH_PS1_NAME);
  }

  const installerSandboxDir = path.join(tmpRoot, 'installer_sandbox');
  fs.mkdirSync(installerSandboxDir, { recursive: true });

  const realClean = realpathSafe(cleanViewDir);
  const realPatch = realpathSafe(probePatchDir);
  const realSandbox = realpathSafe(installerSandboxDir);
  const cleanMountPrefix = mountSubdirRel ? toPosix(mountSubdirRel).replace(/\/+$/g, '') : '';

  interface BaselineRecord {
    art: PatchArtifactEntry;
    existedBefore: boolean;
    origSha: string | null;
  }

  interface ContainerBaselineRecord {
    spec: ContainerPatchSpec;
    origSha: string;
    origSize: number;
    sumEntryBytes: number;
  }

  const baselines: BaselineRecord[] = [];
  const seenInstallKeys = new Set<string>();
  for (const art of artifacts) {
    const srcPatchFile = staysInside(realPatch, art.patch_rel);
    if (!safeIsFile(srcPatchFile)) {
      throw new OracleError(`Oracle 1 安装器校验失败：补丁产物不存在 ${art.patch_rel}`);
    }
    const normKey = process.platform === 'win32' ? art.install_rel.toLowerCase() : art.install_rel;
    if (seenInstallKeys.has(normKey)) continue;
    seenInstallKeys.add(normKey);

    const relInClean =
      cleanMountPrefix && hasOracleRelPrefix(art.install_rel, cleanMountPrefix)
        ? stripOracleRelPrefix(art.install_rel, cleanMountPrefix)
        : art.install_rel;
    const origInClean = relInClean ? staysInside(realClean, relInClean) : '';
    const dstInSandbox = staysInside(realSandbox, art.install_rel);
    let existedBefore = false;
    let origSha: string | null = null;

    if (origInClean && safeIsFile(origInClean)) {
      existedBefore = true;
      fs.mkdirSync(path.dirname(dstInSandbox), { recursive: true });
      const origSize = fs.statSync(origInClean).size;
      if (isCustomInstaller || origSize <= INSTALLER_SANDBOX_MAX_DIRECT_COPY_BYTES) {
        // Always copy (never hardlink) so install_patch.bat can never mutate cleanViewDir or workspace files
        fs.copyFileSync(origInClean, dstInSandbox);
        origSha = hashFileSha256(dstInSandbox);
      } else {
        const sentinel = Buffer.from(
          `PAPERCUP_INSTALLER_ROUNDTRIP_SENTINEL:${art.install_rel}:${origSize}\n`,
          'utf8'
        );
        fs.writeFileSync(dstInSandbox, sentinel);
        origSha = sha256Hex(sentinel);
      }
    }

    baselines.push({ art, existedBefore, origSha });
  }

  const containerBaselines: ContainerBaselineRecord[] = [];
  for (const spec of containerPatches) {
    const relInClean =
      cleanMountPrefix && hasOracleRelPrefix(spec.target_rel, cleanMountPrefix)
        ? stripOracleRelPrefix(spec.target_rel, cleanMountPrefix)
        : spec.target_rel;
    const origInClean = relInClean ? staysInside(realClean, relInClean) : '';
    if (!origInClean || !safeIsFile(origInClean)) {
      throw new OracleError(`Oracle 1 安装器校验失败：原始目标容器不存在 ${spec.target_rel}`);
    }
    const dstInSandbox = staysInside(realSandbox, spec.target_rel);
    fs.mkdirSync(path.dirname(dstInSandbox), { recursive: true });
    fs.copyFileSync(origInClean, dstInSandbox);
    const origSize = fs.statSync(dstInSandbox).size;
    const origSha = hashFileSha256(dstInSandbox);
    const sumEntryBytes = spec.entries.reduce((acc, e) => acc + e.bytes, 0);
    containerBaselines.push({ spec, origSha, origSize, sumEntryBytes });
  }

  const backupDir = path.join(realSandbox, '.papercup_backup');
  const assertInstalledAndBackedUp = () => {
    for (const rec of baselines) {
      const dst = staysInside(realSandbox, rec.art.install_rel);
      if (!safeIsFile(dst)) {
        throw new OracleError(`Oracle 1 失败：install_patch.bat 执行后缺少目标文件 ${rec.art.install_rel}`);
      }
      const actualSha = hashFileSha256(dst);
      if (actualSha !== rec.art.sha256.toLowerCase()) {
        throw new OracleError(
          `Oracle 1 失败：install_patch.bat 安装后的文件 ${rec.art.install_rel} SHA-256 不匹配（期望 ${rec.art.sha256.slice(0, 12)}，实际 ${actualSha.slice(0, 12)}）`
        );
      }
      if (rec.art.action === 'replace' && rec.existedBefore && rec.origSha) {
        const bk = staysInside(backupDir, rec.art.install_rel);
        if (!safeIsFile(bk)) {
          throw new OracleError(`Oracle 1 失败：install_patch.bat 未将覆盖文件原版备份至 .papercup_backup/${rec.art.install_rel}`);
        }
        if (hashFileSha256(bk) !== rec.origSha) {
          throw new OracleError(`Oracle 1 失败：.papercup_backup/${rec.art.install_rel} 备份 SHA-256 与原版不一致`);
        }
      }
    }

    if (containerBaselines.length > 0) {
      const allContainerBackups = listContainerBackupFiles(backupDir);
      for (const rec of containerBaselines) {
        const dst = staysInside(realSandbox, rec.spec.target_rel);
        if (!safeIsFile(dst)) {
          throw new OracleError(`Oracle 1 失败：install_patch.bat 执行后目标容器缺失 ${rec.spec.target_rel}`);
        }
        const afterSha = hashFileSha256(dst);
        if (afterSha === rec.origSha) {
          throw new OracleError(`Oracle 1 失败：install_patch.bat 执行后目标容器 ${rec.spec.target_rel} 内容未发生任何变化`);
        }

        // Anti-bloat hard gate: reject full-container .bak copies anywhere in sandbox or .papercup_backup/
        const forbiddenBak = `${dst}.bak`;
        if (fs.existsSync(forbiddenBak)) {
          throw new OracleError(
            `Oracle 1 防体积翻倍门禁拦截：禁止在游戏目录生成整包备份 ${rec.spec.target_rel}.bak；请仅备份被修改的原始条目至 .papercup_backup/${CONTAINER_BACKUP_SUBDIR}/${rec.spec.id}/`
          );
        }
        const forbiddenFullBackup = staysInside(backupDir, rec.spec.target_rel);
        if (fs.existsSync(forbiddenFullBackup)) {
          throw new OracleError(
            `Oracle 1 防体积翻倍门禁拦截：禁止将完整容器复制到 .papercup_backup/${rec.spec.target_rel}；请仅备份变更条目至 .papercup_backup/${CONTAINER_BACKUP_SUBDIR}/${rec.spec.id}/`
          );
        }

        const entryPrefix = `${rec.spec.id}/`;
        const cpBackups = allContainerBackups.filter(
          (f) => f.rel === rec.spec.id || f.rel.toLowerCase().startsWith(entryPrefix.toLowerCase())
        );
        if (cpBackups.length === 0) {
          throw new OracleError(
            `Oracle 1 失败：容器原地修补未在 .papercup_backup/${CONTAINER_BACKUP_SUBDIR}/${rec.spec.id}/ 生成条目级还原备份`
          );
        }
        let cpBackupTotalBytes = 0;
        for (const f of cpBackups) {
          cpBackupTotalBytes += f.bytes;
          if (f.bytes === rec.origSize && hashFileSha256(f.fullPath) === rec.origSha) {
            throw new OracleError(
              `Oracle 1 防体积翻倍门禁拦截：检测到整包克隆备份 .papercup_backup/${CONTAINER_BACKUP_SUBDIR}/${f.rel}（与原容器 ${rec.spec.target_rel} 逐字节相同）；严禁整包备份，请仅备份被替换的原始条目`
            );
          }
        }
        if (rec.origSize >= 1024 * 1024) {
          if (cpBackupTotalBytes >= rec.origSize) {
            throw new OracleError(
              `Oracle 1 防体积翻倍门禁拦截：容器 ${rec.spec.target_rel} 备份总大小（${cpBackupTotalBytes} B）不小于原容器（${rec.origSize} B），违反条目级最小备份原则`
            );
          }
          if (rec.sumEntryBytes < rec.origSize * 0.25 && cpBackupTotalBytes >= rec.origSize * 0.5) {
            throw new OracleError(
              `Oracle 1 防体积翻倍门禁拦截：容器 ${rec.spec.target_rel} 备份总大小（${cpBackupTotalBytes} B）超过原容器体积 50%（${rec.origSize} B），请勿备份未改动资源`
            );
          }
        }
      }
    }
  };
  const assertUninstalledCleanly = () => {
    for (const rec of baselines) {
      const dst = staysInside(realSandbox, rec.art.install_rel);
      if (rec.art.action === 'add' && !rec.existedBefore) {
        if (fs.existsSync(dst)) {
          throw new OracleError(`Oracle 1 失败：uninstall_patch.bat 未移除新增补丁文件 ${rec.art.install_rel}`);
        }
      } else if (rec.art.action === 'replace' && rec.existedBefore && rec.origSha) {
        if (!safeIsFile(dst)) {
          throw new OracleError(`Oracle 1 失败：uninstall_patch.bat 卸载后丢失原版文件 ${rec.art.install_rel}`);
        }
        if (hashFileSha256(dst) !== rec.origSha) {
          throw new OracleError(`Oracle 1 失败：uninstall_patch.bat 还原后的文件 ${rec.art.install_rel} SHA-256 与原版不一致`);
        }
      }
    }
    for (const rec of containerBaselines) {
      const dst = staysInside(realSandbox, rec.spec.target_rel);
      if (!safeIsFile(dst)) {
        throw new OracleError(`Oracle 1 失败：uninstall_patch.bat 卸载后丢失原容器 ${rec.spec.target_rel}`);
      }
      if (hashFileSha256(dst) !== rec.origSha) {
        throw new OracleError(
          `Oracle 1 失败：uninstall_patch.bat 还原后的容器 ${rec.spec.target_rel} SHA-256 与安装前原版不一致`
        );
      }
      const cpBackupDir = path.join(backupDir, CONTAINER_BACKUP_SUBDIR, rec.spec.id);
      if (fs.existsSync(cpBackupDir)) {
        throw new OracleError(
          `Oracle 1 失败：uninstall_patch.bat 未清理容器条目备份目录 .papercup_backup/${CONTAINER_BACKUP_SUBDIR}/${rec.spec.id}`
        );
      }
    }
  };

  if (process.platform === 'win32') {
    const runSandboxBatch = async (batPath: string, batName: string) => {
      try {
        await execFileAsync('cmd.exe', ['/d', '/s', '/c', `""${batPath}" "${realSandbox}""`], {
          cwd: realPatch,
          timeout: 120_000,
          signal,
          windowsHide: true,
          windowsVerbatimArguments: true,
          maxBuffer: 4 * 1024 * 1024,
        });
      } catch (err) {
        const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
        const detail = String(e.stderr?.trim() || e.stdout?.trim() || e.message || '').slice(0, 600);
        throw new OracleError(`Oracle 1 失败：隔离沙箱执行 ${batName} 失败（退出码 ${e.code ?? 1}）${detail ? `：${detail}` : ''}`);
      }
    };
    await runSandboxBatch(installBatPath, 'install_patch.bat');
    assertInstalledAndBackedUp();
    if (containerBaselines.length > 0) {
      // Idempotency check: re-installing must succeed and never overwrite first-touch original entry backups
      await runSandboxBatch(installBatPath, 'install_patch.bat (re-install idempotency)');
      assertInstalledAndBackedUp();
    }
    await runSandboxBatch(uninstallBatPath, 'uninstall_patch.bat');
    assertUninstalledCleanly();
  } else {
    // Non-Windows fallback: verify artifact & container patch apply/idempotent-reapply/restore deterministically
    const applyNonWin = () => {
      for (const rec of baselines) {
        const src = staysInside(realPatch, rec.art.patch_rel);
        const dst = staysInside(realSandbox, rec.art.install_rel);
        if (hashFileSha256(src) !== rec.art.sha256.toLowerCase()) {
          throw new OracleError(`Oracle 1 失败：补丁产物 ${rec.art.patch_rel} SHA-256 不匹配`);
        }
        if (rec.art.action === 'replace' && rec.existedBefore) {
          const bk = staysInside(backupDir, rec.art.install_rel);
          fs.mkdirSync(path.dirname(bk), { recursive: true });
          if (!fs.existsSync(bk)) fs.copyFileSync(dst, bk);
        }
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
      if (containerPatches.length > 0) {
        applyContainerPatchesToDir({
          patchDir: realPatch,
          targetDir: realSandbox,
          containerPatches,
          backupRoot: backupDir,
        });
      }
    };
    applyNonWin();
    assertInstalledAndBackedUp();
    if (containerBaselines.length > 0) {
      applyNonWin();
      assertInstalledAndBackedUp();
    }
    for (const rec of containerBaselines) {
      if (rec.spec.format === 'asar') {
        restoreAsarContainerPatch({
          targetAsarPath: staysInside(realSandbox, rec.spec.target_rel),
          backupRoot: backupDir,
          specId: rec.spec.id,
        });
      }
    }
    for (const rec of baselines) {
      const dst = staysInside(realSandbox, rec.art.install_rel);
      if (rec.art.action === 'add' && !rec.existedBefore) {
        fs.rmSync(dst, { force: true });
      } else if (rec.art.action === 'replace' && rec.existedBefore && rec.origSha) {
        const bk = staysInside(backupDir, rec.art.install_rel);
        fs.copyFileSync(bk, dst);
        fs.rmSync(bk, { force: true });
      }
    }
    assertUninstalledCleanly();
  }
}

export class OracleError extends Error {}

export interface AdapterStaticProbeCheck {
  id: string;
  file: string;
  line: number;
  source: string;
  expectedTarget: string;
  readbackSource: string;
}

export interface SourceEncodingAuditSample {
  id: string;
  file: string;
  line: number;
  source: string;
  reason: string;
}

export interface SourceEncodingAuditResult {
  ok: boolean;
  warnings: string[];
  fffdRows: number;
  mojibakeRows: number;
  samples: SourceEncodingAuditSample[];
}

export interface UiTechnicalKeyAuditSample {
  id: string;
  file: string;
  line: number;
  source: string;
  category: 'prohibit_chars' | 'config_enum' | 'asset_path';
  reason: string;
}

export interface UiTechnicalKeyAuditResult {
  ok: boolean;
  warnings: string[];
  leakedRows: number;
  samples: UiTechnicalKeyAuditSample[];
}

export interface CorpusStructureAuditSample {
  id: string;
  file: string;
  line: number;
  source: string;
  category: 'unbalanced_dialogue_quotes' | 'duplicate_name_explosion';
  reason: string;
}

export interface CorpusStructureAuditResult {
  ok: boolean;
  warnings: string[];
  sayRows: number;
  unbalancedQuoteRows: number;
  unbalancedQuoteRatio: number;
  nameRows: number;
  uniqueNameSources: number;
  uniqueNameRatio: number;
  samples: CorpusStructureAuditSample[];
}

export interface AdapterVerifyStaticResult {
  schema: 1;
  verifiedAt: string;
  adapterName: string;
  engine: string;
  tier: string;
  kind: string;
  ok: boolean;
  usedBackupOriginals: boolean;
  restoredBackupFiles: string[];
  counts: {
    total: number;
    say: number;
    ui: number;
  };
  probes: AdapterStaticProbeCheck[];
  neighborsChecked: number;
  artifactsVerified: number;
  containerPatchesVerified?: number;
  installerRoundtripOk?: boolean;
  digest: string;
  patchWarnings?: string[];
  adapterFilesDigest?: string;
  verifyReportPath: string;
  gameDirRel?: string;
  savedProbePatchDir?: string;
  encodingWarnings?: string[];
  structureWarnings?: string[];
  fontWarnings?: string[];
  uiAuditWarnings?: string[];
  extractMeta?: Record<string, unknown>;
}

export interface ExtractReadinessAuditResult {
  oracle1Verified: boolean;
  encodingWarnings: string[];
  fontWarnings: string[];
  reminders: string[];
}

/**
 * Zero-assumption, non-blocking workspace readiness check run after extraction.
 * Inspects source corpus encoding, bundled/.tft/bitmap-atlas font coverage, and
 * whether an Oracle 1 verification report exists for the active adapter, without
 * imposing any assumption on how patches will be delivered (archive/loose/hook/delta).
 */
export function auditExtractedWorkspaceReadiness(
  workspace: string,
  options: { gameDir?: string; adapterName?: string; homeDir?: string | null } = {}
): ExtractReadinessAuditResult {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const loadedProf = loadProfile(ws);
  const profile = loadedProf.profile ?? { ...defaultFallbackLocalizationProfile(), residueCheck: true };

  const rows = readCorpusRowsFromWorkspaceBuild(ws);
  const encodingWarnings =
    rows.length > 0 ? auditSourceCorpusEncoding(rows, profile.sourceLang).warnings : [];

  let resolvedGameDir = ws;
  if (options.gameDir?.trim()) {
    const candidate = path.isAbsolute(options.gameDir) ? path.resolve(options.gameDir) : path.resolve(ws, options.gameDir);
    if (safeIsDir(candidate)) resolvedGameDir = candidate;
  }
  const emptyProbePatchDir = path.join(wsPaths.tmpDir, '__readiness_empty_probe_dir__');
  const fontWarnings = auditAdapterFontCoverage(resolvedGameDir, emptyProbePatchDir, [], profile.targetLang, { workspaceDir: ws });

  const parsedVerify = readJsonObjectSafe<{ ok?: unknown; adapterName?: unknown }>(wsPaths.adapterVerifyFile);
  const wantedName = options.adapterName?.trim();
  const oracle1Verified = Boolean(
    parsedVerify?.ok === true &&
      (!wantedName || typeof parsedVerify.adapterName !== 'string' || parsedVerify.adapterName.trim() === wantedName)
  );

  const reminders: string[] = [];
  if (/^zh(?:[-_]|$)/i.test(profile.targetLang) && fontWarnings.length > 0) {
    reminders.push(
      '字体与字模提醒：冒烟验证中文出字时必须包含纯简体独有字（如「这/为/们/说/么/个」），严禁仅用与日文字库重合的汉字（如「漆黑一片」）代替字体覆盖检查。'
    );
  }
  if (!oracle1Verified) {
    reminders.push(
      '验证提醒（非阻塞）：标准文件替换类适配器建议运行 `vn_adapter_verify`（Oracle 1）做静默变长回读与字体审计；若采用 Hook DLL 或安装期差分（Delta）等动态注入方案，可跳过静态回读，直接通过带纯简体独有字的 `vn_smoke_test` 实机核验出字。'
    );
  }

  return {
    oracle1Verified,
    encodingWarnings,
    fontWarnings,
    reminders,
  };
}

export interface RuntimeSmokeOracleResult {
  ok: boolean;
  reportPath: string;
  patchManifestPath: string;
  targetExe: string;
  targetArch: 'x86' | 'x64' | 'unknown';
  stepsAdvanced: number;
  durationMs: number;
  screenshotPaths: string[];
  crashSummary: string | null;
  findings: SmokeFinding[];
  report: SmokeReport;
}

const LOW_SCENARIO_MIN_TOTAL_ROWS = 30;
const LOW_SCENARIO_MIN_SAY_ROWS = 10;
const LOW_SCENARIO_MIN_SAY_RATIO = 0.05;
const HARDLINK_MIN_BYTES = 4 * 1024 * 1024;

const VIEW_EXCLUDE_ANY_DEPTH = new Set(['.git', '.hg', '.svn', '.papercup', '.papercup_backup', 'papercup_backup']);
const VIEW_EXCLUDE_TOP = new Set([
  'node_modules', '__pycache__', '.venv', 'venv', 'patch', 'unpacked', 'build', 'work', 'results', 'release', 'backup', 'backups',
]);
const VIEW_EXCLUDE_ROOT_FILES = new Set(['papercup.toml', '补丁说明.md']);
const MUTABLE_EXTS = new Set([
  '.ini', '.cfg', '.conf', '.sav', '.save', '.dat', '.cf', '.log', '.json', '.xml',
  '.toml', '.yaml', '.yml', '.txt', '.csv', '.ks', '.tjs', '.scn', '.rpy', '.rpyc',
  '.db', '.sqlite', '.sqlite3', '.reg', '.env', '.bak',
]);

function hasOracleRelPrefix(rel: string, prefix: string): boolean {
  const cleanPref = toPosix(prefix).replace(/\/+$/g, '');
  if (!cleanPref) return false;
  const cleanRel = toPosix(rel);
  const r = process.platform === 'win32' ? cleanRel.toLowerCase() : cleanRel;
  const p = process.platform === 'win32' ? cleanPref.toLowerCase() : cleanPref;
  return r === p || r.startsWith(`${p}/`);
}

function stripOracleRelPrefix(rel: string, prefix: string): string {
  const cleanPref = toPosix(prefix).replace(/\/+$/g, '');
  const cleanRel = toPosix(rel);
  if (!cleanPref || !hasOracleRelPrefix(cleanRel, cleanPref)) return cleanRel;
  return cleanRel.length === cleanPref.length ? '' : cleanRel.slice(cleanPref.length + 1);
}

function prependOracleRelPrefix(rel: string, prefix: string): string {
  const cleanPref = toPosix(prefix).replace(/\/+$/g, '');
  const cleanRel = toPosix(rel);
  if (!cleanPref || hasOracleRelPrefix(cleanRel, cleanPref)) return cleanRel;
  return `${cleanPref}/${cleanRel}`;
}

function findNestedMatchingFileRel(rootDir: string, targetRel: string, maxDepth = 3): string | null {
  const cleanTarget = toPosix(targetRel);
  if (!cleanTarget) return null;
  const targetParts = cleanTarget.split('/').filter(Boolean);
  if (!targetParts.length) return null;

  const matches: string[] = [];
  const walk = (curAbs: string, curRel: string, depth: number) => {
    if (depth > maxDepth || matches.length > 2) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(curAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of ents) {
      if (!ent.isDirectory()) continue;
      const low = ent.name.toLowerCase();
      if (ent.name.startsWith('.') || VIEW_EXCLUDE_ANY_DEPTH.has(low) || (depth === 1 && VIEW_EXCLUDE_TOP.has(low))) {
        continue;
      }
      const nextAbs = path.join(curAbs, ent.name);
      if (isSymlinkPath(nextAbs)) continue;
      const nextRel = curRel ? `${curRel}/${ent.name}` : ent.name;
      const candAbs = path.join(nextAbs, ...targetParts);
      if (safeIsFile(candAbs)) {
        matches.push(`${nextRel}/${cleanTarget}`);
      } else if (depth < maxDepth) {
        walk(nextAbs, nextRel, depth + 1);
      }
    }
  };
  walk(rootDir, '', 1);
  return matches.length === 1 ? matches[0] : matches[0] ?? null;
}

function stageFile(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  let sizeBytes = 0;
  try {
    sizeBytes = fs.statSync(src).size;
  } catch {
    sizeBytes = 0;
  }
  const ext = path.extname(src).toLowerCase();
  if (sizeBytes >= HARDLINK_MIN_BYTES && ext && !MUTABLE_EXTS.has(ext)) {
    try {
      fs.linkSync(src, dst);
      return;
    } catch {
      // fall back to copy
    }
  }
  fs.copyFileSync(src, dst);
}

function collectBackupFiles(backupDir: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!safeIsDir(backupDir)) return map;
  const realBackup = realpathSafe(backupDir);
  const walk = (cur: string): void => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (isSymlinkPath(full)) continue;
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const rel = toPosix(path.relative(realBackup, full));
        if (rel) map.set(process.platform === 'win32' ? rel.toLowerCase() : rel, full);
      }
    }
  };
  walk(realBackup);
  return map;
}

function buildCleanOriginalGameView(
  sourceGameDir: string,
  destViewDir: string
): { usedBackupOriginals: boolean; restoredBackupFiles: string[] } {
  const realSource = realpathSafe(sourceGameDir);
  const backupDir = path.join(realSource, '.papercup_backup');
  const backupFiles = collectBackupFiles(backupDir);
  const restoredBackupFiles: string[] = [];
  const appliedBackupKeys = new Set<string>();

  const walk = (cur: string, depth: number): void => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (isSymlinkPath(full)) continue;
      const low = ent.name.toLowerCase();
      if (ent.isDirectory()) {
        if (VIEW_EXCLUDE_ANY_DEPTH.has(low)) continue;
        if (depth === 0 && (ent.name.startsWith('.') || VIEW_EXCLUDE_TOP.has(low))) continue;
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        if (low.endsWith('.bak')) continue;
        if (depth === 0 && VIEW_EXCLUDE_ROOT_FILES.has(low)) continue;
        const rel = toPosix(path.relative(realSource, full));
        const key = process.platform === 'win32' ? rel.toLowerCase() : rel;
        const backupSrc = backupFiles.get(key);
        const dst = path.join(destViewDir, rel);
        if (backupSrc) {
          stageFile(backupSrc, dst);
          appliedBackupKeys.add(key);
          restoredBackupFiles.push(rel);
        } else {
          stageFile(full, dst);
        }
      }
    }
  };
  walk(realSource, 0);

  // Also restore any backed-up file missing from live gameDir
  const realBackup = fs.existsSync(backupDir) && !isSymlinkPath(backupDir) ? realpathSafe(backupDir) : '';
  if (realBackup) {
    for (const [key, bSrc] of backupFiles.entries()) {
      if (appliedBackupKeys.has(key)) continue;
      const rel = toPosix(path.relative(realBackup, bSrc));
      if (!rel) continue;
      stageFile(bSrc, path.join(destViewDir, rel));
      restoredBackupFiles.push(rel);
    }
  }

  restoredBackupFiles.sort();
  return {
    usedBackupOriginals: restoredBackupFiles.length > 0,
    restoredBackupFiles,
  };
}

const INLINE_PLACEHOLDER_RE = /⟦(?:CTRL_\d+|\s*_?\d+(?:_\d+)*\s*)⟧|\{[A-Za-z_][A-Za-z0-9_.:-]*\}/g;

function extractProbePreservedTokens(core: string, controlPattern?: string | null): string[] {
  const safeControlPattern = typeof controlPattern === 'string' ? controlPattern : null;
  const controls = extractControls(core, safeControlPattern);
  const tokens = [...controls];
  const inlineMatches = core.match(INLINE_PLACEHOLDER_RE) ?? [];
  for (const tok of inlineMatches) {
    if (!tokens.some((existing) => existing.includes(tok))) {
      tokens.push(tok);
    }
  }
  return tokens;
}

function hasProbeInlineControl(text: string, controlPattern?: string | null): boolean {
  return extractProbePreservedTokens(text, controlPattern).length > 0;
}

function unwrapJaQuotes(text: string): { prefix: string; core: string; suffix: string } {
  for (const [open, close] of [['「', '」'], ['『', '』']] as const) {
    if (text.startsWith(open) && text.endsWith(close) && text.length > 2) {
      return { prefix: open, core: text.slice(1, -1), suffix: close };
    }
  }
  return { prefix: '', core: text, suffix: '' };
}

function isProbeLineBreakToken(tok: string): boolean {
  return tok === '\\n' || tok === '\n' || tok === '\r\n';
}

const PROBE_CONTINUATION_LABELS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'] as const;

function buildProbeContinuationLabel(lineIndex: number): string {
  const suffix = PROBE_CONTINUATION_LABELS[lineIndex - 1] ?? '续';
  return `续行校验${suffix}`;
}

function assembleProbeCoreWithPreservedTokens(
  body: string,
  core: string,
  tokens: readonly string[]
): string {
  if (!tokens.some(isProbeLineBreakToken)) {
    return `${body}${tokens.join('')}`;
  }

  // Map each preserved token sequentially onto `core` so we can distinguish internal
  // line-break tokens (followed by visible non-control text before the next line break)
  // from trailing or blank-line break tokens.
  let cursor = 0;
  const spans: Array<{ tok: string; start: number; end: number }> = [];
  for (const tok of tokens) {
    const found = core.indexOf(tok, cursor);
    if (found >= 0) {
      spans.push({ tok, start: found, end: found + tok.length });
      cursor = found + tok.length;
    } else {
      spans.push({ tok, start: cursor, end: cursor });
    }
  }

  const hasVisibleTextAfterBreak = (breakIdx: number): boolean => {
    let segStart = spans[breakIdx].end;
    let nextBreakIdx = spans.length;
    for (let j = breakIdx + 1; j < spans.length; j++) {
      if (isProbeLineBreakToken(spans[j].tok)) {
        nextBreakIdx = j;
        break;
      }
    }
    const segEnd = nextBreakIdx < spans.length ? spans[nextBreakIdx].start : core.length;
    let visible = '';
    for (let j = breakIdx + 1; j < nextBreakIdx; j++) {
      if (spans[j].start > segStart) {
        visible += core.slice(segStart, spans[j].start);
      }
      segStart = Math.max(segStart, spans[j].end);
    }
    if (segEnd > segStart) {
      visible += core.slice(segStart, segEnd);
    }
    return visible.trim().length > 0;
  };

  let out = body;
  let continuationCount = 0;
  for (let i = 0; i < spans.length; i++) {
    const tok = spans[i].tok;
    out += tok;
    if (isProbeLineBreakToken(tok) && hasVisibleTextAfterBreak(i)) {
      continuationCount += 1;
      out += buildProbeContinuationLabel(continuationCount);
    }
  }
  return out;
}

export function buildDeterministicProbeTarget(
  source: string,
  index: number,
  controlPattern?: string | null
): string {
  const safeControlPattern = typeof controlPattern === 'string' ? controlPattern : null;
  let bracketMarkerConflicts = false;
  if (safeControlPattern?.trim()) {
    try { bracketMarkerConflicts = new RegExp(safeControlPattern).test('【PCUP】'); } catch { /* ignore */ }
  }
  const marker = bracketMarkerConflicts ? 'PCUP ' : '【PCUP】';
  const templates = [
    `${marker}中文探针一：变长写回与重提取一致性校验测试`,
    `${marker}中文探针二：确认多段译文写回后长度变化不截断且相邻行不受影响`,
    `${marker}中文探针三：第三句边界长度探测样本`,
  ];
  const { prefix, core, suffix } = unwrapJaQuotes(source);
  const preservedTokens = extractProbePreservedTokens(core, controlPattern);
  const body = templates[index % templates.length];
  let candidate = `${prefix}${assembleProbeCoreWithPreservedTokens(body, core, preservedTokens)}${suffix}`;
  if (candidate === source || candidate.length === source.length) {
    candidate = `${prefix}${assembleProbeCoreWithPreservedTokens(`${body}（变长${index + 1}）`, core, preservedTokens)}${suffix}`;
  }
  return candidate;
}

/**
 * Aligns a user/Agent-supplied probe translation's control tokens with `source` so
 * pre-translation smoke probes never fail deterministic control-token QA due to escaped `\n`
 * or inline ruby/tag mismatches. Returns `target` untouched when control sequences already match.
 */
export function ensureProbeTargetControlParity(
  source: string,
  target: string,
  controlPattern?: string | null
): string {
  const safeControlPattern = typeof controlPattern === 'string' ? controlPattern : null;
  const srcControls = extractControls(source, safeControlPattern);
  const tgtControls = extractControls(target, safeControlPattern);
  const matches = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((tok, idx) => tok === b[idx]);
  if (matches(srcControls, tgtControls)) {
    return target;
  }

  // Common case: source uses literal `\\n` tokens while caller passed actual newline chars `\n`.
  let normalized = target;
  if (srcControls.includes('\\n') && normalized.includes('\n')) {
    normalized = normalized.replace(/\r?\n/g, '\\n');
    if (matches(srcControls, extractControls(normalized, safeControlPattern))) {
      return normalized;
    }
  }

  // Strip existing control tokens from target and re-append exact source controls in order
  // (preserving outer Japanese quote wrappers when present).
  let stripped = normalized;
  for (const tok of extractControls(normalized, safeControlPattern)) {
    const idx = stripped.indexOf(tok);
    if (idx >= 0) {
      stripped = stripped.slice(0, idx) + stripped.slice(idx + tok.length);
    }
  }
  stripped = stripped.replace(/\r?\n/g, '').trim() || '中文探针测试';
  const tail = srcControls.join('');
  if (stripped.startsWith('「') && stripped.endsWith('」') && stripped.length > 2 && source.startsWith('「') && source.endsWith('」')) {
    return `「${stripped.slice(1, -1)}${tail}」`;
  }
  if (stripped.startsWith('『') && stripped.endsWith('』') && stripped.length > 2 && source.startsWith('『') && source.endsWith('』')) {
    return `『${stripped.slice(1, -1)}${tail}』`;
  }
  return `${stripped}${tail}`;
}

const NON_SAY_PRIORITY_KINDS = new Set(['name', 'choice', 'ui', 'button', 'menu']);

/**
 * Select diverse representative probe rows for Oracle 1:
 *   - Slot 1: clean `say` row (no inline controls/placeholders) if available
 *   - Slot 2: `say` row containing inline controls/placeholders (to catch adapters stripping them), else clean `say`
 *   - Slot 3: non-`say` row (`name` / `choice` / `ui` / `button` / `menu` / `system`) if present, else fallback
 */
export function pickRepresentativeProbeRows(
  rows: readonly AdapterCorpusRow[],
  maxRows = 3,
  controlPattern?: string | null,
  rowOwners?: Readonly<Record<string, AdapterRowOwner>>
): AdapterCorpusRow[] {
  if (maxRows <= 0 || rows.length === 0) return [];

  const nonConfig = rows.filter((r) => !isNonDialogueConfigPath(r.file));
  const basePool = nonConfig.length > 0 ? nonConfig : rows;

  const isClean = (s: string): boolean =>
    !/[\r\n]/.test(s) && !/[\[\]<>⟦⟧{}]/.test(s) && !hasProbeInlineControl(s, controlPattern);

  const lengthBonus = (s: string): number => {
    if (/^[「『]/.test(s) || s.length >= 8) return 20;
    if (s.length >= 4) return 10;
    return 0;
  };

  const indexed = basePool.map((row, idx) => ({ row, idx }));
  const rankBy = (items: typeof indexed, scoreFn: (row: AdapterCorpusRow, trimmed: string) => number) =>
    items
      .map((item) => ({ ...item, score: scoreFn(item.row, item.row.source.trim()) }))
      .sort((a, b) => b.score - a.score || a.idx - b.idx);

  const sayItems = indexed.filter((item) => item.row.kind === 'say');
  const rankedCleanSay = rankBy(sayItems, (_r, s) => (isClean(s) ? 30 : 0) + lengthBonus(s));
  const rankedControlSay = rankBy(
    sayItems.filter((item) => hasProbeInlineControl(item.row.source, controlPattern)),
    (_r, s) => extractProbePreservedTokens(s, controlPattern).length * 10 + lengthBonus(s)
  );
  const rankedNonSay = rankBy(
    indexed.filter((item) => item.row.kind !== 'say'),
    (r, s) => (NON_SAY_PRIORITY_KINDS.has(r.kind) ? 20 : 0) + (isClean(s) ? 15 : 0) + (s.length >= 4 ? 10 : 0)
  );
  const rankedFallback = rankBy(
    indexed,
    (r, s) => (r.kind === 'say' ? 100 : 0) + (isClean(s) ? 30 : 0) + lengthBonus(s)
  );

  const selected: AdapterCorpusRow[] = [];
  const seenIds = new Set<string>();
  const pushFirstFrom = (candidates: ReadonlyArray<{ row: AdapterCorpusRow }>): boolean => {
    for (const cand of candidates) {
      if (selected.length >= maxRows) return false;
      if (seenIds.has(cand.row.id)) continue;
      seenIds.add(cand.row.id);
      selected.push(cand.row);
      return true;
    }
    return false;
  };

  // Slot 1: clean `say` row (fallback to any `say` / any row)
  if (selected.length < maxRows) {
    if (!pushFirstFrom(rankedCleanSay)) {
      pushFirstFrom(rankedFallback);
    }
  }

  // Slot 2: `say` row containing inline controls/placeholders (fallback to clean/any `say`)
  if (selected.length < maxRows) {
    if (!pushFirstFrom(rankedControlSay)) {
      pushFirstFrom(rankedCleanSay);
    }
  }

  // Slot 3: non-`say` row (`name` / `choice` / `ui` / etc.) if present, else fallback
  if (selected.length < maxRows) {
    if (!pushFirstFrom(rankedNonSay)) {
      pushFirstFrom(rankedFallback);
    }
  }

  // Fill any extra slots if maxRows > 3
  while (selected.length < maxRows) {
    if (!pushFirstFrom(rankedFallback)) break;
  }

  // For composed (`extends`) adapters, ensure at least 1 Base-owned row AND 1 Extension-owned row
  // are probed whenever both layers exist in the corpus.
  if (rowOwners && maxRows >= 2 && selected.length > 0) {
    const ownerOf = (row: AdapterCorpusRow): AdapterRowOwner | undefined => rowOwners[row.id];
    const ensureOwnerPresent = (wantedOwner: AdapterRowOwner): void => {
      if (selected.some((r) => ownerOf(r) === wantedOwner)) return;
      const pickBestForOwner = (): AdapterCorpusRow | undefined => {
        for (const list of [rankedCleanSay, rankedControlSay, rankedNonSay, rankedFallback]) {
          const hit = list.find((c) => !seenIds.has(c.row.id) && ownerOf(c.row) === wantedOwner);
          if (hit) return hit.row;
        }
        return rows.find((r) => !seenIds.has(r.id) && ownerOf(r) === wantedOwner);
      };
      const candidate = pickBestForOwner();
      if (!candidate) return;
      if (selected.length < maxRows) {
        seenIds.add(candidate.id);
        selected.push(candidate);
        return;
      }
      // Replace the last slot whose owner already appears more than once (fallback: last slot)
      const ownerCounts = new Map<string, number>();
      for (const r of selected) {
        const key = ownerOf(r) ?? 'unknown';
        ownerCounts.set(key, (ownerCounts.get(key) ?? 0) + 1);
      }
      let replaceIdx = selected.length - 1;
      for (let i = selected.length - 1; i >= 0; i--) {
        const key = ownerOf(selected[i]) ?? 'unknown';
        if ((ownerCounts.get(key) ?? 0) > 1) {
          replaceIdx = i;
          break;
        }
      }
      seenIds.delete(selected[replaceIdx].id);
      selected[replaceIdx] = candidate;
      seenIds.add(candidate.id);
    };
    ensureOwnerPresent('base');
    ensureOwnerPresent('extension');
  }

  return selected;
}

function overlayPatchIntoSandbox(
  patchDir: string,
  sandboxDir: string,
  artifacts: readonly PatchArtifactEntry[]
): void {
  const realPatch = realpathSafe(patchDir);
  const realSandbox = realpathSafe(sandboxDir);
  for (const art of artifacts) {
    const src = staysInside(realPatch, art.patch_rel);
    const dst = staysInside(realSandbox, art.install_rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (fs.existsSync(dst)) {
      // Unlink hardlink before replacing so cleanViewDir is never mutated
      fs.unlinkSync(dst);
    }
    fs.copyFileSync(src, dst);
  }
}

function copyDirectoryTree(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const full = path.join(srcDir, ent.name);
    if (isSymlinkPath(full)) continue;
    const out = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyDirectoryTree(full, out);
    } else if (ent.isFile()) {
      fs.copyFileSync(full, out);
    }
  }
}

function readCorpusRowsFromWorkspaceBuild(ws: string): AdapterCorpusRow[] {
  const wsPaths = resolveWorkspacePaths(ws);
  const rows: AdapterCorpusRow[] = [];
  for (const track of ['scenario', 'ui'] as const) {
    for (const obj of readJsonlRecords(wsPaths.buildTrackFile(track))) {
      rows.push({
        ...obj,
        id: String(obj.id || ''),
        file: String(obj.file || ''),
        line: Number(obj.line || 1),
        scene: String(obj.scene || ''),
        speaker: String(obj.speaker || ''),
        kind: String(obj.kind || 'system'),
        source: String(obj.source || ''),
        track,
      });
    }
  }
  return rows;
}

let cachedCp932AsGbkFingerprint: Set<string> | null = null;

/**
 * Mathematically derive the set of non-JIS rare CJK characters produced when
 * Shift-JIS lead-byte 0x81 (punctuation/brackets 0x40..0x7E & 0x80..0x9F, excluding 0x7F)
 * is mis-decoded as GBK, strictly excluding every character valid in JIS X 0208 (Shift-JIS).
 */
function getCp932AsGbkFingerprintSet(): Set<string> {
  if (cachedCp932AsGbkFingerprint) return cachedCp932AsGbkFingerprint;
  const result = new Set<string>();
  const jisX0208Chars = new Set<string>([
    '両', '万', '丈', '三', '上', '下', '不', '与', '世', '中', '人',
    '丗', '並', '丱', '丼', '乂', '乕', '乗', '乢', '亀', '亂', '亅', '亊',
  ]);
  try {
    const sjisDec = new TextDecoder('shift_jis', { fatal: true });
    for (let c1 = 0x81; c1 <= 0xfc; c1++) {
      if (c1 >= 0xa0 && c1 <= 0xdf) continue;
      for (let c2 = 0x40; c2 <= 0xfc; c2++) {
        if (c2 === 0x7f) continue;
        try {
          const ch = sjisDec.decode(Uint8Array.from([c1, c2]));
          if (ch.length === 1 && ch !== '\uFFFD') {
            jisX0208Chars.add(ch);
          }
        } catch {
          // unmapped SJIS byte pair
        }
      }
    }
    const gbkDec = new TextDecoder('gbk');
    for (let b = 0x40; b <= 0x9f; b++) {
      if (b === 0x7f) continue;
      const decoded = gbkDec.decode(Uint8Array.from([0x81, b]));
      if (decoded.length === 1 && decoded !== '\uFFFD' && !jisX0208Chars.has(decoded)) {
        result.add(decoded);
      }
    }
  } catch {
    // Fallback explicit non-JIS set if runtime lacks TextDecoder('shift_jis'/'gbk')
    for (const ch of '丂丄丅丆丏丒丟丠丣丩丮丯丳丵丷乀乁乄乆乊乑乚乛乣乤乥乧乨乪乫乬乭乮乯乲乴乵乶乷乸乹乺乻乼乽乿亁亃亄亇亐亖亗亝亣亪亯亱亴亷亸亹') {
      if (!jisX0208Chars.has(ch)) result.add(ch);
    }
  }
  // Ensure core known CP932-as-GBK non-JIS markers (when not in JIS X 0208) are present
  for (const ch of '丂丠乧乽乿乶乷乸乹乺乻乼乨乫乬乭乮乯乲乴乵亁亃亄亇亐亖亝亣亪亯亰亱亴亶亷亸亹') {
    if (!jisX0208Chars.has(ch)) result.add(ch);
  }
  cachedCp932AsGbkFingerprint = result;
  return result;
}

/**
 * Audit extracted Pass-1 original source corpus for decoding corruption:
 *   1) Universal U+FFFD replacement character rate
 *   2) Japanese (`ja*`) Shift-JIS (CP932) mis-decoded as GBK statistical fingerprint
 */
export function auditSourceCorpusEncoding(
  rows: readonly AdapterCorpusRow[],
  sourceLang = 'ja'
): SourceEncodingAuditResult {
  const samples: SourceEncodingAuditSample[] = [];
  const sampleIds = new Set<string>();
  const pushSample = (row: AdapterCorpusRow, reason: string) => {
    if (samples.length >= 5 || sampleIds.has(row.id)) return;
    sampleIds.add(row.id);
    samples.push({
      id: row.id,
      file: row.file,
      line: row.line,
      source: row.source.slice(0, 120),
      reason,
    });
  };

  let fffdRows = 0;
  for (const row of rows) {
    if (row.source.includes('\uFFFD')) {
      fffdRows += 1;
      pushSample(row, '包含 U+FFFD 解码替换符 ()');
    }
  }

  const fffdTriggered =
    rows.length > 0 &&
    (fffdRows >= 3 || fffdRows / rows.length >= 0.005 || (rows.length < 20 && fffdRows >= 1));

  let mojibakeRows = 0;
  let multiHitRows = 0;
  const isJapanese = /^ja(?:\b|[-_])/i.test((sourceLang || '').trim());
  const targetPool = rows.filter((r) => r.kind === 'say' || r.kind === 'name');

  if (isJapanese && rows.length > 0) {
    const fpSet = getCp932AsGbkFingerprintSet();
    const targetIds = new Set(targetPool.map((r) => r.id));
    for (const row of rows) {
      let hits = 0;
      let adjacentPair = false;
      let prevHit = false;
      for (const ch of row.source) {
        if (fpSet.has(ch)) {
          hits += 1;
          if (prevHit) adjacentPair = true;
          prevHit = true;
        } else {
          prevHit = false;
        }
      }
      const isMulti = adjacentPair || hits >= 2;
      if ((targetIds.has(row.id) && hits >= 1) || isMulti) {
        mojibakeRows += 1;
        if (isMulti) multiHitRows += 1;
        pushSample(row, '疑似 Shift-JIS (CP932) 被误按 GBK 解码');
      }
    }
  }

  const mojibakeTriggered =
    isJapanese &&
    mojibakeRows >= 3 &&
    (mojibakeRows / Math.max(1, targetPool.length) >= 0.005 || multiHitRows >= 2);

  const warnings: string[] = [];
  if (fffdTriggered) {
    warnings.push(
      `原版语料解码异常：共 ${fffdRows}/${rows.length} 行包含 U+FFFD 替换符（），说明 extract 使用了错误的源编码。`
    );
  }
  if (mojibakeTriggered) {
    warnings.push(
      `原版日语语料疑似将 Shift-JIS (CP932) 误按 GBK 解码：命中 ${mojibakeRows} 行非 JIS 生僻特征字符（如 丂/乵/乶/乭）。`
    );
  }

  return {
    ok: warnings.length === 0,
    warnings,
    fffdRows,
    mojibakeRows,
    samples,
  };
}

const CONFIG_ENUM_LITERAL_RE = /^(?:none|auto|true|false|on|off)$/i;
const RAW_ASSET_PATH_RE =
  /^[A-Za-z0-9_./\\:@()-]+(?:\s[A-Za-z0-9_.-]+)*\.(?:ttf|otf|ttc|png|lua|ini|cfg|toml|json|dll|ogg|wav|bmp|jpg|jpeg|webp)$/i;
const CONFIG_KEY_KEYWORD_RE =
  /(?:^|[.:/_-])(?:cfg|config|conf|ini|opt|options|setting|settings|param|params|flag|flags|env|debug|kinsoku|prohibit|indent|shader|render|alpha|blend|align|charset|encoding|codepage|fullscreen|windowed|vsync|fps|enable|disable|mode|type|style|shadow|outline|antialias|volume|speed)(?:$|[.:/_-])/i;
const SCRIPT_EXT_SUFFIX_RE = /\.(?:txt|ks|tjs|scn|rpy|lua|gdat|dat|bin)$/i;

function isConfigLikeIdentifier(rawId: string): boolean {
  const trimmed = (rawId || '').trim();
  if (!trimmed) return false;
  const stripped = trimmed.replace(/(?::\d+|#\d+)$/, '');
  if (!stripped) return false;
  if (CONFIG_KEY_KEYWORD_RE.test(stripped)) return true;
  if (
    /^(?:\[[^\]]+\]\.)?[A-Za-z][A-Za-z0-9_]*\.[A-Za-z0-9_]+$/.test(stripped) &&
    !SCRIPT_EXT_SUFFIX_RE.test(stripped)
  ) {
    return true;
  }
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(stripped)) return true;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(stripped)) return true;
  return false;
}

function isProhibitOrPunctuationLeak(trimmed: string): boolean {
  const chars = [...trimmed];
  if (chars.length < 6) return false;
  if (/[\u4E00-\u9FFF\u3400-\u4DBF]/.test(trimmed)) return false;
  if (/[A-Za-z0-9]/.test(trimmed)) return false;

  const punctCount = (trimmed.match(/[\p{P}\p{S}]/gu) ?? []).length;
  const remaining = trimmed.replace(
    /[\p{P}\p{S}\sぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶーヽヾゝゞ〃仝々〆〇]/gu,
    ''
  );
  if (remaining.length === 0) return true;
  return punctCount >= 3 && remaining.length <= 2;
}

/**
 * Audit `track === 'ui'` rows for leaked engine configuration strings:
 *   1) Prohibit/indent/punctuation-only strings (length >= 6)
 *   2) Config enum literals (`none`/`auto`/`true`/`false`/`on`/`off`) paired with config-like IDs/files
 *   3) Raw asset paths (`.ttf`, `.otf`, `.ttc`, `.png`, `.lua`, `.ini`, etc.)
 */
export function auditUiTechnicalKeyLeakage(rows: readonly AdapterCorpusRow[]): UiTechnicalKeyAuditResult {
  const samples: UiTechnicalKeyAuditSample[] = [];
  const sampleIds = new Set<string>();
  const categoryCounts: Record<UiTechnicalKeyAuditSample['category'], number> = {
    prohibit_chars: 0,
    config_enum: 0,
    asset_path: 0,
  };
  let leakedRows = 0;

  const recordLeak = (
    row: AdapterCorpusRow,
    category: UiTechnicalKeyAuditSample['category'],
    reason: string
  ) => {
    leakedRows += 1;
    categoryCounts[category] += 1;
    if (samples.length < 10 && !sampleIds.has(row.id)) {
      sampleIds.add(row.id);
      samples.push({
        id: row.id,
        file: row.file,
        line: row.line,
        source: row.source.slice(0, 120),
        category,
        reason,
      });
    }
  };

  for (const row of rows) {
    const track = row.track || (row.kind === 'say' ? 'scenario' : 'ui');
    if (track !== 'ui') continue;

    const trimmed = row.source.trim();
    if (!trimmed) continue;

    if (isProhibitOrPunctuationLeak(trimmed)) {
      recordLeak(row, 'prohibit_chars', '疑似引擎禁则/标点/缩进配置串误入 UI 轨道');
      continue;
    }

    if (
      CONFIG_ENUM_LITERAL_RE.test(trimmed) &&
      (isNonDialogueConfigPath(row.file) || isConfigLikeIdentifier(row.id) || isConfigLikeIdentifier(row.scene || ''))
    ) {
      recordLeak(row, 'config_enum', `疑似引擎配置枚举值 "${trimmed}" 误入 UI 轨道`);
      continue;
    }

    if (trimmed.length <= 160 && RAW_ASSET_PATH_RE.test(trimmed)) {
      recordLeak(row, 'asset_path', `疑似资源文件路径 "${trimmed}" 误入 UI 轨道`);
    }
  }

  const warnings: string[] = [];
  const warningSpecs: Array<[UiTechnicalKeyAuditSample['category'], (s: UiTechnicalKeyAuditSample) => string, (n: number, str: string) => string]> = [
    ['prohibit_chars', (s) => `${s.id} (${s.source.slice(0, 24)})`, (n, str) => `UI 轨道疑漏出 ${n} 条禁则/纯标点假名配置串（样本：${str}），请检查 extract 是否误提取了引擎排版配置。`],
    ['config_enum', (s) => `${s.id}=${s.source}`, (n, str) => `UI 轨道疑漏出 ${n} 条配置枚举字面量（样本：${str}），请过滤配置文件或技术键。`],
    ['asset_path', (s) => `${s.id} (${s.source})`, (n, str) => `UI 轨道疑漏出 ${n} 条原始资源文件路径（样本：${str}），翻译这些路径会导致资源加载失败。`],
  ];
  for (const [cat, fmtSample, fmtMsg] of warningSpecs) {
    if (categoryCounts[cat] > 0) {
      const sampleStr = samples.filter((s) => s.category === cat).slice(0, 3).map(fmtSample).join('、');
      warnings.push(fmtMsg(categoryCounts[cat], sampleStr));
    }
  }

  return {
    ok: warnings.length === 0,
    warnings,
    leakedRows,
    samples,
  };
}

const STRUCTURE_MIN_SAY_ROWS = 50;
const STRUCTURE_MIN_UNBALANCED_QUOTES = 10;
const STRUCTURE_MAX_UNBALANCED_RATIO = 0.05;
const STRUCTURE_MIN_NAME_ROWS = 100;
const STRUCTURE_MAX_UNIQUE_NAME_RATIO = 0.15;

function hasUnbalancedJapaneseQuote(trimmed: string): boolean {
  if (!trimmed) return false;
  return (
    (trimmed.startsWith('「') && !trimmed.includes('」')) ||
    (trimmed.endsWith('」') && !trimmed.includes('「')) ||
    (trimmed.startsWith('『') && !trimmed.includes('』')) ||
    (trimmed.endsWith('』') && !trimmed.includes('『'))
  );
}

/**
 * Audit extracted corpus structural quality for common AST/block extraction defects:
 *   1) Unmerged dialogue fragmentation (inline tags like ruby/font/wait splitting a single quote into partial `say` rows)
 *   2) Duplicate `name` row explosion (emitting one `kind="name"` row per spoken line instead of `say.speaker` or deduplication)
 */
export function auditCorpusStructureQuality(
  rows: readonly AdapterCorpusRow[]
): CorpusStructureAuditResult {
  const warnings: string[] = [];
  const samples: CorpusStructureAuditSample[] = [];
  const sayRowsList = rows.filter((r) => r.kind === 'say');
  const unbalancedMatches: AdapterCorpusRow[] = [];

  for (const row of sayRowsList) {
    const trimmed = String(row.source ?? '').trim();
    if (hasUnbalancedJapaneseQuote(trimmed)) {
      unbalancedMatches.push(row);
    }
  }

  const sayRows = sayRowsList.length;
  const unbalancedQuoteRows = unbalancedMatches.length;
  const unbalancedQuoteRatio = sayRows > 0 ? unbalancedQuoteRows / sayRows : 0;

  if (
    sayRows >= STRUCTURE_MIN_SAY_ROWS &&
    unbalancedQuoteRows >= STRUCTURE_MIN_UNBALANCED_QUOTES &&
    unbalancedQuoteRatio >= STRUCTURE_MAX_UNBALANCED_RATIO
  ) {
    const pct = (unbalancedQuoteRatio * 100).toFixed(1);
    for (const row of unbalancedMatches.slice(0, 6)) {
      samples.push({
        id: row.id,
        file: row.file,
        line: row.line,
        source: row.source.slice(0, 120),
        category: 'unbalanced_dialogue_quotes',
        reason: '对话引语开闭括号不成对，疑似行内标签（ruby/font/wait/换行）把单句对白拆碎',
      });
    }
    warnings.push(
      `检测到疑似未合并的碎句对白拆行（unbalanced_dialogue_quotes=${unbalancedQuoteRows}/${sayRows}，占比 ${pct}% >= 5.0%）：大量 kind="say" 行以「/『 开头却无闭合或以 」/』 结尾却无开头，通常是因为行内 ruby/font/wait/rt2 等控制标签将整句对白切分成了多条独立条目。请在脚本块级抽取阶段拼接完整段内文本后再输出单条 say（内联标注按规范保留或剥除），不要逐段产出残片行。`
    );
  }

  const nameRowsList = rows.filter((r) => r.kind === 'name');
  const nameCounts = new Map<string, { count: number; firstRow: AdapterCorpusRow }>();
  for (const row of nameRowsList) {
    const key = String(row.source ?? '').trim();
    if (!key) continue;
    const prev = nameCounts.get(key);
    if (prev) {
      prev.count += 1;
    } else {
      nameCounts.set(key, { count: 1, firstRow: row });
    }
  }

  const nameRows = nameRowsList.length;
  const uniqueNameSources = nameCounts.size;
  const uniqueNameRatio = nameRows > 0 ? uniqueNameSources / nameRows : 1;

  if (nameRows >= STRUCTURE_MIN_NAME_ROWS && uniqueNameRatio <= STRUCTURE_MAX_UNIQUE_NAME_RATIO) {
    const topDupes = [...nameCounts.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 4);
    for (const [speakerText, info] of topDupes) {
      samples.push({
        id: info.firstRow.id,
        file: info.firstRow.file,
        line: info.firstRow.line,
        source: speakerText.slice(0, 120),
        category: 'duplicate_name_explosion',
        reason: `重复出现 ${info.count} 次的 kind="name" 说话人条`,
      });
    }
    const pct = (uniqueNameRatio * 100).toFixed(1);
    const dupeDesc = topDupes.map(([name, info]) => `「${name}」×${info.count}`).join('、');
    warnings.push(
      `检测到说话人条目重复膨胀（name=${nameRows} 行仅含 ${uniqueNameSources} 个唯一角色名，去重率 ${pct}% <= 15.0%；高频样本：${dupeDesc}）：请改用 kind="say" 行的 speaker 字段关联角色名（或按唯一角色名去重输出后再于 build_patch 回填各处引用），严禁为每句对白重复产出冗余的 kind="name" 语料行。`
    );
  }

  return {
    ok: warnings.length === 0,
    warnings,
    sayRows,
    unbalancedQuoteRows,
    unbalancedQuoteRatio,
    nameRows,
    uniqueNameSources,
    uniqueNameRatio,
    samples,
  };
}

function stripTomlSection(tomlText: string, sectionHeader: string): string {
  const lines = tomlText.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[[^\]]+\]$/.test(trimmed)) {
      skipping = trimmed.toLowerCase() === sectionHeader.toLowerCase();
      if (skipping) continue;
    }
    if (!skipping) kept.push(line);
  }
  return kept.join('\n').trim();
}

function stageLocalizationConfigForOracleView(sourceWs: string, targetViewDir: string): void {
  const srcPaths = resolveWorkspacePaths(sourceWs);
  const dstPaths = resolveWorkspacePaths(targetViewDir);
  const loaded = loadProfile(sourceWs);
  const srcLang = loaded.profile?.sourceLang || 'ja';
  const tgtLang = loaded.profile?.targetLang || 'zh-CN';
  const pov = loaded.profile?.narrativePov || 'third';

  let otherToml = '';
  if (!isSymlinkPath(srcPaths.papercupTomlFile) && fs.existsSync(srcPaths.papercupTomlFile) && fs.statSync(srcPaths.papercupTomlFile).isFile()) {
    otherToml = stripTomlSection(fs.readFileSync(srcPaths.papercupTomlFile, 'utf8'), '[vn.localization]');
  }

  const probeToml = [
    '[vn.localization]',
    `narrative_pov = ${JSON.stringify(pov)}`,
    `source_lang = ${JSON.stringify(srcLang)}`,
    `target_lang = ${JSON.stringify(tgtLang)}`,
    'max_len_ratio = 0',
    'max_len_abs = 0',
    'require_glossary = false',
    'residue_check = false',
    '',
    ...(otherToml ? [otherToml, ''] : []),
  ].join('\n');

  fs.writeFileSync(dstPaths.papercupTomlFile, probeToml, 'utf8');
}

function stageLegacySkillForOracleDir(
  sourceWs: string,
  sourceHomeDir: string | null | undefined,
  adapter: ResolvedGameAdapter,
  targetDir: string,
  oracleHomeDir: string
): void {
  if (adapter.kind !== 'legacy_skill' || !adapter.legacySkill) return;
  const skillName = adapter.legacySkill.skillName;
  if (adapter.tier === 'workspace') {
    const dstSkill = path.join(targetDir, '.papercup', 'skills', skillName);
    copyDirectoryTree(adapter.directory, dstSkill);
  } else if (adapter.tier === 'global') {
    const dstSkill = path.join(oracleHomeDir, 'skills', skillName);
    copyDirectoryTree(adapter.directory, dstSkill);
    if (sourceHomeDir) {
      const srcEngineDir = path.join(path.resolve(sourceHomeDir), 'engines', adapter.engine);
      if (!isSymlinkPath(srcEngineDir) && fs.existsSync(srcEngineDir) && fs.statSync(srcEngineDir).isDirectory()) {
        copyDirectoryTree(srcEngineDir, path.join(oracleHomeDir, 'engines', adapter.engine));
      }
    }
  }
  const harnessJson = loadProjectHarnessEngineJson(sourceWs, sourceHomeDir ?? null);
  if (harnessJson) {
    const dstHarnessDir = projectHarnessDir(targetDir, oracleHomeDir);
    fs.mkdirSync(dstHarnessDir, { recursive: true });
    fs.writeFileSync(path.join(dstHarnessDir, 'engine.json'), JSON.stringify(harnessJson, null, 2) + '\n', 'utf8');
  }
}

/**
 * Oracle 1: Static roundtrip & corpus sanity verifier for v2 (and bridged) GameAdapters.
 */
/**
 * Computes a deterministic SHA-256 digest of all non-cache source files inside an adapter directory
 * so post-verification edits to adapter scripts invalidate stale Oracle 1 records.
 */
export function computeAdapterDirectoryFilesDigest(adapterDir: string): string {
  const hash = crypto.createHash('sha256');
  const root = path.resolve(adapterDir);
  if (isSymlinkPath(root) || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return hash.update('missing').digest('hex');
  }
  const files: string[] = [];
  const walk = (cur: string) => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === '__pycache__' || ent.name === '.git' || ent.name === '.DS_Store') continue;
      const full = path.join(cur, ent.name);
      if (isSymlinkPath(full)) continue;
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        if (/\.py[co]$/i.test(ent.name)) continue;
        files.push(full);
      }
    }
  };
  walk(root);
  files.sort((a, b) => path.relative(root, a).replace(/\\/g, '/').localeCompare(path.relative(root, b).replace(/\\/g, '/')));
  for (const f of files) {
    const rel = path.relative(root, f).replace(/\\/g, '/');
    hash.update(rel, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(fs.readFileSync(f));
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

export async function verifyAdapterStatic(
  workspace: string,
  adapter: ResolvedGameAdapter,
  options: {
    gameDir?: string;
    confirmLowScenarioCoverage?: boolean;
    confirmEncodingAnomaly?: boolean;
    confirmCorpusStructure?: boolean;
    saveProbePatch?: boolean;
    homeDir?: string | null;
    repoAdaptersDir?: string | null;
    signal?: AbortSignal;
  } = {}
): Promise<AdapterVerifyStaticResult> {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const sourceGameDir = options.gameDir ? path.resolve(ws, options.gameDir) : ws;
  if (!safeIsDir(sourceGameDir)) {
    throw new OracleError(`游戏目录不存在或是符号链接：${sourceGameDir}`);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papercup-oracle1-'));
  const oracleHomeDir = path.join(tmpRoot, 'oracle_home');
  const oracleWorkspaceDir = path.join(tmpRoot, 'oracle_ws');
  const cleanViewDir = path.join(tmpRoot, 'clean_game');
  const sandboxDir = path.join(tmpRoot, 'sandbox_game');
  const probePatchDir = path.join(tmpRoot, 'probe_patch');
  const origCorpusPath = path.join(tmpRoot, 'orig_corpus.jsonl');
  const probeJsonlPath = path.join(tmpRoot, 'probe.jsonl');
  const reCorpusPath = path.join(tmpRoot, 're_corpus.jsonl');

  try {
    fs.mkdirSync(oracleHomeDir, { recursive: true });
    fs.mkdirSync(oracleWorkspaceDir, { recursive: true });
    fs.mkdirSync(cleanViewDir, { recursive: true });
    const backupInfo = buildCleanOriginalGameView(sourceGameDir, cleanViewDir);
    if (adapter.kind === 'legacy_skill') {
      stageLegacySkillForOracleDir(ws, options.homeDir, adapter, cleanViewDir, oracleHomeDir);
    }

    const isComposedV2 = adapter.kind === 'v2' && Boolean(adapter.manifest?.extends);
    let pass1Owners: Record<string, AdapterRowOwner> | undefined;
    let resolvedBaseAdapter: ResolvedGameAdapter | undefined;
    let pass1ExtractMeta: Record<string, unknown> | undefined;

    const extractFromDir = async (
      targetDir: string,
      outJsonl: string,
      extraEnv: Record<string, string>,
      captureComposition = false
    ): Promise<AdapterCorpusRow[]> => {
      if (isComposedV2) {
        const composed = await extractComposedCorpusRows({
          workspace: oracleWorkspaceDir,
          adapterSearchWorkspace: ws,
          adapter,
          gameDir: targetDir,
          homeDir: options.homeDir,
          repoAdaptersDir: options.repoAdaptersDir,
          oracleHomeDir,
          extraEnv,
          signal: options.signal,
        });
        if (captureComposition) {
          pass1Owners = composed.owners;
          resolvedBaseAdapter = composed.baseAdapter;
          pass1ExtractMeta = composed.extractMeta;
        }
        return composed.mergedRows;
      }
      if (adapter.kind === 'v2') {
        const cmdRes = await runAdapterCommand({
          workspace: oracleWorkspaceDir,
          adapter,
          phase: 'extract',
          gameDir: targetDir,
          outCorpus: outJsonl,
          homeDir: options.homeDir,
          extraEnv,
          signal: options.signal,
        });
        if (captureComposition) {
          pass1ExtractMeta = parseAdapterExtractStdoutMeta(cmdRes.stdout);
        }
        return parseAndValidateCorpusJsonl(outJsonl);
      }
      // Bridged legacy_skill / builtin: extract in an isolated copy of targetDir using isolated oracleHomeDir
      await runAdapterExtractToWorkspace(targetDir, adapter, {
        gameDir: targetDir,
        homeDir: oracleHomeDir,
        extraEnv,
        signal: options.signal,
      });
      return readCorpusRowsFromWorkspaceBuild(targetDir);
    };

    const sourceGameRel = computeSafeSubdirRel(ws, sourceGameDir);
    const gameRootEnv: Record<string, string> = sourceGameRel ? { PAPERCUP_GAME_ROOT_REL: sourceGameRel } : {};

    const origRows = await extractFromDir(
      cleanViewDir,
      origCorpusPath,
      {
        PAPERCUP_EXTRACT_MODE: 'source',
        ...gameRootEnv,
      },
      true
    );
    if (!origRows.length) {
      throw new OracleError('Oracle 1 失败：extract 未抽出任何文本行');
    }

    const loadedProfile = loadProfile(ws).profile;
    const encodingAudit = auditSourceCorpusEncoding(origRows, loadedProfile?.sourceLang ?? 'ja');
    if (!encodingAudit.ok && !options.confirmEncodingAnomaly) {
      const sampleText = encodingAudit.samples
        .map((s) => `- [${s.id}] ${s.file}:${s.line} (${s.reason}): ${s.source}`)
        .join('\n');
      throw new OracleError(
        `Oracle 1 失败（原版语料编码体检未通过）：\n${encodingAudit.warnings.join('\n')}\n样本：\n${sampleText}\n` +
          `修复要求：PAPERCUP_EXTRACT_MODE=source 下必须严格按原游戏编码（如 Shift-JIS/CP932 或 UTF-8）解码，严禁用 CP932/GBK 双解码猜测日文原版！` +
          `若确认这些字符为游戏原本故意使用的文本，可传 confirmEncodingAnomaly=true 放行。`
      );
    }

    const sayRows = origRows.filter((r) => r.kind === 'say');
    const uiRows = origRows.filter((r) => r.kind !== 'say');
    if (!options.confirmLowScenarioCoverage) {
      if (sayRows.length === 0) {
        throw new OracleError(
          `Oracle 1 失败：未检测到任何剧情对话行（kind="say"；共 ${origRows.length} 行）。若该游戏确实无常规剧情对话，请传 confirmLowScenarioCoverage=true`
        );
      }
      if (
        origRows.length >= LOW_SCENARIO_MIN_TOTAL_ROWS &&
        (sayRows.length < LOW_SCENARIO_MIN_SAY_ROWS || sayRows.length / origRows.length < LOW_SCENARIO_MIN_SAY_RATIO)
      ) {
        const pct = ((sayRows.length / origRows.length) * 100).toFixed(1);
        throw new OracleError(
          `Oracle 1 失败：剧情对话占比过低（say=${sayRows.length}/${origRows.length}，${pct}%），可能漏抽主线剧本；若确认无误请传 confirmLowScenarioCoverage=true`
        );
      }
    }

    const structureAudit = auditCorpusStructureQuality(origRows);
    if (!structureAudit.ok && !options.confirmCorpusStructure) {
      const sampleText = structureAudit.samples
        .map((s) => `- [${s.id}] ${s.file}:${s.line} (${s.category}): ${s.source} — ${s.reason}`)
        .join('\n');
      throw new OracleError(
        `Oracle 1 失败（抽取语料结构质量体检未通过）：\n${structureAudit.warnings.join('\n')}\n样本：\n${sampleText}\n` +
          `若确认上述分布属于该游戏固有结构（而非提取器拆行或重复抽取缺陷），可传 confirmCorpusStructure=true 放行。`
      );
    }

    const oracleErr = (msg: string) => new OracleError(`Oracle 1 失败：${msg}`);
    const controlPattern =
      validateControlPatternField(adapter.manifest?.control_pattern, `适配器 ${adapter.name}`, oracleErr) ??
      validateControlPatternField(resolvedBaseAdapter?.manifest?.control_pattern, `基础适配器 ${resolvedBaseAdapter?.name ?? 'base'}`, oracleErr) ??
      resolveWorkspaceControlPattern(ws, options.homeDir ?? null, resolvedBaseAdapter?.engine ?? adapter.engine);
    const uiAudit = auditUiTechnicalKeyLeakage(origRows);
    const pickedRows = pickRepresentativeProbeRows(origRows, 3, controlPattern, pass1Owners);
    if (!pickedRows.length) {
      throw new OracleError('Oracle 1 失败：未能选出任何探针行');
    }

    const probeEntries = pickedRows.map((row, idx) => {
      const expectedTarget = buildDeterministicProbeTarget(row.source, idx, controlPattern);
      return {
        origRow: row,
        expectedTarget,
        probeRow: {
          ...row,
          target: expectedTarget,
          ok: true,
        },
      };
    });

    fs.mkdirSync(probePatchDir, { recursive: true });
    if (isComposedV2) {
      await runComposedAdapterBuildPatch({
        workspace: ws,
        adapterSearchWorkspace: ws,
        adapter,
        gameDir: cleanViewDir,
        trackRows: probeEntries.map((p) => p.probeRow),
        outPatchDir: probePatchDir,
        homeDir: options.homeDir,
        repoAdaptersDir: options.repoAdaptersDir,
        oracleHomeDir,
        explicitOwners: pass1Owners,
        profileForBase: loadedProfile ?? { ...defaultFallbackLocalizationProfile(), residueCheck: true },
        extraEnv: Object.keys(gameRootEnv).length > 0 ? gameRootEnv : undefined,
        signal: options.signal,
      });
    } else if (adapter.kind === 'v2') {
      fs.writeFileSync(probeJsonlPath, renderJsonl(probeEntries.map((p) => p.probeRow)), 'utf8');
      await runAdapterCommand({
        workspace: ws,
        adapter,
        phase: 'build_patch',
        gameDir: cleanViewDir,
        translatedJsonl: probeJsonlPath,
        outPatchDir: probePatchDir,
        homeDir: options.homeDir,
        extraEnv: Object.keys(gameRootEnv).length > 0 ? gameRootEnv : undefined,
        signal: options.signal,
      });
    } else {
      // Bridged legacy_skill / builtin: stage results in cleanViewDir and build patch using isolated oracleHomeDir
      const cleanPaths = resolveWorkspacePaths(cleanViewDir);
      fs.mkdirSync(cleanPaths.resultsDir, { recursive: true });
      const probeById = new Map(probeEntries.map((p) => [p.origRow.id, p.probeRow]));
      let wroteAnyTrack = false;
      for (const tr of ['scenario', 'ui'] as const) {
        const origTrack = origRows.filter((r) => r.track === tr);
        if (!origTrack.length) continue;
        wroteAnyTrack = true;
        const rowsForTrack = origTrack.map((r) => probeById.get(r.id) ?? { ...r, target: r.source, ok: true });
        fs.writeFileSync(cleanPaths.resultsTrackFile(tr), renderJsonl(rowsForTrack), 'utf8');
      }
      if (!wroteAnyTrack || !probeEntries.length) {
        throw new OracleError('Oracle 1 失败：无法构造探针译文轨道');
      }
      stageLocalizationConfigForOracleView(ws, cleanViewDir);
      await writebackLegacyOrBuiltinPatch(
        cleanViewDir,
        { dest: probePatchDir, force: true, homeDir: oracleHomeDir },
        options.signal
      );
    }

    const validatedPatch = validatePatchManifestBundle(probePatchDir);
    const hasPrefixedTargets =
      validatedPatch.artifacts.length > 0 || validatedPatch.containerPatches.length > 0;
    const artifactsAlreadyPrefixedWithSourceGameRel =
      Boolean(sourceGameRel) &&
      hasPrefixedTargets &&
      validatedPatch.artifacts.every((art) => hasOracleRelPrefix(art.install_rel, sourceGameRel)) &&
      validatedPatch.containerPatches.every((cp) => hasOracleRelPrefix(cp.target_rel, sourceGameRel));

    const patchWarnings: string[] = [];
    for (const art of validatedPatch.artifacts) {
      if (art.action !== 'replace') continue;
      const rawRel = toPosix(art.install_rel);
      const relInClean = artifactsAlreadyPrefixedWithSourceGameRel
        ? stripOracleRelPrefix(rawRel, sourceGameRel)
        : rawRel;
      if (!relInClean) continue;
      const origCleanAbs = path.join(cleanViewDir, ...relInClean.split('/'));
      if (safeIsFile(origCleanAbs)) {
        if (art.kind === 'replace_archive') {
          const origBytes = fs.statSync(origCleanAbs).size;
          if (origBytes >= LARGE_REPLACE_ARCHIVE_WARN_BYTES) {
            patchWarnings.push(
              `检测到超大整包替换产物 ${rawRel}（原包 ${(origBytes / (1024 * 1024)).toFixed(1)} MiB）；建议后续迁移至 patch_manifest.json 的 container_patches[] 以实现 KB 级补丁分发与零整包备份体积翻倍。`
            );
          }
        }
        continue;
      }
      const matchedNestedInClean = findNestedMatchingFileRel(cleanViewDir, relInClean);
      if (matchedNestedInClean) {
        const expectedDisplay =
          sourceGameRel && artifactsAlreadyPrefixedWithSourceGameRel
            ? `${sourceGameRel}/${matchedNestedInClean}`
            : matchedNestedInClean;
        throw new OracleError(
          `Oracle 1 失败（嵌套目录 install_rel 前缀不一致）：补丁产物「${rawRel}」标记为 replace，不存在于验证根目录，但检测到同名原文件位于子目录「${expectedDisplay}」；` +
            `请修正适配器输出带完整嵌套前缀「${expectedDisplay}」的 install_rel，确保冒烟沙箱与 install_patch.bat 路径一致。`
        );
      }
    }

    for (const cp of validatedPatch.containerPatches) {
      const rawRel = toPosix(cp.target_rel);
      const relInClean = artifactsAlreadyPrefixedWithSourceGameRel
        ? stripOracleRelPrefix(rawRel, sourceGameRel)
        : rawRel;
      if (!relInClean) continue;
      if (safeIsFile(path.join(cleanViewDir, ...relInClean.split('/')))) continue;
      const matchedNestedInClean = findNestedMatchingFileRel(cleanViewDir, relInClean);
      if (matchedNestedInClean) {
        const expectedDisplay =
          sourceGameRel && artifactsAlreadyPrefixedWithSourceGameRel
            ? `${sourceGameRel}/${matchedNestedInClean}`
            : matchedNestedInClean;
        throw new OracleError(
          `Oracle 1 失败（嵌套目录 target_rel 前缀不一致）：container_patches 目标「${rawRel}」不存在于验证根目录，但检测到同名容器位于子目录「${expectedDisplay}」；请修正适配器输出的 target_rel 前缀。`
        );
      }
      throw new OracleError(`Oracle 1 失败：container_patches 指定的目标容器不存在：${rawRel}`);
    }

    const { addedCount: addedMergedCount } = mergePostBuildPatchAssets({
      workspace: ws,
      patchDir: probePatchDir,
      gameDir: cleanViewDir,
      manifest: validatedPatch.manifest,
      artifacts: validatedPatch.artifacts,
      adapterEngine: adapter.engine,
      resolvedBase: resolvedBaseAdapter ?? null,
      engineRootRel: artifactsAlreadyPrefixedWithSourceGameRel ? sourceGameRel : undefined,
      origCheckDir: artifactsAlreadyPrefixedWithSourceGameRel ? ws : cleanViewDir,
      stripInstallPrefix: sourceGameRel && !artifactsAlreadyPrefixedWithSourceGameRel ? sourceGameRel : undefined,
    });
    validatedPatch.manifest.artifacts = validatedPatch.artifacts;
    if (validatedPatch.containerPatches.length > 0) {
      validatedPatch.manifest.container_patches = validatedPatch.containerPatches;
    }
    const useCustomInstaller = adapter.kind === 'v2' && adapter.manifest?.custom_installer === true;
    const hasContainerPatches = validatedPatch.containerPatches.length > 0;
    const probeInstallBatPath = path.join(probePatchDir, 'install_patch.bat');
    const probeUninstallBatPath = path.join(probePatchDir, 'uninstall_patch.bat');
    const probeContainerPs1Path = path.join(probePatchDir, CONTAINER_PATCH_PS1_NAME);
    if (
      isSymlinkPath(probeInstallBatPath) ||
      isSymlinkPath(probeUninstallBatPath) ||
      isSymlinkPath(probeContainerPs1Path)
    ) {
      throw new OracleError('Oracle 1 失败：install_patch.bat / uninstall_patch.bat / patch_containers.ps1 不能是符号链接');
    }
    if (
      (adapter.kind === 'v2' && !useCustomInstaller) ||
      addedMergedCount > 0 ||
      (!useCustomInstaller &&
        (!fs.existsSync(probeInstallBatPath) ||
          !fs.existsSync(probeUninstallBatPath) ||
          (hasContainerPatches && !fs.existsSync(probeContainerPs1Path))))
    ) {
      const { installBat, uninstallBat, containerPatchPs1 } = buildInstallBatchScripts(validatedPatch.artifacts, {
        containerPatches: validatedPatch.containerPatches,
      });
      fs.writeFileSync(probeInstallBatPath, installBat, 'ascii');
      fs.writeFileSync(probeUninstallBatPath, uninstallBat, 'ascii');
      if (containerPatchPs1) {
        fs.writeFileSync(probeContainerPs1Path, containerPatchPs1, 'ascii');
      }
    }
    if (!useCustomInstaller || !validatedPatch.manifest.install_scripts) {
      validatedPatch.manifest.install_scripts = {
        windows_install: 'install_patch.bat',
        windows_uninstall: 'uninstall_patch.bat',
        ...(hasContainerPatches ? { container_patcher: CONTAINER_PATCH_PS1_NAME } : {}),
      };
    }
    fs.writeFileSync(validatedPatch.manifestPath, JSON.stringify(validatedPatch.manifest, null, 2) + '\n', 'utf8');

    const fontWarnings = auditAdapterFontCoverage(
      cleanViewDir,
      probePatchDir,
      validatedPatch.artifacts,
      loadedProfile?.targetLang ?? 'zh-CN',
      {
        workspaceDir: ws,
        fontsHandled: (validatedPatch.manifest as { fonts_handled?: unknown }).fonts_handled === true,
      }
    );

    // Stage cleanViewDir -> sandboxDir, overlay probePatchDir, then re-extract with verify_readback env
    fs.mkdirSync(sandboxDir, { recursive: true });
    const sandboxExtractRoot =
      artifactsAlreadyPrefixedWithSourceGameRel && sourceGameRel
        ? path.join(sandboxDir, ...sourceGameRel.split('/'))
        : sandboxDir;
    fs.mkdirSync(sandboxExtractRoot, { recursive: true });
    buildCleanOriginalGameView(cleanViewDir, sandboxExtractRoot);
    if (adapter.kind === 'legacy_skill') {
      stageLegacySkillForOracleDir(ws, options.homeDir, adapter, sandboxExtractRoot, oracleHomeDir);
    }
    overlayPatchIntoSandbox(probePatchDir, sandboxDir, validatedPatch.artifacts);
    if (validatedPatch.containerPatches.length > 0) {
      applyContainerPatchesToDir({
        patchDir: probePatchDir,
        targetDir: sandboxDir,
        containerPatches: validatedPatch.containerPatches,
      });
    }

    let targetEncodingCfg = '';
    try {
      const patchCfg = loadWorkspacePatchConfig(ws);
      if (patchCfg.encoding && patchCfg.encoding !== 'auto') {
        targetEncodingCfg = patchCfg.encoding;
      }
    } catch {
      targetEncodingCfg = '';
    }
    const verifyPatchedFiles = new Set<string>(validatedPatch.artifacts.map((a) => a.install_rel));
    for (const cp of validatedPatch.containerPatches) {
      verifyPatchedFiles.add(cp.target_rel);
      for (const ent of cp.entries) {
        verifyPatchedFiles.add(ent.entry_path);
      }
    }
    const pass2ExtraEnv: Record<string, string> = {
      PAPERCUP_EXTRACT_MODE: 'verify_readback',
      PAPERCUP_VERIFY_PATCHED_FILES: JSON.stringify(Array.from(verifyPatchedFiles)),
      ...(targetEncodingCfg ? { PAPERCUP_TARGET_ENCODING: targetEncodingCfg } : {}),
      ...gameRootEnv,
    };

    const reRows = await extractFromDir(sandboxExtractRoot, reCorpusPath, pass2ExtraEnv);
    if (reRows.length !== origRows.length) {
      throw new OracleError(
        `Oracle 1 失败：变长探针写回并应用后重跑 extract 行数发生变化（原 ${origRows.length} 行 -> 现 ${reRows.length} 行）`
      );
    }

    const reById = new Map<string, AdapterCorpusRow>();
    const reByFileLine = new Map<string, AdapterCorpusRow>();
    for (const r of reRows) {
      reById.set(r.id, r);
      const flKey = `${r.file}#${r.line}`;
      if (!reByFileLine.has(flKey)) reByFileLine.set(flKey, r);
    }

    const mutatedIds = new Set<string>();
    const probeResults: AdapterStaticProbeCheck[] = [];
    for (const item of probeEntries) {
      mutatedIds.add(item.origRow.id);
      const reRow =
        reById.get(item.origRow.id) ??
        reByFileLine.get(`${item.origRow.file}#${item.origRow.line}`);
      if (!reRow) {
        throw new OracleError(
          `Oracle 1 失败：补丁应用后重提取丢失探针行 id=${item.origRow.id} (${item.origRow.file}:${item.origRow.line})`
        );
      }
      if (reRow.source !== item.expectedTarget) {
        throw new OracleError(
          `Oracle 1 失败：探针行 id=${item.origRow.id} 写回后读回内容不匹配（期望「${item.expectedTarget}」，实际「${reRow.source}」）`
        );
      }
      probeResults.push({
        id: item.origRow.id,
        file: item.origRow.file,
        line: item.origRow.line,
        source: item.origRow.source,
        expectedTarget: item.expectedTarget,
        readbackSource: reRow.source,
      });
    }

    // Sample untouched neighbor rows around each mutated probe row + boundary rows
    const neighborIndices = new Set<number>();
    const origIdxById = new Map(origRows.map((r, i) => [r.id, i]));
    for (const item of probeEntries) {
      const idx = origIdxById.get(item.origRow.id);
      if (idx === undefined) continue;
      for (const delta of [-2, -1, 1, 2]) {
        const nIdx = idx + delta;
        if (nIdx >= 0 && nIdx < origRows.length && !mutatedIds.has(origRows[nIdx].id)) {
          neighborIndices.add(nIdx);
        }
      }
    }
    for (const boundaryIdx of [0, origRows.length - 1]) {
      if (boundaryIdx >= 0 && boundaryIdx < origRows.length && !mutatedIds.has(origRows[boundaryIdx].id)) {
        neighborIndices.add(boundaryIdx);
      }
    }

    let neighborsChecked = 0;
    for (const nIdx of [...neighborIndices].sort((a, b) => a - b)) {
      const orig = origRows[nIdx];
      const after = reById.get(orig.id);
      if (!after || after.source !== orig.source) {
        throw new OracleError(
          `Oracle 1 失败：未修改的相邻行 id=${orig.id} (${orig.file}:${orig.line}) 发生损坏或偏移（期望「${orig.source.slice(0, 40)}」，实际「${String(after?.source ?? '<missing>').slice(0, 40)}」）`
        );
      }
      neighborsChecked += 1;
    }

    await verifyPatchInstallerRoundtrip({
      cleanViewDir,
      probePatchDir,
      artifacts: validatedPatch.artifacts,
      containerPatches: validatedPatch.containerPatches,
      tmpRoot,
      isCustomInstaller: useCustomInstaller,
      mountSubdirRel: artifactsAlreadyPrefixedWithSourceGameRel ? sourceGameRel : undefined,
      signal: options.signal,
    });

    let savedProbePatchDir: string | undefined;
    if (options.saveProbePatch) {
      const destProbeDir = path.join(wsPaths.tmpDir, 'adapter-probe', adapter.name);
      if (!isSymlinkPath(destProbeDir) && fs.existsSync(destProbeDir)) {
        fs.rmSync(destProbeDir, { recursive: true, force: true });
      }
      copyDirectoryTree(probePatchDir, destProbeDir);
      if (sourceGameRel) {
        // Auto-prefix sourceGameRel onto saved workspace-level probe patch so install_patch.bat & smoke align with ws root.
        // Always normalize hook.target_exe / hook.config_file even if artifacts were already prefixed via PAPERCUP_GAME_ROOT_REL.
        const savedManifestPath = path.join(destProbeDir, 'patch_manifest.json');
        const needsArtifactPrefix = !artifactsAlreadyPrefixedWithSourceGameRel;
        const prefixedArtifacts = needsArtifactPrefix
          ? validatedPatch.artifacts.map((art) => ({
              ...art,
              install_rel: prependOracleRelPrefix(art.install_rel, sourceGameRel),
            }))
          : validatedPatch.artifacts;
        const prefixedContainerPatches = needsArtifactPrefix
          ? validatedPatch.containerPatches.map((cp) => {
              const targetRel = prependOracleRelPrefix(cp.target_rel, sourceGameRel);
              return {
                ...cp,
                target_rel: targetRel,
                id: deriveContainerPatchId(targetRel),
              };
            })
          : validatedPatch.containerPatches;
        const savedHook =
          validatedPatch.manifest.hook &&
          typeof validatedPatch.manifest.hook === 'object' &&
          !Array.isArray(validatedPatch.manifest.hook)
            ? { ...(validatedPatch.manifest.hook as Record<string, unknown>) }
            : validatedPatch.manifest.hook;
        const savedManifest: Record<string, unknown> = {
          ...validatedPatch.manifest,
          ...(savedHook !== undefined ? { hook: savedHook } : {}),
          artifacts: prefixedArtifacts,
          ...(prefixedContainerPatches.length > 0 ? { container_patches: prefixedContainerPatches } : {}),
        };
        prefixManifestHookPathsForGameRel(savedManifest, sourceGameRel, ws, sourceGameDir);
        fs.writeFileSync(savedManifestPath, JSON.stringify(savedManifest, null, 2) + '\n', 'utf8');
        if (needsArtifactPrefix && !useCustomInstaller) {
          const { installBat, uninstallBat, containerPatchPs1 } = buildInstallBatchScripts(prefixedArtifacts, {
            containerPatches: prefixedContainerPatches,
          });
          fs.writeFileSync(path.join(destProbeDir, 'install_patch.bat'), installBat, 'ascii');
          fs.writeFileSync(path.join(destProbeDir, 'uninstall_patch.bat'), uninstallBat, 'ascii');
          if (containerPatchPs1) {
            fs.writeFileSync(path.join(destProbeDir, CONTAINER_PATCH_PS1_NAME), containerPatchPs1, 'ascii');
          }
        }
      }
      savedProbePatchDir = displayRel(destProbeDir, ws);
    }

    const digestPayload = JSON.stringify({
      adapterName: adapter.name,
      engine: adapter.engine,
      counts: { total: origRows.length, say: sayRows.length, ui: uiRows.length },
      probes: probeResults,
      neighborsChecked,
      artifactsVerified: validatedPatch.artifacts.length,
      containerPatchesVerified: validatedPatch.containerPatches.length,
    });
    const digest = sha256Hex(Buffer.from(digestPayload, 'utf8'));
    const adapterFilesDigest =
      adapter.kind === 'v2' && adapter.directory ? computeAdapterDirectoryFilesDigest(adapter.directory) : undefined;

    const result: AdapterVerifyStaticResult = {
      schema: 1,
      verifiedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      adapterName: adapter.name,
      engine: adapter.engine,
      tier: adapter.tier,
      kind: adapter.kind,
      ok: true,
      usedBackupOriginals: backupInfo.usedBackupOriginals,
      restoredBackupFiles: backupInfo.restoredBackupFiles,
      counts: {
        total: origRows.length,
        say: sayRows.length,
        ui: uiRows.length,
      },
      probes: probeResults,
      neighborsChecked,
      artifactsVerified: validatedPatch.artifacts.length,
      ...(validatedPatch.containerPatches.length > 0
        ? { containerPatchesVerified: validatedPatch.containerPatches.length }
        : {}),
      installerRoundtripOk: true,
      digest,
      ...(adapterFilesDigest ? { adapterFilesDigest } : {}),
      verifyReportPath: displayRel(wsPaths.adapterVerifyFile, ws),
      ...(sourceGameRel ? { gameDirRel: sourceGameRel } : {}),
      ...(savedProbePatchDir ? { savedProbePatchDir } : {}),
      ...(!encodingAudit.ok && options.confirmEncodingAnomaly
        ? { encodingWarnings: encodingAudit.warnings }
        : {}),
      ...(!structureAudit.ok && options.confirmCorpusStructure
        ? { structureWarnings: structureAudit.warnings }
        : {}),
      ...(fontWarnings.length > 0 ? { fontWarnings } : {}),
      ...(patchWarnings.length > 0 ? { patchWarnings } : {}),
      ...(uiAudit.warnings.length > 0 ? { uiAuditWarnings: uiAudit.warnings } : {}),
      ...(pass1ExtractMeta ? { extractMeta: pass1ExtractMeta } : {}),
    };

    atomicWriteFile(wsPaths.adapterVerifyFile, JSON.stringify(result, null, 2) + '\n', {
      onSymlink: (p) => new OracleError(`验证报告路径不能是符号链接：${p}`),
    });

    return result;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function resolveOraclePatchManifestPath(ws: string, explicitPatchDir?: string): string {
  const wsPaths = resolveWorkspacePaths(ws);
  if (explicitPatchDir && explicitPatchDir.trim()) {
    const absDir = path.isAbsolute(explicitPatchDir.trim())
      ? path.resolve(explicitPatchDir.trim())
      : path.resolve(ws, explicitPatchDir.trim());
    return path.join(absDir, 'patch_manifest.json');
  }
  if (!isSymlinkPath(wsPaths.patchManifestFile) && fs.existsSync(wsPaths.patchManifestFile)) {
    return wsPaths.patchManifestFile;
  }
  const verifyData = readJsonObjectSafe<{ savedProbePatchDir?: string }>(wsPaths.adapterVerifyFile);
  if (typeof verifyData?.savedProbePatchDir === 'string' && verifyData.savedProbePatchDir.trim()) {
    const probeManifest = path.resolve(ws, verifyData.savedProbePatchDir, 'patch_manifest.json');
    if (!isSymlinkPath(probeManifest) && fs.existsSync(probeManifest)) return probeManifest;
  }
  return wsPaths.patchManifestFile;
}

/**
 * Oracle 2: Engine-agnostic runtime smoke oracle wrapping `runSmokeTest` against
 * `patchDir/patch_manifest.json` (defaulting to `patch/patch_manifest.json` or Oracle 1's saved probe patch).
 */
export async function runRuntimeSmokeOracle(
  workspace: string,
  options: {
    patchDir?: string;
    smokeMode?: SmokeMode;
    sceneJumpOverlay?: string;
    exeOverride?: string;
    homeDir?: string | null;
    skipVision?: boolean;
    verifyUiLocalization?: boolean;
    muteAudio?: boolean;
    strictSilent?: boolean;
    useLocaleEmulator?: boolean;
    timeoutSec?: number;
    driver?: SmokeExecutionDriver;
    vision?: SmokeVisionAdapter;
    signal?: AbortSignal;
  } = {}
): Promise<RuntimeSmokeOracleResult> {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const patchManifestPath = resolveOraclePatchManifestPath(ws, options.patchDir);
  const probeRoot = path.resolve(wsPaths.tmpDir, 'adapter-probe');
  const relToProbe = path.relative(probeRoot, path.resolve(patchManifestPath));
  const isSavedProbePatch = Boolean(
    relToProbe && !relToProbe.startsWith('..') && !path.isAbsolute(relToProbe)
  );
  const smokeMode: SmokeMode = options.smokeMode ?? 'boot';
  const loadedProf = loadProfile(ws);
  const profile = loadedProf.profile ?? { ...defaultFallbackLocalizationProfile(), residueCheck: true };

  const outcome = await runSmokeTest(ws, profile, {
    homeDir: options.homeDir,
    patchManifestPath,
    smokeMode,
    ...(options.sceneJumpOverlay ? { sceneJumpOverlay: options.sceneJumpOverlay } : {}),
    ...(isSavedProbePatch ? { probeModeOverride: 'pre_translate' as const } : {}),
    exeOverride: options.exeOverride,
    skipVision: options.skipVision,
    ...(typeof options.verifyUiLocalization === 'boolean'
      ? { verifyUiLocalization: options.verifyUiLocalization }
      : {}),
    ...(typeof options.muteAudio === 'boolean' ? { muteAudio: options.muteAudio } : {}),
    ...(typeof options.strictSilent === 'boolean' ? { strictSilent: options.strictSilent } : {}),
    useLocaleEmulator: options.useLocaleEmulator,
    timeoutSec: options.timeoutSec,
    driver: options.driver,
    vision: options.vision,
    signal: options.signal,
  });

  const { report, reportPath } = outcome;
  const crashParts: string[] = [];
  if (report.crash) {
    if (report.crash.exceptionCode) crashParts.push(`exception=${report.crash.exceptionCode}`);
    if (report.crash.faultingModule) crashParts.push(`module=${report.crash.faultingModule}`);
    if (report.crash.faultOffset) crashParts.push(`offset=${report.crash.faultOffset}`);
    if (report.crash.exitCode !== undefined && report.crash.exitCode !== null) {
      crashParts.push(`exitCode=${report.crash.exitCode}`);
    }
  }
  const crashSummary = crashParts.length
    ? crashParts.join(', ')
    : report.findings.find((f) => f.ruleId === 'runtime.crash' || f.ruleId === 'runtime.error_dialog')?.message ?? null;

  return {
    ok: report.ok,
    reportPath: displayRel(reportPath, ws),
    patchManifestPath: report.patchManifestPath,
    targetExe: report.targetExe,
    targetArch: report.targetArch,
    stepsAdvanced: report.stepsAdvanced,
    durationMs: report.durationMs,
    screenshotPaths: report.screenshots.map((s) => s.path),
    crashSummary,
    findings: report.findings,
    report,
  };
}

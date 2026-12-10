/**
 * Isolated NTFS hardlink sandbox creation, delta overlay mounting, and raw/trace sandbox staging.
 * Original game directories, archives, and save folders are never mutated.
 */

import fs from 'node:fs';
import path from 'node:path';
import { scanWorkspace } from '../archives.js';
import {
  ContainerPatchError,
  applyContainerPatchesToDir,
  normalizeAndValidateContainerPatches,
} from '../container-patch.js';
import {
  displayRel,
  isSymlinkPath,
  readJsonSafe,
  realpathSafe,
  safeIsDir,
  safeIsFile,
  sha256Hex,
  staysInside,
} from '../fs-safe.js';
import {
  assertNoDestructiveShrinkReplace,
  buildPatchIni,
  inspectPrimaryGameExe,
  isBackupOrNonOriginalArchiveRel,
  readPeArchitecture,
  type PatchManifest,
} from '../patch.js';
import { loadWorkspacePatchConfig } from '../profile.js';
import type { SmokeOverlayFileEntry } from '../smoke-config.js';
import { chooseProxyDllName, resolvePrebuiltProxyDll } from '../win32-proxy.js';
import { WORKSPACE_PATCH_GUIDE_REL, resolveWorkspacePaths } from '../workspace-paths.js';
import { SmokeError, createSmokeRunId, isPreTranslateProbeManifestPath, safeRmDir, toPosix } from './rules.js';

// VCS & Paper Cup internal metadata directories skipped at any depth.
const SANDBOX_EXCLUDE_ANY_DEPTH_DIRS = new Set(['.git', '.hg', '.svn', '.papercup']);

// Paper Cup engineering / build directories skipped ONLY at workspace root (depth === 0)
// so game-owned nested resource folders like `data/release/` or `game/work/` are preserved.
export const DEFAULT_SANDBOX_EXCLUDE_DIRS = new Set([
  'node_modules', '__pycache__', '.venv', 'venv', 'patch', 'unpacked', 'build', 'work', 'results', 'release', 'backup', 'backups',
]);

// User save directories skipped ONLY at workspace root or immediately next to the game executable.
const SANDBOX_SAVE_DIRS = new Set(['save', 'saves', 'savedata']);

const SANDBOX_EXCLUDE_ROOT_FILES = new Set([
  'papercup.toml', WORKSPACE_PATCH_GUIDE_REL, 'unpack.py', 'repack.py', 'extract.py', 'apply.py',
]);

// Only large read-only archive/media files (>= 4 MiB) are hardlinked into the sandbox.
// All smaller files and any mutable config/save/script extensions are copied so runtime writes
// NEVER mutate original workspace files through shared NTFS inodes.
const SANDBOX_HARDLINK_MIN_BYTES = 4 * 1024 * 1024;

const SANDBOX_MUTABLE_EXTS = new Set([
  '.ini', '.cfg', '.conf', '.sav', '.save', '.dat', '.cf', '.log', '.json', '.xml', '.toml', '.yaml', '.yml',
  '.txt', '.csv', '.ks', '.tjs', '.scn', '.rpy', '.rpyc', '.db', '.sqlite', '.sqlite3', '.reg', '.env', '.bak',
]);


function shouldHardlinkSandboxFile(src: string, sizeBytes: number): boolean {
  if (sizeBytes < SANDBOX_HARDLINK_MIN_BYTES) return false;
  const ext = path.extname(src).toLowerCase();
  if (!ext || SANDBOX_MUTABLE_EXTS.has(ext)) return false;
  // General invariant: any large (>= 4 MiB) non-mutable game asset/archive/font/media file
  // can be safely hardlinked into the sandbox; overlay writes always unlink before replacing.
  return true;
}

function stageFileToSandbox(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  let sizeBytes = 0;
  try {
    sizeBytes = fs.statSync(src).size;
  } catch {
    sizeBytes = 0;
  }
  if (shouldHardlinkSandboxFile(src, sizeBytes)) {
    try {
      fs.linkSync(src, dst);
      return;
    } catch {
      // fall back to full copy when cross-volume or link limit reached
    }
  }
  fs.copyFileSync(src, dst);
}

export function hardlinkWorkspaceToSandbox(ws: string, sandboxDir: string, chosenExeRel?: string): void {
  const rawGameRoot = chosenExeRel ? toPosix(path.dirname(toPosix(chosenExeRel))) : '';
  const gameRootRel = rawGameRoot && rawGameRoot !== '.' ? rawGameRoot.toLowerCase() : '';
  const walkLink = (srcCur: string, dstCur: string, depth: number, curRelLow: string) => {
    fs.mkdirSync(dstCur, { recursive: true });
    for (const ent of fs.readdirSync(srcCur, { withFileTypes: true })) {
      const srcFull = path.join(srcCur, ent.name);
      if (isSymlinkPath(srcFull)) continue;
      const low = ent.name.toLowerCase();
      if (ent.isDirectory()) {
        if (SANDBOX_EXCLUDE_ANY_DEPTH_DIRS.has(low)) continue;
        if (depth === 0 && (ent.name.startsWith('.') || DEFAULT_SANDBOX_EXCLUDE_DIRS.has(low))) continue;
        if ((depth === 0 || (gameRootRel && curRelLow === gameRootRel)) && SANDBOX_SAVE_DIRS.has(low)) continue;
        const nextRelLow = curRelLow ? `${curRelLow}/${low}` : low;
        walkLink(srcFull, path.join(dstCur, ent.name), depth + 1, nextRelLow);
      } else if (ent.isFile()) {
        if (low.endsWith('.bak')) continue;
        if (depth === 0 && SANDBOX_EXCLUDE_ROOT_FILES.has(low)) continue;
        stageFileToSandbox(srcFull, path.join(dstCur, ent.name));
      }
    }
  };
  walkLink(ws, sandboxDir, 0, '');
}

function makeSandboxCleanup(sandboxDir: string): () => void {
  return () => safeRmDir(sandboxDir);
}

function resolveExeArchWithFallback(
  exePath: string,
  fallbackArch: 'x86' | 'x64' | 'unknown',
  manifestArch?: 'x86' | 'x64' | 'unknown'
): 'x86' | 'x64' | 'unknown' {
  if (manifestArch && manifestArch !== 'unknown') return manifestArch;
  const detected = readPeArchitecture(exePath);
  return detected !== 'unknown' ? detected : fallbackArch;
}

function createHardlinkedSandboxBase(
  ws: string,
  sandboxDir: string,
  chosenExeRel: string
): { cleanup: () => void } {
  fs.mkdirSync(sandboxDir, { recursive: true });
  const cleanup = makeSandboxCleanup(sandboxDir);
  try {
    hardlinkWorkspaceToSandbox(ws, sandboxDir, chosenExeRel);
    return { cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function walkNonHiddenOverlayFiles(
  rootDir: string,
  onFile?: (full: string, relInside: string) => void
): Array<{ srcFull: string; relInside: string }> {
  const out: Array<{ srcFull: string; relInside: string }> = [];
  const walk = (curDir: string) => {
    for (const ent of fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(curDir, ent.name);
      if (isSymlinkPath(full)) continue;
      const low = ent.name.toLowerCase();
      if (ent.isDirectory()) {
        if (ent.name.startsWith('.')) continue;
        walk(full);
      } else if (ent.isFile()) {
        if (ent.name.startsWith('.') || low.endsWith('.bak')) continue;
        const relInside = toPosix(path.relative(rootDir, full));
        if (relInside) {
          onFile?.(full, relInside);
          out.push({ srcFull: full, relInside });
        }
      }
    }
  };
  walk(rootDir);
  out.sort((a, b) => a.relInside.localeCompare(b.relInside));
  return out;
}

export interface ValidatedSceneJumpOverlay {
  absJump: string;
  relDisplay: string;
  files: Array<{ srcFull: string; relInside: string }>;
}

export function validateSceneJumpOverlayDir(
  workspace: string,
  rawSceneJump: string
): ValidatedSceneJumpOverlay {
  const ws = realpathSafe(workspace);
  const absJump = path.isAbsolute(rawSceneJump) ? path.resolve(rawSceneJump) : path.resolve(ws, rawSceneJump);
  if (!isInsideDirSafe(ws, absJump)) {
    throw new SmokeError(`sceneJumpOverlay 必须位于当前工作区子目录内：${rawSceneJump}`);
  }
  if (!safeIsDir(absJump)) {
    throw new SmokeError(`sceneJumpOverlay 目录不存在或不是常规目录（或为符号链接）：${rawSceneJump}`);
  }
  if (!isInsideDirSafe(ws, realpathSafe(absJump))) {
    throw new SmokeError(`sceneJumpOverlay 真实路径越界：${rawSceneJump}`);
  }
  const files = walkNonHiddenOverlayFiles(absJump);
  if (!files.length) {
    throw new SmokeError(`sceneJumpOverlay 目录内没有可用于叠加的场景直达触发文件：${rawSceneJump}`);
  }
  return { absJump, relDisplay: displayRel(absJump, ws), files };
}

export function applySceneJumpFilesToSandbox(
  sandboxDir: string,
  files: ReadonlyArray<{ srcFull: string; relInside: string }>
): SmokeOverlayFileEntry[] {
  const sbReal = realpathSafe(sandboxDir);
  const applied: SmokeOverlayFileEntry[] = [];
  for (const jf of files) {
    const cleanRel = toPosix(jf.relInside).replace(/^\.\//, '');
    const segs = cleanRel.split('/').filter(Boolean);
    if (!segs.length || segs.some((s) => s === '.' || s === '..')) {
      throw new SmokeError(`sceneJumpOverlay 包含非法相对路径：${jf.relInside}`);
    }
    const dstAbs = path.resolve(sbReal, ...segs);
    if (!isInsideDirSafe(sbReal, dstAbs)) {
      throw new SmokeError(`sceneJumpOverlay 目标路径越界：${jf.relInside}`);
    }
    let cur = sbReal;
    for (let i = 0; i < segs.length - 1; i++) {
      cur = path.join(cur, segs[i]);
      if (isSymlinkPath(cur)) {
        throw new SmokeError(`隔离沙箱路径包含符号链接，拒绝写入：${cleanRel}`);
      }
      if (!fs.existsSync(cur)) fs.mkdirSync(cur, { recursive: true });
    }
    let existedBefore = false;
    try {
      const st = fs.lstatSync(dstAbs);
      if (st.isSymbolicLink()) {
        throw new SmokeError(`隔离沙箱目标路径为符号链接，拒绝写入：${cleanRel}`);
      }
      if (st.isDirectory()) {
        throw new SmokeError(`sceneJumpOverlay 试图用文件覆盖沙箱目录：${cleanRel}`);
      }
      existedBefore = true;
      // CRITICAL: unlink any existing hardlink BEFORE writing so original game files are NEVER modified!
      fs.unlinkSync(dstAbs);
    } catch (err: any) {
      if (err instanceof SmokeError) throw err;
      if (err?.code !== 'ENOENT') throw err;
    }
    const buf = fs.readFileSync(jf.srcFull);
    fs.writeFileSync(dstAbs, buf);
    applied.push({ rel: cleanRel, bytes: buf.length, sha256: sha256Hex(buf), existedBefore });
  }
  return applied;
}

export function resolveSandboxExeAndSave(sandboxDir: string, chosenExeRel: string): string {
  const exePath = path.resolve(sandboxDir, chosenExeRel);
  if (!isInsideDirSafe(sandboxDir, exePath) || !safeIsFile(exePath)) {
    throw new SmokeError(`隔离沙箱中不存在目标可执行文件：${chosenExeRel}`);
  }
  // Create isolated empty save/ dir next to exe so game never fails on missing save folder
  fs.mkdirSync(path.join(path.dirname(exePath), 'save'), { recursive: true });
  return exePath;
}

function collectSandboxBasenameMap(sandboxDir: string): Map<string, string[]> {
  const byBase = new Map<string, string[]>();
  const walk = (cur: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (isSymlinkPath(full)) continue;
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const rel = toPosix(path.relative(sandboxDir, full));
        const key = ent.name.toLowerCase();
        const arr = byBase.get(key) ?? [];
        arr.push(rel);
        byBase.set(key, arr);
      }
    }
  };
  walk(sandboxDir);
  return byBase;
}

function pathStartsWithPrefix(relPosix: string, prefixPosix: string): boolean {
  const normRel = toPosix(relPosix).replace(/\/+$/, '');
  const normPrefix = toPosix(prefixPosix).replace(/\/+$/, '');
  if (!normPrefix || normPrefix === '.') return true;
  if (process.platform === 'win32') {
    const lowRel = normRel.toLowerCase();
    const lowPrefix = normPrefix.toLowerCase();
    return lowRel === lowPrefix || lowRel.startsWith(`${lowPrefix}/`);
  }
  return normRel === normPrefix || normRel.startsWith(`${normPrefix}/`);
}

const NON_ARCHIVE_OVERLAY_EXTS = new Set([
  '.ttf', '.otf', '.ttc', '.exe', '.dll', '.ini', '.json', '.txt', '.ks', '.scn', '.rpy',
]);

function overlaySingleFileIntoSandbox(
  sandboxDir: string,
  srcFile: string,
  targetRel: string
): SmokeOverlayFileEntry & { originalBytes: number } {
  const normRel = toPosix(targetRel);
  staysInside('.', normRel);
  const dstArt = path.resolve(sandboxDir, normRel);
  const dstRelCheck = path.relative(sandboxDir, dstArt);
  if (!dstRelCheck || dstRelCheck.startsWith('..') || path.isAbsolute(dstRelCheck)) {
    throw new SmokeError(`覆盖目标路径越界：${targetRel}`);
  }
  fs.mkdirSync(path.dirname(dstArt), { recursive: true });
  const existedBefore = fs.existsSync(dstArt);
  let originalBytes = 0;
  if (existedBefore) {
    try {
      originalBytes = fs.statSync(dstArt).size;
    } catch {
      originalBytes = 0;
    }
    fs.unlinkSync(dstArt); // Sever hardlink so original workspace file inode is NEVER mutated
  }
  const buf = fs.readFileSync(srcFile);
  fs.writeFileSync(dstArt, buf);
  return {
    rel: normRel,
    sha256: sha256Hex(buf),
    bytes: buf.length,
    existedBefore,
    originalBytes,
  };
}

/**
 * Create an isolated hardlink copy of the workspace game files under `.papercup/smoke/<runId>/`,
 * overlay all artifacts from `patch_manifest.json` (unlinking hardlinks BEFORE writing so
 * original files' inodes are never modified), and prepare an empty isolated `save/` directory.
 */
export function prepareSmokeSandbox(
  workspace: string,
  patchManifestPath: string,
  options: {
    exeOverride?: string;
    proxyBinDir?: string | null;
    homeDir?: string | null;
    sceneJumpOverlay?: string | null;
  } = {}
): {
  mode: 'manifest';
  runId: string;
  sandboxDir: string;
  manifest: PatchManifest;
  manifestSha256: string;
  exeRel: string;
  exePath: string;
  exeArch: 'x86' | 'x64' | 'unknown';
  usedProxyDll?: string;
  sceneJumpOverlay?: string;
  sceneJumpFiles?: SmokeOverlayFileEntry[];
  sceneJumpOverlayHandled?: boolean;
  sceneJumpOverlayConsumed?: string[];
  cleanup: () => void;
} {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const absManifest = path.isAbsolute(patchManifestPath) ? path.resolve(patchManifestPath) : path.resolve(ws, patchManifestPath);
  if (!safeIsFile(absManifest)) {
    const normalizedPath = patchManifestPath.replace(/\\/g, '/').toLowerCase();
    const isEphemeralProbe =
      /(?:^|\/)\.papercup\/tmp\/smoke\/live-probe-[^/]+(?:\/|$)/i.test(normalizedPath) ||
      isPreTranslateProbeManifestPath(ws, absManifest);
    if (isEphemeralProbe) {
      throw new SmokeError(
        `补丁清单不存在：${patchManifestPath}（该路径为 .papercup/tmp/smoke/live-probe-* 等临时探针清单，会在会话 start/stop 时自动清理；请勿手动传入临时探针路径，请改传 preTranslateProbe=true 或持久化的补丁清单路径）。`
      );
    }
    throw new SmokeError(`补丁清单不存在：${patchManifestPath}`);
  }
  const rawManifest = fs.readFileSync(absManifest);
  const manifestSha256 = sha256Hex(rawManifest);
  let manifest: PatchManifest;
  try {
    manifest = JSON.parse(rawManifest.toString('utf8').replace(/^\uFEFF/, '')) as PatchManifest;
  } catch {
    throw new SmokeError(`补丁清单不是合法 JSON：${patchManifestPath}`);
  }
  if (
    manifest.schema !== 1 ||
    (manifest.format && manifest.format !== 'papercup-delta-patch') ||
    !Array.isArray(manifest.artifacts)
  ) {
    throw new SmokeError(`补丁清单格式无效（期望 papercup-delta-patch schema=1）：${patchManifestPath}`);
  }
  if (!manifest.format) {
    manifest.format = 'papercup-delta-patch';
  }

  const patchDir = path.dirname(absManifest);
  const rawSceneJump = options.sceneJumpOverlay?.trim() || '';
  const validatedSceneJump = rawSceneJump ? validateSceneJumpOverlayDir(ws, rawSceneJump) : null;
  const exeInfo = inspectPrimaryGameExe(ws, { homeDir: options.homeDir ?? null });
  const chosenExeRel = toPosix(
    options.exeOverride?.trim() || manifest.hook?.target_exe || exeInfo.exeRel || ''
  );
  if (!chosenExeRel) {
    throw new SmokeError('工作区中未找到游戏主程序 (.exe)，无法执行运行时冒烟测试；可通过 exe 参数显式指定。');
  }

  const runId = createSmokeRunId('run');
  const sandboxDir = wsPaths.smokeSandboxDir(runId);
  fs.mkdirSync(sandboxDir, { recursive: true });
  const cleanup = makeSandboxCleanup(sandboxDir);

  try {
    // 1. Stage workspace game files into sandbox (copy small/mutable files; hardlink only large read-only archives/media)
    hardlinkWorkspaceToSandbox(ws, sandboxDir, chosenExeRel);

    // 2. Apply delta patch artifacts on top — ALWAYS unlink any existing hardlink first!
    for (const art of manifest.artifacts) {
      const pRel = typeof art.patch_rel === 'string' ? toPosix(art.patch_rel) : '';
      const iRel = typeof art.install_rel === 'string' ? toPosix(art.install_rel) : '';
      if (!pRel || !iRel) {
        throw new SmokeError('补丁清单包含空路径产物。');
      }
      const srcArt = path.resolve(patchDir, pRel);
      const srcRelCheck = path.relative(patchDir, srcArt);
      if (!srcRelCheck || srcRelCheck.startsWith('..') || path.isAbsolute(srcRelCheck)) {
        throw new SmokeError(`补丁产物路径越界：${pRel}`);
      }
      if (!safeIsFile(srcArt)) {
        throw new SmokeError(`补丁产物缺失：${pRel}`);
      }
      const overlaid = overlaySingleFileIntoSandbox(sandboxDir, srcArt, iRel);
      if (art.action === 'replace' && !overlaid.existedBefore) {
        let suggestedRel: string | null = null;
        const exeDirPosix = toPosix(path.posix.dirname(chosenExeRel));
        const candPrefixes: string[] = [];
        if (exeDirPosix && exeDirPosix !== '.') {
          candPrefixes.push(exeDirPosix, `${exeDirPosix}/data`);
        }
        try {
          for (const ent of fs.readdirSync(sandboxDir, { withFileTypes: true })) {
            if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
            candPrefixes.push(ent.name, `${ent.name}/data`);
          }
        } catch {
          // ignore scan error
        }
        const matchedTargets = new Set<string>();
        for (const pref of new Set(candPrefixes)) {
          const candRel = `${pref}/${iRel}`.replace(/\/+/g, '/');
          const candAbs = path.join(sandboxDir, ...candRel.split('/'));
          if (safeIsFile(candAbs)) {
            matchedTargets.add(candRel);
          }
        }
        if (matchedTargets.size === 1) {
          suggestedRel = Array.from(matchedTargets)[0];
        }
        throw new SmokeError(
          `补丁清单产物「${iRel}」标记为 replace，但隔离沙箱中不存在同名原文件（游戏主程序位于 ${chosenExeRel}）；请核对 install_rel 是否缺少或多余游戏子目录前缀${
            suggestedRel ? `（检测到同名原文件位于「${suggestedRel}」，请修正适配器 install_rel 前缀）` : ''
          }；若目标文件原本位于封包内部而非磁盘散文件，使用散文件覆盖时请将其 action 设为 "add"。`
        );
      }
      if (art.action === 'replace' && art.kind === 'replace_archive' && overlaid.existedBefore) {
        assertNoDestructiveShrinkReplace(
          {
            action: 'replace',
            targetRel: iRel,
            originalBytes: overlaid.originalBytes,
            replacementBytes: overlaid.bytes,
            contextLabel: 'vn_smoke_test(manifest)',
          },
          (msg) => new SmokeError(msg)
        );
      }
    }

    if (manifest.container_patches !== undefined) {
      try {
        const containerPatches = normalizeAndValidateContainerPatches(patchDir, manifest.container_patches);
        if (containerPatches.length > 0) {
          applyContainerPatchesToDir({
            patchDir,
            targetDir: sandboxDir,
            containerPatches,
          });
        }
      } catch (err) {
        const msg = err instanceof ContainerPatchError ? err.message : (err as Error).message;
        throw new SmokeError(`沙箱应用容器原地增量补丁失败：${msg}`);
      }
    }

    const exePath = resolveSandboxExeAndSave(sandboxDir, chosenExeRel);
    const exeArch = resolveExeArchWithFallback(exePath, exeInfo.arch, manifest.hook?.target_arch);

    let usedProxyDll: string | undefined;
    const bundledProxyArt = manifest.artifacts.find(
      (art) => art.kind === 'hook_proxy' && typeof art.install_rel === 'string' && art.install_rel.trim()
    );
    if (bundledProxyArt) {
      usedProxyDll = path.posix.basename(toPosix(bundledProxyArt.install_rel));
    } else if (
      manifest.hook?.needed &&
      manifest.hook.mode !== 'none' &&
      manifest.hook.mode !== 'locale_emulator'
    ) {
      const patchConfig = loadWorkspacePatchConfig(ws);
      const absChosenExe = path.join(ws, ...chosenExeRel.split('/'));
      const proxyDllName = manifest.hook.proxy_dll ?? chooseProxyDllName(absChosenExe, patchConfig.proxyDll);
      const resolvedProxy = resolvePrebuiltProxyDll(exeArch, proxyDllName, { binDir: options.proxyBinDir });
      if (resolvedProxy) {
        const rawExeDir = toPosix(path.posix.dirname(chosenExeRel));
        const exeDirPosix = rawExeDir && rawExeDir !== '.' ? rawExeDir : '';
        const proxyTargetRel = exeDirPosix ? `${exeDirPosix}/${proxyDllName}` : proxyDllName;
        overlaySingleFileIntoSandbox(sandboxDir, resolvedProxy.path, proxyTargetRel);

        const iniTargetRel = exeDirPosix ? `${exeDirPosix}/papercup_patch.ini` : 'papercup_patch.ini';
        const absSandboxIni = path.join(sandboxDir, ...iniTargetRel.split('/'));
        if (!fs.existsSync(absSandboxIni)) {
          const configRel = manifest.hook.config_file ? toPosix(manifest.hook.config_file) : 'papercup_patch.ini';
          const existingConfigInSandbox = path.join(sandboxDir, ...configRel.split('/'));
          if (safeIsFile(existingConfigInSandbox)) {
            overlaySingleFileIntoSandbox(sandboxDir, existingConfigInSandbox, iniTargetRel);
          } else {
            const tmpIni = path.join(sandboxDir, `_papercup_tmp_patch_${process.pid}.ini`);
            const iniContent = buildPatchIni({
              engine: manifest.engine || 'custom',
              strategy: manifest.strategy || 'archive_replace',
              targetLang: manifest.target_lang || 'zh',
              targetEncoding: manifest.encoding?.target || 'gbk',
              hook: { ...manifest.hook, proxy_dll: proxyDllName },
            });
            fs.writeFileSync(tmpIni, iniContent, 'utf8');
            try {
              overlaySingleFileIntoSandbox(sandboxDir, tmpIni, iniTargetRel);
            } finally {
              fs.rmSync(tmpIni, { force: true });
            }
          }
        }
        usedProxyDll = proxyDllName;
      }
    }

    type PatchManifestWithSceneJump = PatchManifest & {
      scene_jump_overlay_handled?: boolean;
      scene_jump_overlay_consumed?: unknown;
    };
    const manifestSceneJump = manifest as PatchManifestWithSceneJump;
    const sceneJumpOverlayHandled = manifestSceneJump.scene_jump_overlay_handled === true;
    const sceneJumpOverlayConsumed = Array.isArray(manifestSceneJump.scene_jump_overlay_consumed)
      ? manifestSceneJump.scene_jump_overlay_consumed
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => toPosix(item).replace(/^\.\//, '').replace(/^\/+/, ''))
      : [];
    const normJumpRelKey = (rel: string): string => {
      const cleaned = toPosix(rel).replace(/^\.\//, '').replace(/^\/+/, '');
      return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
    };
    const consumedKeySet = new Set(sceneJumpOverlayConsumed.map(normJumpRelKey));

    let sceneJumpFiles: SmokeOverlayFileEntry[] | undefined;
    if (validatedSceneJump && validatedSceneJump.files.length > 0) {
      if (sceneJumpOverlayHandled) {
        // All sceneJumpOverlay files were already packed into the smoke-only archive by the adapter;
        // skip copying them as loose files into the sandbox.
        sceneJumpFiles = [];
      } else {
        const remainingFiles =
          consumedKeySet.size > 0
            ? validatedSceneJump.files.filter((jf) => !consumedKeySet.has(normJumpRelKey(jf.relInside)))
            : validatedSceneJump.files;
        sceneJumpFiles = applySceneJumpFilesToSandbox(sandboxDir, remainingFiles);
      }
    }

    return {
      mode: 'manifest',
      runId,
      sandboxDir,
      manifest,
      manifestSha256,
      exeRel: chosenExeRel,
      exePath,
      exeArch,
      ...(usedProxyDll ? { usedProxyDll } : {}),
      ...(validatedSceneJump ? { sceneJumpOverlay: validatedSceneJump.relDisplay } : {}),
      ...(sceneJumpFiles ? { sceneJumpFiles } : {}),
      ...(sceneJumpOverlayHandled ? { sceneJumpOverlayHandled: true } : {}),
      ...(sceneJumpOverlayConsumed.length > 0 ? { sceneJumpOverlayConsumed } : {}),
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

interface OverlaySourceSpec {
  absOverlay: string;
  isFile: boolean;
  resolvedTarget: string;
}

function resolveOverlaySourceSpec(
  ws: string,
  overlayPath: string,
  overlayTarget?: string | null,
  homeDir?: string | null
): OverlaySourceSpec {
  const absOverlay = path.isAbsolute(overlayPath) ? path.resolve(overlayPath) : path.resolve(ws, overlayPath);
  if (isSymlinkPath(absOverlay) || !fs.existsSync(absOverlay)) {
    throw new SmokeError(`覆盖文件或目录不存在（或为符号链接）：${overlayPath}`);
  }
  const st = fs.statSync(absOverlay);
  if (!st.isFile() && !st.isDirectory()) {
    throw new SmokeError(`overlayPath 必须是常规文件或目录：${overlayPath}`);
  }

  let resolvedTarget = overlayTarget?.trim() ? toPosix(overlayTarget.trim()).replace(/\/+$/, '') : '';
  if (st.isFile() && !resolvedTarget) {
    const baseLow = path.basename(absOverlay).toLowerCase();
    const detected = scanWorkspace(ws, homeDir ?? null).hits.filter(
      (h) => !isBackupOrNonOriginalArchiveRel(h.path) && path.basename(h.path).toLowerCase() === baseLow
    );
    if (detected.length === 1) {
      resolvedTarget = toPosix(detected[0].path);
    } else if (detected.length > 1) {
      throw new SmokeError(
        `overlayPath 是单文件「${path.basename(absOverlay)}」，工作区存在多个同名封包（${detected.map((d) => d.path).join('、')}），请通过 overlayTarget 显式指定目标相对路径。`
      );
    } else {
      throw new SmokeError(
        `overlayPath 是单文件「${path.basename(absOverlay)}」，请通过 overlayTarget 指定其在游戏目录中的相对路径（例如 gyakumajyo_try/data.pac）。`
      );
    }
  }

  return {
    absOverlay,
    isFile: st.isFile(),
    resolvedTarget,
  };
}

function stageOverlayFilesIntoSandbox(params: {
  sandboxDir: string;
  chosenExeRel: string;
  overlayPathInput: string;
  spec: OverlaySourceSpec;
  contextLabel: string;
  enforceShrinkGuard: boolean;
}): {
  overlayPath: string;
  overlayTarget?: string;
  overlayDigest: string;
  overlayFiles: SmokeOverlayFileEntry[];
  overlayAbsFiles: Array<{ rel: string; absPath: string }>;
} {
  const { sandboxDir, chosenExeRel, overlayPathInput, spec, contextLabel, enforceShrinkGuard } = params;
  const sandboxBasenames = collectSandboxBasenameMap(sandboxDir);
  const overlayFiles: SmokeOverlayFileEntry[] = [];
  let resolvedTarget = spec.resolvedTarget;

  const stageCheckedOverlayFile = (srcFile: string, targetRel: string) => {
    const overlaid = overlaySingleFileIntoSandbox(sandboxDir, srcFile, targetRel);
    const ext = path.posix.extname(overlaid.rel).toLowerCase();
    if (enforceShrinkGuard && overlaid.existedBefore && !NON_ARCHIVE_OVERLAY_EXTS.has(ext)) {
      assertNoDestructiveShrinkReplace(
        {
          action: 'replace',
          targetRel: overlaid.rel,
          originalBytes: overlaid.originalBytes,
          replacementBytes: overlaid.bytes,
          contextLabel,
        },
        (msg) => new SmokeError(msg)
      );
    }
    const { originalBytes: _orig, ...entry } = overlaid;
    overlayFiles.push(entry);
  };

  if (spec.isFile) {
    stageCheckedOverlayFile(spec.absOverlay, resolvedTarget);
  } else {
    const collectedEntries = walkNonHiddenOverlayFiles(spec.absOverlay, (_full, relInside) => {
      if (resolvedTarget && pathStartsWithPrefix(relInside, resolvedTarget)) {
        throw new SmokeError(
          `overlayPath 目录内已包含「${resolvedTarget}/」子目录（命中 ${relInside}），再传 overlayTarget="${resolvedTarget}" 会导致双层嵌套路径且无法覆盖原文件；请省略 overlayTarget 后重试。`
        );
      }
    });
    if (!collectedEntries.length) {
      throw new SmokeError(`overlayPath 目录内没有可用于覆盖沙箱的文件：${overlayPathInput}`);
    }

    const rawExeSubdir = toPosix(path.posix.dirname(chosenExeRel)).replace(/\/+$/, '');
    const exeSubdir = rawExeSubdir && rawExeSubdir !== '.' ? rawExeSubdir : '';
    if (
      !resolvedTarget &&
      exeSubdir &&
      collectedEntries.every((e) => !pathStartsWithPrefix(e.relInside, exeSubdir)) &&
      collectedEntries.every((e) => !fs.existsSync(path.join(sandboxDir, ...e.relInside.split('/')))) &&
      collectedEntries.every((e) => !sandboxBasenames.has(path.posix.basename(e.relInside).toLowerCase()))
    ) {
      resolvedTarget = exeSubdir;
    }

    const prefix = resolvedTarget ? `${resolvedTarget.replace(/\/+$/, '')}/` : '';
    for (const entry of collectedEntries) {
      stageCheckedOverlayFile(entry.srcFull, `${prefix}${entry.relInside}`);
    }
    overlayFiles.sort((a, b) => a.rel.localeCompare(b.rel));
  }

  // General invariant: prevent silent no-op ("ghost") overlays that miss existing game files.
  const replacedAny = overlayFiles.some((f) => f.existedBefore);
  if (!replacedAny) {
    const misplacedHints: string[] = [];
    for (const f of overlayFiles) {
      const baseKey = path.posix.basename(f.rel).toLowerCase();
      const existingMatches = sandboxBasenames.get(baseKey);
      if (existingMatches && existingMatches.length > 0) {
        misplacedHints.push(`「${f.rel}」未命中原文件（沙箱中同名文件位于 ${existingMatches.slice(0, 2).join('、')}）`);
      }
    }
    if (misplacedHints.length > 0) {
      throw new SmokeError(
        `覆盖直测未替换任何已有游戏文件，疑似路径错位：${misplacedHints.slice(0, 3).join('；')}。请修正 overlayPath 目录结构或 overlayTarget。`
      );
    }
  }

  const overlayDigest = sha256Hex(
    Buffer.from(overlayFiles.map((f) => `${f.rel}:${f.sha256}`).join('\n'), 'utf8')
  );
  const overlayAbsFiles = overlayFiles.map((f) => ({
    rel: f.rel,
    absPath: path.join(sandboxDir, ...f.rel.split('/')),
  }));

  return {
    overlayPath: spec.absOverlay.replace(/\\/g, '/'),
    ...(resolvedTarget ? { overlayTarget: resolvedTarget } : {}),
    overlayDigest,
    overlayFiles,
    overlayAbsFiles,
  };
}

/**
 * Create an isolated hardlink sandbox directly from an external overlay directory
 * (e.g. a repacked v2 bundle directory) or a single replacement file (e.g. a repacked `data.pac`),
 * without requiring a `patch_manifest.json`.
 */
export function prepareSmokeSandboxFromOverlay(
  workspace: string,
  overlayPath: string,
  options: {
    overlayTarget?: string | null;
    exeOverride?: string;
    homeDir?: string | null;
  } = {}
): {
  mode: 'overlay';
  runId: string;
  sandboxDir: string;
  overlayPath: string;
  overlayTarget?: string;
  overlayDigest: string;
  overlayFiles: SmokeOverlayFileEntry[];
  exeRel: string;
  exePath: string;
  exeArch: 'x86' | 'x64' | 'unknown';
  cleanup: () => void;
} {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const exeInfo = inspectPrimaryGameExe(ws, { homeDir: options.homeDir ?? null });
  const chosenExeRel = toPosix(options.exeOverride?.trim() || exeInfo.exeRel || '');
  if (!chosenExeRel) {
    throw new SmokeError('工作区中未找到游戏主程序 (.exe)，无法执行运行时冒烟测试；可通过 exe 参数显式指定。');
  }
  const spec = resolveOverlaySourceSpec(ws, overlayPath, options.overlayTarget, options.homeDir);

  const runId = createSmokeRunId('run');
  const sandboxDir = wsPaths.smokeSandboxDir(runId);
  const { cleanup } = createHardlinkedSandboxBase(ws, sandboxDir, chosenExeRel);

  try {
    const staged = stageOverlayFilesIntoSandbox({
      sandboxDir,
      chosenExeRel,
      overlayPathInput: overlayPath,
      spec,
      contextLabel: 'vn_smoke_test(overlay)',
      enforceShrinkGuard: true,
    });
    const exePath = resolveSandboxExeAndSave(sandboxDir, chosenExeRel);
    return {
      mode: 'overlay',
      runId,
      sandboxDir,
      overlayPath: staged.overlayPath,
      ...(staged.overlayTarget ? { overlayTarget: staged.overlayTarget } : {}),
      overlayDigest: staged.overlayDigest,
      overlayFiles: staged.overlayFiles,
      exeRel: chosenExeRel,
      exePath,
      exeArch: resolveExeArchWithFallback(exePath, exeInfo.arch),
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export function prepareRawSmokeSandbox(
  workspace: string,
  options: { exeOverride?: string; homeDir?: string | null } = {}
): {
  mode: 'raw';
  runId: string;
  sandboxDir: string;
  exeRel: string;
  exePath: string;
  exeArch: 'x86' | 'x64' | 'unknown';
  cleanup: () => void;
} {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const exeInfo = inspectPrimaryGameExe(ws, { homeDir: options.homeDir ?? null });
  const chosenExeRel = toPosix(options.exeOverride?.trim() || exeInfo.exeRel || '');
  if (!chosenExeRel) {
    throw new SmokeError('工作区中未找到游戏主程序 (.exe)，无法启动实时冒烟窗口；可通过 exe 参数显式指定。');
  }

  const runId = createSmokeRunId('live');
  const sandboxDir = wsPaths.smokeSandboxDir(runId);
  const { cleanup } = createHardlinkedSandboxBase(ws, sandboxDir, chosenExeRel);
  try {
    const exePath = resolveSandboxExeAndSave(sandboxDir, chosenExeRel);
    return {
      mode: 'raw',
      runId,
      sandboxDir,
      exeRel: chosenExeRel,
      exePath,
      exeArch: resolveExeArchWithFallback(exePath, exeInfo.arch),
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export const MAX_PRESERVED_CRASH_SANDBOXES = 2;
export const PRESERVED_SANDBOX_MARKER = '.papercup_preserved.json';

export interface PreservedSandboxMetadata {
  preservedAt: string;
  sandboxRel: string;
  probeDirRel?: string | null;
  patchManifestRel?: string | null;
  reason?: string | null;
  exitCode?: number | null;
  errorDialog?: { title: string; text: string } | null;
}

interface PreservedSandboxEntry {
  absDir: string;
  relDir: string;
  probeAbsDir: string | null;
  preservedAtMs: number;
  metadata: PreservedSandboxMetadata | null;
}

const STALE_SANDBOX_DIR_RE = /^(?:run|raw|live|live-probe|probe-rpgm|probe)(?:-(?:unity|builtin))?-\d+/i;

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideDirSafe(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Mark an exited/crashed live-smoke sandbox directory as preserved for forensic inspection
 * (keeping staged artifacts, optional probe dir, and a copy of `patch_manifest.json`).
 */
export function markSandboxPreserved(
  workspace: string,
  sandboxDir: string,
  options: {
    probeDir?: string | null;
    patchManifestPath?: string | null;
    reason?: string | null;
    exitCode?: number | null;
    errorDialog?: { title: string; text: string } | null;
  } = {}
): string | null {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const absSandbox = path.resolve(sandboxDir);
  if (!isInsideDirSafe(ws, absSandbox) || !safeIsDir(absSandbox)) return null;

  const sandboxRel = displayRel(absSandbox, ws);
  let probeDirRel: string | null = null;
  if (options.probeDir) {
    const absProbe = path.resolve(options.probeDir);
    if (isInsideDirSafe(wsPaths.smokeTmpDir, absProbe) && safeIsDir(absProbe)) {
      probeDirRel = displayRel(absProbe, ws);
    }
  }

  let patchManifestRel: string | null = null;
  if (options.patchManifestPath) {
    const absManifest = path.isAbsolute(options.patchManifestPath)
      ? path.resolve(options.patchManifestPath)
      : path.resolve(ws, options.patchManifestPath);
    if (safeIsFile(absManifest)) {
      if (isInsideDirSafe(ws, absManifest)) patchManifestRel = displayRel(absManifest, ws);
      const forensicManifestDst = path.join(absSandbox, 'patch_manifest.json');
      if (!fs.existsSync(forensicManifestDst)) {
        try {
          fs.copyFileSync(absManifest, forensicManifestDst);
        } catch {
          // Best-effort forensic manifest copy
        }
      }
    }
  }

  const metadata: PreservedSandboxMetadata = {
    preservedAt: new Date().toISOString(),
    sandboxRel,
    ...(probeDirRel ? { probeDirRel } : {}),
    ...(patchManifestRel ? { patchManifestRel } : {}),
    ...(options.reason ? { reason: options.reason } : {}),
    ...(typeof options.exitCode === 'number' && Number.isFinite(options.exitCode) ? { exitCode: options.exitCode } : {}),
    ...(options.errorDialog ? { errorDialog: options.errorDialog } : {}),
  };

  try {
    fs.writeFileSync(path.join(absSandbox, PRESERVED_SANDBOX_MARKER), JSON.stringify(metadata, null, 2) + '\n', 'utf8');
  } catch {
    // Best-effort marker write
  }
  return sandboxRel;
}

function listPreservedSandboxes(workspace: string): PreservedSandboxEntry[] {
  const ws = realpathSafe(workspace);
  const smokeDir = resolveWorkspacePaths(ws).smokeTmpDir;
  if (!safeIsDir(smokeDir)) return [];

  const entries: PreservedSandboxEntry[] = [];
  let dirEnts: fs.Dirent[];
  try {
    dirEnts = fs.readdirSync(smokeDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const ent of dirEnts) {
    if (!ent.isDirectory()) continue;
    const absDir = path.join(smokeDir, ent.name);
    if (isSymlinkPath(absDir)) continue;
    const markerPath = path.join(absDir, PRESERVED_SANDBOX_MARKER);
    if (isSymlinkPath(markerPath) || !fs.existsSync(markerPath)) continue;

    const parsed = readJsonSafe<PreservedSandboxMetadata>(markerPath);
    const metadata = parsed && typeof parsed === 'object' ? parsed : null;
    const parsedTime = metadata ? Date.parse(String(metadata.preservedAt || '')) : NaN;
    let preservedAtMs = Number.isFinite(parsedTime) ? parsedTime : 0;
    if (!preservedAtMs) {
      try {
        preservedAtMs = fs.statSync(markerPath).mtimeMs;
      } catch {
        preservedAtMs = 0;
      }
    }

    let probeAbsDir: string | null = null;
    if (metadata?.probeDirRel) {
      const cand = path.resolve(ws, metadata.probeDirRel);
      if (isInsideDirSafe(smokeDir, cand) && !isSymlinkPath(cand)) probeAbsDir = cand;
    }
    entries.push({ absDir, relDir: displayRel(absDir, ws), probeAbsDir, preservedAtMs, metadata });
  }

  return entries.sort((a, b) => b.preservedAtMs - a.preservedAtMs || b.absDir.localeCompare(a.absDir));
}

/**
 * Keep at most `maxKeep` newest preserved crash sandboxes (and their associated temp probe dirs),
 * evicting older ones so disk usage stays strictly bounded.
 */
export function prunePreservedSandboxes(
  workspace: string,
  options: { maxKeep?: number; excludeAbsDirs?: ReadonlySet<string> } = {}
): number {
  const maxKeep = Math.max(0, Math.floor(options.maxKeep ?? MAX_PRESERVED_CRASH_SANDBOXES));
  const excludeKeys = new Set<string>();
  if (options.excludeAbsDirs) {
    for (const dir of options.excludeAbsDirs) {
      excludeKeys.add(normalizePathKey(dir));
    }
  }

  const all = listPreservedSandboxes(workspace);
  const retained: PreservedSandboxEntry[] = [];
  const evicted: PreservedSandboxEntry[] = [];

  for (const entry of all) {
    const key = normalizePathKey(entry.absDir);
    if (excludeKeys.has(key) || retained.length < maxKeep) {
      retained.push(entry);
    } else {
      evicted.push(entry);
    }
  }

  const retainedProbeKeys = new Set<string>(excludeKeys);
  for (const entry of retained) {
    if (entry.probeAbsDir) {
      retainedProbeKeys.add(normalizePathKey(entry.probeAbsDir));
    }
  }

  let removed = 0;
  for (const entry of evicted) {
    safeRmDir(entry.absDir, 2);
    if (entry.probeAbsDir && !retainedProbeKeys.has(normalizePathKey(entry.probeAbsDir))) {
      safeRmDir(entry.probeAbsDir, 2);
    }
    removed += 1;
  }
  return removed;
}

/**
 * Remove all preserved crash sandboxes (and their associated temp probe dirs).
 * Called on explicit live-smoke `stop()`.
 */
export function cleanupAllPreservedSandboxes(
  workspace: string,
  excludeAbsDirs?: ReadonlySet<string>
): number {
  return prunePreservedSandboxes(workspace, { maxKeep: 0, excludeAbsDirs });
}

/**
 * Reap stale unmarked smoke sandboxes/probes under `.papercup/tmp/smoke/` while keeping
 * active sandboxes, bounded preserved crash sandboxes (max 2), and `live-snaps`/`frames`/`last-probe`.
 */
export function reapStaleSmokeSandboxes(
  workspace: string,
  options: {
    activeSandboxDir?: string | null;
    activeProbeDir?: string | null;
    maxPreserved?: number;
  } = {}
): void {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const smokeDir = wsPaths.smokeTmpDir;
  if (isSymlinkPath(smokeDir) || !fs.existsSync(smokeDir)) return;

  const protectedKeys = new Set<string>();
  if (options.activeSandboxDir) protectedKeys.add(normalizePathKey(options.activeSandboxDir));
  if (options.activeProbeDir) protectedKeys.add(normalizePathKey(options.activeProbeDir));

  prunePreservedSandboxes(ws, {
    maxKeep: options.maxPreserved ?? MAX_PRESERVED_CRASH_SANDBOXES,
    excludeAbsDirs: protectedKeys,
  });

  for (const preserved of listPreservedSandboxes(ws)) {
    protectedKeys.add(normalizePathKey(preserved.absDir));
    if (preserved.probeAbsDir) {
      protectedKeys.add(normalizePathKey(preserved.probeAbsDir));
    }
  }

  try {
    for (const ent of fs.readdirSync(smokeDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (!STALE_SANDBOX_DIR_RE.test(ent.name)) continue;
      const full = path.join(smokeDir, ent.name);
      if (isSymlinkPath(full)) continue;
      if (protectedKeys.has(normalizePathKey(full))) continue;
      safeRmDir(full, 2);
    }
  } catch {
    // best-effort reap only
  }
}

/**
 * Create an isolated hardlink sandbox under `.papercup/tmp/re-trace/<runId>/`
 * for read-only Win32 API / hardware-breakpoint tracing without touching original files.
 * Optionally stages an external overlay directory or single file for low-cost I/O override verification.
 */
export function prepareReadOnlyTraceSandbox(
  workspace: string,
  exeRel: string,
  options: { homeDir?: string | null; overlayPath?: string; overlayTarget?: string | null } = {}
): {
  runId: string;
  sandboxDir: string;
  exeRel: string;
  exePath: string;
  exeArch: 'x86' | 'x64' | 'unknown';
  overlayPath?: string;
  overlayTarget?: string;
  overlayDigest?: string;
  overlayFiles?: SmokeOverlayFileEntry[];
  overlayAbsFiles?: Array<{ rel: string; absPath: string }>;
  cleanup: () => void;
} {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const trimmedRel = toPosix(String(exeRel ?? '').trim()).replace(/^\.\//, '');
  if (!trimmedRel || path.isAbsolute(trimmedRel) || !trimmedRel.toLowerCase().endsWith('.exe')) {
    throw new SmokeError(`目标可执行文件必须是工作区内的 .exe 相对路径：${exeRel}`);
  }
  const absExe = path.resolve(ws, trimmedRel);
  if (!isInsideDirSafe(ws, absExe)) {
    throw new SmokeError(`目标可执行文件路径越界：${exeRel}`);
  }
  if (!safeIsFile(absExe)) {
    throw new SmokeError(`目标可执行文件不存在（或为符号链接）：${exeRel}`);
  }
  const realExe = realpathSafe(absExe);
  if (!isInsideDirSafe(ws, realExe)) {
    throw new SmokeError(`目标可执行文件真实路径越界：${exeRel}`);
  }

  const normalizedExeRel = toPosix(path.relative(ws, absExe));
  const overlayInput = options.overlayPath?.trim();
  const overlaySpec = overlayInput
    ? resolveOverlaySourceSpec(ws, overlayInput, options.overlayTarget, options.homeDir)
    : null;

  const runId = createSmokeRunId('trace');
  const sandboxDir = wsPaths.reTraceSandboxDir(runId);
  const { cleanup } = createHardlinkedSandboxBase(ws, sandboxDir, normalizedExeRel);

  try {
    const staged =
      overlaySpec && overlayInput
        ? stageOverlayFilesIntoSandbox({
            sandboxDir,
            chosenExeRel: normalizedExeRel,
            overlayPathInput: overlayInput,
            spec: overlaySpec,
            contextLabel: 'vn_re_trace(overlay)',
            enforceShrinkGuard: false,
          })
        : null;
    const exePath = resolveSandboxExeAndSave(sandboxDir, normalizedExeRel);
    const exeInfo = inspectPrimaryGameExe(ws, { homeDir: options.homeDir ?? null });
    return {
      runId,
      sandboxDir,
      exeRel: normalizedExeRel,
      exePath,
      exeArch: resolveExeArchWithFallback(exePath, exeInfo.arch),
      ...(staged
        ? {
            overlayPath: staged.overlayPath,
            ...(staged.overlayTarget ? { overlayTarget: staged.overlayTarget } : {}),
            overlayDigest: staged.overlayDigest,
            overlayFiles: staged.overlayFiles,
            overlayAbsFiles: staged.overlayAbsFiles,
          }
        : {}),
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

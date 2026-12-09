/**
 * Shared helpers for GameAdapterProvider implementations (`builtin-archives`,
 * `legacy-skill-bridge`, `rgss`, `rpgmaker`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { readManifest } from '../../classify.js';
import { isSymlinkPath } from '../../fs-safe.js';
import type { PatchArtifactEntry, PatchManifest } from '../../patch-utils.js';
import {
  classifyVnScripts,
  unpackVnArchives,
  writebackLegacyOrBuiltinPatch,
} from '../../pipeline-ops.js';
import { TRACKS } from '../../types.js';
import { resolveWorkspacePaths } from '../../workspace-paths.js';
import type {
  AdapterDetectionMatch,
  AdapterProviderBuildPatchOptions,
  AdapterProviderBuildPatchResult,
  AdapterProviderExtractOptions,
  AdapterProviderExtractResult,
  AdapterProviderKind,
} from '../types.js';

function countJsonlRows(filePath: string): number {
  if (isSymlinkPath(filePath) || !fs.existsSync(filePath)) return 0;
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0).length;
}

export function readPatchManifestJson(manifestPath: string): PatchManifest {
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')) as PatchManifest;
}

export async function extractViaPipelineClassify(
  provider: { id: string; kind: AdapterProviderKind },
  workspace: string,
  match: AdapterDetectionMatch,
  options: AdapterProviderExtractOptions,
  shouldUnpack: boolean
): Promise<AdapterProviderExtractResult> {
  if (shouldUnpack) {
    await unpackVnArchives(workspace, { engine: match.engine, homeDir: options.homeDir }, options.signal);
  }
  await classifyVnScripts(workspace, {
    engine: match.engine,
    out: options.outDir,
    report: options.reportDest ?? undefined,
    homeDir: options.homeDir,
    extraEnv: options.extraEnv,
  });
  const wsPaths = resolveWorkspacePaths(workspace);
  const scenarioPath = wsPaths.buildTrackFile('scenario');
  const uiPath = wsPaths.buildTrackFile('ui');
  const manifest = readManifest(workspace) ?? {};
  const scenarioCount = countJsonlRows(scenarioPath);
  const uiCount = countJsonlRows(uiPath);
  return {
    providerId: provider.id,
    kind: provider.kind,
    name: match.name,
    engine: String(manifest.engine || match.engine),
    scenarioCount,
    uiCount,
    totalCount: scenarioCount + uiCount,
    files: Array.isArray(manifest.files) ? manifest.files.map(String) : [],
    digest: String(manifest.digest || ''),
    scenarioPath,
    uiPath,
    manifestPath: wsPaths.textManifestFile,
    tracks: TRACKS,
  };
}

export async function buildLegacyOrBuiltinPatch(
  provider: { id: string; kind: AdapterProviderKind },
  workspace: string,
  match: AdapterDetectionMatch,
  options: AdapterProviderBuildPatchOptions
): Promise<AdapterProviderBuildPatchResult> {
  const wsPaths = resolveWorkspacePaths(workspace);
  const res = await writebackLegacyOrBuiltinPatch(
    workspace,
    {
      dest: options.outPatchDir,
      unpacked: options.unpacked,
      encoding: options.encoding,
      force: options.force,
      homeDir: options.homeDir,
    },
    options.signal
  );
  const patchDir = String(res.patch_dir || wsPaths.patchDir);
  const manifestPath = String(res.manifest_path || path.join(patchDir, 'patch_manifest.json'));
  const manifest = readPatchManifestJson(manifestPath);
  return {
    providerId: provider.id,
    kind: provider.kind,
    name: match.name,
    engine: match.engine,
    patchDir,
    manifestPath,
    manifest,
    artifacts: (Array.isArray(manifest.artifacts) ? manifest.artifacts : []) as PatchArtifactEntry[],
    installScript: String(res.install_script || path.join(patchDir, 'install_patch.bat')),
    uninstallScript: String(res.uninstall_script || path.join(patchDir, 'uninstall_patch.bat')),
    lastPatchPath: wsPaths.lastPatchFile,
  };
}

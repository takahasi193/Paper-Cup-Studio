/**
 * GameAdapterProvider for RPG Maker MV / MZ (`www/data/System.json` & `data/System.json`).
 */

import path from 'node:path';
import { resolveHomeDir } from '../../fs-safe.js';
import { requireReadyLocalization } from '../../pipeline-ops.js';
import {
  RPGMAKER_ARCHIVE_KIND,
  detectRpgMakerProject,
  isRpgMakerEngine,
} from '../../project-detect.js';
import { buildRpgMakerPatchBundle, extractRpgMakerToWorkspace } from '../../rpgmaker.js';
import { TRACKS } from '../../types.js';
import { resolveWorkspacePaths } from '../../workspace-paths.js';
import type {
  AdapterDetectionMatch,
  AdapterProviderBuildPatchOptions,
  AdapterProviderBuildPatchResult,
  AdapterProviderDetectOptions,
  AdapterProviderExtractOptions,
  AdapterProviderExtractResult,
  GameAdapterProvider,
} from '../types.js';
import { readPatchManifestJson } from './shared.js';

export const rpgMakerProvider: GameAdapterProvider = {
  id: 'rpgmaker',
  kind: 'rpgmaker',
  displayName: 'RPG Maker MV / MZ (JSON)',
  priority: 80,
  capabilities: Object.freeze({
    extract: true,
    buildPatch: true,
    supportsDeltaPatch: true,
    requiresUnpack: false,
    supportsComposition: false,
    supportsStagedAssets: true,
    scriptOverlayMode: 'loose_files',
    uiAssetMode: 'platform_loose',
  }),

  detect(workspace: string, options: AdapterProviderDetectOptions = {}): AdapterDetectionMatch | null {
    const explicitEngine = (options.engine || '').trim().toLowerCase();
    const explicitAdapter = (options.adapterName || '').trim().toLowerCase();
    if (
      explicitEngine &&
      !isRpgMakerEngine(explicitEngine) &&
      explicitEngine !== 'rpgmaker' &&
      explicitEngine !== RPGMAKER_ARCHIVE_KIND
    ) {
      return null;
    }
    if (
      explicitAdapter &&
      !isRpgMakerEngine(explicitAdapter) &&
      explicitAdapter !== this.id &&
      explicitAdapter !== 'rpgmaker' &&
      explicitAdapter !== RPGMAKER_ARCHIVE_KIND
    ) {
      return null;
    }
    const det = detectRpgMakerProject(workspace, { scanPluginClues: false });
    if (!det) return null;
    if (explicitEngine && isRpgMakerEngine(explicitEngine) && det.engine !== explicitEngine) {
      return null;
    }
    if (explicitAdapter && isRpgMakerEngine(explicitAdapter) && det.engine !== explicitAdapter) {
      return null;
    }

    return {
      providerId: this.id,
      kind: 'rpgmaker',
      name: det.engine,
      engine: det.engine,
      displayName: det.displayName,
      priority: this.priority,
      verified: true,
      gameRootRel: det.gameRootRel,
      defaultExe: det.defaultExe,
      scriptOverlayMode: 'loose_files',
      uiAssetMode: 'platform_loose',
      metadata: {
        variant: det.variant,
        dataDirRel: det.dataDirRel,
        fontsDirRel: det.fontsDirRel,
        mapFileCount: det.mapFileCount,
        hasEncryptedImages: det.hasEncryptedImages,
      },
    };
  },

  async extract(
    workspace: string,
    _match: AdapterDetectionMatch,
    options: AdapterProviderExtractOptions = {}
  ): Promise<AdapterProviderExtractResult> {
    const extracted = extractRpgMakerToWorkspace(workspace, {
      gameDir: options.gameDir,
      outDir: options.outDir,
      reportDest: options.reportDest,
    });
    return {
      providerId: this.id,
      kind: 'rpgmaker',
      name: extracted.engine,
      engine: extracted.engine,
      scenarioCount: extracted.scenarioRows.length,
      uiCount: extracted.uiRows.length,
      totalCount: extracted.rows.length,
      files: extracted.files,
      digest: extracted.digest,
      scenarioPath: extracted.scenarioPath,
      uiPath: extracted.uiPath,
      manifestPath: extracted.manifestPath,
      tracks: TRACKS,
      warnings: extracted.warnings,
    };
  },

  async buildPatch(
    workspace: string,
    match: AdapterDetectionMatch,
    options: AdapterProviderBuildPatchOptions = {}
  ): Promise<AdapterProviderBuildPatchResult> {
    const homeDir = options.homeDir !== undefined ? options.homeDir : resolveHomeDir();
    const loc =
      options.profile && options.memory
        ? { profile: options.profile, memory: options.memory }
        : requireReadyLocalization(workspace, homeDir);
    const outcome = buildRpgMakerPatchBundle(workspace, loc.profile, loc.memory, {
      gameDir: options.gameDir,
      dest: options.outPatchDir ?? null,
      force: Boolean(options.force),
    });
    const manifest = readPatchManifestJson(outcome.manifest_path);
    const wsPaths = resolveWorkspacePaths(workspace);
    return {
      providerId: this.id,
      kind: 'rpgmaker',
      name: match.name,
      engine: match.engine,
      patchDir: outcome.patch_dir,
      manifestPath: outcome.manifest_path,
      manifest,
      artifacts: outcome.artifacts,
      installScript: outcome.install_script,
      uninstallScript: outcome.uninstall_script,
      lastPatchPath: path.resolve(wsPaths.lastPatchFile),
    };
  },
};

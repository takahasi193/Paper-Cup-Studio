/**
 * GameAdapterProvider for v2 `adapter.json` (schema: 2) declarative adapters.
 */

import {
  resolveGameAdapterDeliveryModes,
  resolveWorkspaceGameAdapter,
  runAdapterBuildPatchForWorkspace,
  runAdapterExtractToWorkspace,
} from '../../adapter.js';
import { TRACKS } from '../../types.js';
import type {
  AdapterDetectionMatch,
  AdapterProviderBuildPatchOptions,
  AdapterProviderBuildPatchResult,
  AdapterProviderDetectOptions,
  AdapterProviderExtractOptions,
  AdapterProviderExtractResult,
  GameAdapterProvider,
} from '../types.js';

function requireResolvedV2Adapter(
  workspace: string,
  match: AdapterDetectionMatch,
  options: { homeDir?: string | null; repoAdaptersDir?: string | null }
) {
  const resolved =
    match.resolvedAdapter ??
    resolveWorkspaceGameAdapter(workspace, {
      homeDir: options.homeDir,
      repoAdaptersDir: options.repoAdaptersDir,
      adapterName: match.name,
    });
  if (!resolved || resolved.kind !== 'v2') {
    throw new Error(`v2 GameAdapter not found for ${match.name}`);
  }
  return resolved;
}

export const v2ManifestProvider: GameAdapterProvider = {
  id: 'v2-manifest',
  kind: 'v2',
  displayName: 'v2 GameAdapter (adapter.json)',
  priority: 100,
  capabilities: Object.freeze({
    extract: true,
    buildPatch: true,
    supportsDeltaPatch: true,
    requiresUnpack: false,
    supportsComposition: true,
    supportsStagedAssets: true,
    scriptOverlayMode: 'loose_files',
    uiAssetMode: 'platform_loose',
  }),

  detect(workspace: string, options: AdapterProviderDetectOptions = {}): AdapterDetectionMatch | null {
    const explicitEngine = (options.engine || '').trim().toLowerCase();
    const resolved = resolveWorkspaceGameAdapter(workspace, {
      homeDir: options.homeDir,
      repoAdaptersDir: options.repoAdaptersDir,
      adapterName: options.adapterName,
    });
    if (!resolved || resolved.kind !== 'v2') return null;
    if (
      explicitEngine &&
      resolved.engine.toLowerCase() !== explicitEngine &&
      resolved.name.toLowerCase() !== explicitEngine
    ) {
      return null;
    }
    if (!options.includeUnverified && !resolved.verified) return null;

    const matchPriority =
      typeof resolved.manifest?.match?.priority === 'number' && Number.isFinite(resolved.manifest.match.priority)
        ? 100 + resolved.manifest.match.priority
        : 100;

    const deliveryModes = resolveGameAdapterDeliveryModes(resolved);

    return {
      providerId: this.id,
      kind: 'v2',
      name: resolved.name,
      engine: resolved.engine,
      displayName: resolved.manifest?.description || `v2:${resolved.name}`,
      priority: matchPriority,
      verified: resolved.verified,
      defaultExe: resolved.manifest?.default_exe ?? null,
      scriptOverlayMode: deliveryModes.scriptOverlayMode,
      uiAssetMode: deliveryModes.uiAssetMode,
      resolvedAdapter: resolved,
      metadata: {
        tier: resolved.tier,
        directory: resolved.directory,
        manifestPath: resolved.manifestPath,
        extends: resolved.manifest?.extends,
        capabilities: resolved.manifest?.capabilities ?? [],
        scriptOverlayMode: deliveryModes.scriptOverlayMode,
        uiAssetMode: deliveryModes.uiAssetMode,
      },
    };
  },

  async extract(
    workspace: string,
    match: AdapterDetectionMatch,
    options: AdapterProviderExtractOptions = {}
  ): Promise<AdapterProviderExtractResult> {
    const resolved = requireResolvedV2Adapter(workspace, match, options);
    const res = await runAdapterExtractToWorkspace(workspace, resolved, {
      homeDir: options.homeDir,
      repoAdaptersDir: options.repoAdaptersDir,
      gameDir: options.gameDir,
      extraEnv: options.extraEnv,
      signal: options.signal,
    });
    return {
      providerId: this.id,
      kind: 'v2',
      name: res.adapter.name,
      engine: res.engine,
      scenarioCount: res.scenarioCount,
      uiCount: res.uiCount,
      totalCount: res.totalCount,
      files: res.files,
      digest: res.digest,
      scenarioPath: res.scenarioPath,
      uiPath: res.uiPath,
      manifestPath: res.manifestPath,
      tracks: TRACKS,
    };
  },

  async buildPatch(
    workspace: string,
    match: AdapterDetectionMatch,
    options: AdapterProviderBuildPatchOptions = {}
  ): Promise<AdapterProviderBuildPatchResult> {
    const resolved = requireResolvedV2Adapter(workspace, match, options);
    const built = await runAdapterBuildPatchForWorkspace(workspace, resolved, {
      homeDir: options.homeDir,
      repoAdaptersDir: options.repoAdaptersDir,
      gameDir: options.gameDir,
      outPatchDir: options.outPatchDir,
      signal: options.signal,
    });
    return {
      providerId: this.id,
      kind: 'v2',
      name: built.adapter.name,
      engine: built.adapter.engine,
      patchDir: built.patchDir,
      manifestPath: built.manifestPath,
      manifest: built.manifest,
      artifacts: built.artifacts,
      installScript: built.installScript,
      uninstallScript: built.uninstallScript,
      lastPatchPath: built.lastPatchPath,
    };
  },
};

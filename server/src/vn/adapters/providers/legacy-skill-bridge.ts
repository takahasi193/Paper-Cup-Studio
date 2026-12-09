/**
 * GameAdapterProvider bridging legacy 4-script (`unpack`/`repack`/`extract`/`apply`)
 * and direct (`extract` + `apply`) engine skill packages.
 */

import { resolveWorkspaceGameAdapter } from '../../adapter.js';
import type {
  AdapterDetectionMatch,
  AdapterProviderDetectOptions,
  GameAdapterProvider,
} from '../types.js';
import { buildLegacyOrBuiltinPatch, extractViaPipelineClassify } from './shared.js';

export const legacySkillBridgeProvider: GameAdapterProvider = {
  id: 'legacy-skill-bridge',
  kind: 'legacy_skill',
  displayName: 'Legacy Engine Skill Bridge (engine-*/)',
  priority: 40,
  capabilities: Object.freeze({
    extract: true,
    buildPatch: true,
    supportsDeltaPatch: true,
    requiresUnpack: true,
    supportsComposition: false,
    supportsStagedAssets: true,
    scriptOverlayMode: 'replace_archive',
    uiAssetMode: 'platform_loose',
  }),

  detect(workspace: string, options: AdapterProviderDetectOptions = {}): AdapterDetectionMatch | null {
    const explicitEngine = (options.engine || '').trim().toLowerCase();
    const resolved = resolveWorkspaceGameAdapter(workspace, {
      homeDir: options.homeDir,
      repoAdaptersDir: options.repoAdaptersDir,
      adapterName: options.adapterName,
    });
    if (!resolved || resolved.kind !== 'legacy_skill') return null;
    if (
      explicitEngine &&
      resolved.engine.toLowerCase() !== explicitEngine &&
      resolved.name.toLowerCase() !== explicitEngine
    ) {
      return null;
    }
    if (!options.includeUnverified && !resolved.verified) return null;

    const pipeline = resolved.legacySkill?.pipeline ?? 'skill';

    return {
      providerId: this.id,
      kind: 'legacy_skill',
      name: resolved.name,
      engine: resolved.engine,
      displayName: `Legacy Skill (${resolved.legacySkill?.skillName || resolved.name})`,
      priority: this.priority,
      verified: resolved.verified,
      scriptOverlayMode: pipeline === 'direct' ? 'loose_files' : 'replace_archive',
      uiAssetMode: 'platform_loose',
      resolvedAdapter: resolved,
      metadata: {
        tier: resolved.tier,
        directory: resolved.directory,
        pipeline,
        skillName: resolved.legacySkill?.skillName ?? resolved.name,
      },
    };
  },

  extract(workspace, match, options = {}) {
    const pipeline = String(match.metadata?.pipeline || match.resolvedAdapter?.legacySkill?.pipeline || 'skill');
    return extractViaPipelineClassify(this, workspace, match, options, pipeline === 'skill');
  },

  buildPatch(workspace, match, options = {}) {
    return buildLegacyOrBuiltinPatch(this, workspace, match, options);
  },
};

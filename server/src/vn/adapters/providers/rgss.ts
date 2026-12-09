/**
 * GameAdapterProvider for RPG Maker XP / VX / VX Ace (RGSS1 / RGSS2 / RGSS3).
 */

import { detectRgssProject, isRgssEngine } from '../../rgss.js';
import type {
  AdapterDetectionMatch,
  AdapterProviderDetectOptions,
  GameAdapterProvider,
} from '../types.js';
import { buildLegacyOrBuiltinPatch, extractViaPipelineClassify } from './shared.js';

export const rgssProvider: GameAdapterProvider = {
  id: 'rgss',
  kind: 'rgss',
  displayName: 'RPG Maker XP / VX / VX Ace (RGSS)',
  priority: 75,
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
    const explicitAdapter = (options.adapterName || '').trim().toLowerCase();
    if (explicitEngine && !isRgssEngine(explicitEngine) && explicitEngine !== 'rgss') return null;
    if (
      explicitAdapter &&
      !isRgssEngine(explicitAdapter) &&
      explicitAdapter !== this.id &&
      explicitAdapter !== 'rgss'
    ) {
      return null;
    }
    const det = detectRgssProject(workspace);
    if (!det) return null;
    if (explicitEngine && isRgssEngine(explicitEngine) && det.engine !== explicitEngine) return null;
    if (explicitAdapter && isRgssEngine(explicitAdapter) && det.engine !== explicitAdapter) return null;

    return {
      providerId: this.id,
      kind: 'rgss',
      name: det.engine,
      engine: det.engine,
      displayName: det.displayName,
      priority: this.priority,
      verified: true,
      gameRootRel: det.gameRootRel,
      defaultExe: det.defaultExe,
      scriptOverlayMode: det.layout === 'loose' ? 'loose_files' : 'replace_archive',
      uiAssetMode: 'platform_loose',
      metadata: {
        rgssVersion: det.rgssVersion,
        layout: det.layout,
        archiveRel: det.archiveRel,
        dataDirRel: det.dataDirRel,
        libraryDll: det.libraryDll,
      },
    };
  },

  extract(workspace, match, options = {}) {
    return extractViaPipelineClassify(this, workspace, match, options, match.metadata?.layout === 'archive');
  },

  buildPatch(workspace, match, options = {}) {
    return buildLegacyOrBuiltinPatch(this, workspace, match, options);
  },
};

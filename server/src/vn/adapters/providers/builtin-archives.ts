/**
 * GameAdapterProvider for built-in pure-Node archive engines
 * (Ren'Py `.rpa`, KiriKiri `.xp3`, PE+ZIP, NScripter `.nsa`).
 */

import { BUILTIN_ARCHIVE_KINDS, scanWorkspace } from '../../archives.js';
import { resolveHomeDir } from '../../fs-safe.js';
import type {
  AdapterDetectionMatch,
  AdapterProviderDetectOptions,
  GameAdapterProvider,
} from '../types.js';
import { buildLegacyOrBuiltinPatch, extractViaPipelineClassify } from './shared.js';

const BUILTIN_ARCHIVE_PROVIDER_KINDS = new Set(
  Array.from(BUILTIN_ARCHIVE_KINDS).filter((k) => k !== 'rgss')
);

export const builtinArchivesProvider: GameAdapterProvider = {
  id: 'builtin-archives',
  kind: 'builtin',
  displayName: 'Built-in Archive Engines (RPA / XP3 / PE+ZIP / NSA)',
  priority: 60,
  capabilities: Object.freeze({
    extract: true,
    buildPatch: true,
    supportsDeltaPatch: true,
    requiresUnpack: true,
    supportsComposition: false,
    supportsStagedAssets: true,
    scriptOverlayMode: 'archive_overlay',
    uiAssetMode: 'platform_loose',
  }),

  detect(workspace: string, options: AdapterProviderDetectOptions = {}): AdapterDetectionMatch | null {
    const homeDir = options.homeDir !== undefined ? options.homeDir : resolveHomeDir();
    const explicitEngine = (options.engine || '').trim().toLowerCase();
    const explicitAdapter = (options.adapterName || '').trim().toLowerCase();
    const scan = scanWorkspace(workspace, homeDir);
    const hits = scan.hits.filter(
      (h) =>
        BUILTIN_ARCHIVE_PROVIDER_KINDS.has(h.kind) &&
        h.extra?.override_builtin !== 1 &&
        (!explicitEngine || h.engine.toLowerCase() === explicitEngine || h.kind.toLowerCase() === explicitEngine) &&
        (!explicitAdapter ||
          explicitAdapter === this.id ||
          explicitAdapter === 'builtin' ||
          explicitAdapter === `builtin:${h.engine.toLowerCase()}` ||
          h.engine.toLowerCase() === explicitAdapter ||
          h.kind.toLowerCase() === explicitAdapter)
    );
    if (!hits.length) return null;

    const primary = hits[0];
    const archivePaths = hits
      .filter((h) => h.engine === primary.engine && h.kind === primary.kind)
      .map((h) => h.path);
    const scriptOverlayMode =
      primary.kind === 'rpa'
        ? 'loose_files'
        : primary.kind === 'xp3'
          ? 'archive_overlay'
          : 'replace_archive';

    return {
      providerId: this.id,
      kind: 'builtin',
      name: `builtin:${primary.engine}`,
      engine: primary.engine,
      displayName: `Built-in ${primary.engine} (${primary.kind})`,
      priority: this.priority,
      verified: true,
      scriptOverlayMode,
      uiAssetMode: 'platform_loose',
      metadata: {
        archiveKind: primary.kind,
        archivePaths,
      },
    };
  },

  extract(workspace, match, options = {}) {
    return extractViaPipelineClassify(this, workspace, match, options, true);
  },

  buildPatch(workspace, match, options = {}) {
    return buildLegacyOrBuiltinPatch(this, workspace, match, options);
  },
};

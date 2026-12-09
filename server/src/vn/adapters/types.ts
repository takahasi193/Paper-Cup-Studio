/**
 * Unified GameAdapterProvider contract for all VN localization backends
 * (`v2`, `rpgmaker`, `rgss`, `unity`, `builtin`, `legacy_skill`).
 *
 * Pure TypeScript types only — zero upward imports, zero external dependencies.
 */

import type { LocalizationProfile, ProjectMemory, TrackName } from '../types.js';
import type {
  PatchArtifactEntry,
  PatchManifest,
  ScriptOverlayMode,
  UiAssetMode,
} from '../patch-utils.js';
import type { ResolvedGameAdapter } from '../adapter.js';

export type { ScriptOverlayMode, UiAssetMode };

export type AdapterProviderKind =
  | 'v2'
  | 'rpgmaker'
  | 'rgss'
  | 'unity'
  | 'builtin'
  | 'legacy_skill';

export interface AdapterProviderCapabilities {
  /** Whether `extract` produces standard workspace `scenario.jsonl` / `ui.jsonl` corpus rows. */
  extract: boolean;
  /** Whether `buildPatch` produces a standard `papercup-delta-patch` bundle (`patch_manifest.json`). */
  buildPatch: boolean;
  /** Whether the provider supports incremental / partial delta patching. */
  supportsDeltaPatch: boolean;
  /** Whether the provider requires an explicit archive unpack step prior to script extraction. */
  requiresUnpack: boolean;
  /** Whether the provider can compose via `extends` (v2 adapter composition). */
  supportsComposition: boolean;
  /** Whether the provider directly handles font/UI asset integration during patch build. */
  supportsStagedAssets: boolean;
  /** How modified script files are delivered/overlaid at runtime (provider-level default). */
  scriptOverlayMode: ScriptOverlayMode;
  /** Whether localized UI art assets are merged loose by the platform or packed by the adapter. */
  uiAssetMode: UiAssetMode;
}

export type EffectiveAdapterCapabilities = AdapterProviderCapabilities;

export interface AdapterProviderDetectOptions {
  homeDir?: string | null;
  repoAdaptersDir?: string | null;
  engine?: string;
  adapterName?: string;
  includeUnverified?: boolean;
}

export interface AdapterDetectionMatch {
  providerId: string;
  kind: AdapterProviderKind;
  name: string;
  engine: string;
  displayName: string;
  priority: number;
  verified: boolean;
  gameRootRel?: string;
  defaultExe?: string | null;
  /** Per-match resolved script overlay mode (overrides provider-level default when present). */
  scriptOverlayMode?: ScriptOverlayMode;
  /** Per-match resolved UI asset mode (overrides provider-level default when present). */
  uiAssetMode?: UiAssetMode;
  resolvedAdapter?: ResolvedGameAdapter;
  metadata?: Record<string, unknown>;
}

export interface AdapterProviderExtractOptions {
  homeDir?: string | null;
  repoAdaptersDir?: string | null;
  gameDir?: string;
  outDir?: string;
  reportDest?: string | null;
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
}

export interface AdapterProviderExtractResult {
  providerId: string;
  kind: AdapterProviderKind;
  name: string;
  engine: string;
  scenarioCount: number;
  uiCount: number;
  totalCount: number;
  files: string[];
  digest: string;
  scenarioPath: string;
  uiPath: string;
  manifestPath: string;
  tracks: readonly TrackName[];
  warnings?: string[];
}

export interface AdapterProviderBuildPatchOptions {
  homeDir?: string | null;
  repoAdaptersDir?: string | null;
  gameDir?: string;
  outPatchDir?: string;
  unpacked?: string;
  encoding?: string;
  force?: boolean;
  profile?: LocalizationProfile;
  memory?: ProjectMemory;
  signal?: AbortSignal;
}

export interface AdapterProviderBuildPatchResult {
  providerId: string;
  kind: AdapterProviderKind;
  name: string;
  engine: string;
  patchDir: string;
  manifestPath: string;
  manifest: PatchManifest | Record<string, unknown>;
  artifacts: PatchArtifactEntry[];
  installScript: string;
  uninstallScript: string;
  lastPatchPath?: string;
}

export interface GameAdapterProvider {
  readonly id: string;
  readonly kind: AdapterProviderKind;
  readonly displayName: string;
  readonly priority: number;
  readonly capabilities: Readonly<AdapterProviderCapabilities>;

  detect(
    workspace: string,
    options?: AdapterProviderDetectOptions
  ): AdapterDetectionMatch | null;

  extract(
    workspace: string,
    match: AdapterDetectionMatch,
    options?: AdapterProviderExtractOptions
  ): Promise<AdapterProviderExtractResult>;

  buildPatch(
    workspace: string,
    match: AdapterDetectionMatch,
    options?: AdapterProviderBuildPatchOptions
  ): Promise<AdapterProviderBuildPatchResult>;
}

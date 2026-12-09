/**
 * Unified GameAdapterProvider registry resolving `v2`, `rpgmaker`, `rgss`, `unity`,
 * `builtin`, and `legacy_skill` localization providers behind a single deterministic contract.
 *
 * Pure TypeScript using Node built-ins only; strictly acyclic over L2 providers.
 */

import { builtinArchivesProvider } from './providers/builtin-archives.js';
import { legacySkillBridgeProvider } from './providers/legacy-skill-bridge.js';
import { rgssProvider } from './providers/rgss.js';
import { rpgMakerProvider } from './providers/rpgmaker.js';
import { unityProvider } from './providers/unity.js';
import { v2ManifestProvider } from './providers/v2-manifest.js';
import type {
  AdapterDetectionMatch,
  AdapterProviderBuildPatchOptions,
  AdapterProviderBuildPatchResult,
  AdapterProviderDetectOptions,
  AdapterProviderExtractOptions,
  AdapterProviderExtractResult,
  EffectiveAdapterCapabilities,
  GameAdapterProvider,
  ScriptOverlayMode,
  UiAssetMode,
} from './types.js';

export type {
  AdapterDetectionMatch,
  AdapterProviderBuildPatchOptions,
  AdapterProviderBuildPatchResult,
  AdapterProviderCapabilities,
  AdapterProviderDetectOptions,
  AdapterProviderExtractOptions,
  AdapterProviderExtractResult,
  AdapterProviderKind,
  EffectiveAdapterCapabilities,
  GameAdapterProvider,
  ScriptOverlayMode,
  UiAssetMode,
} from './types.js';

export {
  builtinArchivesProvider,
  legacySkillBridgeProvider,
  rgssProvider,
  rpgMakerProvider,
  unityProvider,
  v2ManifestProvider,
};

export interface AdapterRegistryMatch {
  provider: GameAdapterProvider;
  match: AdapterDetectionMatch;
}

export interface AdapterRegistryDetectReport {
  matches: AdapterRegistryMatch[];
  errors: Array<{ providerId: string; error: string }>;
}

export const DEFAULT_GAME_ADAPTER_PROVIDERS: readonly GameAdapterProvider[] = Object.freeze([
  v2ManifestProvider,
  rpgMakerProvider,
  rgssProvider,
  unityProvider,
  builtinArchivesProvider,
  legacySkillBridgeProvider,
]);

export class GameAdapterRegistry {
  private readonly providers = new Map<string, GameAdapterProvider>();

  constructor(initialProviders: readonly GameAdapterProvider[] = []) {
    for (const provider of initialProviders) {
      this.register(provider);
    }
  }

  register(provider: GameAdapterProvider): this {
    this.providers.set(provider.id, provider);
    return this;
  }

  unregister(providerId: string): boolean {
    return this.providers.delete(providerId);
  }

  getProvider(providerId: string): GameAdapterProvider | undefined {
    return this.providers.get(providerId);
  }

  listProviders(): GameAdapterProvider[] {
    return Array.from(this.providers.values()).sort(
      (a, b) => b.priority - a.priority || a.id.localeCompare(b.id)
    );
  }

  detectAll(
    workspace: string,
    options: AdapterProviderDetectOptions = {}
  ): AdapterRegistryDetectReport {
    const matches: AdapterRegistryMatch[] = [];
    const errors: Array<{ providerId: string; error: string }> = [];

    for (const provider of this.listProviders()) {
      try {
        const match = provider.detect(workspace, options);
        if (match) {
          matches.push({ provider, match });
        }
      } catch (err) {
        errors.push({
          providerId: provider.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    matches.sort(
      (a, b) =>
        b.match.priority - a.match.priority ||
        b.provider.priority - a.provider.priority ||
        a.provider.id.localeCompare(b.provider.id)
    );

    return { matches, errors };
  }

  resolve(
    workspace: string,
    options: AdapterProviderDetectOptions = {}
  ): AdapterRegistryMatch | null {
    const report = this.detectAll(workspace, options);
    return report.matches[0] ?? null;
  }

  async extract(
    workspace: string,
    options: AdapterProviderExtractOptions & AdapterProviderDetectOptions = {}
  ): Promise<AdapterProviderExtractResult> {
    const resolved = this.resolve(workspace, options);
    if (!resolved) {
      throw new Error(`未在工作区匹配到可用的 GameAdapterProvider：${workspace}`);
    }
    return resolved.provider.extract(workspace, resolved.match, options);
  }

  async buildPatch(
    workspace: string,
    options: AdapterProviderBuildPatchOptions & AdapterProviderDetectOptions = {}
  ): Promise<AdapterProviderBuildPatchResult> {
    const resolved = this.resolve(workspace, options);
    if (!resolved) {
      throw new Error(`未在工作区匹配到可用的 GameAdapterProvider：${workspace}`);
    }
    return resolved.provider.buildPatch(workspace, resolved.match, options);
  }
}

export function createDefaultGameAdapterRegistry(): GameAdapterRegistry {
  return new GameAdapterRegistry(DEFAULT_GAME_ADAPTER_PROVIDERS);
}

const defaultRegistry = createDefaultGameAdapterRegistry();

export function detectWorkspaceAdapters(
  workspace: string,
  options: AdapterProviderDetectOptions = {}
): AdapterRegistryDetectReport {
  return defaultRegistry.detectAll(workspace, options);
}

export function resolveWorkspaceProvider(
  workspace: string,
  options: AdapterProviderDetectOptions = {}
): AdapterRegistryMatch | null {
  return defaultRegistry.resolve(workspace, options);
}

export function getGameAdapterProviderById(providerId: string): GameAdapterProvider | undefined {
  return defaultRegistry.getProvider(providerId);
}

/**
 * Resolve effective capabilities for a detected provider+match pair, letting match-level
 * overrides (e.g. per-v2 `adapter.json` `script_overlay_mode` / `ui_asset_mode`, or
 * per-archive builtin/RGSS layout) supersede provider-level defaults.
 */
export function resolveMatchCapabilities(
  resolved: AdapterRegistryMatch
): EffectiveAdapterCapabilities {
  return {
    ...resolved.provider.capabilities,
    scriptOverlayMode: resolved.match.scriptOverlayMode ?? resolved.provider.capabilities.scriptOverlayMode,
    uiAssetMode: resolved.match.uiAssetMode ?? resolved.provider.capabilities.uiAssetMode,
  };
}

/**
 * Convenience workspace helper resolving the highest-priority provider match and its
 * effective declarative delivery capabilities (defaulting safely to `loose_files` +
 * `platform_loose` when no adapter matches).
 */
export function resolveWorkspaceCapabilities(
  workspace: string,
  options: AdapterProviderDetectOptions = {}
): {
  match: AdapterRegistryMatch | null;
  scriptOverlayMode: ScriptOverlayMode;
  uiAssetMode: UiAssetMode;
  capabilities: EffectiveAdapterCapabilities | null;
} {
  const match = defaultRegistry.resolve(workspace, options);
  if (!match) {
    return {
      match: null,
      scriptOverlayMode: 'loose_files',
      uiAssetMode: 'platform_loose',
      capabilities: null,
    };
  }
  const capabilities = resolveMatchCapabilities(match);
  return {
    match,
    scriptOverlayMode: capabilities.scriptOverlayMode,
    uiAssetMode: capabilities.uiAssetMode,
    capabilities,
  };
}

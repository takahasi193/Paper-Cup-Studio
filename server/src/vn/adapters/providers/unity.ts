/**
 * GameAdapterProvider for Unity Visual Novels (direct StreamingAssets loose scripts:
 * Naninovel `.nani`, Utage CSV/TSV tables, Ink `.ink.json`, plus triage detection for AssetBundle/IL2CPP).
 */

import path from 'node:path';
import { readResultsJsonl, writeClassification } from '../../classify.js';
import { insideWorkspace, realpathSafe } from '../../fs-safe.js';
import { detectUnityProject } from '../../project-detect.js';
import { TRACKS, type Classification, type TextLine } from '../../types.js';
import {
  buildUnityLoosePatch,
  extractUnityLooseCorpus,
  type UnityTranslatedRow,
} from '../../unity.js';
import { WORKSPACE_BUILD_REL, resolveWorkspacePaths } from '../../workspace-paths.js';
import type {
  AdapterDetectionMatch,
  AdapterProviderBuildPatchOptions,
  AdapterProviderBuildPatchResult,
  AdapterProviderDetectOptions,
  AdapterProviderExtractOptions,
  AdapterProviderExtractResult,
  GameAdapterProvider,
} from '../types.js';

export const unityProvider: GameAdapterProvider = {
  id: 'unity',
  kind: 'unity',
  displayName: 'Unity Visual Novel (Direct Loose Scripts & Triage)',
  priority: 70,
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
    if (explicitEngine && explicitEngine !== 'unity') return null;
    if (explicitAdapter && explicitAdapter !== this.id && explicitAdapter !== 'unity') return null;
    const det = detectUnityProject(workspace);
    if (!det) return null;

    return {
      providerId: this.id,
      kind: 'unity',
      name: 'unity',
      engine: 'unity',
      displayName: `Unity (${det.backend}${det.frameworks.length ? ` / ${det.frameworks.join('+')}` : ''})`,
      priority: det.tier === 'direct_loose' ? this.priority : this.priority - 15,
      verified: true,
      gameRootRel: det.gameRootRel,
      defaultExe: det.defaultExe,
      scriptOverlayMode: 'loose_files',
      uiAssetMode: 'platform_loose',
      metadata: {
        tier: det.tier,
        backend: det.backend,
        unityVersion: det.unityVersion,
        frameworks: det.frameworks,
        looseScriptCount: det.looseScripts.length,
        fontTier: det.fontTier,
        triageSummary: det.triageSummary,
      },
    };
  },

  async extract(
    workspace: string,
    _match: AdapterDetectionMatch,
    options: AdapterProviderExtractOptions = {}
  ): Promise<AdapterProviderExtractResult> {
    const ws = realpathSafe(workspace);
    const extracted = extractUnityLooseCorpus(ws);
    if (extracted.detection.tier !== 'direct_loose' || extracted.rows.length === 0) {
      throw new Error(
        `Unity 项目当前属于 ${extracted.detection.tier}，无法直接走明文提取：${extracted.detection.triageSummary}`
      );
    }

    const outArg = (options.outDir || '').trim() || WORKSPACE_BUILD_REL;
    const outDir = insideWorkspace(ws, outArg);
    if (!outDir) {
      throw new Error(`输出目录必须在工作区内：${outArg}`);
    }

    const lines: TextLine[] = [];
    const scenario: TextLine[] = [];
    const ui: TextLine[] = [];
    for (const r of extracted.rows) {
      const item: TextLine = {
        id: r.id,
        file: r.file,
        line: r.line,
        scene: r.scene,
        speaker: r.speaker,
        kind: r.kind,
        source: r.source,
      };
      lines.push(item);
      if (r.track === 'scenario') scenario.push(item);
      else if (r.track === 'ui') ui.push(item);
    }
    const files = Array.from(new Set(extracted.rows.map((r) => r.file))).sort();

    const classification: Classification = {
      engine: 'unity',
      profile: 'unity-loose',
      warnings: [],
      files,
      lines,
      scenario,
      ui,
    };
    const written = writeClassification(ws, outDir, classification, options.reportDest ?? null);
    return {
      providerId: this.id,
      kind: 'unity',
      name: 'unity',
      engine: 'unity',
      scenarioCount: scenario.length,
      uiCount: ui.length,
      totalCount: lines.length,
      files,
      digest: written.digest,
      scenarioPath: written.scenario,
      uiPath: written.ui,
      manifestPath: written.manifest,
      tracks: TRACKS,
    };
  },

  async buildPatch(
    workspace: string,
    _match: AdapterDetectionMatch,
    options: AdapterProviderBuildPatchOptions = {}
  ): Promise<AdapterProviderBuildPatchResult> {
    const ws = realpathSafe(workspace);
    const wsPaths = resolveWorkspacePaths(ws);
    const translatedRows: UnityTranslatedRow[] = [];
    for (const track of TRACKS) {
      const resFile = wsPaths.resultsTrackFile(track);
      try {
        const rows = readResultsJsonl(resFile);
        for (const r of rows) {
          translatedRows.push({
            id: String(r.id ?? ''),
            file: String(r.file ?? ''),
            source: String(r.source ?? ''),
            target: typeof r.target === 'string' ? r.target : undefined,
            track,
          });
        }
      } catch {
        // Track file may not exist when track has 0 rows
      }
    }
    const outPatchDir = options.outPatchDir
      ? path.resolve(ws, options.outPatchDir)
      : wsPaths.patchDir;
    const built = buildUnityLoosePatch(ws, translatedRows, outPatchDir);
    return {
      providerId: this.id,
      kind: 'unity',
      name: 'unity',
      engine: 'unity',
      patchDir: built.patchDir,
      manifestPath: built.manifestPath,
      manifest: built.manifest as unknown as Record<string, unknown>,
      artifacts: built.artifacts,
      installScript: built.installScript,
      uninstallScript: built.uninstallScript,
    };
  },
};

/**
 * Single source of truth for the Paper Cup workspace directory layout.
 *
 * Simplified two-tier `.papercup/` layout + built-in `<workspace>/patch/`:
 *   <workspace>/
 *   ├── papercup.toml                    # User localization profile & settings
 *   ├── patch/                           # Default delta patch bundle (in-place updated)
 *   ├── 补丁说明.md                       # Root-level user patch guide (synced on writeback)
 *   └── .papercup/
 *       ├── skills/                      # Project-level learned engine skills
 *       ├── research/                    # Reverser research notes
 *       ├── data/                        # Persistent translation & engineering assets
 *       │   ├── build/                   # Classified scenario.jsonl / ui.jsonl
 *       │   ├── logs/                    # Cross-session handoff & daily progress logs (HANDOFF.md, YYYY-MM-DD.md)
 *       │   ├── results/                 # QA-verified merged results/*.jsonl
 *       │   ├── release/                 # Release notes (README.md)
 *       │   └── vn/                      # VN state & manifests (text, plan, progress, apply, acceptance, checkpoints, characters, forms, last-patch, post_qa, smoke report)
 *       └── tmp/                         # Disposable caches (safe to delete anytime)
 *           ├── unpacked/                # Unpacked archive staging
 *           ├── work/                    # Batch splits (batches/), per-batch outputs (out/), counts.json
 *           ├── smoke/                   # Hardlink sandboxes (<runId>/), frames/, failures/
 *           └── diagnostics/             # Subagent task logs & spilled tool outputs
 *
 * Pure TypeScript using only Node standard modules (zero circular dependencies).
 */

import path from 'node:path';
import { realpathSafe } from './fs-safe.js';

export const PAPERCUP_SKILLS_REL = '.papercup/skills';
export const PAPERCUP_ADAPTERS_REL = '.papercup/adapters';

export const WORKSPACE_TOML_REL = 'papercup.toml';
export const WORKSPACE_PATCH_REL = 'patch';
export const WORKSPACE_PATCH_MANIFEST_REL = 'patch/patch_manifest.json';
export const WORKSPACE_PATCH_GUIDE_REL = '补丁说明.md';

// Persistent engineering & translation assets under .papercup/data/
export const WORKSPACE_BUILD_REL = '.papercup/data/build';
export const WORKSPACE_RESULTS_REL = '.papercup/data/results';
export const WORKSPACE_RELEASE_REL = '.papercup/data/release';
export const WORKSPACE_DEFAULT_RELEASE_REL = '.papercup/data/release/README.md';
export const WORKSPACE_VN_REL = '.papercup/data/vn';
export const WORKSPACE_MANIFEST_REL = '.papercup/data/vn/text.json';
export const WORKSPACE_APPLY_REL = '.papercup/data/vn/apply.json';
export const WORKSPACE_PLAN_REL = '.papercup/data/vn/plan.json';
export const WORKSPACE_PROGRESS_REL = '.papercup/data/vn/progress.json';
export const WORKSPACE_CHECKPOINTS_REL = '.papercup/data/vn/checkpoints.json';
export const WORKSPACE_ACCEPTANCE_REL = '.papercup/data/vn/acceptance.json';
export const WORKSPACE_CHARACTERS_REL = '.papercup/data/vn/characters.json';
export const WORKSPACE_STORY_TREE_REL = '.papercup/data/vn/story_tree.json';
export const WORKSPACE_PERSONA_REL = '.papercup/data/vn/persona.json';
export const WORKSPACE_FORMS_DIR_REL = '.papercup/data/vn/forms';
export const WORKSPACE_LAST_PATCH_REL = '.papercup/data/vn/last-patch.json';
export const WORKSPACE_ADAPTER_VERIFY_REL = '.papercup/data/vn/adapter-verify.json';
export const WORKSPACE_POST_QA_STATE_REL = '.papercup/data/vn/post_qa_state.json';
export const WORKSPACE_POST_QA_REPORT_REL = '.papercup/data/vn/post_qa_report.json';
export const WORKSPACE_SMOKE_REPORT_REL = '.papercup/data/vn/smoke/report.json';
export const WORKSPACE_SMOKE_REPAIR_REL = '.papercup/data/vn/smoke/repair-state.json';
export const WORKSPACE_SMOKE_PRE_TRANSLATE_REL = '.papercup/data/vn/smoke/pre-translate.json';
export const WORKSPACE_FONTS_DATA_REL = '.papercup/data/vn/fonts';
export const WORKSPACE_FONTS_MANIFEST_REL = '.papercup/data/vn/fonts/manifest.json';
export const WORKSPACE_FONT_REMAP_REL = '.papercup/data/vn/fonts/char_remap.json';
export const WORKSPACE_UI_LOCALIZE_DATA_REL = '.papercup/data/vn/ui-localize';
export const WORKSPACE_UI_LOCALIZE_FILES_REL = '.papercup/data/vn/ui-localize/files';
export const WORKSPACE_UI_LOCALIZE_MANIFEST_REL = '.papercup/data/vn/ui-localize/manifest.json';
export const WORKSPACE_LOGS_REL = '.papercup/data/logs';
export const WORKSPACE_HANDOFF_LOG_REL = '.papercup/data/logs/HANDOFF.md';

// Disposable caches under .papercup/tmp/
export const WORKSPACE_UNPACKED_REL = '.papercup/tmp/unpacked';
export const WORKSPACE_BATCHES_DIR_REL = '.papercup/tmp/work/batches';
export const WORKSPACE_BATCHES_MANIFEST_REL = '.papercup/tmp/work/batches/manifest.json';
export const WORKSPACE_WORK_OUT_REL = '.papercup/tmp/work/out';
export const WORKSPACE_COUNTS_REL = '.papercup/tmp/work/counts.json';
export const WORKSPACE_SMOKE_FRAMES_REL = '.papercup/tmp/smoke/frames';
export const WORKSPACE_SMOKE_FAILURES_REL = '.papercup/tmp/smoke/failures';
export const WORKSPACE_SMOKE_LAST_PROBE_REL = '.papercup/tmp/smoke/last-probe';
export const WORKSPACE_RE_TRACE_TMP_REL = '.papercup/tmp/re-trace';
export const WORKSPACE_DIAGNOSTICS_REL = '.papercup/tmp/diagnostics';
export const WORKSPACE_COMPACTIONS_REL = `${WORKSPACE_DIAGNOSTICS_REL}/compactions`;

/**
 * Reserved Paper Cup cache subdirectories under `.papercup/tmp/` (distinguished from
 * reverser probe scratch folders such as `.papercup/tmp/<engine>/`).
 */
export const WORKSPACE_TMP_RESERVED_SUBDIRS = new Set([
  'unpacked',
  'work',
  'smoke',
  're-trace',
  'ui_localize',
  'ui_patched',
  'diagnostics',
]);

export interface WorkspacePaths {
  root: string;
  papercupDir: string;
  dataDir: string;
  tmpDir: string;
  skillsDir: string;
  adaptersDir: string;
  researchDir: string;
  sessionsDir: string;
  papercupTomlFile: string;
  patchDir: string;
  patchManifestFile: string;
  patchGuideFile: string;
  buildDir: string;
  resultsDir: string;
  releaseDir: string;
  defaultReleaseFile: string;
  vnDir: string;
  profileTomlFile: string;
  textManifestFile: string;
  applyReportFile: string;
  planFile: string;
  progressFile: string;
  checkpointsFile: string;
  acceptanceFile: string;
  charactersFile: string;
  storyTreeFile: string;
  personaFile: string;
  formsDir: string;
  lastPatchFile: string;
  adapterVerifyFile: string;
  postQaStateFile: string;
  postQaReportFile: string;
  smokeDataDir: string;
  smokeReportFile: string;
  smokeRepairStateFile: string;
  smokePreTranslateFile: string;
  fontsDataDir: string;
  fontsManifestFile: string;
  fontRemapFile: string;
  uiLocalizeDataDir: string;
  uiLocalizeFilesDir: string;
  uiLocalizeManifestFile: string;
  logsDir: string;
  handoffLogFile: string;
  unpackedDir: string;
  workDir: string;
  batchesDir: string;
  batchesManifestFile: string;
  workOutDir: string;
  countsFile: string;
  smokeTmpDir: string;
  smokeFramesDir: string;
  smokeFailuresDir: string;
  smokeLastProbeDir: string;
  reTraceTmpDir: string;
  uiLocalizeTmpDir: string;
  uiPatchedTmpDir: string;
  diagnosticsDir: string;
  subagentTasksDir: string;
  toolOutputsDir: string;
  compactionsDir: string;
  buildTrackFile(track: string): string;
  resultsTrackFile(track: string): string;
  batchInputFile(batchId: string): string;
  batchInputRel(batchId: string): string;
  batchOutFile(batchId: string): string;
  batchOutRel(batchId: string): string;
  smokeSandboxDir(runId: string): string;
  smokeFailureDir(runId: string): string;
  reTraceSandboxDir(runId: string): string;
  formFile(formId: string): string;
  skillDir(skillName: string): string;
  adapterDir(name: string): string;
  researchEngineDir(engine: string): string;
  subagentTaskFile(taskId: string): string;
}

export function resolveWorkspacePaths(workspace: string): WorkspacePaths {
  const root = realpathSafe(workspace);
  const j = (...segs: string[]) => path.join(root, ...segs);
  const papercupDir = j('.papercup');
  const dataDir = path.join(papercupDir, 'data');
  const tmpDir = path.join(papercupDir, 'tmp');
  const skillsDir = path.join(papercupDir, 'skills');
  const adaptersDir = path.join(papercupDir, 'adapters');
  const researchDir = path.join(papercupDir, 'research');
  const buildDir = path.join(dataDir, 'build');
  const resultsDir = path.join(dataDir, 'results');
  const releaseDir = path.join(dataDir, 'release');
  const vnDir = path.join(dataDir, 'vn');
  const formsDir = path.join(vnDir, 'forms');
  const smokeDataDir = path.join(vnDir, 'smoke');
  const logsDir = path.join(dataDir, 'logs');
  const workDir = path.join(tmpDir, 'work');
  const batchesDir = path.join(workDir, 'batches');
  const workOutDir = path.join(workDir, 'out');
  const smokeTmpDir = path.join(tmpDir, 'smoke');
  const smokeFailuresDir = path.join(smokeTmpDir, 'failures');
  const reTraceTmpDir = path.join(tmpDir, 're-trace');
  const diagnosticsDir = path.join(tmpDir, 'diagnostics');
  const subagentTasksDir = path.join(diagnosticsDir, 'subagent-tasks');
  const patchDir = j(WORKSPACE_PATCH_REL);

  return {
    root,
    papercupDir,
    dataDir,
    tmpDir,
    skillsDir,
    adaptersDir,
    researchDir,
    sessionsDir: path.join(papercupDir, 'sessions'),
    papercupTomlFile: j(WORKSPACE_TOML_REL),
    patchDir,
    patchManifestFile: path.join(patchDir, 'patch_manifest.json'),
    patchGuideFile: j(WORKSPACE_PATCH_GUIDE_REL),
    buildDir,
    resultsDir,
    releaseDir,
    defaultReleaseFile: path.join(releaseDir, 'README.md'),
    vnDir,
    profileTomlFile: path.join(vnDir, 'profile.toml'),
    textManifestFile: path.join(vnDir, 'text.json'),
    applyReportFile: path.join(vnDir, 'apply.json'),
    planFile: path.join(vnDir, 'plan.json'),
    progressFile: path.join(vnDir, 'progress.json'),
    checkpointsFile: path.join(vnDir, 'checkpoints.json'),
    acceptanceFile: path.join(vnDir, 'acceptance.json'),
    charactersFile: path.join(vnDir, 'characters.json'),
    storyTreeFile: path.join(vnDir, 'story_tree.json'),
    personaFile: path.join(vnDir, 'persona.json'),
    formsDir,
    lastPatchFile: path.join(vnDir, 'last-patch.json'),
    adapterVerifyFile: path.join(vnDir, 'adapter-verify.json'),
    postQaStateFile: path.join(vnDir, 'post_qa_state.json'),
    postQaReportFile: path.join(vnDir, 'post_qa_report.json'),
    smokeDataDir,
    smokeReportFile: path.join(smokeDataDir, 'report.json'),
    smokeRepairStateFile: path.join(smokeDataDir, 'repair-state.json'),
    smokePreTranslateFile: path.join(smokeDataDir, 'pre-translate.json'),
    fontsDataDir: j(WORKSPACE_FONTS_DATA_REL),
    fontsManifestFile: j(WORKSPACE_FONTS_MANIFEST_REL),
    fontRemapFile: j(WORKSPACE_FONT_REMAP_REL),
    uiLocalizeDataDir: j(WORKSPACE_UI_LOCALIZE_DATA_REL),
    uiLocalizeFilesDir: j(WORKSPACE_UI_LOCALIZE_FILES_REL),
    uiLocalizeManifestFile: j(WORKSPACE_UI_LOCALIZE_MANIFEST_REL),
    logsDir,
    handoffLogFile: path.join(logsDir, 'HANDOFF.md'),
    unpackedDir: path.join(tmpDir, 'unpacked'),
    workDir,
    batchesDir,
    batchesManifestFile: path.join(batchesDir, 'manifest.json'),
    workOutDir,
    countsFile: path.join(workDir, 'counts.json'),
    smokeTmpDir,
    smokeFramesDir: path.join(smokeTmpDir, 'frames'),
    smokeFailuresDir,
    smokeLastProbeDir: j(WORKSPACE_SMOKE_LAST_PROBE_REL),
    reTraceTmpDir,
    uiLocalizeTmpDir: path.join(tmpDir, 'ui_localize'),
    uiPatchedTmpDir: path.join(tmpDir, 'ui_patched'),
    diagnosticsDir,
    subagentTasksDir,
    toolOutputsDir: path.join(diagnosticsDir, 'tool-outputs'),
    compactionsDir: path.join(diagnosticsDir, 'compactions'),
    buildTrackFile: (track: string) => path.join(buildDir, `${track}.jsonl`),
    resultsTrackFile: (track: string) => path.join(resultsDir, `${track}.jsonl`),
    batchInputFile: (batchId: string) => path.join(batchesDir, `${batchId}.jsonl`),
    batchInputRel: (batchId: string) => `${WORKSPACE_BATCHES_DIR_REL}/${batchId}.jsonl`,
    batchOutFile: (batchId: string) => path.join(workOutDir, `${batchId}.jsonl`),
    batchOutRel: (batchId: string) => `${WORKSPACE_WORK_OUT_REL}/${batchId}.jsonl`,
    smokeSandboxDir: (runId: string) => path.join(smokeTmpDir, runId),
    smokeFailureDir: (runId: string) => path.join(smokeFailuresDir, runId),
    reTraceSandboxDir: (runId: string) => path.join(reTraceTmpDir, runId),
    formFile: (formId: string) => path.join(formsDir, `${formId}.json`),
    skillDir: (skillName: string) => path.join(skillsDir, skillName),
    adapterDir: (name: string) => path.join(adaptersDir, name),
    researchEngineDir: (engine: string) => path.join(researchDir, engine),
    subagentTaskFile: (taskId: string) => path.join(subagentTasksDir, `${taskId}.json`),
  };
}

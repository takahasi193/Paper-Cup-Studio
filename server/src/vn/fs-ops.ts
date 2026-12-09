/**
 * Shared L2 filesystem staging, backup-path filtering, and ready-skill resolution helpers.
 * Pure Node.js stdlib + L0/L1 VN foundations (zero cycles with patch/workflow/smoke/adapter).
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  loadProjectHarnessEngineJson,
  resolveEngineJson,
  scanWorkspace,
  skillBinding,
} from './archives.js';
import { isSymlinkPath, readJsonObjectSafe, realpathSafe, safeIsFile } from './fs-safe.js';
import {
  bindSkillToWorkspace,
  discoverSkillPackages,
  findSkillPackageByEngine,
  resolveDynamicDirectRoot,
} from './skill-registry.js';

export class ExportCopyError extends Error {}

const BACKUP_OR_INTERNAL_TOP_DIRS = new Set([
  '.papercup',
  '.git',
  '.hg',
  '.svn',
  'patch',
  'work',
  'build',
  'results',
  'release',
  'classify-src',
]);
const BACKUP_DIR_SEGMENTS = new Set(['backup', 'backups', '.papercup_backup', 'papercup_backup']);

export function unlinkBaksRecursive(dir: string): void {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (isSymlinkPath(full)) continue;
    if (ent.isDirectory()) unlinkBaksRecursive(full);
    else if (ent.isFile() && ent.name.endsWith('.bak')) fs.rmSync(full, { force: true });
  }
}

export function isBackupOrNonOriginalArchiveRel(relPosix: string): boolean {
  const cleaned = relPosix.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!cleaned) return false;
  const segs = cleaned.split('/').filter(Boolean);
  if (!segs.length) return false;
  const firstLow = segs[0].toLowerCase();
  if (
    BACKUP_OR_INTERNAL_TOP_DIRS.has(firstLow) ||
    (firstLow.startsWith('.') && firstLow !== '.') ||
    /^unpacked(?:$|[0-9._-])/i.test(firstLow)
  ) {
    return true;
  }
  for (let i = 0; i < segs.length - 1; i++) {
    if (BACKUP_DIR_SEGMENTS.has(segs[i].toLowerCase())) {
      return true;
    }
  }
  const baseLow = segs[segs.length - 1].toLowerCase();
  if (baseLow.endsWith('.bak') || baseLow.endsWith('.backup') || baseLow.endsWith('.orig')) {
    return true;
  }
  return false;
}

export function copyTreeRecursive(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const full = path.join(srcDir, ent.name);
    if (isSymlinkPath(full)) continue;
    if (ent.isDirectory()) copyTreeRecursive(full, path.join(dstDir, ent.name));
    else if (ent.isFile()) fs.copyFileSync(full, path.join(dstDir, ent.name));
  }
}

export function resolveReadySkillScript(
  workspace: string,
  homeDir: string | null,
  manifests: string[],
  scriptName: string,
  fallbackEngine = ''
): { engine: string; scriptPath: string } | null {
  const engineCandidates: string[] = [];
  for (const m of manifests) {
    const data = readJsonObjectSafe(m);
    const eng = typeof data?.engine === 'string' ? data.engine.trim().toLowerCase() : '';
    if (eng && eng !== 'pe-zip' && !engineCandidates.includes(eng)) engineCandidates.push(eng);
  }
  const fb = fallbackEngine.trim().toLowerCase();
  if (fb && !engineCandidates.includes(fb)) engineCandidates.push(fb);

  for (const eng of engineCandidates) {
    const binding = skillBinding(workspace, homeDir, eng);
    if (binding.state === 'mismatch') {
      const reason = binding.errors?.length ? `（${binding.errors.join('；')}）` : '';
      throw new Error(`${eng} 的技能 SHA-256 完整性校验失败，拒绝执行 ${scriptName}${reason}`);
    }
    if (binding.state === 'ready' && binding.directory) {
      const cand = path.join(binding.directory, scriptName);
      if (safeIsFile(cand)) return { engine: eng, scriptPath: cand };
    }
  }
  return null;
}

export function workspaceHasDirectSkillTargets(workspace: string, engineJson: Record<string, unknown>): string[] {
  const ws = realpathSafe(workspace);
  const sysText = engineJson.system_text;
  const targetFiles =
    sysText && typeof sysText === 'object' && !Array.isArray(sysText) && Array.isArray((sysText as Record<string, unknown>).files)
      ? ((sysText as Record<string, unknown>).files as unknown[])
          .filter((f): f is string => typeof f === 'string' && Boolean(f.trim()) && !f.includes('*'))
          .map((f) => f.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
      : [];
  if (!targetFiles.length) return [];
  const found: string[] = [];
  for (const rel of targetFiles) {
    if (safeIsFile(path.join(ws, rel))) found.push(rel);
  }
  if (found.length) return found;
  try {
    for (const ent of fs.readdirSync(ws, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || isBackupOrNonOriginalArchiveRel(ent.name)) continue;
      for (const rel of targetFiles) {
        if (safeIsFile(path.join(ws, ent.name, rel))) found.push(`${ent.name}/${rel}`);
      }
      if (found.length) return found;
    }
  } catch {
    // ignore unreadable workspace
  }
  return found;
}

export function resolveReadyDirectSkill(
  workspace: string,
  homeDir: string | null,
  fallbackEngine = ''
): { engine: string; profile: Record<string, unknown>; applyPy: string } | null {
  const candidates: Array<{ engine: string; matchedPaths: string[]; explicit: boolean }> = [];
  const seen = new Set<string>();
  const addCandidate = (eng: string, matchedPaths: string[], explicit: boolean) => {
    const norm = eng.trim().toLowerCase();
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    candidates.push({ engine: norm, matchedPaths, explicit });
  };

  const fb = fallbackEngine.trim().toLowerCase();
  if (fb) addCandidate(fb, [], true);
  const proj = loadProjectHarnessEngineJson(workspace, homeDir);
  const projName = typeof proj?.name === 'string' ? proj.name.trim().toLowerCase() : '';
  if (projName) addCandidate(projName, [], true);

  const scan = scanWorkspace(workspace, homeDir);
  const hitsByEngine = new Map<string, string[]>();
  for (const hit of scan.hits) {
    const eng = hit.engine.trim().toLowerCase();
    if (!eng) continue;
    const list = hitsByEngine.get(eng) ?? [];
    list.push(hit.path);
    hitsByEngine.set(eng, list);
  }
  for (const [eng, paths] of hitsByEngine.entries()) {
    addCandidate(eng, paths, true);
  }

  for (const pkg of discoverSkillPackages(workspace, { homeDir })) {
    if (!pkg.engineJson || String(pkg.engineJson.pipeline || '').trim().toLowerCase() !== 'direct') continue;
    if (seen.has(pkg.engine.toLowerCase())) continue;
    const matched = workspaceHasDirectSkillTargets(workspace, pkg.engineJson);
    if (matched.length > 0) {
      addCandidate(pkg.engine, matched, false);
    }
  }

  for (const cand of candidates) {
    const prof = resolveEngineJson(workspace, cand.engine, homeDir);
    if (!prof || String(prof.pipeline || '').trim().toLowerCase() !== 'direct') continue;
    const binding = skillBinding(workspace, homeDir, cand.engine);
    if (binding.state === 'mismatch') {
      const reason = binding.errors?.length ? `（${binding.errors.join('；')}）` : '';
      throw new Error(`${cand.engine} 的技能 SHA-256 完整性校验失败，拒绝执行 direct 写回${reason}`);
    }
    if (binding.state !== 'ready' || !binding.directory) continue;
    const applyPy = path.join(binding.directory, 'apply.py');
    if (!safeIsFile(applyPy)) continue;

    let runtimeProfile = prof;
    if (!String(prof.direct_root || '').trim()) {
      const pkg = findSkillPackageByEngine(cand.engine, workspace, { homeDir });
      if (pkg) {
        const dynamic = bindSkillToWorkspace(pkg, workspace, {
          matchedPaths: cand.matchedPaths.length ? cand.matchedPaths : hitsByEngine.get(cand.engine) ?? [],
          engineJsonOverride: prof,
        });
        runtimeProfile = dynamic.runtimeEngineJson;
      } else {
        const dynamicRoot = resolveDynamicDirectRoot(
          workspace,
          prof,
          cand.matchedPaths.length ? cand.matchedPaths : hitsByEngine.get(cand.engine) ?? []
        );
        runtimeProfile = { ...prof, ...(dynamicRoot ? { direct_root: dynamicRoot } : {}) };
      }
    }
    return { engine: cand.engine, profile: runtimeProfile, applyPy };
  }
  return null;
}

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function resolveBuiltinSkillDir(subdir: string): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, subdir),
    path.resolve(here, `../../src/skills/${subdir}`),
    path.resolve(process.cwd(), `src/skills/${subdir}`),
    path.resolve(process.cwd(), `server/src/skills/${subdir}`),
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'SKILL.md')));
}

export const resolveBuiltinReverseEngineeringSkillDir = (): string | undefined =>
  resolveBuiltinSkillDir('vn-reverse-engineering');

export const resolveBuiltinOssToolboxSkillDir = (): string | undefined =>
  resolveBuiltinSkillDir('vn-oss-toolbox');

export const resolveBuiltinUiLocalizeSkillDir = (): string | undefined =>
  resolveBuiltinSkillDir('vn-ui-localize');

export function listBuiltinSkillDirs(): string[] {
  return [
    resolveBuiltinReverseEngineeringSkillDir(),
    resolveBuiltinOssToolboxSkillDir(),
    resolveBuiltinUiLocalizeSkillDir(),
  ].filter((dir): dir is string => Boolean(dir));
}

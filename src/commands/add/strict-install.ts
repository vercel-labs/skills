import { lstat, readdir } from 'fs/promises';
import { join, posix } from 'path';
import { getSkillInstallUnit } from '../../agents/installer.ts';
import { diagnostics } from '../../diagnostics.ts';
import { getSkillDisplayName } from '../../skills/discovery.ts';
import { sanitizeMetadata } from '../../skills/sanitize.ts';
import type { AgentType, Skill } from '../../types.ts';
import type { ResolvedSkills } from './pipeline.ts';

export function rejectDuplicateNames<T>(
  selected: T[],
  available: T[],
  nameOf: (skill: T) => string,
  locate: (skill: T) => string | undefined
): void {
  const selectedNames = new Set(selected.map(nameOf));
  const duplicates = [...Map.groupBy(available, nameOf)].filter(
    ([name, skills]) => selectedNames.has(name) && skills.length > 1
  );
  if (duplicates.length > 0) {
    throw diagnostics.SKILLS_DUPLICATE_SKILL_NAME({
      skills: duplicates.map(
        ([name, skills]) =>
          `${name}: ${skills.map((skill) => sanitizeMetadata(locate(skill) ?? '?')).join(', ')}`
      ),
    });
  }
}

export async function rejectSkillSymlinks(
  resolved: ResolvedSkills,
  skills: Skill[],
  agents: AgentType[]
): Promise<void> {
  const foundLinks: string[] = [];
  for (const skill of skills) {
    const root =
      skill.pluginRoot && agents.some((agent) => getSkillInstallUnit(skill, agent).plugin)
        ? skill.pluginRoot
        : undefined;
    for (const linkPath of await findSymlinksInSkill(resolved, skill, root)) {
      foundLinks.push(`${getSkillDisplayName(skill)}: ${sanitizeMetadata(linkPath)}`);
    }
  }
  if (foundLinks.length > 0) {
    throw diagnostics.SKILLS_SKILL_CONTAINS_SYMLINKS({ links: foundLinks });
  }
}

export async function findSymlinksInSkill(
  resolved: ResolvedSkills,
  skill: Skill,
  root = skill.path
): Promise<string[]> {
  if (root === skill.path && 'repoPath' in skill && typeof skill.repoPath === 'string') {
    const dir = posix.dirname(skill.repoPath);
    const prefix = dir === '.' ? '' : `${dir}/`;
    return (resolved.blobResult?.tree.tree ?? [])
      .filter((entry) => entry.mode === '120000' && entry.path.startsWith(prefix))
      .map((entry) => entry.path.slice(prefix.length));
  }
  if (!root) return [];
  if ((await lstat(root)).isSymbolicLink()) return ['.'];

  const links: string[] = [];
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        links.push(relPath);
      } else if (entry.isDirectory() && entry.name !== '.git') {
        await walk(join(dir, entry.name), relPath);
      }
    }
  };
  await walk(root, '');
  return links;
}

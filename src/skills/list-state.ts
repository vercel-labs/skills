import type { InstalledSkill } from '../agents/installer.ts';
import { getLockedSkillState } from '../lock/local.ts';
import { sanitizeName } from './sanitize.ts';

export interface ListLockEntry {
  source: string;
  sourceType: string;
  sourceUrl?: string;
  ref?: string;
  commit?: string;
  pluginName?: string;
  computedHash?: string;
  skillName?: string;
}

export async function getSkillListState(
  installed: InstalledSkill[],
  locked: Record<string, ListLockEntry>,
  cwd: string,
  filterByAgent: boolean
) {
  const validEntries = Object.entries(locked).filter(
    ([, entry]) => typeof entry?.source === 'string' && typeof entry.sourceType === 'string'
  );
  const byName = new Map(validEntries);
  const bySanitizedName = new Map(validEntries.map(([name, entry]) => [sanitizeName(name), entry]));

  const getLockEntry = (name: string) =>
    byName.get(name) ?? bySanitizedName.get(sanitizeName(name));

  const installedNames = new Set(installed.map((skill) => sanitizeName(skill.name)));
  const missing = filterByAgent
    ? []
    : validEntries.filter(([name]) => !installedNames.has(sanitizeName(name)));

  const statuses = new Map(
    await Promise.all(
      installed.map(async (skill) => {
        const lockEntry = getLockEntry(skill.name);
        if (!lockEntry) return [skill, 'untracked'] as const;
        const isModified =
          skill.scope === 'project' &&
          lockEntry.computedHash !== undefined &&
          (await getLockedSkillState(
            skill.name,
            { computedHash: lockEntry.computedHash },
            cwd,
            skill.canonicalPath
          )) === 'modified';
        return [skill, isModified ? 'modified' : 'tracked'] as const;
      })
    )
  );

  return {
    getLockEntry,
    missing,
    statusOf: (skill: InstalledSkill) => statuses.get(skill)!,
  };
}

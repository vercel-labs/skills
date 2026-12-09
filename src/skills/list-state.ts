import type { InstalledSkill } from '../agents/installer.ts';
import { getLockedSkillState } from '../lock/local.ts';
import { sanitizeName } from './sanitize.ts';

type K<S extends string> = S extends `${infer A} ${infer B}` ? A | K<B> : S;
export type ListLockEntry = Record<'source' | 'sourceType', string> &
  Partial<Record<K<'sourceUrl ref commit pluginName computedHash skillName'>, string>>;

export async function getSkillListState(
  installed: InstalledSkill[],
  locked: Record<string, ListLockEntry>,
  cwd: string,
  filterByAgent: boolean
) {
  const entries = Object.entries(locked).filter(
    ([, e]) => typeof e?.source === 'string' && typeof e.sourceType === 'string'
  );
  const byName = new Map(entries);
  const bySan = new Map(entries.map(([n, e]) => [sanitizeName(n), e]));
  const getLockEntry = (name: string) => byName.get(name) ?? bySan.get(sanitizeName(name));
  const present = new Set(installed.map((s) => sanitizeName(s.name)));
  const missing = filterByAgent ? [] : entries.filter(([n]) => !present.has(sanitizeName(n)));
  const statuses = new Map(
    await Promise.all(
      installed.map(async (s) => {
        const e = getLockEntry(s.name);
        if (!e) return [s, 'untracked'] as const;
        const mod =
          s.scope === 'project' &&
          e.computedHash !== undefined &&
          (await getLockedSkillState(
            s.name,
            { computedHash: e.computedHash },
            cwd,
            s.canonicalPath
          )) === 'modified';
        return [s, mod ? 'modified' : 'tracked'] as const;
      })
    )
  );
  return { getLockEntry, missing, statusOf: (skill: InstalledSkill) => statuses.get(skill)! };
}

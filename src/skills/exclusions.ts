import { posix } from 'node:path';
import { normalizeSkillName } from './discovery.ts';

/** Match source names before prompting, installing, or renaming. */
export function isExcludedSkill(names: string[], exclusions: string[] | undefined): boolean {
  if (!exclusions?.length) return false;
  return exclusions.some((pattern) => {
    if (pattern === '*') return true;
    const selector = pattern.replaceAll('\\,', ',').toLowerCase();
    const exact = normalizeSkillName(selector);
    return names.some(
      (name) =>
        normalizeSkillName(name) === exact || posix.matchesGlob(name.toLowerCase(), selector)
    );
  });
}

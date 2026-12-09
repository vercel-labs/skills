export interface DiscoveredSkillLocation {
  name: string;
  skillPath: string;
}
export interface SkillLocationResolution {
  deletedSkills: string[];
  ambiguousSkills: string[];
  resolvedPaths: Map<string, string>;
}
const nName = (s: string) => s.toLowerCase().replace(/[\s_]+/g, '-');
const nPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/');
export function resolveSkillLocations(
  lockedSkillNames: string[],
  lockSkills: Record<string, { skillPath?: string; skillName?: string }>,
  discovered: DiscoveredSkillLocation[]
): SkillLocationResolution {
  const seen = new Set<string>();
  const byName = new Map<string, Set<string>>();
  for (const s of discovered) {
    const [p, k] = [nPath(s.skillPath), nName(s.name)];
    seen.add(p);
    (byName.get(k) ?? byName.set(k, new Set()).get(k)!).add(p);
  }
  const deletedSkills: string[] = [];
  const ambiguousSkills: string[] = [];
  const resolvedPaths = new Map<string, string>();
  for (const name of lockedSkillNames) {
    const e = lockSkills[name];
    if (!e?.skillPath) continue;
    const p = nPath(e.skillPath);
    if (seen.has(p)) resolvedPaths.set(name, p);
    else {
      const c = [...(byName.get(nName(e.skillName ?? name)) ?? [])];
      if (c.length === 1) resolvedPaths.set(name, c[0]!);
      else (c.length > 1 ? ambiguousSkills : deletedSkills).push(name);
    }
  }
  return { deletedSkills, ambiguousSkills, resolvedPaths };
}

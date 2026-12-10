export interface DiscoveredSkillLocation {
  name: string;
  skillPath: string;
}

export interface SkillLocationResolution {
  deletedSkills: string[];
  ambiguousSkills: string[];
  resolvedPaths: Map<string, string>;
}

function normalizeSkillName(name: string): string {
  return name.toLowerCase().replace(/[\s_]+/g, '-');
}

function normalizeSkillPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+/g, '/');
}

/**
 * Match a locked `skillPath` against the blob paths in a GitHub repository tree.
 * Prefers an exact match; if none exists, falls back to a unique case-insensitive
 * match so locks recorded with different casing (e.g. `SKILL.md` vs `skill.md`)
 * still resolve and can self-heal without forcing a full clone. Returns null when
 * no match exists or multiple case-variants make the match ambiguous.
 */
export function resolveTreeSkillPath(
  treePaths: ReadonlySet<string>,
  skillPath: string
): string | null {
  const normalized = normalizeSkillPath(skillPath);
  if (treePaths.has(normalized)) return normalized;

  const targetLower = normalized.toLowerCase();
  let match: string | null = null;
  for (const candidate of treePaths) {
    if (candidate.toLowerCase() === targetLower) {
      if (match !== null) return null;
      match = candidate;
    }
  }
  return match;
}

/**
 * Resolve locked skills against their currently discovered locations.
 *
 * An exact locked path wins, even when same-name mirrors exist elsewhere in
 * the repository: every update installs from the locked folder. A unique
 * case-insensitive path match wins next, healing casing drift (e.g. `SKILL.md`
 * vs `skill.md`) before name-based relocation. A missing path is treated as a
 * relocation only when exactly one discovered skill has the same normalized
 * name. Other ambiguous matches fail closed: they are neither migrated nor
 * offered for deletion.
 */
export function resolveSkillLocations(
  lockedSkillNames: string[],
  lockSkills: Record<string, { skillPath?: string; skillName?: string }>,
  discovered: DiscoveredSkillLocation[]
): SkillLocationResolution {
  const discoveredPaths = new Set<string>();
  const pathsByLowerPath = new Map<string, Set<string>>();
  const pathsByName = new Map<string, Set<string>>();

  for (const skill of discovered) {
    const normalizedPath = normalizeSkillPath(skill.skillPath);
    discoveredPaths.add(normalizedPath);

    const lowerPath = normalizedPath.toLowerCase();
    const casePaths = pathsByLowerPath.get(lowerPath) ?? new Set<string>();
    casePaths.add(normalizedPath);
    pathsByLowerPath.set(lowerPath, casePaths);

    const nameKey = normalizeSkillName(skill.name);
    const paths = pathsByName.get(nameKey) ?? new Set<string>();
    paths.add(normalizedPath);
    pathsByName.set(nameKey, paths);
  }

  const deletedSkills: string[] = [];
  const ambiguousSkills: string[] = [];
  const resolvedPaths = new Map<string, string>();

  for (const name of lockedSkillNames) {
    const entry = lockSkills[name];
    if (!entry?.skillPath) continue;

    // A renamed skill is found by the name its source uses.
    const sourceName = entry.skillName ?? name;
    const normalizedLockedPath = normalizeSkillPath(entry.skillPath);
    if (discoveredPaths.has(normalizedLockedPath)) {
      resolvedPaths.set(name, normalizedLockedPath);
      continue;
    }

    // Locks written before skill discovery preserved on-disk casing can differ
    // from the repo only in casing; match by case-insensitive path before
    // falling back to name-based relocation.
    const candidates =
      pathsByLowerPath.get(normalizedLockedPath.toLowerCase()) ??
      pathsByName.get(normalizeSkillName(sourceName));
    if (!candidates || candidates.size === 0) {
      deletedSkills.push(name);
    } else if (candidates.size > 1) {
      ambiguousSkills.push(name);
    } else {
      resolvedPaths.set(name, [...candidates][0]!);
    }
  }

  return { deletedSkills, ambiguousSkills, resolvedPaths };
}

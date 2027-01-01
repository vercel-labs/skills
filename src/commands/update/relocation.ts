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

export function normalizeSkillPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+/g, '/');
}

/** Match locked `skillPath` in a GitHub tree (exact, else unique case-insensitive match; `null` if absent/ambiguous). */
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

/** Resolve locked skills: exact path wins; missing path relocates only on a unique name match (ambiguous fails closed). */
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
    const nameKey = normalizeSkillName(skill.name);
    discoveredPaths.add(normalizedPath);

    const lowerPath = normalizedPath.toLowerCase();
    const casePaths = pathsByLowerPath.get(lowerPath) ?? new Set<string>();
    casePaths.add(normalizedPath);
    pathsByLowerPath.set(lowerPath, casePaths);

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

    const sourceName = entry.skillName ?? name;
    const normalizedLockedPath = normalizeSkillPath(entry.skillPath);
    if (discoveredPaths.has(normalizedLockedPath)) {
      resolvedPaths.set(name, normalizedLockedPath);
      continue;
    }

    // Try case-insensitive path match before name-based relocation for older lock casing.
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

import { readdir, readFile, realpath, stat } from 'fs/promises';
import { join, basename, dirname, resolve, normalize, sep, relative, posix } from 'path';
import { AGENT_PROJECT_SKILL_DIRS } from '../agents/definitions.ts';
import { parseFrontmatter } from './frontmatter.ts';
import { diagnostics, warn } from '../diagnostics.ts';
import { sanitizeMetadata, stripTerminalEscapes } from './sanitize.ts';
import type { Skill } from '../types.ts';
import { getPluginSkillPaths, getPluginGroupings } from './plugin-manifest.ts';
import { getSkillsShSearchDirs } from '../sources/skills-sh.ts';
import { getLocalLockPath, readLocalLock } from '../lock/local.ts';
import { DEFAULT_SKILL_CONTAINER_DEPTH } from '../utils/constants.ts';

const SKIP_DIRS = ['node_modules', '.git', 'dist', 'build', '__pycache__'];

function normalizeSkillName(name: string): string {
  return name.toLowerCase().replace(/[\s_]+/g, '-');
}

function normalizeRelativePath(path: string): string {
  return path.split(sep).join('/').replace(/\/+/g, '/');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Check if internal skills should be installed.
 * Internal skills are hidden by default unless INSTALL_INTERNAL_SKILLS=1 is set.
 */
export function shouldInstallInternalSkills(): boolean {
  const envValue = process.env.INSTALL_INTERNAL_SKILLS;
  return envValue === '1' || envValue === 'true';
}

/**
 * Accepts `"true"` and `"1"` besides boolean `true`: the Agent Skills spec types
 * metadata values as strings, so spec-compliant skills spell the flag as a string.
 */
export function isInternalSkill(metadata: unknown): boolean {
  if (!isRecord(metadata)) return false;
  const internal = metadata.internal;
  return internal === true || internal === 'true' || internal === '1';
}

export async function hasSkillMd(dir: string): Promise<boolean> {
  try {
    const skillPath = join(dir, 'SKILL.md');
    const stats = await stat(skillPath);
    return stats.isFile();
  } catch {
    return false;
  }
}

function warnSkippedSkill(skillMdPath: string, reason: string): void {
  warn(
    diagnostics.SKILLS_SKILL_SKIPPED({
      path: sanitizeMetadata(skillMdPath),
      reason: stripTerminalEscapes(reason),
    })
  );
}

export async function parseSkillMd(
  skillMdPath: string,
  options?: { includeInternal?: boolean }
): Promise<Skill | null> {
  let content: string;
  try {
    content = await readFile(skillMdPath, 'utf-8');
  } catch (err) {
    warnSkippedSkill(skillMdPath, `failed to read file: ${(err as Error).message}`);
    return null;
  }

  let data: Record<string, unknown>;
  try {
    ({ data } = parseFrontmatter(content));
  } catch (err) {
    warnSkippedSkill(skillMdPath, `YAML parse error: ${(err as Error).message}`);
    return null;
  }

  if (!data.name || !data.description) {
    const missing: string[] = [];
    if (!data.name) missing.push('name');
    if (!data.description) missing.push('description');
    warnSkippedSkill(skillMdPath, `missing required frontmatter field(s): ${missing.join(', ')}`);
    return null;
  }

  // Ensure name and description are strings (YAML can parse numbers, booleans, etc.)
  if (typeof data.name !== 'string' || typeof data.description !== 'string') {
    warnSkippedSkill(
      skillMdPath,
      `frontmatter "name" and "description" must be strings (got ${typeof data.name} and ${typeof data.description})`
    );
    return null;
  }

  const name = sanitizeMetadata(data.name);
  const description = sanitizeMetadata(data.description);
  if (!name || !description) {
    const empty: string[] = [];
    if (!name) empty.push('name');
    if (!description) empty.push('description');
    warnSkippedSkill(skillMdPath, `empty required frontmatter field(s): ${empty.join(', ')}`);
    return null;
  }

  // Skip internal skills unless:
  // 1. INSTALL_INTERNAL_SKILLS=1 is set, OR
  // 2. includeInternal option is true (e.g., when user explicitly requests a skill)
  const metadata = isRecord(data.metadata) ? data.metadata : undefined;
  const isInternal = isInternalSkill(metadata);
  if (isInternal && !shouldInstallInternalSkills() && !options?.includeInternal) {
    return null;
  }

  return {
    name,
    description,
    path: dirname(skillMdPath),
    rawContent: content,
    metadata,
  };
}

async function findSkillDirs(dir: string, depth = 0, maxDepth = 5): Promise<string[]> {
  if (depth > maxDepth) return [];

  try {
    const [hasSkill, entries] = await Promise.all([
      hasSkillMd(dir),
      readdir(dir, { withFileTypes: true }).catch(() => []),
    ]);

    const currentDir = hasSkill ? [dir] : [];

    // Search subdirectories in parallel
    const subDirResults = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && !SKIP_DIRS.includes(entry.name))
        .map((entry) => findSkillDirs(join(dir, entry.name), depth + 1, maxDepth))
    );

    return [...currentDir, ...subDirResults.flat()];
  } catch {
    return [];
  }
}

export interface DiscoverSkillsOptions {
  /** Include internal skills (e.g., when user explicitly requests a skill by name) */
  includeInternal?: boolean;
  /** Search all subdirectories even when a root SKILL.md exists */
  fullDepth?: boolean;
  /** Preserve duplicate skill names so callers can detect ambiguous locations */
  includeDuplicateNames?: boolean;
  /** Repo-relative skill folders to check however deep they sit, such as those a lock file records */
  knownSkillDirs?: string[];
}

/**
 * Validates that a resolved subpath stays within the base directory.
 * Prevents path traversal attacks where subpath contains ".." segments
 * that would escape the cloned repository directory.
 */
export function isSubpathSafe(basePath: string, subpath: string): boolean {
  const normalizedBase = normalize(resolve(basePath));
  const normalizedTarget = normalize(resolve(join(basePath, subpath)));

  return normalizedTarget.startsWith(normalizedBase + sep) || normalizedTarget === normalizedBase;
}

/**
 * The source repo's own lock, used only to skip skills it merely installed.
 * It is never written here, so an unusable or out-of-root lockfile just means
 * nothing is skipped.
 */
async function sourceLockedSkillNames(
  basePath: string,
  isWithinRealBase: (realTarget: string) => boolean
): Promise<string[]> {
  const realLockPath = await realpath(getLocalLockPath(basePath)).catch(() => null);
  if (!realLockPath || !isWithinRealBase(realLockPath)) return [];
  try {
    return Object.keys((await readLocalLock(basePath)).skills);
  } catch (error) {
    if (diagnostics.SKILLS_INVALID_LOCAL_LOCK.is(error)) return [];
    throw error;
  }
}

function isWithinDir(realBase: string | null, realTarget: string): boolean {
  if (realBase === null) return false;
  if (realTarget === realBase) return true;
  const prefix = realBase.endsWith(sep) ? realBase : realBase + sep;
  return realTarget.startsWith(prefix);
}

function isSourceInstalledProjectSkill(
  skill: Skill,
  basePath: string,
  lockedSkillNames: ReadonlySet<string>
): boolean {
  if (lockedSkillNames.size === 0) return false;

  const relativeDir = normalizeRelativePath(relative(basePath, skill.path));
  const isAgentSkillPath = AGENT_PROJECT_SKILL_DIRS.some(
    (dir) => relativeDir === dir || relativeDir.startsWith(`${dir}/`)
  );
  if (!isAgentSkillPath) return false;

  const skillName = normalizeSkillName(skill.name);
  const directoryName = normalizeSkillName(basename(skill.path));
  return lockedSkillNames.has(skillName) || lockedSkillNames.has(directoryName);
}

export async function discoverSkills(
  basePath: string,
  subpath?: string,
  options?: DiscoverSkillsOptions
): Promise<Skill[]> {
  const skills: Skill[] = [];
  const seenNames = new Set<string>();
  const parsedSkillPaths = new Set<string>();

  // Validate subpath doesn't escape basePath (prevent path traversal)
  if (subpath && !isSubpathSafe(basePath, subpath)) {
    throw diagnostics.SKILLS_SUBPATH_OUTSIDE_REPO({ subpath });
  }

  const realBase = await realpath(basePath).catch(() => null);
  const isWithinRealBase = (realTarget: string): boolean => isWithinDir(realBase, realTarget);

  const lockedSkillNames = new Set(
    (await sourceLockedSkillNames(basePath, isWithinRealBase)).map(normalizeSkillName)
  );

  const searchPath = subpath ? join(basePath, subpath) : basePath;

  // Get plugin groupings to map skills to their parent plugin
  // We search for plugin definitions from the base search path
  const pluginGroupings = await getPluginGroupings(searchPath);

  const enhanceSkill = (skill: Skill) => assignPluginName(skill, pluginGroupings);

  const isInstalledProjectSkill = (skill: Skill): boolean =>
    isSourceInstalledProjectSkill(skill, basePath, lockedSkillNames);

  // Resolve each candidate SKILL.md to its real path before reading it:
  // 1. Rejects symlinks pointing outside the source root (including root SKILL.md),
  //    so untrusted repositories cannot read or leak local files' metadata.
  // 2. Deduplicates internal symlink aliases (e.g. `.claude` -> `.agents`) so one
  //    skill tree exposed at two paths collapses to one discovery entry.
  const parseSkillAt = async (skillDir: string): Promise<Skill | null> => {
    const skillMdPath = resolve(skillDir, 'SKILL.md');
    const realSkillMd = await realpath(skillMdPath).catch(() => null);
    if (!realSkillMd || !isWithinRealBase(realSkillMd)) return null;
    if (parsedSkillPaths.has(realSkillMd)) return null;
    parsedSkillPaths.add(realSkillMd);
    return parseSkillMd(skillMdPath, options);
  };

  // If pointing directly at a skill, add it (and return early unless fullDepth is set).
  // If the root SKILL.md is an installed project skill tracked by skills-lock.json,
  // ignore it and continue scanning in case the repo also contains source skills.
  if (await hasSkillMd(searchPath)) {
    let skill = await parseSkillAt(searchPath);
    if (skill) {
      if (!isInstalledProjectSkill(skill)) {
        skill = enhanceSkill(skill);
        skills.push(skill);
        seenNames.add(skill.name);
        // Only return early if fullDepth is not set
        if (!options?.fullDepth) {
          return skills;
        }
      }
    }
  }

  // Search common skill locations first
  const prioritySearchDirs = [
    searchPath,
    join(searchPath, 'skills'),
    join(searchPath, 'skills/.curated'),
    join(searchPath, 'skills/.experimental'),
    join(searchPath, 'skills/.system'),
    ...AGENT_PROJECT_SKILL_DIRS.map((dir) => join(searchPath, dir)),
  ];

  // Add skill container dirs the repo declares in skills.sh.json `paths`
  prioritySearchDirs.push(...(await getSkillsShSearchDirs(searchPath)));

  // Known skill container dirs are walked up to three levels deep so layouts
  // like `skills/<category>/<category>/<skill>/SKILL.md` are discovered without
  // requiring `--full-depth`. The repo root (first entry) keeps its
  // existing depth-1 behavior to avoid surfacing unrelated `SKILL.md`
  // files (e.g. `examples/foo/SKILL.md`), and plugin-manifest-declared
  // dirs (appended below) stay at depth-1 to honor the manifest spec.
  const deepContainerDirs = new Set(prioritySearchDirs.slice(1));

  // Add skill paths declared in plugin manifests
  prioritySearchDirs.push(...(await getPluginSkillPaths(searchPath)));

  const tryAddSkillAt = async (skillDir: string): Promise<boolean> => {
    if (!(await hasSkillMd(skillDir))) return false;
    let skill = await parseSkillAt(skillDir);
    if (!skill || (!options?.includeDuplicateNames && seenNames.has(skill.name))) return true;
    if (isInstalledProjectSkill(skill)) return true;
    skill = enhanceSkill(skill);
    skills.push(skill);
    seenNames.add(skill.name);
    return true;
  };

  const walkSkillDirs = async (dir: string, maxDepth: number, depth = 1): Promise<void> => {
    try {
      const entries = await readdir(dir, { withFileTypes: true });

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        const childDir = join(dir, entry.name);
        const foundAtChild = await tryAddSkillAt(childDir);

        // Preserve flat-layout semantics by stopping below a discovered
        // skill, and never descend through ignored directories.
        if (foundAtChild || depth >= maxDepth || SKIP_DIRS.includes(entry.name)) continue;

        await walkSkillDirs(childDir, maxDepth, depth + 1);
      }
    } catch {
      // Directory doesn't exist or is unreadable; skip silently.
    }
  };

  // A locked folder can sit deeper than the walk reaches; a skill still there
  // is current, not deleted or relocated. Known folders are read before the
  // walk so that, when a folder the walk reaches links its SKILL.md to one of
  // them, the locked folder wins the dedupe on SKILL.md's real path.
  // The walk never enters a linked directory, so a known folder that links
  // outside the base must not be read either.
  for (const dir of options?.knownSkillDirs ?? []) {
    if (!realBase || !isSubpathSafe(basePath, dir)) continue;
    const skillDir = join(basePath, dir);
    const realDir = await realpath(skillDir).catch(() => null);
    if (!realDir || !isWithinRealBase(realDir)) continue;
    await tryAddSkillAt(skillDir);
  }

  for (const dir of prioritySearchDirs) {
    const walkDeep = deepContainerDirs.has(dir);
    await walkSkillDirs(dir, walkDeep ? DEFAULT_SKILL_CONTAINER_DEPTH : 1);
  }

  // Fall back to recursive search if nothing found, or if fullDepth is set
  if (skills.length === 0 || options?.fullDepth) {
    const allSkillDirs = await findSkillDirs(searchPath);

    for (const skillDir of allSkillDirs) {
      let skill = await parseSkillAt(skillDir);
      if (
        skill &&
        (options?.includeDuplicateNames || !seenNames.has(skill.name)) &&
        !isInstalledProjectSkill(skill)
      ) {
        skill = enhanceSkill(skill);
        skills.push(skill);
        seenNames.add(skill.name);
      }
    }
  }

  return skills;
}

/** Attach the owning plugin's name when `skill.path` is listed in a plugin manifest. */
function assignPluginName(skill: Skill, pluginGroupings: Map<string, string>): Skill {
  const pluginName = pluginGroupings.get(resolve(skill.path));
  if (pluginName !== undefined) skill.pluginName = pluginName;
  return skill;
}

/**
 * Parse only the SKILL.md files at `skillPaths` (relative to `basePath`).
 * Unlike a full walk this never touches, or warns about, skills the caller did
 * not ask for. Paths that escape `basePath` (lexically or via symlinks) or no
 * longer exist are reported so the caller can fall back to a walk for skills
 * that moved.
 */
export async function discoverSkillsAtPaths(
  basePath: string,
  skillPaths: string[],
  options?: { includeInternal?: boolean }
): Promise<{ skills: Skill[]; missingPaths: string[] }> {
  const realBase = await realpath(basePath).catch(() => null);
  const isWithinRealBase = (realTarget: string): boolean => isWithinDir(realBase, realTarget);
  const lockedSkillNames = new Set(
    (await sourceLockedSkillNames(basePath, isWithinRealBase)).map(normalizeSkillName)
  );
  const pluginGroupings = await getPluginGroupings(basePath);
  const skills: Skill[] = [];
  const missingPaths: string[] = [];
  const seenPaths = new Set<string>();

  for (const skillPath of skillPaths) {
    const normalized = normalizeRelativePath(skillPath);
    if (seenPaths.has(normalized)) continue;
    seenPaths.add(normalized);

    if (!realBase || !isSubpathSafe(basePath, skillPath)) {
      missingPaths.push(skillPath);
      continue;
    }
    const skillMdPath = resolve(basePath, skillPath);
    const skillDir = dirname(skillMdPath);
    const [realDir, realSkillMd, fileStat] = await Promise.all([
      realpath(skillDir).catch(() => null),
      realpath(skillMdPath).catch(() => null),
      stat(skillMdPath).catch(() => null),
    ]);
    if (
      !realDir ||
      !realSkillMd ||
      !fileStat?.isFile() ||
      !isWithinRealBase(realDir) ||
      !isWithinRealBase(realSkillMd)
    ) {
      missingPaths.push(skillPath);
      continue;
    }
    const skill = await parseSkillMd(skillMdPath, options);
    if (!skill || isSourceInstalledProjectSkill(skill, basePath, lockedSkillNames)) {
      missingPaths.push(skillPath);
      continue;
    }
    skills.push(assignPluginName(skill, pluginGroupings));
  }

  return { skills, missingPaths };
}

export function getSkillDisplayName(skill: Skill): string {
  return skill.name || basename(skill.path);
}

/**
 * Filter skills by name, falling back to slug matching when no exact name matches.
 */
export function filterSkills(skills: Skill[], inputNames: string[]): Skill[] {
  const selected = new Set<Skill>();
  for (const input of inputNames) {
    const exact = skills.filter(
      (skill) => getSkillDisplayName(skill).toLowerCase() === input.toLowerCase()
    );
    const matches = exact.length
      ? exact
      : skills.filter(
          (skill) => normalizeSkillName(getSkillDisplayName(skill)) === normalizeSkillName(input)
        );
    for (const skill of matches) selected.add(skill);
  }
  return skills.filter((skill) => selected.has(skill));
}

/** Whether a CLI selector is a glob, rather than an explicit skill name. */
export function isSkillGlob(selector: string): boolean {
  return /[*?[\]{}]/.test(selector) || /[!+@]\(/.test(selector);
}

/**
 * Skills whose names match a glob, compared case-insensitively on every platform.
 * A glob is a bulk selection, so it does not opt internal skills in.
 */
export function matchSkillGlob<T extends { metadata?: unknown }>(
  skills: T[],
  selector: string,
  namesOf: (skill: T) => string[]
): T[] {
  const pattern = selector.toLowerCase();
  return skills.filter(
    (skill) =>
      (!isInternalSkill(skill.metadata) || shouldInstallInternalSkills()) &&
      namesOf(skill).some((name) => posix.matchesGlob(name.toLowerCase(), pattern))
  );
}

/** `add --skill` accepts globs in addition to the API's exact name selectors. */
export function filterSkillsForAdd(skills: Skill[], selectors: string[]): Skill[] {
  const selected = new Set(
    selectors.flatMap((selector) => {
      const named = filterSkills(skills, [selector]);
      if (named.length > 0 || !isSkillGlob(selector)) return named;
      return matchSkillGlob(skills, selector, (skill) => [getSkillDisplayName(skill)]);
    })
  );
  return skills.filter((skill) => selected.has(skill));
}

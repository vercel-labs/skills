import type { Dirent } from 'fs';
import { readdir, readFile, realpath, stat } from 'fs/promises';
import { join, basename, dirname, resolve, normalize, sep, relative, posix } from 'path';
import { AGENT_PROJECT_SKILL_DIRS } from '../agents/definitions.ts';
import { parseFrontmatterAsync } from './frontmatter-fast.ts';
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
  options?: { includeInternal?: boolean; silentMissing?: boolean }
): Promise<Skill | null> {
  let content: string;
  try {
    content = await readFile(skillMdPath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (options?.silentMissing && (code === 'ENOENT' || code === 'ENOTDIR')) {
      return null;
    }
    warnSkippedSkill(skillMdPath, `failed to read file: ${(err as Error).message}`);
    return null;
  }

  let data: Record<string, unknown>;
  try {
    ({ data } = await parseFrontmatterAsync(content));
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
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const skillMdEntry = entries.find((entry) => entry.name === 'SKILL.md');
    let hasSkill = false;
    if (skillMdEntry) {
      if (skillMdEntry.isFile()) {
        hasSkill = true;
      } else if (skillMdEntry.isSymbolicLink()) {
        hasSkill = await hasSkillMd(dir);
      }
    }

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
  const isWithinRealBase = (realTarget: string): boolean => {
    if (realBase === null) return false;
    if (realTarget === realBase) return true;
    const prefix = realBase.endsWith(sep) ? realBase : realBase + sep;
    return realTarget.startsWith(prefix);
  };

  const searchPath = subpath ? join(basePath, subpath) : basePath;

  const [lockedNamesList, pluginGroupings, rootHasSkill] = await Promise.all([
    sourceLockedSkillNames(basePath, isWithinRealBase),
    getPluginGroupings(searchPath),
    hasSkillMd(searchPath),
  ]);

  const lockedSkillNames = new Set(lockedNamesList.map(normalizeSkillName));

  // Helper to assign plugin name if available
  const enhanceSkill = (skill: Skill) => {
    const resolvedPath = resolve(skill.path);
    if (pluginGroupings.has(resolvedPath)) {
      skill.pluginName = pluginGroupings.get(resolvedPath);
    }
    return skill;
  };

  const isInstalledProjectSkill = (skill: Skill): boolean => {
    if (lockedSkillNames.size === 0) return false;

    const relativeDir = normalizeRelativePath(relative(basePath, skill.path));
    const isAgentSkillPath = AGENT_PROJECT_SKILL_DIRS.some(
      (dir) => relativeDir === dir || relativeDir.startsWith(`${dir}/`)
    );
    if (!isAgentSkillPath) return false;

    const skillName = normalizeSkillName(skill.name);
    const directoryName = normalizeSkillName(basename(skill.path));
    return lockedSkillNames.has(skillName) || lockedSkillNames.has(directoryName);
  };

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
  if (rootHasSkill) {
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
  const [skillsShSearchDirs, pluginSkillPaths] = await Promise.all([
    getSkillsShSearchDirs(searchPath),
    getPluginSkillPaths(searchPath),
  ]);

  const rawPriorityDirs = [
    searchPath,
    join(searchPath, 'skills'),
    join(searchPath, 'skills/.curated'),
    join(searchPath, 'skills/.experimental'),
    join(searchPath, 'skills/.system'),
    ...AGENT_PROJECT_SKILL_DIRS.map((dir) => join(searchPath, dir)),
    ...skillsShSearchDirs,
  ];

  // Known skill container dirs are walked up to three levels deep so layouts
  // like `skills/<category>/<category>/<skill>/SKILL.md` are discovered without
  // requiring `--full-depth`. The repo root (first entry) keeps its
  // existing depth-1 behavior to avoid surfacing unrelated `SKILL.md`
  // files (e.g. `examples/foo/SKILL.md`), and plugin-manifest-declared
  // dirs (appended below) stay at depth-1 to honor the manifest spec.
  const deepContainerDirs = new Set(rawPriorityDirs.slice(1));

  // Add skill paths declared in plugin manifests and deduplicate while preserving priority order
  const prioritySearchDirs: string[] = [];
  const seenPriorityDirs = new Set<string>();
  for (const dir of [...rawPriorityDirs, ...pluginSkillPaths]) {
    if (!seenPriorityDirs.has(dir)) {
      seenPriorityDirs.add(dir);
      prioritySearchDirs.push(dir);
    }
  }

  // Collect candidate skill directories in parallel per level, preserving
  // directory entry order when registering skills so dedupe order is deterministic.
  interface CandidateSkillDir {
    skillDir: string;
    skillMdPath: string;
    realSkillMd: string | null;
  }

  const collectSkillDirsIn = async (
    dir: string,
    maxDepth: number,
    depth = 1,
    prefetchedEntries?: Dirent[] | null
  ): Promise<CandidateSkillDir[]> => {
    const entries =
      prefetchedEntries !== undefined
        ? prefetchedEntries
        : await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries || entries.length === 0) return [];

    const childDirs = entries.filter((entry) => entry.isDirectory());
    if (childDirs.length === 0) return [];

    const childResults = await Promise.all(
      childDirs.map(async (entry): Promise<CandidateSkillDir[]> => {
        const childDir = join(dir, entry.name);
        if (await hasSkillMd(childDir)) {
          const skillMdPath = resolve(childDir, 'SKILL.md');
          const realSkillMd = await realpath(skillMdPath).catch(() => null);
          return [{ skillDir: childDir, skillMdPath, realSkillMd }];
        }
        // Never descend past maxDepth or through ignored directories.
        if (depth >= maxDepth || SKIP_DIRS.includes(entry.name)) return [];
        return collectSkillDirsIn(childDir, maxDepth, depth + 1);
      })
    );

    return childResults.flat();
  };

  const registerCandidates = async (candidates: CandidateSkillDir[]): Promise<void> => {
    // Filter out out-of-root and duplicate real paths in deterministic order
    // before reading and parsing SKILL.md files in parallel.
    const toParse: CandidateSkillDir[] = [];
    for (const candidate of candidates) {
      if (!candidate.realSkillMd || !isWithinRealBase(candidate.realSkillMd)) continue;
      if (parsedSkillPaths.has(candidate.realSkillMd)) continue;
      parsedSkillPaths.add(candidate.realSkillMd);
      toParse.push(candidate);
    }
    if (toParse.length === 0) return;

    const parsed = await Promise.all(
      toParse.map(({ skillMdPath }) => parseSkillMd(skillMdPath, options))
    );
    for (let skill of parsed) {
      if (!skill || (!options?.includeDuplicateNames && seenNames.has(skill.name))) continue;
      if (isInstalledProjectSkill(skill)) continue;
      skill = enhanceSkill(skill);
      skills.push(skill);
      seenNames.add(skill.name);
    }
  };

  // A locked folder can sit deeper than the walk reaches; a skill still there
  // is current, not deleted or relocated. Known folders are read before the
  // walk so that, when a folder the walk reaches links its SKILL.md to one of
  // them, the locked folder wins the dedupe on SKILL.md's real path.
  // The walk never enters a linked directory, so a known folder that links
  // outside the base must not be read either.
  if (options?.knownSkillDirs?.length) {
    const knownCandidates = (
      await Promise.all(
        options.knownSkillDirs.map(async (dir): Promise<CandidateSkillDir | null> => {
          if (!realBase || !isSubpathSafe(basePath, dir)) return null;
          const skillDir = join(basePath, dir);
          const realDir = await realpath(skillDir).catch(() => null);
          if (!realDir || !isWithinRealBase(realDir)) return null;
          if (!(await hasSkillMd(skillDir))) return null;
          const skillMdPath = resolve(skillDir, 'SKILL.md');
          const realSkillMd = await realpath(skillMdPath).catch(() => null);
          return { skillDir, skillMdPath, realSkillMd };
        })
      )
    ).filter((c): c is CandidateSkillDir => c !== null);
    await registerCandidates(knownCandidates);
  }

  // Pre-fetch priority directory listings in parallel, then walk and register in priority order.
  const priorityEntries = await Promise.all(
    prioritySearchDirs.map((dir) => readdir(dir, { withFileTypes: true }).catch(() => null))
  );
  const walkedPerPriority = await Promise.all(
    prioritySearchDirs.map((dir, index) => {
      const entries = priorityEntries[index];
      if (!entries) return Promise.resolve<CandidateSkillDir[]>([]);
      const walkDeep = deepContainerDirs.has(dir);
      return collectSkillDirsIn(dir, walkDeep ? DEFAULT_SKILL_CONTAINER_DEPTH : 1, 1, entries);
    })
  );
  await registerCandidates(walkedPerPriority.flat());

  // Fall back to recursive search if nothing found, or if fullDepth is set
  if (skills.length === 0 || options?.fullDepth) {
    const allSkillDirs = await findSkillDirs(searchPath);
    const fallbackCandidates = await Promise.all(
      allSkillDirs.map(async (skillDir): Promise<CandidateSkillDir> => {
        const skillMdPath = resolve(skillDir, 'SKILL.md');
        const realSkillMd = await realpath(skillMdPath).catch(() => null);
        return { skillDir, skillMdPath, realSkillMd };
      })
    );
    await registerCandidates(fallbackCandidates);
  }

  return skills;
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

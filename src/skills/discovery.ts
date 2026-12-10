import type { Dirent } from 'fs';
import { readdir, readFile, realpath, stat } from 'fs/promises';
import { basename, dirname, join, normalize, posix, relative, resolve, sep } from 'path';
import { AGENT_PROJECT_SKILL_DIRS } from '../agents/definitions.ts';
import { diagnostics, warn } from '../diagnostics.ts';
import { getLocalLockPath, readLocalLock } from '../lock/local.ts';
import { getSkillsShSearchDirs } from '../sources/skills-sh.ts';
import type { Skill } from '../types.ts';
import { DEFAULT_SKILL_CONTAINER_DEPTH } from '../utils/constants.ts';
import { parseFrontmatterAsync } from './frontmatter-fast.ts';
import { getPluginGroupings, getPluginSkillPaths } from './plugin-manifest.ts';
import { sanitizeMetadata, stripTerminalEscapes } from './sanitize.ts';

// Skipped when walking known skill containers. `build` and `dist` are not
// included because they can be real categories there (`skills/build/<skill>`).
export const CONTAINER_SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '__pycache__',
]);
// The repo-wide recursive search also skips likely build output.
const SKIP_DIRS = new Set([...CONTAINER_SKIP_DIRS, 'dist', 'build']);
const STANDARD_SKILL_DIRS = ['skills', 'skills/.curated', 'skills/.experimental', 'skills/.system'];

function normalizeSkillName(name: string): string {
  return name.toLowerCase().replace(/[\s_]+/g, '-');
}

function normalizeRelativePath(relPath: string): string {
  return relPath.split(sep).join('/').replace(/\/+/g, '/');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

export function shouldInstallInternalSkills(): boolean {
  const envValue = process.env.INSTALL_INTERNAL_SKILLS;
  return envValue === '1' || envValue === 'true';
}

export function isInternalSkill(metadata: unknown): boolean {
  if (!isPlainRecord(metadata)) return false;
  return metadata.internal === true || metadata.internal === 'true' || metadata.internal === '1';
}

async function findSkillMdInEntries(dir: string, entries: Dirent[]): Promise<string | null> {
  let fallbackName: string | null = null;
  for (const entry of entries) {
    if (entry.name.toLowerCase() !== 'skill.md') continue;
    const fullPath = join(dir, entry.name);
    const isFile =
      entry.isFile() ||
      (entry.isSymbolicLink() &&
        (await stat(fullPath).then(
          (s) => s.isFile(),
          () => false
        )));
    if (!isFile) continue;
    if (entry.name === 'SKILL.md') return fullPath;
    if (fallbackName === null || entry.name < fallbackName) fallbackName = entry.name;
  }
  return fallbackName ? join(dir, fallbackName) : null;
}

/**
 * Locate the SKILL.md entrypoint in `dir` case-insensitively while preserving
 * its actual filename casing on disk. Prefers exact `SKILL.md` if multiple exist.
 */
export async function findSkillMdFile(dir: string): Promise<string | null> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return await findSkillMdInEntries(dir, entries);
  } catch {
    return null;
  }
}

export async function hasSkillMd(dir: string): Promise<boolean> {
  return (await findSkillMdFile(dir)) !== null;
}

export function getSkillDisplayName(skill: Skill): string {
  return skill.name || basename(skill.path);
}

export function isSkillGlob(query: string): boolean {
  return /[*?[\]{}]/.test(query) || /[!+@]\(/.test(query);
}

/**
 * Validates that a resolved subpath stays within the base directory.
 * Prevents path traversal attacks where subpath contains ".." segments
 * that would escape the cloned repository directory.
 */
export function isSubpathSafe(basePath: string, subpath: string): boolean {
  const normalizedBase = normalize(resolve(basePath));
  const normalizedTarget = normalize(resolve(join(basePath, subpath)));
  return normalizedTarget === normalizedBase || normalizedTarget.startsWith(normalizedBase + sep);
}

function warnSkippedSkill(skillMdPath: string, reason: string): null {
  warn(
    diagnostics.SKILLS_SKILL_SKIPPED({
      path: sanitizeMetadata(skillMdPath),
      reason: stripTerminalEscapes(reason),
    })
  );
  return null;
}

export async function parseSkillMd(
  skillMdPath: string,
  options?: { includeInternal?: boolean; silentMissing?: boolean }
): Promise<Skill | null> {
  let content: string;
  try {
    content = await readFile(skillMdPath, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (options?.silentMissing && (code === 'ENOENT' || code === 'ENOTDIR')) {
      return null;
    }
    return warnSkippedSkill(skillMdPath, `failed to read file: ${(error as Error).message}`);
  }

  let data: Record<string, unknown>;
  try {
    ({ data } = await parseFrontmatterAsync(content));
  } catch (error) {
    return warnSkippedSkill(skillMdPath, `YAML parse error: ${(error as Error).message}`);
  }

  const missingFields = (['name', 'description'] as const).filter((field) => !data[field]);
  if (missingFields.length > 0) {
    return warnSkippedSkill(
      skillMdPath,
      `missing required frontmatter field(s): ${missingFields.join(', ')}`
    );
  }
  if (typeof data.name !== 'string' || typeof data.description !== 'string') {
    return warnSkippedSkill(
      skillMdPath,
      `frontmatter "name" and "description" must be strings (got ${typeof data.name} and ${typeof data.description})`
    );
  }

  const name = sanitizeMetadata(data.name);
  const description = sanitizeMetadata(data.description);
  const emptyFields: string[] = [];
  if (!name) emptyFields.push('name');
  if (!description) emptyFields.push('description');
  if (emptyFields.length > 0) {
    return warnSkippedSkill(
      skillMdPath,
      `empty required frontmatter field(s): ${emptyFields.join(', ')}`
    );
  }

  const metadata = isPlainRecord(data.metadata) ? data.metadata : undefined;
  if (isInternalSkill(metadata) && !shouldInstallInternalSkills() && !options?.includeInternal) {
    return null;
  }

  const skillMdFile = basename(skillMdPath);

  return {
    name,
    description,
    path: dirname(skillMdPath),
    rawContent: content,
    metadata,
    ...(skillMdFile !== 'SKILL.md' && { skillMdFile }),
  };
}

async function findSkillDirs(
  dir: string,
  depth = 0,
  maxDepth = 5
): Promise<Array<{ skillDir: string; skillMdPath: string }>> {
  if (depth > maxDepth) return [];

  try {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    // Reuse the readdir entries to avoid an extra readdir/stat when SKILL.md is a regular file or absent.
    const foundSkillMd = await findSkillMdInEntries(dir, entries);
    const currentDir = foundSkillMd ? [{ skillDir: dir, skillMdPath: resolve(foundSkillMd) }] : [];
    const subDirResults = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && !SKIP_DIRS.has(entry.name))
        .map((entry) => findSkillDirs(join(dir, entry.name), depth + 1, maxDepth))
    );

    return [...currentDir, ...subDirResults.flat()];
  } catch {
    return [];
  }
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
  if (subpath && !isSubpathSafe(basePath, subpath)) {
    throw diagnostics.SKILLS_SUBPATH_OUTSIDE_REPO({ subpath });
  }

  const skills: Skill[] = [];
  const seenNames = new Set<string>();
  const parsedSkillPaths = new Set<string>();

  const realBase = await realpath(basePath).catch(() => null);
  const isWithinRealBase = (realTarget: string): boolean => {
    if (realBase === null) return false;
    if (realTarget === realBase) return true;
    const prefix = realBase.endsWith(sep) ? realBase : realBase + sep;
    return realTarget.startsWith(prefix);
  };

  const searchPath = subpath ? join(basePath, subpath) : basePath;

  const [lockedNamesList, pluginGroupings, rootSkillMd] = await Promise.all([
    sourceLockedSkillNames(basePath, isWithinRealBase),
    getPluginGroupings(searchPath),
    findSkillMdFile(searchPath),
  ]);

  const lockedSkillNames = new Set(lockedNamesList.map(normalizeSkillName));

  const enhanceSkill = (skill: Skill): Skill => {
    const pluginName = pluginGroupings.get(resolve(skill.path));
    if (pluginName !== undefined) {
      skill.pluginName = pluginName;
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

    return (
      lockedSkillNames.has(normalizeSkillName(skill.name)) ||
      lockedSkillNames.has(normalizeSkillName(basename(skill.path)))
    );
  };

  // Resolve each candidate SKILL.md to its real path before reading it:
  // 1. Rejects symlinks pointing outside the source root (including root SKILL.md),
  //    so untrusted repositories cannot read or leak local files' metadata.
  // 2. Deduplicates internal symlink aliases (e.g. `.claude` -> `.agents`) so one
  //    skill tree exposed at two paths collapses to one discovery entry.
  const parseSkillAt = async (skillMdFilePath: string): Promise<Skill | null> => {
    const skillMdPath = resolve(skillMdFilePath);
    const realSkillMd = await realpath(skillMdPath).catch(() => null);
    if (!realSkillMd || !isWithinRealBase(realSkillMd)) return null;
    if (parsedSkillPaths.has(realSkillMd)) return null;
    parsedSkillPaths.add(realSkillMd);
    return parseSkillMd(skillMdPath, options);
  };

  // If pointing directly at a skill, add it (and return early unless fullDepth is set).
  // If the root SKILL.md is an installed project skill tracked by skills-lock.json,
  // ignore it and continue scanning in case the repo also contains source skills.
  if (rootSkillMd) {
    const skill = await parseSkillAt(rootSkillMd);
    if (skill && !isInstalledProjectSkill(skill)) {
      skills.push(enhanceSkill(skill));
      seenNames.add(skill.name);
      if (!options?.fullDepth) {
        return skills;
      }
    }
  }

  const dirEntriesCache = new Map<string, Promise<Dirent[] | null>>();
  const readDirEntries = (dir: string): Promise<Dirent[] | null> => {
    let pending = dirEntriesCache.get(dir);
    if (!pending) {
      pending = readdir(dir, { withFileTypes: true }).catch(() => null);
      dirEntriesCache.set(dir, pending);
    }
    return pending;
  };

  // Resolve a relative container path to its real on-disk casing via readdir
  // rather than realpath so case-insensitive filesystems preserve repo casing
  // without dereferencing symlinks or rewriting the basePath prefix.
  const resolveRealCase = async (base: string, relPath: string): Promise<string | null> => {
    let current = base;
    for (const segment of relPath.split(/[\\/]/)) {
      if (!segment || segment === '.') continue;
      const entries = await readDirEntries(current);
      if (!entries) return null;

      const lower = segment.toLowerCase();
      const dirs = entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink());
      const match =
        dirs.find((entry) => entry.name === segment) ??
        dirs.find((entry) => entry.name.toLowerCase() === lower);
      if (!match) return null;

      const next = join(current, match.name);
      if (match.isSymbolicLink()) {
        const realNext = await realpath(next).catch(() => null);
        if (!realNext || !isWithinRealBase(realNext)) return null;
      }
      current = next;
    }
    return current;
  };

  const [skillsShSearchDirs, pluginSkillPaths, resolvedPriorityDirs] = await Promise.all([
    getSkillsShSearchDirs(searchPath),
    getPluginSkillPaths(searchPath),
    Promise.all(
      [...STANDARD_SKILL_DIRS, ...AGENT_PROJECT_SKILL_DIRS].map((dir) =>
        resolveRealCase(searchPath, dir)
      )
    ),
  ]);

  const rawPriorityDirs = [
    searchPath,
    ...resolvedPriorityDirs.filter((dir): dir is string => dir !== null),
    ...skillsShSearchDirs,
  ];

  // Known skill container dirs are walked up to three levels deep so layouts
  // like `skills/<category>/<category>/<skill>/SKILL.md` are discovered without
  // requiring `--full-depth`. The repo root (first entry) keeps its depth-1
  // behavior to avoid surfacing unrelated `SKILL.md` files (e.g. `examples/foo/SKILL.md`),
  // and plugin-manifest-declared dirs stay at depth-1 to honor the manifest spec.
  // A search path that is itself a `skills` dir (e.g. `skills add ./skills`)
  // is a container rather than a repo root, so it is walked like one, unless
  // it has its own `skills/` subdir (e.g. a checkout of a repo named `skills`).
  const searchPathIsContainer =
    basename(resolve(searchPath)) === 'skills' &&
    !(await stat(join(searchPath, 'skills'))
      .then((stats) => stats.isDirectory())
      .catch(() => false));
  const deepContainerDirs = new Set(rawPriorityDirs.slice(searchPathIsContainer ? 0 : 1));
  const pluginSkillDirSet = new Set(pluginSkillPaths);

  // Add skill paths declared in plugin manifests and deduplicate while preserving priority order.
  const prioritySearchDirs: string[] = [];
  const seenPriorityDirs = new Set<string>();
  for (const dir of [...rawPriorityDirs, ...pluginSkillPaths]) {
    if (!seenPriorityDirs.has(dir)) {
      seenPriorityDirs.add(dir);
      prioritySearchDirs.push(dir);
    }
  }

  interface CandidateSkillDir {
    skillDir: string;
    skillMdPath: string;
    realSkillMd: string | null;
  }

  // Collect candidate skill directories in parallel per level, preserving
  // directory entry order when registering skills so dedupe order is deterministic.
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
        const found = await findSkillMdFile(childDir);
        if (found) {
          const skillMdPath = resolve(found);
          const realSkillMd = await realpath(skillMdPath).catch(() => null);
          return [{ skillDir: childDir, skillMdPath, realSkillMd }];
        }
        if (depth >= maxDepth || CONTAINER_SKIP_DIRS.has(entry.name)) return [];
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
    for (const skill of parsed) {
      if (!skill || (!options?.includeDuplicateNames && seenNames.has(skill.name))) continue;
      if (isInstalledProjectSkill(skill)) continue;
      skills.push(enhanceSkill(skill));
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
          const skillDir = await resolveRealCase(basePath, normalize(dir));
          if (!skillDir) return null;
          const realDir = await realpath(skillDir).catch(() => null);
          if (!realDir || !isWithinRealBase(realDir)) return null;
          const found = await findSkillMdFile(skillDir);
          if (!found) return null;
          const skillMdPath = resolve(found);
          const realSkillMd = await realpath(skillMdPath).catch(() => null);
          return { skillDir, skillMdPath, realSkillMd };
        })
      )
    ).filter((candidate): candidate is CandidateSkillDir => candidate !== null);
    await registerCandidates(knownCandidates);
  }

  // Pre-fetch priority directory listings in parallel, then walk and register in priority order.
  const priorityEntries = await Promise.all(prioritySearchDirs.map((dir) => readDirEntries(dir)));
  const walkedPerPriority = await Promise.all(
    prioritySearchDirs.map(async (dir, index): Promise<CandidateSkillDir[]> => {
      const entries = priorityEntries[index];
      if (!entries) return [];
      // Plugin manifest `skills` entries may point either to a directory of `<name>/SKILL.md`
      // subfolders or directly to a single skill directory holding `SKILL.md`.
      if (pluginSkillDirSet.has(dir) && !deepContainerDirs.has(dir)) {
        const found = await findSkillMdInEntries(dir, entries);
        if (found) {
          const skillMdPath = resolve(found);
          const realSkillMd = await realpath(skillMdPath).catch(() => null);
          return [{ skillDir: dir, skillMdPath, realSkillMd }];
        }
      }
      const maxDepth = deepContainerDirs.has(dir) ? DEFAULT_SKILL_CONTAINER_DEPTH : 1;
      return collectSkillDirsIn(dir, maxDepth, 1, entries);
    })
  );
  await registerCandidates(walkedPerPriority.flat());

  // Fall back to recursive search if nothing found, or if fullDepth is set.
  if (skills.length === 0 || options?.fullDepth) {
    const allSkillDirs = await findSkillDirs(searchPath);
    const fallbackCandidates = await Promise.all(
      allSkillDirs.map(async ({ skillDir, skillMdPath }): Promise<CandidateSkillDir> => {
        const realSkillMd = await realpath(skillMdPath).catch(() => null);
        return { skillDir, skillMdPath, realSkillMd };
      })
    );
    await registerCandidates(fallbackCandidates);
  }

  return skills;
}

function matchSkillName<T>(skills: T[], input: string, namesOf: (skill: T) => string[]): T[] {
  const lowerInput = input.toLowerCase();
  const exactMatches = skills.filter((skill) =>
    namesOf(skill).some((name) => name.toLowerCase() === lowerInput)
  );
  if (exactMatches.length > 0) return exactMatches;
  const normalizedInput = normalizeSkillName(input);
  return skills.filter((skill) =>
    namesOf(skill).some((name) => normalizeSkillName(name) === normalizedInput)
  );
}

export function filterSkills(skills: Skill[], inputNames: string[]): Skill[] {
  const matched = new Set(
    inputNames.flatMap((input) =>
      matchSkillName(skills, input, (skill) => [getSkillDisplayName(skill)])
    )
  );
  return skills.filter((skill) => matched.has(skill));
}

function createSkillGlobMatcher(selector: string): (name: string) => boolean {
  const lowerSelector = selector.toLowerCase();
  return (name) => posix.matchesGlob(name.toLowerCase(), lowerSelector);
}

export function matchSkillGlob<T extends { metadata?: unknown }>(
  skills: T[],
  selector: string,
  namesOf: (skill: T) => string[]
): T[] {
  const matchesName = createSkillGlobMatcher(selector);
  return skills.filter(
    (skill) =>
      (!isInternalSkill(skill.metadata) || shouldInstallInternalSkills()) &&
      namesOf(skill).some(matchesName)
  );
}

// A ']' can be the first member of a bracket expression, or part of a POSIX
// class such as [:digit:]. Only a complete expression hides its contents.
function findCharacterClassEnd(value: string, start: number): number {
  const firstMember = start + (value[start + 1] === '!' || value[start + 1] === '^' ? 2 : 1);
  for (let i = firstMember; i < value.length; i++) {
    if (value[i] === '\\') i++;
    else if (value[i] === '[' && value[i + 1] === ':') {
      const close = value.indexOf(':]', i + 2);
      if (close !== -1 && /^[a-z]+$/i.test(value.slice(i + 2, close))) i = close + 1;
    } else if (value[i] === ']' && i > firstMember) return i;
  }
  return -1;
}

/** Split comma-separated exclusion patterns without breaking brace/extglob/escaped commas. */
export function splitExcludePatterns(value: string): string[] {
  const braces: number[] = [];
  const extglobs: number[] = [];
  const commas: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (char === '\\') i++;
    else if (char === '[') {
      const end = findCharacterClassEnd(value, i);
      if (end !== -1) i = end;
    } else if (char === ',') commas.push(i);
    else if (char === '{') braces.push(i);
    else if ('?*+@!'.includes(char) && value[i + 1] === '(') {
      extglobs.push(i);
      i++;
    } else if (char === '}' || char === ')') {
      const start = (char === '}' ? braces : extglobs).pop();
      // An unmatched opener is literal. Discard commas only once its group closes.
      if (start !== undefined) {
        while (commas.length && commas[commas.length - 1]! > start) commas.pop();
      }
    }
  }

  let start = 0;
  commas.push(value.length);
  return commas
    .map((end) => {
      const pattern = value.slice(start, end).trim();
      start = end + 1;
      return pattern;
    })
    .filter(Boolean);
}

/**
 * Skills that `add --exclude` removes. Each pattern matches like an `add --skill`
 * selector: a skill name (exact, then slug) wins over reading the pattern as a
 * glob. Unlike `--skill`, a glob also matches internal skills: excluding one
 * can only narrow the installation.
 */
export function matchSkillExclusions<T>(
  skills: T[],
  patterns: readonly string[] | undefined,
  namesOf: (skill: T) => string[]
): Set<T> {
  const excluded = new Set<T>();
  for (const pattern of patterns ?? []) {
    // Unescape commas for literal names and pass the original glob to Node.
    const name = pattern.replaceAll('\\,', ',');
    let matches = pattern === '*' ? skills : matchSkillName(skills, name, namesOf);
    if (matches.length === 0 && isSkillGlob(pattern)) {
      const matchesName = createSkillGlobMatcher(pattern);
      matches = skills.filter((skill) => namesOf(skill).some(matchesName));
    }
    for (const skill of matches) excluded.add(skill);
  }
  return excluded;
}

export function filterSkillsForAdd(skills: Skill[], selectors: string[]): Skill[] {
  const matched = new Set(
    selectors.flatMap((selector) => {
      const namedMatches = filterSkills(skills, [selector]);
      if (namedMatches.length > 0 || !isSkillGlob(selector)) return namedMatches;
      return matchSkillGlob(skills, selector, (skill) => [getSkillDisplayName(skill)]);
    })
  );
  return skills.filter((skill) => matched.has(skill));
}

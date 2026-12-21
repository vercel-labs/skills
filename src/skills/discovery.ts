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
import { appendPluginName, getPluginGroupings, getPluginSkillPaths } from './plugin-manifest.ts';
import { sanitizeMetadata, stripTerminalEscapes } from './sanitize.ts';

// Skipped in skill containers; omits `build`/`dist` since they can be category names (`skills/build/<skill>`).
export const CONTAINER_SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '__pycache__',
]);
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
  includeInternal?: boolean;
  fullDepth?: boolean;
  includeDuplicateNames?: boolean;
  /** Repo-relative skill folders to check at any depth (e.g. from lock files). */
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

/** Find SKILL.md case-insensitively while preserving on-disk casing (prefers exact `SKILL.md`). */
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

/** Read source repo's lock to skip its own installed skills; returns empty set if unreadable or out-of-root. */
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

function assignPluginNames(skill: Skill, pluginGroupings: Map<string, string[]>): Skill {
  const pluginNames = pluginGroupings.get(resolve(skill.path));
  if (pluginNames) skill.pluginNames = [...pluginNames];
  return skill;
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

  return (
    lockedSkillNames.has(normalizeSkillName(skill.name)) ||
    lockedSkillNames.has(normalizeSkillName(basename(skill.path)))
  );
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
  // Kept skill per name; a later skill with the same name only adds its plugin groups.
  const keptByName = new Map<string, Skill>();
  const parsedSkillPaths = new Set<string>();

  const realBase = await realpath(basePath).catch(() => null);
  const isWithinRealBase = (realTarget: string): boolean => isWithinDir(realBase, realTarget);

  const searchPath = subpath ? join(basePath, subpath) : basePath;

  const [lockedNamesList, pluginGroupings, rootSkillMd] = await Promise.all([
    sourceLockedSkillNames(basePath, isWithinRealBase),
    getPluginGroupings(searchPath),
    findSkillMdFile(searchPath),
  ]);

  const lockedSkillNames = new Set(lockedNamesList.map(normalizeSkillName));

  const addSkill = (skill: Skill): void => {
    assignPluginNames(skill, pluginGroupings);
    skills.push(skill);
    keptByName.set(skill.name, skill);
  };

  // Duplicate skill names stay dropped, but their plugin groups merge into the kept skill.
  const mergeIntoKept = (skill: Skill): boolean => {
    if (options?.includeDuplicateNames) return false;
    const kept = keptByName.get(skill.name);
    if (!kept) return false;
    for (const pluginName of pluginGroupings.get(resolve(skill.path)) ?? []) {
      appendPluginName((kept.pluginNames ??= []), pluginName);
    }
    return true;
  };

  const isInstalledProjectSkill = (skill: Skill): boolean =>
    isSourceInstalledProjectSkill(skill, basePath, lockedSkillNames);

  // Resolve realpath before reading to block out-of-root symlink leaks and dedupe internal symlink aliases.
  const parseSkillAt = async (skillMdFilePath: string): Promise<Skill | null> => {
    const skillMdPath = resolve(skillMdFilePath);
    const realSkillMd = await realpath(skillMdPath).catch(() => null);
    if (!realSkillMd || !isWithinRealBase(realSkillMd)) return null;
    if (parsedSkillPaths.has(realSkillMd)) return null;
    parsedSkillPaths.add(realSkillMd);
    return parseSkillMd(skillMdPath, options);
  };

  // Ignore root SKILL.md if tracked in skills-lock.json and continue scanning for source skills.
  if (rootSkillMd) {
    const skill = await parseSkillAt(rootSkillMd);
    if (skill && !isInstalledProjectSkill(skill)) {
      addSkill(skill);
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

  // Resolve on-disk casing via readdir (not realpath) to preserve repo casing without dereferencing symlinks.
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

  // Walk known containers to depth 3 (repo root and plugin-manifest dirs stay at depth 1).
  // Treat a `skills` searchPath as a container unless it has its own `skills/` subdir.
  const searchPathIsContainer =
    basename(resolve(searchPath)) === 'skills' &&
    !(await stat(join(searchPath, 'skills'))
      .then((stats) => stats.isDirectory())
      .catch(() => false));
  const deepContainerDirs = new Set(rawPriorityDirs.slice(searchPathIsContainer ? 0 : 1));
  const pluginSkillDirSet = new Set(pluginSkillPaths);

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

  // Walk levels in parallel but register in entry order for deterministic dedupe.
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
      if (!skill || isInstalledProjectSkill(skill) || mergeIntoKept(skill)) continue;
      addSkill(skill);
    }
  };

  // Read locked knownSkillDirs before the walk so deep locked folders win realpath dedupe (skipping out-of-root symlinks).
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

  const priorityEntries = await Promise.all(prioritySearchDirs.map((dir) => readDirEntries(dir)));
  const walkedPerPriority = await Promise.all(
    prioritySearchDirs.map(async (dir, index): Promise<CandidateSkillDir[]> => {
      const entries = priorityEntries[index];
      if (!entries) return [];
      // Plugin manifest entries may point to a skill dir or a parent of `<name>/SKILL.md` dirs.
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

/**
 * Parse only the SKILL.md files at `skillPaths` (relative to `basePath`).
 * Never walks or warns about unrelated skills; paths that escape `basePath`
 * (lexically or via symlinks) or no longer exist are returned in `missingPaths`
 * so callers can fall back to a full walk for relocated skills.
 */
export async function discoverSkillsAtPaths(
  basePath: string,
  skillPaths: string[],
  options?: { includeInternal?: boolean }
): Promise<{ skills: Skill[]; missingPaths: string[] }> {
  const realBase = await realpath(basePath).catch(() => null);
  const isWithinRealBase = (realTarget: string): boolean => isWithinDir(realBase, realTarget);
  const [lockedNamesList, pluginGroupings] = await Promise.all([
    sourceLockedSkillNames(basePath, isWithinRealBase),
    getPluginGroupings(basePath),
  ]);
  const lockedSkillNames = new Set(lockedNamesList.map(normalizeSkillName));

  const uniquePaths: Array<{ raw: string; normalized: string }> = [];
  const seenPaths = new Set<string>();
  for (const skillPath of skillPaths) {
    const normalized = skillPath.replace(/\\/g, '/').replace(/\/+/g, '/');
    if (seenPaths.has(normalized)) continue;
    seenPaths.add(normalized);
    uniquePaths.push({ raw: skillPath, normalized });
  }

  const results = await Promise.all(
    uniquePaths.map(
      async ({ raw: skillPath, normalized }): Promise<{ skill: Skill } | { missing: string }> => {
        if (!realBase || !isSubpathSafe(basePath, normalized)) {
          return { missing: skillPath };
        }
        const skillMdPath = resolve(basePath, normalized);
        if (basename(skillMdPath).toLowerCase() !== 'skill.md') {
          return { missing: skillPath };
        }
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
          return { missing: skillPath };
        }
        const skill = await parseSkillMd(skillMdPath, options);
        if (!skill || isSourceInstalledProjectSkill(skill, basePath, lockedSkillNames)) {
          return { missing: skillPath };
        }
        return { skill: assignPluginNames(skill, pluginGroupings) };
      }
    )
  );

  const skills: Skill[] = [];
  const missingPaths: string[] = [];
  for (const result of results) {
    if ('skill' in result) skills.push(result.skill);
    else missingPaths.push(result.missing);
  }
  return { skills, missingPaths };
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

// Handle leading ']' and POSIX classes ([:digit:]) inside bracket expressions.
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
      // Unmatched opener is literal; drop its commas only when closed.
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

/** Match skills removed by `--exclude`: exact/slug name beats glob, and globs also match internal skills. */
export function matchSkillExclusions<T>(
  skills: T[],
  patterns: readonly string[] | undefined,
  namesOf: (skill: T) => string[]
): Set<T> {
  const excluded = new Set<T>();
  for (const pattern of patterns ?? []) {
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

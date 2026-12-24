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
import { findSkillsDirPlugin, getPluginGroupings, getPluginSkillPaths } from './plugin-manifest.ts';
import { sanitizeMetadata, stripTerminalEscapes } from './sanitize.ts';

// Skipped in skill containers; omits `build`/`dist` since they can be category names (`skills/build/<skill>`).
export const CONTAINER_SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '__pycache__',
]);
export const FALLBACK_SKIP_DIRS: ReadonlySet<string> = new Set([
  ...CONTAINER_SKIP_DIRS,
  'dist',
  'build',
]);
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
  skipFullSearch?: boolean;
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

interface CandidateSkillDir {
  skillMdPath: string;
  realSkillMd: string;
}

async function findSkillDirs(
  dir: string,
  resolveContainedSkillMd: (
    skillDir: string,
    entries?: Dirent[]
  ) => Promise<CandidateSkillDir | null>,
  depth = 0,
  maxDepth = 5
): Promise<CandidateSkillDir[]> {
  if (depth > maxDepth) return [];

  try {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    // Reuse the readdir entries to avoid extra syscalls when SKILL.md is absent.
    const contained = await resolveContainedSkillMd(dir, entries);
    const currentDir: CandidateSkillDir[] = contained ? [contained] : [];

    const subDirResults = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && !FALLBACK_SKIP_DIRS.has(entry.name))
        .map((entry) =>
          findSkillDirs(join(dir, entry.name), resolveContainedSkillMd, depth + 1, maxDepth)
        )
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

export interface SkillSearchDir {
  dir: string;
  depth: number;
  isPluginSkillDir?: boolean;
}

type DirEntriesReader = (dir: string) => Promise<Dirent[] | null>;

function createDirEntriesReader(): DirEntriesReader {
  const cache = new Map<string, Promise<Dirent[] | null>>();
  return (dir: string) => {
    let pending = cache.get(dir);
    if (!pending) {
      pending = readdir(dir, { withFileTypes: true }).catch(() => null);
      cache.set(dir, pending);
    }
    return pending;
  };
}

// Resolve a relative container path to its real on-disk casing via readdir
// rather than realpath so case-insensitive filesystems preserve repo casing
// without dereferencing symlinks or rewriting the basePath prefix.
// When `isWithinRealBase` is omitted (e.g. submodule pre-scanning), missing
// paths and symlinks keep their remaining segments for lexical resolution.
async function resolveRealCase(
  base: string,
  relPath: string,
  readDirEntries: DirEntriesReader,
  isWithinRealBase?: (realTarget: string) => boolean
): Promise<string | null> {
  const segments = relPath.split(/[\\/]/).filter((segment) => segment && segment !== '.');
  let current = base;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const entries = await readDirEntries(current);
    const lower = segment.toLowerCase();
    const match =
      entries?.find(
        (entry) => (entry.isDirectory() || entry.isSymbolicLink()) && entry.name === segment
      ) ??
      entries?.find(
        (entry) =>
          (entry.isDirectory() || entry.isSymbolicLink()) && entry.name.toLowerCase() === lower
      );
    if (!match) {
      return isWithinRealBase ? null : join(current, ...segments.slice(i));
    }

    const next = join(current, match.name);
    if (match.isSymbolicLink()) {
      if (!isWithinRealBase) return join(next, ...segments.slice(i + 1));
      const realNext = await realpath(next).catch(() => null);
      if (!realNext || !isWithinRealBase(realNext)) return null;
    }
    current = next;
  }
  return current;
}

export async function getSkillSearchDirs(
  searchPath: string,
  options?: {
    readDirEntries?: DirEntriesReader;
    isWithinRealBase?: (realTarget: string) => boolean;
  }
): Promise<SkillSearchDir[]> {
  const readDirEntries = options?.readDirEntries ?? createDirEntriesReader();
  const [skillsShSearchDirs, pluginSkillPaths, resolvedContainerDirs] = await Promise.all([
    getSkillsShSearchDirs(searchPath),
    getPluginSkillPaths(searchPath),
    Promise.all(
      [...STANDARD_SKILL_DIRS, ...AGENT_PROJECT_SKILL_DIRS].map((dir) =>
        resolveRealCase(searchPath, dir, readDirEntries, options?.isWithinRealBase)
      )
    ),
  ]);

  const containerDirs = [
    ...resolvedContainerDirs.filter((dir): dir is string => dir !== null),
    ...skillsShSearchDirs,
  ];

  // Known skill container dirs are walked up to three levels deep so layouts
  // like `skills/<category>/<category>/<skill>/SKILL.md` are discovered without
  // requiring `--full-depth`. The repo root keeps its depth-1 behavior to avoid
  // surfacing unrelated `SKILL.md` files (e.g. `examples/foo/SKILL.md`), and
  // plugin-manifest-declared dirs stay at depth-1 to honor the manifest spec.
  // A search path that is itself a `skills` dir (e.g. `skills add ./skills`)
  // is a container rather than a repo root, so it is walked like one, unless
  // it has its own `skills/` subdir (e.g. a checkout of a repo named `skills`).
  let searchPathIsContainer = false;
  if (basename(resolve(searchPath)) === 'skills') {
    const entries = await readDirEntries(searchPath);
    const skillsEntry = entries?.find((entry) => entry.name === 'skills');
    let hasSkillsSubdir = false;
    if (skillsEntry?.isDirectory()) {
      hasSkillsSubdir = true;
    } else if (skillsEntry?.isSymbolicLink() && options?.isWithinRealBase) {
      const realSkillsSubdir = await realpath(join(searchPath, skillsEntry.name)).catch(() => null);
      hasSkillsSubdir =
        realSkillsSubdir !== null &&
        options.isWithinRealBase(realSkillsSubdir) &&
        (await stat(realSkillsSubdir)
          .then((stats) => stats.isDirectory())
          .catch(() => false));
    }
    searchPathIsContainer = !hasSkillsSubdir;
  }

  const candidates: SkillSearchDir[] = [
    { dir: searchPath, depth: searchPathIsContainer ? DEFAULT_SKILL_CONTAINER_DEPTH : 1 },
    ...containerDirs.map((dir) => ({ dir, depth: DEFAULT_SKILL_CONTAINER_DEPTH })),
    ...pluginSkillPaths.map((dir) => ({ dir, depth: 1, isPluginSkillDir: true })),
  ];

  // Deduplicate while preserving priority order.
  const byDir = new Map<string, SkillSearchDir>();
  for (const entry of candidates) {
    const existing = byDir.get(entry.dir);
    if (existing) {
      if (entry.depth > existing.depth) {
        existing.depth = entry.depth;
        existing.isPluginSkillDir = false;
      } else if (entry.isPluginSkillDir && existing.depth <= 1 && entry.dir !== searchPath) {
        existing.isPluginSkillDir = true;
      }
    } else {
      byDir.set(entry.dir, entry);
    }
  }
  return [...byDir.values()];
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
  const keptPluginNames = new Map<Skill, Set<string>>();
  const parsedSkillPaths = new Set<string>();
  const readDirEntries = createDirEntriesReader();

  const realBase = await realpath(basePath).catch(() => null);
  const isWithinRealBase = (realTarget: string): boolean => isWithinDir(realBase, realTarget);

  // Resolve each candidate SKILL.md (case-insensitively, preferring exact `SKILL.md`)
  // to its real path and verify containment before treating a directory as a skill or reading it:
  // 1. Ignores symlinks pointing outside the source root (whether their target
  //    exists on the host or not), so external symlinks cannot read host files,
  //    suppress nested skill discovery, or alter lazy submodule fetches.
  // 2. Enables deduplication of internal symlink aliases (e.g. `.claude` -> `.agents`)
  //    so one skill tree exposed at two paths collapses to one discovery entry.
  const resolveContainedSkillMd = async (
    skillDir: string,
    entries?: Dirent[]
  ): Promise<CandidateSkillDir | null> => {
    if (realBase === null) return null;
    const dirEntries = entries ?? (await readDirEntries(skillDir));
    if (!dirEntries) return null;

    const candidates = dirEntries
      .filter(
        (entry) =>
          entry.name.toLowerCase() === 'skill.md' && (entry.isFile() || entry.isSymbolicLink())
      )
      .sort((a, b) => {
        if (a.name === 'SKILL.md') return -1;
        if (b.name === 'SKILL.md') return 1;
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });

    for (const entry of candidates) {
      const skillMdPath = resolve(skillDir, entry.name);
      const realSkillMd = await realpath(skillMdPath).catch(() => null);
      if (!realSkillMd || !isWithinRealBase(realSkillMd)) continue;
      if (entry.isSymbolicLink()) {
        const fileStat = await stat(realSkillMd).catch(() => null);
        if (!fileStat?.isFile()) continue;
      }
      return { skillMdPath, realSkillMd };
    }
    return null;
  };

  const searchPath = subpath ? join(basePath, subpath) : basePath;
  const realSearchPath = subpath ? await realpath(searchPath).catch(() => null) : realBase;
  const searchPathWithinBase = realSearchPath !== null && isWithinRealBase(realSearchPath);

  const [lockedNamesList, pluginGroupings, rootSkillMd] = await Promise.all([
    sourceLockedSkillNames(basePath, isWithinRealBase),
    searchPathWithinBase
      ? getPluginGroupings(searchPath)
      : Promise.resolve(new Map<string, string[]>()),
    searchPathWithinBase ? resolveContainedSkillMd(searchPath) : Promise.resolve(null),
  ]);

  const lockedSkillNames = new Set(lockedNamesList.map(normalizeSkillName));

  const enhanceSkill = async (skill: Skill): Promise<Skill> => {
    const skillsDirPlugin = await findSkillsDirPlugin(skill.path, basePath);
    if (skillsDirPlugin) {
      skill.pluginName = skillsDirPlugin.name;
      skill.pluginRoot = skillsDirPlugin.root;
    }
    return skill;
  };

  const addPluginNames = (target: Skill, sourcePath: string): void => {
    const extra = pluginGroupings.get(resolve(sourcePath));
    if (!extra?.length) return;
    let names = keptPluginNames.get(target);
    if (!names) {
      names = new Set<string>();
      keptPluginNames.set(target, names);
    }
    for (const pluginName of extra) {
      names.add(pluginName);
    }
  };

  const finalizeSkills = (): Skill[] => {
    for (const [skill, names] of keptPluginNames) {
      skill.pluginNames = [...names];
    }
    return skills;
  };

  const addSkill = (skill: Skill): void => {
    addPluginNames(skill, skill.path);
    skills.push(skill);
    keptByName.set(skill.name, skill);
  };

  // Duplicate skill names stay dropped, but their plugin groups merge into the kept skill.
  const mergeIntoKept = (skill: Skill): boolean => {
    if (options?.includeDuplicateNames) return false;
    const kept = keptByName.get(skill.name);
    if (!kept) return false;
    addPluginNames(kept, skill.path);
    return true;
  };

  const isInstalledProjectSkill = (skill: Skill): boolean =>
    isSourceInstalledProjectSkill(skill, basePath, lockedSkillNames);

  // Ignore root SKILL.md if tracked in skills-lock.json and continue scanning for source skills.
  if (rootSkillMd) {
    parsedSkillPaths.add(rootSkillMd.realSkillMd);
    const skill = await parseSkillMd(rootSkillMd.skillMdPath, options);
    if (skill && !isInstalledProjectSkill(skill)) {
      addSkill(await enhanceSkill(skill));
      if (!options?.fullDepth) {
        return finalizeSkills();
      }
    }
  }

  // Walk levels in parallel but register in entry order for deterministic dedupe.
  const collectSkillDirsIn = async (
    dir: string,
    maxDepth: number,
    depth = 1
  ): Promise<CandidateSkillDir[]> => {
    const entries = await readDirEntries(dir);
    if (!entries || entries.length === 0) return [];

    const childDirs = entries.filter((entry) => entry.isDirectory());
    if (childDirs.length === 0) return [];

    const childResults = await Promise.all(
      childDirs.map(async (entry): Promise<CandidateSkillDir[]> => {
        const childDir = join(dir, entry.name);
        const containedSkillMd = await resolveContainedSkillMd(childDir);
        if (containedSkillMd) {
          return [containedSkillMd];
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
      if (!isWithinRealBase(candidate.realSkillMd)) continue;
      if (parsedSkillPaths.has(candidate.realSkillMd)) continue;
      parsedSkillPaths.add(candidate.realSkillMd);
      toParse.push(candidate);
    }
    if (toParse.length === 0) return;

    const parsed = await Promise.all(
      toParse.map(({ skillMdPath }) => parseSkillMd(skillMdPath, options))
    );
    const accepted: Skill[] = [];
    for (const skill of parsed) {
      if (!skill || isInstalledProjectSkill(skill) || mergeIntoKept(skill)) continue;
      addSkill(skill);
      accepted.push(skill);
    }
    await Promise.all(accepted.map((skill) => enhanceSkill(skill)));
  };

  // Read locked knownSkillDirs before the walk so deep locked folders win realpath dedupe (skipping out-of-root symlinks).
  if (options?.knownSkillDirs?.length) {
    const knownCandidates = (
      await Promise.all(
        options.knownSkillDirs.map(async (dir): Promise<CandidateSkillDir | null> => {
          if (!realBase || !isSubpathSafe(basePath, dir)) return null;
          const skillDir = await resolveRealCase(
            basePath,
            normalize(dir),
            readDirEntries,
            isWithinRealBase
          );
          if (!skillDir) return null;
          const realDir = await realpath(skillDir).catch(() => null);
          if (!realDir || !isWithinRealBase(realDir)) return null;
          return resolveContainedSkillMd(skillDir);
        })
      )
    ).filter((candidate): candidate is CandidateSkillDir => candidate !== null);
    await registerCandidates(knownCandidates);
  }

  if (searchPathWithinBase) {
    const prioritySearchDirs = await getSkillSearchDirs(searchPath, {
      readDirEntries,
      isWithinRealBase,
    });

    const walkedPerPriority = await Promise.all(
      prioritySearchDirs.map(async ({ dir, depth, isPluginSkillDir }) => {
        const realDir = await realpath(dir).catch(() => null);
        if (!realDir || !isWithinRealBase(realDir)) return [];
        // Plugin manifest entries may point to a skill dir or a parent of `<name>/SKILL.md` dirs.
        if (isPluginSkillDir) {
          const contained = await resolveContainedSkillMd(dir);
          if (contained) return [contained];
        }
        return collectSkillDirsIn(dir, depth);
      })
    );
    await registerCandidates(walkedPerPriority.flat());

    // Fall back to recursive search if nothing found, or if fullDepth is set.
    if (!options?.skipFullSearch && (skills.length === 0 || options?.fullDepth)) {
      const fallbackCandidates = await findSkillDirs(searchPath, resolveContainedSkillMd);
      await registerCandidates(fallbackCandidates);
    }
  }

  return finalizeSkills();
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
        const skillsDirPlugin = await findSkillsDirPlugin(skill.path, basePath);
        if (skillsDirPlugin) {
          skill.pluginName = skillsDirPlugin.name;
          skill.pluginRoot = skillsDirPlugin.root;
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

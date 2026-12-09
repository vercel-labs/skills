import * as p from '@clack/prompts';
import { pc } from '../ui/color.ts';
import { agentDetectedNote } from '../ui/prompts.ts';
import { existsSync } from 'fs';
import { isDeepStrictEqual } from 'node:util';
import { glob, lstat, readdir, readFile, readlink, realpath, rm } from 'fs/promises';
import { basename, dirname, join, posix, relative, resolve, sep } from 'path';
import { shortenPath } from '../ui/format.ts';
import { hasSkillMd, parseSkillMd } from '../skills/discovery.ts';
import {
  installSkillForAgent,
  getAgentBaseDir,
  getCanonicalPath,
  getCanonicalSkillsDir,
  getInstallPath,
  sanitizeName,
  shouldSkipProjectAgentDir,
  type InstallMode,
} from '../agents/installer.ts';
import {
  detectInstalledAgents,
  agents,
  getUniversalAgents,
  getVisibleUniversalAgents,
  getNonUniversalAgents,
} from '../agents/definitions.ts';
import { searchMultiselect } from '../ui/search-multiselect.ts';
import {
  addSkillToLocalLock,
  addSkillsToLocalLock,
  computeSkillFolderHash,
  frozenLockfileError,
  lockChangeReason,
  readLocalLock,
  removeSkillFromLocalLock,
  type LocalSkillLockEntry,
  type LocalSkillLockFile,
} from '../lock/local.ts';
import type { Skill, AgentType } from '../types.ts';
import type { Diagnostic } from 'nostics';
import { diagnostics, formatError, warn } from '../diagnostics.ts';
import { verifyCliArgs } from './args.ts';
import { track } from '../utils/telemetry.ts';
import { isCI } from '../utils/ci.ts';
import { detectAgent, getAgentType } from '../agents/detect.ts';
import { getLastSelectedAgents, saveSelectedAgents } from '../lock/global.ts';
import { parseSkillsField, type RemoteSkillsRequest } from '../skills/package-field.ts';
import {
  fetchSources,
  getProjectLockSource,
  installFromSource,
  renameSkill,
} from './add/pipeline.ts';
import {
  GITIGNORE_END_MARKER,
  GITIGNORE_START_MARKER,
  hasSymlinkParentDir,
  updateSyncGitignore,
  type GitignoreMode,
  type SyncedSkillPath,
} from '../utils/gitignore.ts';

import { isAgentAllowed } from '../api/config.ts';
import type { SkillsConfig } from '../api/types.ts';

const isCancelled = (value: unknown): value is symbol => typeof value === 'symbol';

export interface SyncOptions {
  agent?: string[];
  yes?: boolean;
  copy?: boolean;
  symlink?: boolean;
  dryRun?: boolean;
  cleanup?: boolean;
  include?: string[];
  exclude?: string[];
  remote?: boolean;
  recursive?: boolean;
  /** Fail instead of changing skills-lock.json. Defaults to isCI(). */
  frozenLockfile?: boolean;
  /** Manage `.gitignore` entries for synced skills. Defaults to config or `'auto'`. */
  gitignore?: GitignoreMode;
  noTelemetry?: boolean;
  noConfig?: boolean;
  config?: SkillsConfig;
}

/**
 * `<package>` matches every skill of a package, `<package>#<skill>` one of them.
 * Both parts are globs. Package names cannot contain `#`, so the split is unambiguous.
 */
function matchesSkill(
  skill: Pick<PackageSkill, 'name' | 'packageName'>,
  patterns: string[]
): boolean {
  return patterns.some((pattern) => {
    const hash = pattern.indexOf('#');
    const packagePattern = hash === -1 ? pattern : pattern.slice(0, hash);
    const skillPattern = hash === -1 ? '**' : pattern.slice(hash + 1);
    return (
      posix.matchesGlob(skill.packageName, packagePattern) &&
      posix.matchesGlob(sanitizeName(skill.name), skillPattern)
    );
  });
}

function allowedByFilters(
  skill: Pick<PackageSkill, 'name' | 'packageName'>,
  { include, exclude }: SyncOptions
): boolean {
  return (
    (!include?.length || matchesSkill(skill, include)) &&
    !(exclude?.length && matchesSkill(skill, exclude))
  );
}

interface PackageSkill extends Skill {
  packageName: string;
  packageVersion?: string;
  /** Path to SKILL.md relative to the package root, e.g. `skills/pdf/SKILL.md`. */
  skillPath: string;
  /** Package whose `skills` field requested this skill (`.` for the project). */
  via?: string;
  /** 0 for direct dependencies and the project's own `skills` field, +1 per `npm:` hop. */
  depth: number;
}

interface PackageJson {
  name?: string;
  version?: string;
  workspaces?: string[] | { packages?: string[] };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  /** Validated by parseSkillsField. */
  skills?: unknown;
}

async function readPackageJson(dir: string): Promise<PackageJson | null> {
  try {
    return JSON.parse(await readFile(join(dir, 'package.json'), 'utf-8'));
  } catch {
    return null;
  }
}

async function discoverPackageSkills(
  pkgDir: string,
  packageName: string,
  depth: number
): Promise<PackageSkill[]> {
  const pkg = await readPackageJson(pkgDir);
  if (!pkg) return []; // not installed

  const rootSkill = (await hasSkillMd(pkgDir))
    ? await parseSkillMd(join(pkgDir, 'SKILL.md'))
    : null;
  if (rootSkill) {
    return [
      { ...rootSkill, packageName, packageVersion: pkg.version, skillPath: 'SKILL.md', depth },
    ];
  }

  const containerEntries = await Promise.all(
    (['skills', 'dist/skills'] as const).map(async (dir) => ({
      dir,
      names: await readdir(join(pkgDir, dir)).catch(() => [] as string[]),
    }))
  );
  const discovered = await Promise.all(
    containerEntries.flatMap(({ dir, names }) =>
      names.map(async (name): Promise<PackageSkill | null> => {
        const skillDir = join(pkgDir, dir, name);
        const skill = await parseSkillMd(join(skillDir, 'SKILL.md'), { silentMissing: true });
        if (!skill) return null;
        return {
          ...skill,
          packageName,
          packageVersion: pkg.version,
          skillPath: `${dir}/${name}/SKILL.md`,
          depth,
        };
      })
    )
  );
  return discovered.filter((s): s is PackageSkill => s !== null);
}

/**
 * Node's node_modules lookup from `from` (realpath, then walk up), so the
 * declaring package's own dependencies resolve in pnpm's isolated layout.
 */
function findInstalledPackage(from: string, name: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
}

type FieldRemoteRequest = RemoteSkillsRequest & { via: string; declarers: string[] };

function remoteAllowsSkill(
  request: FieldRemoteRequest,
  name: string,
  options: SyncOptions
): boolean {
  return request.declarers.some((packageName) => allowedByFilters({ name, packageName }, options));
}

/** Drop excluded packages before fetching; skill patterns are also applied after discovery. */
function filterRemoteRequests(
  requests: FieldRemoteRequest[],
  options: SyncOptions
): FieldRemoteRequest[] {
  return requests.flatMap((request) => {
    const declarers = request.declarers.filter(
      (name) =>
        (!options.include?.length ||
          options.include.some((p) => posix.matchesGlob(name, p.split('#')[0]!))) &&
        !options.exclude?.some((p) => !p.includes('#') && posix.matchesGlob(name, p))
    );
    if (declarers.length === 0) return [];
    const filtered = { ...request, via: declarers[0]!, declarers };
    if (request.skills.length === 0) return [filtered];
    const skills = request.skills.filter((name) => remoteAllowsSkill(filtered, name, options));
    return skills.length > 0 ? [{ ...filtered, skills }] : [];
  });
}

function requestsLockedSkill(
  request: FieldRemoteRequest,
  name: string,
  entry: LocalSkillLockEntry
) {
  return (
    isFromRequest(entry, request) &&
    (request.skills.length === 0 ||
      request.skills.some((selected) => selectsLockedSkill(selected, name, entry)))
  );
}

function selectsLockedSkill(selected: string, name: string, entry: LocalSkillLockEntry): boolean {
  // A renamed skill is requested by the name its source uses
  return (
    sanitizeName(selected) === sanitizeName(entry.skillName ?? name) ||
    selected === posix.basename(posix.dirname(entry.skillPath ?? ''))
  );
}

/** Every package the project declares; a missing one (e.g. an omitted optional) is skipped. */
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

/**
 * Find skills shipped by the project's direct dependencies, plus the skills
 * that `npm:` entries in `skills` fields point at. Fields are read from the
 * project and its direct dependencies, then from every `npm:` target in turn.
 *
 * Only packages listed in package.json are scanned, so a transitive package
 * reaches the agent only when a direct dependency names it, and the package
 * manager's version resolution decides which copy of a package is seen.
 */
/** Directories of the workspace packages declared in pnpm-workspace.yaml or package.json. */
async function findWorkspacePackages(cwd: string, pkg: PackageJson): Promise<string[]> {
  const patterns = [
    ...(Array.isArray(pkg.workspaces) ? pkg.workspaces : (pkg.workspaces?.packages ?? [])),
  ];
  try {
    const rawWorkspace = await readFile(join(cwd, 'pnpm-workspace.yaml'), 'utf-8');
    const { parse: parseYaml } = await import('yaml');
    const pnpm: unknown = parseYaml(rawWorkspace);
    if (pnpm && typeof pnpm === 'object' && 'packages' in pnpm && Array.isArray(pnpm.packages)) {
      patterns.push(...pnpm.packages.filter((p) => typeof p === 'string'));
    }
  } catch {
    // no pnpm workspace
  }

  const negated = patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
  const included = patterns.filter((p) => !p.startsWith('!'));
  const dirs = new Set<string>();
  for await (const file of glob(
    included.map((p) => posix.join(p, 'package.json')),
    { cwd, exclude: (path) => basename(path) === 'node_modules' }
  )) {
    const dir = dirname(file).split(sep).join('/');
    if (dir !== '.' && !negated.some((n) => posix.matchesGlob(dir, n))) dirs.add(join(cwd, dir));
  }
  return [...dirs].sort();
}

async function discoverNodeModuleSkills(
  cwd: string,
  recursive: boolean
): Promise<{
  skills: PackageSkill[];
  remote: FieldRemoteRequest[];
  warnings: Diagnostic[];
  errors: Diagnostic[];
}> {
  const warnings: Diagnostic[] = [];
  const errors: Diagnostic[] = [];
  // identical requests from several packages are one
  const remote = new Map<string, FieldRemoteRequest>();
  const pkg = await readPackageJson(cwd);
  if (!pkg) return { skills: [], remote: [], warnings, errors };

  const skills: PackageSkill[] = [];
  const seen = new Set<string>();
  const add = async (found: PackageSkill[]) => {
    for (const skill of found) {
      const key = await realpath(skill.path).catch(() => skill.path);
      if (seen.has(key)) continue;
      seen.add(key);
      skills.push(skill);
    }
  };

  // the project, then with --recursive each workspace package, one level further away
  const projects = [{ name: '.', dir: cwd, pkg, depth: 0 }];
  for (const dir of recursive ? await findWorkspacePackages(cwd, pkg) : []) {
    const workspacePkg = await readPackageJson(dir);
    const name = workspacePkg?.name ?? relative(cwd, dir).split(sep).join('/');
    if (workspacePkg) projects.push({ name, dir, pkg: workspacePkg, depth: 1 });
  }

  // `depth` is what this declarer's npm: targets get
  const declarers: Array<{ name: string; dir: string; depth: number }> = [];
  for (const project of projects) {
    const deps = new Set(
      DEPENDENCY_FIELDS.flatMap((field) => Object.keys(project.pkg[field] ?? {}))
    );
    const installed = [...deps].flatMap((name) => {
      const dir = findInstalledPackage(project.dir, name);
      return dir ? [{ name, dir }] : [];
    });
    const shipped = await Promise.all(
      installed.map(({ name, dir }) => discoverPackageSkills(dir, name, project.depth))
    );
    await add(shipped.flat());
    declarers.push(
      { name: project.name, dir: project.dir, depth: project.depth },
      ...installed.map(({ name, dir }) => ({ name, dir, depth: project.depth + 1 }))
    );
  }
  const visited = new Set<string>();
  for (const declarer of declarers) {
    const dir = await realpath(declarer.dir).catch(() => null);
    if (!dir || visited.has(dir)) continue;
    visited.add(dir);

    // the project's own field must be valid; a dependency's only produces warnings
    const problems = declarer.name === '.' ? errors : warnings;
    const field = (await readPackageJson(dir))?.skills;
    if (field === undefined) continue;
    if (!Array.isArray(field)) {
      // a dependency may use the key for something else
      if (problems === errors) errors.push(diagnostics.SKILLS_PACKAGE_SKILLS_NOT_ARRAY());
      continue;
    }

    const parsed = parseSkillsField(field, declarer.name);
    problems.push(...parsed.errors);
    for (const request of parsed.remote) {
      const { url, ref, subpath } = request.parsed;
      const key = JSON.stringify([url, ref, subpath, request.skills]);
      const existing = remote.get(key);
      if (existing) {
        if (!existing.declarers.includes(declarer.name)) existing.declarers.push(declarer.name);
      } else {
        remote.set(key, { ...request, via: declarer.name, declarers: [declarer.name] });
      }
    }
    for (const request of parsed.npm) {
      const target = findInstalledPackage(dir, request.package);
      if (!target) {
        problems.push(
          diagnostics.SKILLS_PACKAGE_SKILLS_UNRESOLVED_NPM({
            declarer: declarer.name,
            pkg: request.package,
          })
        );
        continue;
      }
      const found = await discoverPackageSkills(target, request.package, declarer.depth);
      await add(
        found
          .filter(
            (skill) =>
              request.skills.length === 0 ||
              request.skills.includes(basename(skill.path)) ||
              request.skills.includes(sanitizeName(skill.name))
          )
          .map((skill) => ({ ...skill, via: declarer.name }))
      );
      declarers.push({ name: request.package, dir: target, depth: declarer.depth + 1 });
    }
  }

  return { skills, remote: [...remote.values()], warnings, errors };
}

function isUnderNodeModules(path: string): boolean {
  return path.split(sep).includes('node_modules');
}

/** Sync installed this skill: shipped by a package, or requested by a `skills` field. */
function installedBySync(entry: LocalSkillLockEntry | undefined): boolean {
  return entry?.sourceType === 'node_modules' || entry?.via !== undefined;
}

async function matchesSyncHash(
  dest: string,
  lockEntry: LocalSkillLockEntry | undefined
): Promise<boolean> {
  if (!lockEntry?.computedHash && !lockEntry?.eveHash) return false;
  const hash = await computeSkillFolderHash(dest).catch(() => undefined);
  return hash !== undefined && (hash === lockEntry.computedHash || hash === lockEntry.eveHash);
}

/**
 * Why `dest` must not be touched, or null when it is free or already ours.
 * Sync owns a symlink whose target is in node_modules or is the canonical dir,
 * and a real directory whose lock entry sync wrote. Non-ASCII folder names
 * were previously mapped to `unnamed-skill`, so verify the directory hash
 * before treating an existing non-ASCII directory as sync-owned.
 */
async function foreignDestination(
  dest: string,
  canonicalDir: string,
  lockEntry: LocalSkillLockEntry | undefined,
  cwd: string
): Promise<string | null> {
  let stats;
  try {
    stats = await lstat(dest);
  } catch {
    return null;
  }
  if (stats.isSymbolicLink()) {
    const target = resolve(dirname(dest), await readlink(dest));
    if (isUnderNodeModules(target) || target === canonicalDir) return null;
    return `${shortenPath(dest, cwd)} is a symlink to ${shortenPath(target, cwd)}`;
  }
  if (installedBySync(lockEntry)) {
    if (!/[^\x00-\x7f]/.test(basename(dest)) || (await matchesSyncHash(dest, lockEntry))) {
      return null;
    }
  }
  return `${shortenPath(dest, cwd)} already exists and was not installed by sync`;
}

/**
 * Whether prune must keep the real directory `dest` although sync owns the name.
 * Agent dirs outside a dot-directory (OpenClaw's `skills`, `data/skills`,
 * `agent/skills`) are ordinary repo folders, so only an unmodified copy of what
 * sync installed is removed there, as `skills remove` does (#1771).
 */
async function isUnmanagedRepoDir(
  dest: string,
  cwd: string,
  lockEntry: LocalSkillLockEntry | undefined
): Promise<boolean> {
  const firstSegment = relative(cwd, dest).split(sep)[0] ?? '';
  if (firstSegment.startsWith('.')) return false;
  const stats = await lstat(dest).catch(() => null);
  if (!stats || stats.isSymbolicLink()) return false;
  return !(await matchesSyncHash(dest, lockEntry));
}

async function linksIntoNodeModules(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isSymbolicLink()) return false;
    return isUnderNodeModules(resolve(dirname(path), await readlink(path)));
  } catch {
    return false;
  }
}

type StaleSkill = { name: string; lockKey?: string };

/**
 * Find skills that sync installed earlier and nothing provides anymore.
 * A name is a candidate when its lock entry comes from node_modules, or from a
 * remote `skills` entry that `keepRemote` rejects, or when its canonical dir
 * links into node_modules.
 */
async function findStaleSkills(
  cwd: string,
  keep: Set<string>,
  keepRemote: (entry: LocalSkillLockEntry, name: string) => boolean,
  lock: LocalSkillLockFile
): Promise<StaleSkill[]> {
  const canonicalBase = getCanonicalSkillsDir(false, cwd);
  const lockKeys = new Map<string, string>();
  const explicit = new Set<string>();
  for (const [key, entry] of Object.entries(lock.skills)) {
    const remote = entry.sourceType !== 'node_modules';
    if (installedBySync(entry) && !(remote && keepRemote(entry, key))) {
      lockKeys.set(sanitizeName(key), key);
    } else {
      explicit.add(sanitizeName(key));
    }
  }

  const candidates = new Set(lockKeys.keys());
  for (const name of await readdir(canonicalBase).catch(() => [])) {
    if (await linksIntoNodeModules(join(canonicalBase, name))) candidates.add(name);
  }
  return [...candidates]
    .filter((name) => !keep.has(name) && !explicit.has(name))
    .sort()
    .map((name) => ({ name, lockKey: lockKeys.get(name) }));
}

function lockEntriesForName(
  lock: LocalSkillLockFile,
  name: string
): Array<[string, LocalSkillLockEntry]> {
  return Object.entries(lock.skills)
    .filter(([key]) => sanitizeName(key) === name)
    .sort(([a], [b]) => a.localeCompare(b));
}

function findLockEntry(lock: LocalSkillLockFile, name: string): LocalSkillLockEntry | undefined {
  let syncEntry: LocalSkillLockEntry | undefined;
  for (const [key, entry] of Object.entries(lock.skills)) {
    if (sanitizeName(key) !== name) continue;
    if (!installedBySync(entry)) return entry;
    syncEntry ??= entry;
  }
  return syncEntry;
}

/**
 * Collect exact relative POSIX paths that `pruneStaleSkills` would remove,
 * without deleting files or emitting warnings (used to preview `.gitignore`
 * changes under `--dry-run`).
 */
async function findPrunablePaths(
  cwd: string,
  stale: StaleSkill[],
  lock: LocalSkillLockFile
): Promise<string[]> {
  if (stale.length === 0) return [];
  const canonicalBase = getCanonicalSkillsDir(false, cwd);
  const allAgents = Object.keys(agents) as AgentType[];
  const prunable: string[] = [];
  for (const { name, lockKey: key } of stale) {
    const lockEntry = key ? lock.skills[key] : undefined;
    const canonicalDir = join(canonicalBase, name);
    const destinations = new Set([
      canonicalDir,
      ...allAgents.map((agent) => getInstallPath(name, agent, { cwd })),
    ]);
    for (const dest of destinations) {
      if (!(await lstat(dest).catch(() => null))) continue;
      if (await foreignDestination(dest, canonicalDir, lockEntry, cwd)) continue;
      if (dest !== canonicalDir && (await isUnmanagedRepoDir(dest, cwd, lockEntry))) continue;
      prunable.push(relative(cwd, dest).split(sep).join('/'));
    }
  }
  return prunable;
}

/**
 * Apply the confirmed cleanup to destinations sync owns.
 * Returns stale names skipped because their lock entry changed while waiting.
 */
async function pruneStaleSkills(
  cwd: string,
  stale: StaleSkill[],
  lock: LocalSkillLockFile
): Promise<Set<string>> {
  const skipped = new Set<string>();
  if (stale.length === 0) return skipped;
  const currentLock = await readLocalLock(cwd);
  const canonicalBase = getCanonicalSkillsDir(false, cwd);
  const allAgents = Object.keys(agents) as AgentType[];
  for (const { name, lockKey: key } of stale) {
    const lockEntry = key ? lock.skills[key] : undefined;
    // The skill may have been replaced while this run was waiting for confirmation.
    if (!isDeepStrictEqual(lockEntriesForName(currentLock, name), lockEntriesForName(lock, name))) {
      skipped.add(name);
      continue;
    }
    const canonicalDir = join(canonicalBase, name);
    const destinations = new Set([
      canonicalDir,
      ...allAgents.map((agent) => getInstallPath(name, agent, { cwd })),
    ]);
    for (const dest of destinations) {
      if (!(await lstat(dest).catch(() => null))) continue;
      if (
        dest !== canonicalDir &&
        installedBySync(lockEntry) &&
        (await isUnmanagedRepoDir(dest, cwd, lockEntry))
      ) {
        warn(diagnostics.SKILLS_REMOVE_UNMANAGED_DIR_KEPT({ path: shortenPath(dest, cwd) }));
        continue;
      }
      if (await foreignDestination(dest, canonicalDir, lockEntry, cwd)) continue;
      await rm(dest, { recursive: true, force: true });
    }
    if (key) {
      delete lock.skills[key];
      // Remove under the file lock: `lock` was read before sync started, so
      // writing it back would drop entries other processes added since.
      await removeSkillFromLocalLock(key, cwd);
    }
    p.log.info(`Removed ${pc.cyan(name)} ${pc.dim('(no longer provided by a dependency)')}`);
  }
  return skipped;
}

/**
 * Why sync must not install `name`, or null: a skill installed with
 * `skills add` is never shadowed, and a destination sync does not own is
 * never replaced.
 */
async function blockedReason(
  name: string,
  targetAgents: AgentType[],
  lockEntry: LocalSkillLockEntry | undefined,
  cwd: string
): Promise<string | null> {
  if (lockEntry && !installedBySync(lockEntry)) {
    return `installed with \`skills add\` from ${lockEntry.source}`;
  }
  const canonicalDir = getCanonicalPath(name, { cwd });
  const destinations = new Set([
    canonicalDir,
    ...targetAgents.map((agent) => getInstallPath(name, agent, { cwd })),
  ]);
  for (const dest of destinations) {
    const reason = await foreignDestination(dest, canonicalDir, lockEntry, cwd);
    if (reason) return reason;
  }
  return null;
}

interface SkippedSkill {
  skill: PackageSkill;
  reason: string;
}

/**
 * Conflict rules for shipped skills, in order:
 * 1. a skill from a direct dependency wins over one from a transitive package
 * 2. two packages at the same depth shipping the same skill name install neither
 * 3. blockedReason: never shadow `skills add`, never replace what sync does not own
 *
 * A shipped skill replaces one that a remote `skills` entry installed.
 */
async function resolveConflicts(
  skills: PackageSkill[],
  targetAgents: AgentType[],
  lockSkills: Record<string, LocalSkillLockEntry>,
  cwd: string
): Promise<{ install: PackageSkill[]; skipped: SkippedSkill[] }> {
  const lockBySanitizedName = new Map(
    Object.entries(lockSkills).map(([name, entry]) => [sanitizeName(name), entry])
  );
  const byName = Map.groupBy(skills, (skill) => sanitizeName(skill.name));
  const install: PackageSkill[] = [];
  const skipped: SkippedSkill[] = [];

  for (const [name, all] of byName) {
    // A direct dependency (or the project's own field) wins over a transitive package
    const depth = Math.min(...all.map((c) => c.depth));
    const candidates = all.filter((c) => c.depth === depth);
    for (const skill of all.filter((c) => c.depth !== depth)) {
      skipped.push({ skill, reason: `${candidates[0]!.packageName} is closer to the project` });
    }
    if (candidates.length > 1) {
      const packages = candidates.map((c) => c.packageName).join(', ');
      for (const skill of candidates) {
        skipped.push({
          skill,
          reason: `shipped by ${packages}; drop this one with --exclude ${skill.packageName}#${name}`,
        });
      }
      continue;
    }

    const skill = candidates[0]!;
    const reason = await blockedReason(name, targetAgents, lockBySanitizedName.get(name), cwd);
    if (reason) {
      skipped.push({ skill, reason });
    } else {
      install.push(skill);
    }
  }

  return { install, skipped };
}

/**
 * Ask which agents to sync to, with universal agents always included.
 * Preselects the last choice from `skills add` or sync when it is still offered.
 */
async function promptForAgentChoice(
  choices: AgentType[],
  fallback: AgentType[]
): Promise<AgentType[] | symbol> {
  const universalAgents = getUniversalAgents();
  const visibleUniversalAgents = getVisibleUniversalAgents();
  const last = await getLastSelectedAgents().catch(() => undefined);
  const remembered = choices.filter((a) => last?.includes(a));

  const selected = await searchMultiselect({
    message: 'Which agents do you want to install to?',
    items: choices.map((a) => ({
      value: a,
      label: agents[a].displayName,
      hint: agents[a].skillsDir,
    })),
    initialSelected: remembered.length > 0 ? remembered : fallback,
    lockedSection: {
      title: 'Universal (.agents/skills)',
      items: visibleUniversalAgents.map((a) => ({ value: a, label: agents[a].displayName })),
      hiddenCount: universalAgents.length - visibleUniversalAgents.length,
    },
  });
  if (!isCancelled(selected)) {
    await saveSelectedAgents(selected as string[]).catch(() => {});
  }
  return selected as AgentType[] | symbol;
}

/** Under --frozen-lockfile, report `changes` and mark the run failed; true when there were any. */
function failOnLockChanges(changes: string[]): boolean {
  if (changes.length === 0) return false;
  p.log.error(frozenLockfileError(changes));
  process.exitCode = 1;
  return true;
}

/** `entry` was installed by sync for the remote `skills` entry `request`. */
function isFromRequest(entry: LocalSkillLockEntry, request: FieldRemoteRequest): boolean {
  return (
    entry.via !== undefined &&
    entry.source === getProjectLockSource(request.parsed) &&
    entry.ref === request.parsed.ref
  );
}

function atLockedCommits(
  request: FieldRemoteRequest,
  lock: LocalSkillLockFile
): FieldRemoteRequest[] {
  const entries = Object.entries(lock.skills).filter(([, entry]) => isFromRequest(entry, request));
  const allLocked = request.skills.every((selected) =>
    entries.some(([name, entry]) => selectsLockedSkill(selected, name, entry))
  );
  if (entries.length === 0 || !allLocked) return [request];
  return [...Map.groupBy(entries, ([, entry]) => entry.commit)].map(([commit, group]) => ({
    ...request,
    parsed: { ...request.parsed, ref: commit ?? request.parsed.ref },
    skills: group.map(([name, entry]) => entry.skillName ?? name),
  }));
}

/** Every skill `request` asks for is in the lock and on disk; `skills update` refreshes them. */
function isRemoteInstalled(
  request: FieldRemoteRequest,
  lock: LocalSkillLockFile,
  cwd: string
): boolean {
  const installed = Object.entries(lock.skills)
    .filter(
      ([name, entry]) =>
        isFromRequest(entry, request) && existsSync(getCanonicalPath(name, { cwd }))
    )
    .map(([name, entry]) => sanitizeName(entry.skillName ?? name));
  return request.skills.length === 0
    ? installed.length > 0
    : request.skills.every((name) => installed.includes(sanitizeName(name)));
}

function getKnownSkillsDirs(cwd: string): Set<string> {
  return new Set<string>([
    relative(cwd, getCanonicalSkillsDir(false, cwd)).split(sep).join('/'),
    ...Object.values(agents).map((a) => a.skillsDir.replace(/\/+$/, '')),
  ]);
}

async function computePlannedGitignorePaths(
  toInstall: readonly PackageSkill[],
  cachedToInstall: ReadonlyArray<{ skill: Skill; agents: AgentType[] }>,
  targetAgents: readonly AgentType[],
  mode: InstallMode,
  cwd: string
): Promise<{ paths: SyncedSkillPath[]; skillNames: string[] }> {
  const byPath = new Map<string, boolean>();
  const skillNames = new Set<string>();
  const addDest = async (dest: string, isDir: boolean) => {
    if (await hasSymlinkParentDir(dest, cwd)) return;
    const relPath = relative(cwd, dest).split(sep).join('/');
    if (!relPath || relPath.startsWith('..')) return;
    const existing = byPath.get(relPath);
    byPath.set(relPath, existing === undefined ? isDir : existing && isDir);
  };

  for (const skill of toInstall) {
    skillNames.add(sanitizeName(skill.name));
    const canonicalDir = getCanonicalPath(skill.name, { cwd });
    for (const agent of targetAgents) {
      const agentMode = agent === 'eve' ? 'copy' : mode;
      const skipAgentDir = shouldSkipProjectAgentDir(agent, false, cwd, agentMode === 'copy');
      if (agentMode !== 'copy') {
        await addDest(canonicalDir, false);
      }
      if (!skipAgentDir) {
        await addDest(getInstallPath(skill.name, agent, { cwd }), agentMode === 'copy');
      }
    }
  }

  for (const { skill, agents: missing } of cachedToInstall) {
    skillNames.add(sanitizeName(skill.name));
    for (const agent of missing) {
      await addDest(getInstallPath(skill.name, agent, { cwd }), false);
    }
  }

  return {
    paths: [...byPath.entries()].map(([relPath, isDir]) => ({ relPath, isDir })),
    skillNames: [...skillNames],
  };
}

async function reconcileSyncGitignore(params: {
  cwd: string;
  mode: GitignoreMode;
  frozen: boolean;
  dryRun: boolean;
  fallbackLock: LocalSkillLockFile;
  extraActiveSkills?: readonly string[];
  prunedSkills?: readonly string[];
  prunedPaths?: readonly string[];
  plannedPaths?: readonly SyncedSkillPath[];
}): Promise<void> {
  const {
    cwd,
    mode,
    frozen,
    dryRun,
    fallbackLock,
    extraActiveSkills = [],
    prunedSkills = [],
    prunedPaths = [],
    plannedPaths = [],
  } = params;

  if (mode === 'never' || (mode === 'auto' && frozen)) return;

  try {
    const currentLock = await readLocalLock(cwd).catch(() => fallbackLock);
    const lockBySanitizedName = new Map<string, LocalSkillLockEntry>();
    const activeSkillNames = new Set<string>();
    const preservedSkillNames = new Set<string>();

    for (const [key, entry] of Object.entries(currentLock.skills)) {
      const sanitized = sanitizeName(key);
      lockBySanitizedName.set(sanitized, entry);
      if (installedBySync(entry)) {
        activeSkillNames.add(sanitized);
      } else {
        preservedSkillNames.add(sanitized);
      }
    }

    const canonicalBase = getCanonicalSkillsDir(false, cwd);
    for (const name of await readdir(canonicalBase).catch(() => [])) {
      if (await linksIntoNodeModules(join(canonicalBase, name))) {
        activeSkillNames.add(name);
      }
    }

    for (const name of extraActiveSkills) {
      activeSkillNames.add(sanitizeName(name));
    }

    const prunedSkillNames = new Set(prunedSkills.map((name) => sanitizeName(name)));
    if (dryRun) {
      for (const name of prunedSkillNames) {
        activeSkillNames.delete(name);
      }
    }

    const allAgents = Object.keys(agents) as AgentType[];
    const syncedPathsByRel = new Map<string, boolean>();
    const recordPath = (relPath: string, isDir: boolean) => {
      if (!relPath || relPath.startsWith('..')) return;
      const existing = syncedPathsByRel.get(relPath);
      syncedPathsByRel.set(relPath, existing === undefined ? isDir : existing && isDir);
    };

    for (const name of activeSkillNames) {
      const canonicalDir = getCanonicalPath(name, { cwd });
      const lockEntry = lockBySanitizedName.get(name);
      const destinations = new Set([
        canonicalDir,
        ...allAgents.map((agent) => getInstallPath(name, agent, { cwd })),
      ]);
      for (const dest of destinations) {
        const stats = await lstat(dest).catch(() => null);
        if (!stats) continue;
        if (await hasSymlinkParentDir(dest, cwd)) continue;
        if (await foreignDestination(dest, canonicalDir, lockEntry, cwd)) continue;
        recordPath(relative(cwd, dest).split(sep).join('/'), stats.isDirectory());
      }
    }

    for (const planned of plannedPaths) {
      recordPath(planned.relPath, planned.isDir);
    }

    const result = await updateSyncGitignore({
      cwd,
      mode,
      frozen,
      dryRun,
      syncedPaths: [...syncedPathsByRel.entries()].map(([relPath, isDir]) => ({ relPath, isDir })),
      activeSkillNames,
      preservedSkillNames,
      prunedPaths: new Set(prunedPaths),
      knownSkillsDirs: getKnownSkillsDirs(cwd),
    });

    if (result.status === 'malformed') {
      p.log.warn(
        `Skipped updating ${pc.cyan('.gitignore')}: found ${GITIGNORE_START_MARKER} without matching ${GITIGNORE_END_MARKER}`
      );
      return;
    }

    if (result.status === 'created' || result.status === 'updated') {
      const parts: string[] = [];
      if (result.added.length > 0) parts.push(`+${result.added.length}`);
      if (result.removed.length > 0) parts.push(`-${result.removed.length}`);
      const summary = parts.length > 0 ? ` ${pc.dim(`(${parts.join(', ')})`)}` : '';
      const verb = dryRun
        ? result.status === 'created'
          ? 'Would create'
          : 'Would update'
        : result.status === 'created'
          ? 'Created'
          : 'Updated';
      p.log.info(`${verb} ${pc.cyan('.gitignore')}${summary}`);
    }
  } catch (error) {
    p.log.warn(
      `Could not update .gitignore: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function resolveSyncGitignoreMode(
  cliMode: GitignoreMode | undefined,
  configMode: SkillsConfig['gitignore']
): GitignoreMode {
  if (cliMode !== undefined) return cliMode;
  if (configMode === false) return 'never';
  if (configMode === 'always') return 'always';
  return 'auto';
}

export async function runSync(args: string[], options: SyncOptions = {}): Promise<void> {
  const cwd = process.cwd();

  // Auto-enable non-interactive mode when running inside an AI agent
  const agentResult = await detectAgent();
  if (agentResult.isAgent) {
    options.yes = true;
    if (!options.agent || options.agent.length === 0) {
      const mappedAgent = getAgentType(agentResult.agent.name);
      if (mappedAgent) {
        const agentList: AgentType[] = [mappedAgent];
        for (const ua of getUniversalAgents()) {
          if (!agentList.includes(ua)) agentList.push(ua);
        }
        options.agent = agentList;
      }
    }
  }

  console.log();
  if (!agentResult.isAgent) {
    p.intro(pc.bgCyan(pc.black(' skills sync ')));
  }

  if (agentResult.isAgent) {
    agentDetectedNote(agentResult.agent.name, 'installing');
  }

  const spinner = p.spinner();

  // 1. Discover skills from node_modules
  spinner.start('Scanning node_modules for skills…');
  const discovery = await discoverNodeModuleSkills(cwd, options.recursive ?? false);
  if (discovery.errors.length > 0) {
    spinner.stop(pc.red('Invalid skills field'));
    for (const error of discovery.errors) p.log.error(formatError(error));
    p.outro(pc.red('Fix the "skills" field in package.json and run sync again.'));
    process.exitCode = 1;
    return;
  }
  const discoveredSkills = discovery.skills.filter((skill) => allowedByFilters(skill, options));
  const remote = filterRemoteRequests(discovery.remote, options);
  spinner.stop(
    discoveredSkills.length === 0
      ? pc.yellow('No skills found')
      : `Found ${pc.green(String(discoveredSkills.length))} skill${discoveredSkills.length > 1 ? 's' : ''} in node_modules`
  );
  for (const warning of discovery.warnings) p.log.warn(formatError(warning));

  let localLock = await readLocalLock(cwd);
  const frozen = options.frozenLockfile ?? isCI();
  const gitignoreMode = resolveSyncGitignoreMode(options.gitignore, options.config?.gitignore);
  let staleSkills: StaleSkill[] = [];
  if (options.cleanup !== false) {
    const keep = new Set(discoveredSkills.map((skill) => sanitizeName(skill.name)));
    // --no-remote leaves remote skills alone, both installing and removing
    const keepRemote = (entry: LocalSkillLockEntry, name: string) =>
      options.remote === false ||
      remote.some(
        (r) => requestsLockedSkill(r, name, entry) && remoteAllowsSkill(r, name, options)
      );
    staleSkills = await findStaleSkills(cwd, keep, keepRemote, localLock);
    if (
      frozen &&
      failOnLockChanges(
        staleSkills.map(({ name }) => `${name} is no longer provided by a dependency`)
      )
    ) {
      return;
    }
  }

  const remoteRequests = (options.remote === false ? [] : remote).filter(
    (request) => !isRemoteInstalled(request, localLock, cwd)
  );
  const cachedRemoteSkills: Array<{ skill: Skill; source: string }> = [];
  if (options.remote !== false) {
    const shippedNames = new Set(discoveredSkills.map((skill) => sanitizeName(skill.name)));
    for (const [name, entry] of Object.entries(localLock.skills)) {
      if (shippedNames.has(sanitizeName(name))) continue;
      if (
        !remote.some(
          (request) =>
            !remoteRequests.includes(request) &&
            requestsLockedSkill(request, name, entry) &&
            remoteAllowsSkill(request, name, options)
        )
      )
        continue;
      const skill = await parseSkillMd(join(getCanonicalPath(name, { cwd }), 'SKILL.md'));
      if (skill) cachedRemoteSkills.push({ skill, source: entry.source });
    }
  }

  const hasInstallCandidates =
    discoveredSkills.length > 0 || remoteRequests.length > 0 || cachedRemoteSkills.length > 0;
  if (!hasInstallCandidates && staleSkills.length === 0) {
    await reconcileSyncGitignore({
      cwd,
      mode: gitignoreMode,
      frozen,
      dryRun: options.dryRun ?? false,
      fallbackLock: localLock,
    });
    p.outro(pc.dim('Nothing to sync.'));
    return;
  }

  // Show discovered skills
  for (const skill of discoveredSkills) {
    p.log.info(`${pc.cyan(skill.name)} ${pc.dim(`from ${skill.packageName}`)}`);
    if (skill.description) {
      p.log.message(pc.dim(`  ${skill.description}`));
    }
  }

  // 2. Select agents
  let targetAgents: AgentType[];
  const validAgents = Object.keys(agents);
  const universalAgents = getUniversalAgents();
  const agentsConfig = options.config?.agents;
  const filterAllowed = <T extends string>(list: T[]): T[] =>
    agentsConfig ? list.filter((agent) => isAgentAllowed(agent, agentsConfig)) : list;

  const effectiveRequestedAgents =
    options.agent ??
    (agentsConfig?.default && agentsConfig.default.length > 0
      ? [...agentsConfig.default]
      : undefined);

  if (!hasInstallCandidates) {
    targetAgents = [];
  } else if (effectiveRequestedAgents?.includes('*')) {
    targetAgents = filterAllowed(validAgents as AgentType[]);
    p.log.info(`Installing to all ${targetAgents.length} agents`);
  } else if (effectiveRequestedAgents && effectiveRequestedAgents.length > 0) {
    const invalidAgents = effectiveRequestedAgents.filter((a) => !validAgents.includes(a));
    if (invalidAgents.length > 0) {
      p.log.error(
        formatError(
          diagnostics.SKILLS_INVALID_AGENTS({ invalid: invalidAgents, valid: validAgents })
        )
      );
      process.exit(1);
    }
    if (agentsConfig) {
      const disallowed = effectiveRequestedAgents.filter((a) => !isAgentAllowed(a, agentsConfig));
      if (disallowed.length > 0) {
        p.log.error(formatError(diagnostics.SKILLS_AGENT_NOT_ALLOWED({ agents: disallowed })));
        process.exit(1);
      }
    }
    targetAgents = effectiveRequestedAgents as AgentType[];
  } else {
    spinner.start('Loading agents…');
    const installedAgents = filterAllowed(await detectInstalledAgents());
    const totalAgents = Object.keys(agents).length;
    spinner.stop(`${totalAgents} agents`);

    if (installedAgents.length === 0 && options.yes) {
      targetAgents = filterAllowed(universalAgents);
      p.log.info('Installing to universal agents');
    } else if (installedAgents.length === 1 || options.yes) {
      // Ensure universal agents are included
      targetAgents = [...installedAgents];
      for (const ua of filterAllowed(universalAgents)) {
        if (!targetAgents.includes(ua)) {
          targetAgents.push(ua);
        }
      }
    } else {
      // No detected agents: offer all; several: offer the detected ones
      const choices = filterAllowed(getNonUniversalAgents()).filter(
        (a) => installedAgents.length === 0 || installedAgents.includes(a)
      );
      const selected = await promptForAgentChoice(
        choices,
        installedAgents.filter((a) => !universalAgents.includes(a))
      );
      if (isCancelled(selected)) {
        p.cancel('Sync cancelled');
        process.exit(0);
      }
      targetAgents = filterAllowed(selected);
    }
  }

  // 3. Resolve conflicts
  const { install: toInstall, skipped } = await resolveConflicts(
    discoveredSkills,
    targetAgents,
    localLock.skills,
    cwd
  );
  for (const { skill, reason } of skipped) {
    p.log.warn(`Skipped ${pc.cyan(skill.name)} ${pc.dim(`from ${skill.packageName}`)}: ${reason}`);
  }
  const cachedToInstall: Array<{ skill: Skill; source: string; agents: AgentType[] }> = [];
  for (const cached of cachedRemoteSkills) {
    const { skill } = cached;
    const missing = targetAgents.filter(
      (agent) => !existsSync(getInstallPath(skill.name, agent, { cwd }))
    );
    if (missing.length === 0) continue;
    const reason = await blockedReason(skill.name, missing, localLock.skills[skill.name], cwd);
    if (reason) {
      p.log.warn(`Skipped ${pc.cyan(skill.name)}: ${reason}`);
    } else {
      cachedToInstall.push({ ...cached, agents: missing });
    }
  }
  if (frozen) {
    const changes: string[] = [];
    for (const skill of toInstall) {
      const reason = lockChangeReason(localLock, skill.name, {
        computedHash: await computeSkillFolderHash(skill.path),
        version: skill.packageVersion,
      });
      if (reason) changes.push(reason);
    }
    if (failOnLockChanges(changes)) return;
  }
  const hasInstalls =
    toInstall.length > 0 || remoteRequests.length > 0 || cachedToInstall.length > 0;
  if (!hasInstalls && staleSkills.length === 0) {
    await reconcileSyncGitignore({
      cwd,
      mode: gitignoreMode,
      frozen,
      dryRun: options.dryRun ?? false,
      fallbackLock: localLock,
    });
    console.log();
    p.outro(pc.yellow('Nothing to sync.'));
    return;
  }

  // 4. Build summary
  const useCopy = options.copy ? true : options.symlink ? false : options.config?.mode === 'copy';
  const mode: InstallMode = useCopy ? 'copy' : 'link';
  const summaryLines = staleSkills.map(
    ({ name }) =>
      `${options.dryRun ? 'Would remove' : 'Remove'} ${pc.cyan(name)} ${pc.dim('(no longer provided by a dependency)')}`
  );
  for (const skill of toInstall) {
    const canonicalPath = getCanonicalPath(skill.name, { cwd });
    summaryLines.push(`${pc.cyan(skill.name)} ${pc.dim(`← ${skill.packageName}`)}`);
    summaryLines.push(
      `  ${pc.dim(`${shortenPath(canonicalPath, cwd)} ${mode === 'link' ? '→' : 'copied from'} ${shortenPath(skill.path, cwd)}`)}`
    );
  }

  for (const request of remoteRequests) {
    summaryLines.push(
      `${pc.cyan(getProjectLockSource(request.parsed))} ${pc.dim(`← ${request.via} (remote)`)}`
    );
  }
  for (const { skill, source, agents: missing } of cachedToInstall) {
    summaryLines.push(
      `${pc.cyan(skill.name)} ${pc.dim(`← ${source} (cached), link to ${missing.join(', ')}`)}`
    );
  }

  console.log();
  p.note(summaryLines.join('\n'), 'Sync Summary');

  if (options.dryRun) {
    const planned = await computePlannedGitignorePaths(
      toInstall,
      cachedToInstall,
      targetAgents,
      mode,
      cwd
    );
    const prunablePaths = await findPrunablePaths(cwd, staleSkills, localLock);
    await reconcileSyncGitignore({
      cwd,
      mode: gitignoreMode,
      frozen,
      dryRun: true,
      fallbackLock: localLock,
      extraActiveSkills: planned.skillNames,
      prunedSkills: staleSkills.map(({ name }) => name),
      prunedPaths: prunablePaths,
      plannedPaths: planned.paths,
    });
    p.outro(pc.dim('Dry run — nothing changed.'));
    return;
  }

  if (!options.yes) {
    const confirmed = await p.confirm({ message: 'Proceed with sync?' });

    if (p.isCancel(confirmed) || !confirmed) {
      p.cancel('Sync cancelled');
      return;
    }
  }

  const skippedStale = await pruneStaleSkills(cwd, staleSkills, localLock);
  if (!hasInstalls) {
    await reconcileSyncGitignore({
      cwd,
      mode: gitignoreMode,
      frozen,
      dryRun: false,
      fallbackLock: localLock,
    });
    p.outro(pc.green('Done!'));
    return;
  }

  // Re-read the lock after confirmation and cleanup so entries changed while
  // waiting for confirmation are respected during installation.
  localLock = await readLocalLock(cwd);

  const activeCachedToInstall: typeof cachedToInstall = [];
  for (const cached of cachedToInstall) {
    const name = sanitizeName(cached.skill.name);
    const reason = await blockedReason(name, cached.agents, findLockEntry(localLock, name), cwd);
    if (reason) {
      p.log.warn(`Skipped ${pc.cyan(cached.skill.name)}: ${reason}`);
    } else {
      activeCachedToInstall.push(cached);
    }
  }
  const activeToInstall: PackageSkill[] = [];
  for (const skill of toInstall) {
    const name = sanitizeName(skill.name);
    const reason = await blockedReason(name, targetAgents, findLockEntry(localLock, name), cwd);
    if (reason) {
      p.log.warn(
        `Skipped ${pc.cyan(skill.name)} ${pc.dim(`from ${skill.packageName}`)}: ${reason}`
      );
    } else {
      activeToInstall.push(skill);
    }
  }

  // 5. Install skills (always project-scoped)
  spinner.start('Syncing skills…');

  const results: Array<{
    skill: string;
    packageName: string;
    agent: string;
    success: boolean;
    path: string;
    canonicalPath?: string;
    error?: string;
  }> = [];

  await Promise.all(
    activeCachedToInstall.map(async ({ skill, source, agents: missing }) => {
      const byBase = new Map<string, AgentType[]>();
      for (const agent of missing) {
        const base = getAgentBaseDir(agent, false, cwd);
        const bucket = byBase.get(base);
        if (bucket) bucket.push(agent);
        else byBase.set(base, [agent]);
      }
      await Promise.all(
        [...byBase.values()].map(async (bucket) => {
          for (const agent of bucket) {
            const result = await installSkillForAgent(skill, agent, {
              cwd,
              mode: 'symlink',
              createMissingAgentRoot: true,
            });
            results.push({
              skill: skill.name,
              packageName: source,
              agent: agents[agent].displayName,
              success: result.success,
              path: result.path,
              canonicalPath: result.canonicalPath,
              error: result.error,
            });
          }
        })
      );
    })
  );

  await Promise.all(
    activeToInstall.map(async (skill) => {
      const nonEve = targetAgents.filter((agent) => agent !== 'eve');
      const hasEve = targetAgents.includes('eve');

      const record = (
        agent: AgentType,
        result: Awaited<ReturnType<typeof installSkillForAgent>>
      ) => {
        results.push({
          skill: skill.name,
          packageName: skill.packageName,
          agent: agents[agent].displayName,
          success: result.success,
          path: result.path,
          canonicalPath: result.canonicalPath,
          error: result.error,
        });
      };

      const tasks: Promise<void>[] = [];

      if (hasEve) {
        // Eve rewrites SKILL.md frontmatter on install, which a link cannot do
        tasks.push(
          installSkillForAgent(skill, 'eve', {
            global: false,
            cwd,
            mode: 'copy',
            createMissingAgentRoot: true,
          }).then((result) => record('eve', result))
        );
      }

      if (nonEve.length > 0) {
        const runBucketed = async (agentList: AgentType[], canonicalAlreadyPrepared: boolean) => {
          const byBase = new Map<string, AgentType[]>();
          for (const agent of agentList) {
            const base = getAgentBaseDir(agent, false, cwd);
            const bucket = byBase.get(base);
            if (bucket) bucket.push(agent);
            else byBase.set(base, [agent]);
          }
          await Promise.all(
            [...byBase.values()].map(async (bucket) => {
              for (const agent of bucket) {
                const result = await installSkillForAgent(skill, agent, {
                  global: false,
                  cwd,
                  mode,
                  // A copy has no shared .agents/skills copy to fall back on, so sync
                  // keeps creating the agent's directory for it.
                  createMissingAgentRoot: mode === 'copy',
                  canonicalAlreadyPrepared,
                });
                record(agent, result);
              }
            })
          );
        };

        if (mode === 'copy') {
          tasks.push(runBucketed(nonEve, false));
        } else {
          tasks.push(
            (async () => {
              let prepared = false;
              let remainingStart = nonEve.length;
              for (let i = 0; i < nonEve.length; i++) {
                const agent = nonEve[i]!;
                const result = await installSkillForAgent(skill, agent, {
                  global: false,
                  cwd,
                  mode,
                  createMissingAgentRoot: false,
                });
                record(agent, result);
                if (
                  result.success &&
                  result.canonicalPath &&
                  !(result.skipped && !result.skipReason)
                ) {
                  prepared = true;
                  remainingStart = i + 1;
                  break;
                }
              }
              if (prepared && remainingStart < nonEve.length) {
                await runBucketed(nonEve.slice(remainingStart), true);
              }
            })()
          );
        }
      }

      await Promise.all(tasks);
    })
  );

  spinner.stop('Sync complete');

  // 6. Update local lock file
  const successful = results.filter((r) => r.success);
  const failed = results.filter((r) => !r.success);
  const successfulSkillNames = new Set(successful.map((r) => r.skill));

  if (!frozen) {
    const skillsToLock = activeToInstall.filter((skill) => successfulSkillNames.has(skill.name));
    if (skillsToLock.length > 0) {
      try {
        const lockEntries = (
          await Promise.all(
            skillsToLock.map(async (skill) => {
              try {
                const eveCopy = successful.find(
                  (r) => r.skill === skill.name && r.agent === agents.eve.displayName
                );
                const [computedHash, eveHash] = await Promise.all([
                  computeSkillFolderHash(skill.path),
                  eveCopy ? computeSkillFolderHash(eveCopy.path) : Promise.resolve(undefined),
                ]);
                return {
                  name: skill.name,
                  entry: {
                    source: skill.packageName,
                    sourceType: 'node_modules',
                    skillPath: skill.skillPath,
                    ...(skill.packageVersion && { version: skill.packageVersion }),
                    ...(skill.via && { via: skill.via }),
                    computedHash,
                    ...(eveHash && eveHash !== computedHash && { eveHash }),
                  },
                };
              } catch {
                return null;
              }
            })
          )
        ).filter((item): item is NonNullable<typeof item> => item !== null);
        await addSkillsToLocalLock(lockEntries, cwd);
      } catch {
        // Don't fail sync if lock file update fails
      }
    }
  }

  // 7. Install skills that remote `skills` entries request
  const claimed = new Set(discoveredSkills.map((skill) => sanitizeName(skill.name)));
  const lockEntryFor = (name: string) => findLockEntry(localLock, name);
  // A skill this request installed before under another name keeps that name
  const renamedFor = (request: (typeof remoteRequests)[number], name: string) =>
    Object.entries(localLock.skills).find(
      ([, entry]) =>
        entry.skillName !== undefined &&
        sanitizeName(entry.skillName) === name &&
        isFromRequest(entry, request)
    )?.[0];
  const fetches = remoteRequests.flatMap((request) =>
    (frozen ? atLockedCommits(request, localLock) : [request]).map((toFetch) => ({
      request,
      toFetch,
    }))
  );
  const fetched = await fetchSources(fetches.map(({ toFetch }) => toFetch));
  const remoteInstalledNames: string[] = [];
  for (const [index, { request, toFetch }] of fetches.entries()) {
    const label = getProjectLockSource(request.parsed);
    const result = await installFromSource(fetched[index]!, {
      skills: toFetch.skills,
      agents: targetAgents,
      via: request.via,
      ...(frozen && { frozenLock: localLock }),
      select: async (skills) => {
        const selected: Skill[] = [];
        for (const found of skills) {
          if (!remoteAllowsSkill(request, sanitizeName(found.name), options)) continue;
          const renamed = renamedFor(request, sanitizeName(found.name));
          const skill = renamed ? renameSkill(found, renamed) : found;
          const name = sanitizeName(skill.name);
          const reason = claimed.has(name)
            ? 'another source in this sync provides it'
            : ((await blockedReason(name, targetAgents, lockEntryFor(name), cwd)) ??
              (skippedStale.has(name) ? 'ownership changed while waiting for confirmation' : null));
          if (reason) {
            p.log.warn(`Skipped ${pc.cyan(name)} from ${label}: ${reason}`);
            continue;
          }
          claimed.add(name);
          selected.push(skill);
        }
        return selected;
      },
    });
    if (result.error) {
      p.log.error(`Failed to install from ${pc.cyan(label)}: ${result.error}`);
      process.exitCode = 1;
      continue;
    }
    if (result.installed.length > 0) {
      remoteInstalledNames.push(...result.installed);
      p.log.success(
        `Installed ${result.installed.map((name) => pc.cyan(name)).join(', ')} from ${label}`
      );
    }
    for (const failure of result.failed) p.log.error(failure);
    if (result.failed.length > 0) process.exitCode = 1;
  }

  // 8. Reconcile .gitignore for vendored skills
  await reconcileSyncGitignore({
    cwd,
    mode: gitignoreMode,
    frozen,
    dryRun: false,
    fallbackLock: localLock,
    extraActiveSkills: [...successfulSkillNames, ...remoteInstalledNames],
  });

  // 9. Display results
  console.log();

  if (successful.length > 0) {
    const bySkill = new Map<string, typeof results>();
    for (const r of successful) {
      const skillResults = bySkill.get(r.skill) || [];
      skillResults.push(r);
      bySkill.set(r.skill, skillResults);
    }

    const resultLines: string[] = [];
    for (const [skillName, skillResults] of bySkill) {
      const firstResult = skillResults[0]!;
      const pkg = firstResult.packageName;
      if (firstResult.canonicalPath) {
        const shortPath = shortenPath(firstResult.canonicalPath, cwd);
        resultLines.push(`${pc.green('✓')} ${skillName} ${pc.dim(`← ${pkg}`)}`);
        resultLines.push(`  ${pc.dim(shortPath)}`);
      } else {
        resultLines.push(`${pc.green('✓')} ${skillName} ${pc.dim(`← ${pkg}`)}`);
      }
    }

    const skillCount = bySkill.size;
    const title = pc.green(`Synced ${skillCount} skill${skillCount !== 1 ? 's' : ''}`);
    p.note(resultLines.join('\n'), title);
  }

  if (failed.length > 0) {
    process.exitCode = 1;
    console.log();
    p.log.error(pc.red(`Failed to install ${failed.length}`));
    for (const r of failed) {
      p.log.message(`  ${pc.red('✗')} ${r.skill} → ${r.agent}: ${pc.dim(r.error)}`);
    }
  }

  // Track telemetry
  track({
    event: 'experimental_sync',
    skillCount: String(activeToInstall.length + activeCachedToInstall.length),
    successCount: String(successfulSkillNames.size),
    agents: targetAgents.join(','),
  });

  console.log();
  p.outro(
    pc.green('Done!') + pc.dim('  Review skills before use; they run with full agent permissions.')
  );
}

const GITIGNORE_MODES: Record<string, GitignoreMode> = {
  auto: 'auto',
  always: 'always',
  true: 'always',
  on: 'always',
  never: 'never',
  false: 'never',
  off: 'never',
};

export function parseSyncOptions(args: string[]): { options: SyncOptions } {
  // Allow bare `--gitignore` (without a value) as shorthand for `--gitignore=always`,
  // and track the order of `--gitignore` / `--no-gitignore` so the last flag wins.
  const normalizedArgs: string[] = [];
  let lastGitignoreFlag: 'gitignore' | 'no-gitignore' | undefined;
  let afterTerminator = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (afterTerminator) {
      normalizedArgs.push(arg);
      continue;
    }
    if (arg === '--') {
      afterTerminator = true;
      normalizedArgs.push(arg);
      continue;
    }
    if (arg === '--gitignore') {
      lastGitignoreFlag = 'gitignore';
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        normalizedArgs.push('--gitignore=always');
      } else {
        normalizedArgs.push(arg);
      }
      continue;
    }
    if (arg.startsWith('--gitignore=')) {
      lastGitignoreFlag = 'gitignore';
      normalizedArgs.push(arg);
      continue;
    }
    if (arg === '--no-gitignore' || arg.startsWith('--no-gitignore=')) {
      lastGitignoreFlag = 'no-gitignore';
      normalizedArgs.push(arg);
      continue;
    }
    normalizedArgs.push(arg);
  }

  const { values } = verifyCliArgs(normalizedArgs, {
    yes: { type: 'boolean', short: 'y' },
    copy: { type: 'boolean' },
    symlink: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    'no-cleanup': { type: 'boolean' },
    'no-remote': { type: 'boolean' },
    'frozen-lockfile': { type: 'boolean' },
    'no-frozen-lockfile': { type: 'boolean' },
    gitignore: { type: 'string', value: "'auto', 'always', or 'never'" },
    'no-gitignore': { type: 'boolean' },
    'no-telemetry': { type: 'boolean' },
    'no-config': { type: 'boolean' },
    recursive: { type: 'boolean', short: 'r' },
    agent: { type: 'list', short: 'a', value: 'an agent name' },
    include: { type: 'list', value: 'a pattern' },
    exclude: { type: 'list', value: 'a pattern' },
  });

  let parsedGitignore: GitignoreMode | undefined;
  if (values.gitignore) {
    for (const raw of values.gitignore) {
      const mode = Object.hasOwn(GITIGNORE_MODES, raw) ? GITIGNORE_MODES[raw] : undefined;
      if (!mode) {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: '--gitignore',
          expected: "'auto', 'always', or 'never'",
        });
      }
      parsedGitignore = mode;
    }
  }

  const options: SyncOptions = {};
  if (values.yes) options.yes = true;
  if (values.copy) options.copy = true;
  if (values.symlink) options.symlink = true;
  if (values['dry-run']) options.dryRun = true;
  if (values['no-cleanup']) options.cleanup = false;
  if (values['no-remote']) options.remote = false;
  if (values['frozen-lockfile']) options.frozenLockfile = true;
  if (values['no-frozen-lockfile']) options.frozenLockfile = false;
  if (lastGitignoreFlag === 'no-gitignore') {
    options.gitignore = 'never';
  } else if (parsedGitignore) {
    options.gitignore = parsedGitignore;
  }
  if (values['no-telemetry']) options.noTelemetry = true;
  if (values['no-config']) options.noConfig = true;
  if (values.recursive) options.recursive = true;
  if (values.agent) options.agent = values.agent;
  if (values.include) options.include = values.include;
  if (values.exclude) options.exclude = values.exclude;
  return { options };
}

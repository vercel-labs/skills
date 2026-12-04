import * as p from '@clack/prompts';
import { pc } from '../ui/color.ts';
import { agentDetectedNote } from '../ui/prompts.ts';
import { existsSync } from 'fs';
import { isDeepStrictEqual } from 'node:util';
import { glob, lstat, readdir, readFile, readlink, realpath, rm } from 'fs/promises';
import { basename, dirname, join, posix, relative, resolve, sep } from 'path';
import { parse as parseYaml } from 'yaml';
import { shortenPath } from '../ui/format.ts';
import { hasSkillMd, parseSkillMd, shouldInstallInternalSkills } from '../skills/discovery.ts';
import {
  installSkillForAgent,
  getCanonicalPath,
  getCanonicalSkillsDir,
  getInstallPath,
  sanitizeName,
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
import { parseCliArgs, throwFirstError } from './args.ts';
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
  prepareFetched,
  releaseSource,
  type FetchedSource,
  type PreparedSource,
} from './add/pipeline.ts';
import { resolveDependencyGraph, rejectUnsupportedDependencies } from '../skills/dependencies.ts';

const isCancelled = (value: unknown): value is symbol => typeof value === 'symbol';

export interface SyncOptions {
  agent?: string[];
  yes?: boolean;
  copy?: boolean;
  dryRun?: boolean;
  cleanup?: boolean;
  include?: string[];
  exclude?: string[];
  remote?: boolean;
  recursive?: boolean;
  /** Fail instead of changing skills-lock.json. Defaults to isCI(). */
  frozenLockfile?: boolean;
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

  const skills: PackageSkill[] = [];
  for (const dir of ['skills', 'dist/skills']) {
    for (const name of await readdir(join(pkgDir, dir)).catch(() => [])) {
      const skillDir = join(pkgDir, dir, name);
      if (!(await hasSkillMd(skillDir))) continue;
      const skill = await parseSkillMd(join(skillDir, 'SKILL.md'));
      if (skill) {
        skills.push({
          ...skill,
          packageName,
          packageVersion: pkg.version,
          skillPath: `${dir}/${name}/SKILL.md`,
          depth,
        });
      }
    }
  }
  return skills;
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
    const pnpm: unknown = parseYaml(await readFile(join(cwd, 'pnpm-workspace.yaml'), 'utf-8'));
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

/**
 * Why `dest` must not be touched, or null when it is free or already ours.
 * Sync owns a symlink whose target is in node_modules or is the canonical dir,
 * and a real directory whose lock entry sync wrote.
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
  if (installedBySync(lockEntry)) return null;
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
  const hash = await computeSkillFolderHash(dest).catch(() => undefined);
  return hash === undefined || (hash !== lockEntry?.computedHash && hash !== lockEntry?.eveHash);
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
      if (await foreignDestination(dest, canonicalDir, lockEntry, cwd)) continue;
      if (dest !== canonicalDir && (await isUnmanagedRepoDir(dest, cwd, lockEntry))) {
        warn(diagnostics.SKILLS_REMOVE_UNMANAGED_DIR_KEPT({ path: shortenPath(dest, cwd) }));
        continue;
      }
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
async function getInstalledRemoteSkills(
  request: FieldRemoteRequest,
  lock: LocalSkillLockFile,
  cwd: string,
  options: SyncOptions
): Promise<Skill[] | undefined> {
  const installed: Skill[] = [];
  const roots: Skill[] = [];
  for (const [name, entry] of Object.entries(lock.skills)) {
    if (!isFromRequest(entry, request) || !existsSync(getCanonicalPath(name, { cwd }))) continue;
    const skill = await parseSkillMd(join(getCanonicalPath(name, { cwd }), 'SKILL.md'), {
      includeInternal: true,
    });
    if (skill) {
      installed.push(skill);
      if (
        requestsLockedSkill(request, name, entry) &&
        (request.skills.length > 0 ||
          skill.metadata?.internal !== true ||
          shouldInstallInternalSkills())
      )
        roots.push(skill);
    }
  }
  if (!roots.length || (request.skills.length && roots.length !== new Set(request.skills).size))
    return undefined;
  const allowed = installed.filter((skill) => remoteAllowsSkill(request, skill.name, options));
  try {
    return resolveDependencyGraph(
      roots.filter((root) => allowed.includes(root)),
      allowed
    );
  } catch {
    return undefined;
  }
}

type PreparedRemoteRequest = {
  request: FieldRemoteRequest;
  /** Names asked of this fetch; under a frozen lockfile, those locked at its commit. */
  skills: string[];
  fetched: FetchedSource;
  prepared: PreparedSource;
};

export async function runSync(args: string[], options: SyncOptions = {}): Promise<void> {
  const prepared: PreparedRemoteRequest[] = [];
  try {
    await syncSkills(options, prepared);
  } finally {
    for (const { fetched } of prepared) await releaseSource(fetched);
  }
}

async function syncSkills(
  options: SyncOptions,
  preparedRequests: PreparedRemoteRequest[]
): Promise<void> {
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

  try {
    rejectUnsupportedDependencies(discoveredSkills, 'npm packages');
  } catch (error) {
    p.log.error((error as Error).message);
    process.exitCode = 1;
    return;
  }
  const installedClosures = new Map<FieldRemoteRequest, Skill[]>();
  const remoteRequests: FieldRemoteRequest[] = [];
  for (const request of options.remote === false ? [] : remote) {
    const installed = await getInstalledRemoteSkills(request, localLock, cwd, options);
    const conflicts = installed?.some((skill) =>
      discoveredSkills.some((shipped) => sanitizeName(shipped.name) === sanitizeName(skill.name))
    );
    if (installed && !conflicts) installedClosures.set(request, installed);
    else remoteRequests.push(request);
  }
  const frozen = options.frozenLockfile ?? isCI();
  const failedRequests = new Set<FieldRemoteRequest>();
  let staleSkills: StaleSkill[] = [];
  // Needs the dependency closure of every remote request, so runs after those
  // still to install are prepared. True when a frozen lockfile would change.
  const findStale = async (): Promise<boolean> => {
    if (options.cleanup === false) return false;
    const keep = new Set(discoveredSkills.map((skill) => sanitizeName(skill.name)));
    // --no-remote leaves remote skills alone, both installing and removing
    const keepRemote = (entry: LocalSkillLockEntry, name: string) =>
      options.remote === false ||
      remote.some((request) => {
        if (!isFromRequest(entry, request)) return false;
        const items = preparedRequests.filter((item) => item.request === request);
        const selected =
          installedClosures.get(request) ??
          (items.length ? items.flatMap((item) => item.prepared.selected) : undefined);
        // Preserve the previous installation when this request failed preparation.
        return selected && !failedRequests.has(request)
          ? selected.some((skill) => sanitizeName(skill.name) === sanitizeName(name))
          : true;
      });
    staleSkills = await findStaleSkills(cwd, keep, keepRemote, localLock);
    return (
      frozen &&
      failOnLockChanges(
        staleSkills.map(({ name }) => `${name} is no longer provided by a dependency`)
      )
    );
  };
  if (remoteRequests.length === 0 && (await findStale())) return;

  const cachedRemoteSkills: Array<{ skill: Skill; source: string }> = [];
  if (options.remote !== false) {
    const shippedNames = new Set(discoveredSkills.map((skill) => sanitizeName(skill.name)));
    for (const [name, entry] of Object.entries(localLock.skills)) {
      if (shippedNames.has(sanitizeName(name))) continue;
      if (
        !remote.some(
          (request) =>
            !remoteRequests.includes(request) &&
            isFromRequest(entry, request) &&
            installedClosures
              .get(request)
              ?.some((skill) => sanitizeName(skill.name) === sanitizeName(name))
        )
      )
        continue;
      const skill = await parseSkillMd(join(getCanonicalPath(name, { cwd }), 'SKILL.md'), {
        includeInternal: true,
      });
      if (skill) cachedRemoteSkills.push({ skill, source: entry.source });
    }
  }

  const hasInstallCandidates =
    discoveredSkills.length > 0 || remoteRequests.length > 0 || cachedRemoteSkills.length > 0;
  if (!hasInstallCandidates && staleSkills.length === 0) {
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

  if (!hasInstallCandidates) {
    targetAgents = [];
  } else if (options.agent?.includes('*')) {
    targetAgents = validAgents as AgentType[];
    p.log.info(`Installing to all ${targetAgents.length} agents`);
  } else if (options.agent && options.agent.length > 0) {
    const invalidAgents = options.agent.filter((a) => !validAgents.includes(a));
    if (invalidAgents.length > 0) {
      p.log.error(
        formatError(
          diagnostics.SKILLS_INVALID_AGENTS({ invalid: invalidAgents, valid: validAgents })
        )
      );
      process.exit(1);
    }
    targetAgents = options.agent as AgentType[];
  } else {
    spinner.start('Loading agents…');
    const installedAgents = await detectInstalledAgents();
    const totalAgents = Object.keys(agents).length;
    spinner.stop(`${totalAgents} agents`);

    if (installedAgents.length === 0 && options.yes) {
      targetAgents = universalAgents;
      p.log.info('Installing to universal agents');
    } else if (installedAgents.length === 1 || options.yes) {
      // Ensure universal agents are included
      targetAgents = [...installedAgents];
      for (const ua of universalAgents) {
        if (!targetAgents.includes(ua)) {
          targetAgents.push(ua);
        }
      }
    } else {
      // No detected agents: offer all; several: offer the detected ones
      const choices = getNonUniversalAgents().filter(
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
      targetAgents = selected;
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
    console.log();
    p.outro(pc.yellow('Nothing to sync.'));
    return;
  }

  const claimed = new Set(discoveredSkills.map((skill) => sanitizeName(skill.name)));
  const lockEntryFor = (name: string) => findLockEntry(localLock, name);
  // A skill this request installed before under another name keeps that name
  const renamedFor = (request: FieldRemoteRequest, name: string) =>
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
  const fetchedSources = await fetchSources(fetches.map(({ toFetch }) => toFetch));
  for (const [index, { request, toFetch }] of fetches.entries()) {
    const fetched = fetchedSources[index]!;
    try {
      const prepared = await prepareFetched(fetched, toFetch.skills);
      const selected: Skill[] = [];
      for (const skill of prepared.selected) {
        const sourceName = sanitizeName(skill.name);
        if (!remoteAllowsSkill(request, sourceName, options)) continue;
        const name = sanitizeName(renamedFor(request, sourceName) ?? skill.name);
        // One request split by locked commit can reach a shared dependency twice
        const ownClaim = preparedRequests.some(
          (item) =>
            item.request === request &&
            item.prepared.selected.some((s) => sanitizeName(s.name) === name)
        );
        const reason =
          claimed.has(name) && !ownClaim
            ? 'another source in this sync provides it'
            : await blockedReason(name, targetAgents, lockEntryFor(name), cwd);
        if (reason) {
          p.log.warn(`Skipped ${name} from ${getProjectLockSource(request.parsed)}: ${reason}`);
        } else selected.push(skill);
      }
      const graph = resolveDependencyGraph(
        prepared.roots.filter((root) => selected.includes(root)),
        selected
      );
      // Rename after resolving: dependencies are matched by the source's names
      const renamed = new Map<Skill, Skill>();
      const rename = (skill: Skill) => {
        const name = renamedFor(request, sanitizeName(skill.name));
        if (!name) return skill;
        if (!renamed.has(skill)) renamed.set(skill, renameSkill(skill, name));
        return renamed.get(skill)!;
      };
      prepared.roots = prepared.roots.filter((root) => graph.includes(root)).map(rename);
      prepared.selected = graph.map(rename);
      for (const skill of prepared.selected) claimed.add(sanitizeName(skill.name));
      preparedRequests.push({ request, skills: toFetch.skills, fetched, prepared });
    } catch (error) {
      failedRequests.add(request);
      await releaseSource(fetched);
      p.log.error(
        `Failed to install from ${getProjectLockSource(request.parsed)} (preparation): ${(error as Error).message}`
      );
      process.exitCode = 1;
    }
  }

  if (remoteRequests.length > 0 && (await findStale())) return;

  // 4. Build summary
  const mode: InstallMode = options.copy ? 'copy' : 'link';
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

  for (const { request, prepared } of preparedRequests) {
    summaryLines.push(`Skills: ${prepared.selected.map((s) => s.name).join(', ')}`);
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

  for (const { skill, source, agents: missing } of activeCachedToInstall) {
    for (const agent of missing) {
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
  }

  for (const skill of activeToInstall) {
    for (const agent of targetAgents) {
      // Eve rewrites SKILL.md frontmatter on install, which a link cannot do
      const agentMode = agent === 'eve' ? 'copy' : mode;
      const result = await installSkillForAgent(skill, agent, {
        global: false,
        cwd,
        mode: agentMode,
        // A copy has no shared .agents/skills copy to fall back on, so sync
        // keeps creating the agent's directory for it.
        createMissingAgentRoot: agentMode === 'copy',
      });
      results.push({
        skill: skill.name,
        packageName: skill.packageName,
        agent: agents[agent].displayName,
        success: result.success,
        path: result.path,
        canonicalPath: result.canonicalPath,
        error: result.error,
      });
    }
  }

  spinner.stop('Sync complete');

  // 6. Update local lock file
  const successful = results.filter((r) => r.success);
  const failed = results.filter((r) => !r.success);
  const successfulSkillNames = new Set(successful.map((r) => r.skill));

  for (const skill of activeToInstall) {
    if (!frozen && successfulSkillNames.has(skill.name)) {
      try {
        const computedHash = await computeSkillFolderHash(skill.path);
        const eveCopy = successful.find(
          (r) => r.skill === skill.name && r.agent === agents.eve.displayName
        );
        const eveHash = eveCopy && (await computeSkillFolderHash(eveCopy.path));
        await addSkillToLocalLock(
          skill.name,
          {
            source: skill.packageName,
            sourceType: 'node_modules',
            skillPath: skill.skillPath,
            ...(skill.packageVersion && { version: skill.packageVersion }),
            ...(skill.via && { via: skill.via }),
            computedHash,
            ...(eveHash && eveHash !== computedHash && { eveHash }),
          },
          cwd
        );
      } catch {
        // Don't fail sync if lock file update fails
      }
    }
  }

  // 7. Install skills that remote `skills` entries request
  for (const { request, skills, fetched, prepared } of preparedRequests) {
    if (!prepared.selected.length) continue; // every skill was filtered or blocked
    const label = getProjectLockSource(request.parsed);
    const result = await installFromSource(fetched, {
      skills,
      prepared,
      agents: targetAgents,
      via: request.via,
      ...(options.copy && { installMode: 'copy' as const }),
      ...(frozen && { frozenLock: localLock }),
      // Ownership may have changed while waiting for confirmation
      select: async (skills) => {
        const selected: Skill[] = [];
        for (const skill of skills) {
          const name = sanitizeName(skill.name);
          const reason =
            (await blockedReason(name, targetAgents, findLockEntry(localLock, name), cwd)) ??
            (skippedStale.has(name) ? 'ownership changed while waiting for confirmation' : null);
          if (reason) p.log.warn(`Skipped ${pc.cyan(name)} from ${label}: ${reason}`);
          else selected.push(skill);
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
      p.log.success(
        `Installed ${result.installed.map((name) => pc.cyan(name)).join(', ')} from ${label}`
      );
    }
    for (const failure of result.failed) p.log.error(failure);
    if (result.failed.length > 0) process.exitCode = 1;
  }

  // 8. Display results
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

export function parseSyncOptions(args: string[]): { options: SyncOptions } {
  const { values, errors } = parseCliArgs(args, {
    yes: { type: 'boolean', short: 'y' },
    copy: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    'no-cleanup': { type: 'boolean' },
    'no-remote': { type: 'boolean' },
    'frozen-lockfile': { type: 'boolean' },
    'no-frozen-lockfile': { type: 'boolean' },
    recursive: { type: 'boolean', short: 'r' },
    agent: { type: 'list', short: 'a', value: 'an agent name' },
    include: { type: 'list', value: 'a pattern' },
    exclude: { type: 'list', value: 'a pattern' },
  });
  throwFirstError(errors);

  const options: SyncOptions = {};
  if (values.yes) options.yes = true;
  if (values.copy) options.copy = true;
  if (values['dry-run']) options.dryRun = true;
  if (values['no-cleanup']) options.cleanup = false;
  if (values['no-remote']) options.remote = false;
  if (values['frozen-lockfile']) options.frozenLockfile = true;
  if (values['no-frozen-lockfile']) options.frozenLockfile = false;
  if (values.recursive) options.recursive = true;
  if (values.agent) options.agent = values.agent;
  if (values.include) options.include = values.include;
  if (values.exclude) options.exclude = values.exclude;
  return { options };
}

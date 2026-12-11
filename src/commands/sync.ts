import * as p from '@clack/prompts';
import { pc } from '../ui/color.ts';
import { agentDetectedNote } from '../ui/prompts.ts';
import { existsSync } from 'fs';
import { isDeepStrictEqual } from 'node:util';
import { glob, lstat, readdir, readFile, readlink, realpath, rm } from 'fs/promises';
import { basename, dirname, join, normalize, posix, relative, resolve, sep } from 'path';
import { shortenPath } from '../ui/format.ts';
import { hasSkillMd, parseSkillMd, shouldInstallInternalSkills } from '../skills/discovery.ts';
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
import {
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
import { parseSkillsField, type RemoteSkillsRequest } from '../skills/package-field.ts';
import * as pipeline from './add/pipeline.ts';
import { isCancelled, promptWithUniversalLocked, validateRequestedAgents } from './add/targets.ts';
import { DONE_OUTRO, logGitignoreResult } from './add/output.ts';
import { resolveDependencyGraph, rejectUnsupportedDependencies } from '../skills/dependencies.ts';
import {
  hasSymlinkParentDir,
  updateSyncGitignore,
  type GitignoreMode,
  type SyncedSkillPath,
} from '../utils/gitignore.ts';
import { isAgentAllowed } from '../api/config.ts';
import type { SkillsConfig } from '../api/types.ts';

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

/** Every package the project declares; a missing one (e.g. an omitted optional) is skipped. */
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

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

interface PackageJson extends Record<string, unknown> {
  name?: string;
  version?: string;
  workspaces?: string[] | { packages?: string[] };
}

type FieldRemoteRequest = RemoteSkillsRequest & { via: string; declarers: string[] };

interface StaleSkill {
  name: string;
  lockKey?: string;
}

interface SyncGitignoreOptions {
  dryRun?: boolean;
  extraActiveSkills?: readonly string[];
  prunedSkills?: readonly string[];
  prunedPaths?: readonly string[];
  plannedPaths?: readonly SyncedSkillPath[];
}

const toRelPosix = (cwd: string, targetPath: string): string =>
  relative(cwd, targetPath).split(sep).join('/');

const isUnderNodeModules = (filePath: string): boolean =>
  filePath.split(sep).includes('node_modules');

/** Sync installed this skill: shipped by a package, or requested by a `skills` field. */
const isOwnedBySync = (entry?: LocalSkillLockEntry): boolean =>
  entry?.sourceType === 'node_modules' || entry?.via !== undefined;

function getSkillDestinations(
  skillName: string,
  agentList: readonly AgentType[],
  cwd: string
): { canonicalDir: string; destinations: Set<string> } {
  const canonicalDir = getCanonicalPath(skillName, { cwd });
  const destinations = new Set([
    canonicalDir,
    ...agentList.map((agent) => getInstallPath(skillName, agent, { cwd })),
  ]);
  return { canonicalDir, destinations };
}

function recordPathDirFlag(byRelPath: Map<string, boolean>, relPath: string, isDir: boolean): void {
  if (relPath && !relPath.startsWith('..')) {
    byRelPath.set(relPath, (byRelPath.get(relPath) ?? isDir) && isDir);
  }
}

/**
 * `<package>` matches every skill of a package, `<package>#<skill>` one of them.
 * Both parts are globs. Package names cannot contain `#`, so the split is unambiguous.
 */
function matchesSkillPatterns(
  skill: { name: string; packageName: string },
  patterns: string[]
): boolean {
  return patterns.some((pattern) => {
    const hashIndex = pattern.indexOf('#');
    const [packagePattern, skillPattern] =
      hashIndex < 0 ? [pattern, '**'] : [pattern.slice(0, hashIndex), pattern.slice(hashIndex + 1)];
    return (
      posix.matchesGlob(skill.packageName, packagePattern) &&
      posix.matchesGlob(sanitizeName(skill.name), skillPattern)
    );
  });
}

function allowedByFilters(
  skill: { name: string; packageName: string },
  options: SyncOptions
): boolean {
  return (
    (!options.include?.length || matchesSkillPatterns(skill, options.include)) &&
    !(options.exclude?.length && matchesSkillPatterns(skill, options.exclude))
  );
}

class InvalidPackageJsonError extends Error {
  constructor(reason: string) {
    super(reason);
  }
}

function isContainedIn(targetPath: string, basePath: string): boolean {
  const normalizedBase = normalize(resolve(basePath));
  const normalizedTarget = normalize(resolve(targetPath));
  const prefix = normalizedBase.endsWith(sep) ? normalizedBase : normalizedBase + sep;
  return normalizedTarget === normalizedBase || normalizedTarget.startsWith(prefix);
}

function parsePackageJson(raw: string): PackageJson {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidPackageJsonError('invalid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidPackageJsonError('expected a JSON object');
  }
  return parsed as PackageJson;
}

async function readPackageJson(dir: string): Promise<PackageJson> {
  return parsePackageJson(await readFile(join(dir, 'package.json'), 'utf-8'));
}

function safeManifestErrorReason(error: unknown): string {
  if (error instanceof InvalidPackageJsonError) {
    return error.message;
  }
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && code.length > 0
    ? `could not read file (${code})`
    : 'could not read file';
}

async function readRootPackageJson(
  cwd: string
): Promise<{ pkg: PackageJson | null; error?: Diagnostic }> {
  const manifestPath = join(cwd, 'package.json');
  try {
    await lstat(manifestPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { pkg: null };
    }
    return {
      pkg: null,
      error: diagnostics.SKILLS_INVALID_ROOT_PACKAGE_JSON({
        path: manifestPath,
        reason: safeManifestErrorReason(error),
      }),
    };
  }

  try {
    const [realBase, realManifest] = await Promise.all([realpath(cwd), realpath(manifestPath)]);
    if (!isContainedIn(realManifest, realBase)) {
      throw new InvalidPackageJsonError('symlink target is outside the project directory');
    }
    return { pkg: parsePackageJson(await readFile(realManifest, 'utf-8')) };
  } catch (error) {
    return {
      pkg: null,
      error: diagnostics.SKILLS_INVALID_ROOT_PACKAGE_JSON({
        path: manifestPath,
        reason: safeManifestErrorReason(error),
      }),
    };
  }
}

async function linksIntoNodeModules(destPath: string): Promise<boolean> {
  const stat = await lstat(destPath).catch(() => null);
  return (
    !!stat?.isSymbolicLink() &&
    isUnderNodeModules(resolve(dirname(destPath), await readlink(destPath)))
  );
}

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
          options.include.some((pattern) => posix.matchesGlob(name, pattern.split('#')[0]!))) &&
        !options.exclude?.some(
          (pattern) => !pattern.includes('#') && posix.matchesGlob(name, pattern)
        )
    );
    if (declarers.length === 0) return [];
    const filtered = { ...request, via: declarers[0]!, declarers };
    if (request.skills.length === 0) return [filtered];
    const skills = request.skills.filter((name) => remoteAllowsSkill(filtered, name, options));
    return skills.length > 0 ? [{ ...filtered, skills }] : [];
  });
}

/** `entry` was installed by sync for the remote `skills` entry `request`. */
function isFromRequest(entry: LocalSkillLockEntry, request: FieldRemoteRequest): boolean {
  return (
    entry.via !== undefined &&
    entry.source === pipeline.getProjectLockSource(request.parsed) &&
    entry.ref === request.parsed.ref
  );
}

function selectsLockedSkill(selected: string, name: string, entry: LocalSkillLockEntry): boolean {
  // A renamed skill is requested by the name its source uses
  return (
    sanitizeName(selected) === sanitizeName(entry.skillName ?? name) ||
    selected === posix.basename(posix.dirname(entry.skillPath ?? ''))
  );
}

function requestsLockedSkill(
  request: FieldRemoteRequest,
  name: string,
  entry: LocalSkillLockEntry
): boolean {
  return (
    isFromRequest(entry, request) &&
    (request.skills.length === 0 ||
      request.skills.some((selected) => selectsLockedSkill(selected, name, entry)))
  );
}

function warnSkippedSkill(name: string, reason: string, packageName?: string): void {
  p.log.warn(
    `Skipped ${pc.cyan(name)}${packageName ? ` ${pc.dim(`from ${packageName}`)}` : ''}: ${reason}`
  );
}

async function discoverPackageSkills(
  pkgDir: string,
  packageName: string,
  depth: number
): Promise<PackageSkill[]> {
  const pkg = await readPackageJson(pkgDir).catch(() => null);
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
  return discovered.filter((skill): skill is PackageSkill => skill !== null);
}

/**
 * Node's node_modules lookup from `from` (realpath, then walk up), so the
 * declaring package's own dependencies resolve in pnpm's isolated layout.
 */
function findInstalledPackage(from: string, packageName: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', packageName);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
}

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
      patterns.push(...pnpm.packages.filter((entry): entry is string => typeof entry === 'string'));
    }
  } catch {
    // no pnpm workspace
  }

  const negated = patterns.filter((entry) => entry.startsWith('!')).map((entry) => entry.slice(1));
  const included = patterns.filter((entry) => !entry.startsWith('!'));
  const dirs = new Set<string>();
  for await (const file of glob(
    included.map((pattern) => posix.join(pattern, 'package.json')),
    { cwd, exclude: (filePath) => basename(filePath) === 'node_modules' }
  )) {
    const dir = dirname(file).split(sep).join('/');
    if (dir !== '.' && !negated.some((pattern) => posix.matchesGlob(dir, pattern))) {
      dirs.add(join(cwd, dir));
    }
  }
  return [...dirs].sort();
}

/**
 * Find skills shipped by the project's direct dependencies, plus the skills
 * that `npm:` entries in `skills` fields point at. Fields are read from the
 * project and its direct dependencies, then from every `npm:` target in turn.
 *
 * Only packages listed in package.json are scanned, so a transitive package
 * reaches the agent only when a direct dependency names it, and the package
 * manager's version resolution decides which copy of a package is seen.
 */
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
  // Identical requests from several packages are deduplicated into one
  const remoteByKey = new Map<string, FieldRemoteRequest>();

  const rootManifest = await readRootPackageJson(cwd);
  if (!rootManifest.pkg) {
    if (rootManifest.error) errors.push(rootManifest.error);
    return { skills: [], remote: [], warnings, errors };
  }
  const rootPkg = rootManifest.pkg;

  const skills: PackageSkill[] = [];
  const seenSkillPaths = new Set<string>();
  const addUniqueSkills = async (found: PackageSkill[]) => {
    for (const skill of found) {
      const realPath = await realpath(skill.path).catch(() => skill.path);
      if (!seenSkillPaths.has(realPath)) {
        seenSkillPaths.add(realPath);
        skills.push(skill);
      }
    }
  };

  // The project, then with --recursive each workspace package, one level further away
  const projects = [{ name: '.', dir: cwd, pkg: rootPkg, depth: 0 }];
  if (recursive) {
    for (const dir of await findWorkspacePackages(cwd, rootPkg)) {
      const workspacePkg = await readPackageJson(dir).catch(() => null);
      if (workspacePkg) {
        projects.push({
          name: workspacePkg.name ?? toRelPosix(cwd, dir),
          dir,
          pkg: workspacePkg,
          depth: 1,
        });
      }
    }
  }

  // `depth` is what this declarer's npm: targets get
  const declarers: Array<{ name: string; dir: string; depth: number }> = [];
  for (const project of projects) {
    const depNames = DEPENDENCY_FIELDS.flatMap((field) =>
      Object.keys((project.pkg[field] as Record<string, string>) ?? {})
    );
    const installedPackages = [...new Set(depNames)].flatMap((name) => {
      const dir = findInstalledPackage(project.dir, name);
      return dir ? [{ name, dir }] : [];
    });
    const shipped = await Promise.all(
      installedPackages.map((pkg) => discoverPackageSkills(pkg.dir, pkg.name, project.depth))
    );
    await addUniqueSkills(shipped.flat());
    declarers.push({ name: project.name, dir: project.dir, depth: project.depth });
    for (const pkg of installedPackages) {
      declarers.push({ ...pkg, depth: project.depth + 1 });
    }
  }

  const visitedDeclarers = new Set<string>();
  for (const declarer of declarers) {
    const realDir = await realpath(declarer.dir).catch(() => null);
    if (!realDir || visitedDeclarers.has(realDir)) continue;
    visitedDeclarers.add(realDir);

    // The project's own field must be valid; a dependency's only produces warnings
    const problems = declarer.name === '.' ? errors : warnings;
    const pkg = declarer.name === '.' ? rootPkg : await readPackageJson(realDir).catch(() => null);
    const field = pkg?.skills;
    if (field === undefined) continue;
    if (!Array.isArray(field)) {
      // A dependency may use the key for something else
      if (problems === errors) errors.push(diagnostics.SKILLS_PACKAGE_SKILLS_NOT_ARRAY());
      continue;
    }

    const parsed = parseSkillsField(field, declarer.name);
    problems.push(...parsed.errors);

    for (const request of parsed.remote) {
      const { url, ref, subpath } = request.parsed;
      const key = JSON.stringify([url, ref, subpath, request.skills]);
      const existing = remoteByKey.get(key);
      if (existing) {
        if (!existing.declarers.includes(declarer.name)) existing.declarers.push(declarer.name);
      } else {
        remoteByKey.set(key, { ...request, via: declarer.name, declarers: [declarer.name] });
      }
    }

    for (const request of parsed.npm) {
      const targetDir = findInstalledPackage(realDir, request.package);
      if (!targetDir) {
        problems.push(
          diagnostics.SKILLS_PACKAGE_SKILLS_UNRESOLVED_NPM({
            declarer: declarer.name,
            pkg: request.package,
          })
        );
        continue;
      }
      const found = await discoverPackageSkills(targetDir, request.package, declarer.depth);
      const matching = found.filter(
        (skill) =>
          request.skills.length === 0 ||
          request.skills.includes(basename(skill.path)) ||
          request.skills.includes(sanitizeName(skill.name))
      );
      await addUniqueSkills(matching.map((skill) => ({ ...skill, via: declarer.name })));
      declarers.push({ name: request.package, dir: targetDir, depth: declarer.depth + 1 });
    }
  }

  return { skills, remote: [...remoteByKey.values()], warnings, errors };
}

async function matchesSyncHash(destPath: string, entry?: LocalSkillLockEntry): Promise<boolean> {
  if (!entry?.computedHash && !entry?.eveHash) return false;
  const hash = await computeSkillFolderHash(destPath).catch(() => undefined);
  return hash !== undefined && (hash === entry.computedHash || hash === entry.eveHash);
}

/**
 * Why `dest` must not be touched, or null when it is free or already ours.
 * Sync owns a symlink whose target is in node_modules or is the canonical dir,
 * and a real directory whose lock entry sync wrote. Non-ASCII folder names
 * were previously mapped to `unnamed-skill`, so verify the directory hash
 * before treating an existing non-ASCII directory as sync-owned.
 */
async function foreignDestReason(
  destPath: string,
  canonicalDir: string,
  entry: LocalSkillLockEntry | undefined,
  cwd: string
): Promise<string | null> {
  const stat = await lstat(destPath).catch(() => null);
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    const linkTarget = resolve(dirname(destPath), await readlink(destPath));
    if (isUnderNodeModules(linkTarget) || linkTarget === canonicalDir) return null;
    return `${shortenPath(destPath, cwd)} is a symlink to ${shortenPath(linkTarget, cwd)}`;
  }
  const hasNonAsciiName = /[^\x00-\x7f]/.test(basename(destPath));
  if (isOwnedBySync(entry) && (!hasNonAsciiName || (await matchesSyncHash(destPath, entry)))) {
    return null;
  }
  return `${shortenPath(destPath, cwd)} already exists and was not installed by sync`;
}

/**
 * Whether prune must keep the real directory `dest` although sync owns the name.
 * Agent dirs outside a dot-directory (OpenClaw's `skills`, `data/skills`,
 * `agent/skills`) are ordinary repo folders, so only an unmodified copy of what
 * sync installed is removed there, as `skills remove` does (#1771).
 */
async function isUnmanagedRepoDir(
  destPath: string,
  cwd: string,
  entry?: LocalSkillLockEntry
): Promise<boolean> {
  const topSegment = relative(cwd, destPath).split(sep)[0] ?? '';
  if (topSegment.startsWith('.')) return false;
  const stat = await lstat(destPath).catch(() => null);
  return !!stat && !stat.isSymbolicLink() && !(await matchesSyncHash(destPath, entry));
}

function lockEntriesForSkill(
  lock: LocalSkillLockFile,
  sanitizedName: string
): Array<[string, LocalSkillLockEntry]> {
  return Object.entries(lock.skills)
    .filter(([key]) => sanitizeName(key) === sanitizedName)
    .sort(([a], [b]) => a.localeCompare(b));
}

function findLockEntry(
  lock: LocalSkillLockFile,
  sanitizedName: string
): LocalSkillLockEntry | undefined {
  const matching = Object.entries(lock.skills)
    .filter(([key]) => sanitizeName(key) === sanitizedName)
    .map(([, entry]) => entry);
  return matching.find((entry) => !isOwnedBySync(entry)) ?? matching[0];
}

/**
 * Apply confirmed cleanup to destinations sync owns (when `apply` is true), or
 * collect exact relative POSIX paths that cleanup would remove without deleting
 * files or emitting warnings (when `apply` is false, for `--dry-run` `.gitignore` preview).
 * Returns stale names skipped because their lock entry changed while waiting.
 */
async function processStaleSkills(
  cwd: string,
  staleSkills: StaleSkill[],
  lock: LocalSkillLockFile,
  apply: boolean
): Promise<{ paths: string[]; skipped: Set<string> }> {
  const paths: string[] = [];
  const skipped = new Set<string>();
  if (staleSkills.length === 0) return { paths, skipped };

  const currentLock = apply ? await readLocalLock(cwd) : lock;
  const allAgents = Object.keys(agents) as AgentType[];

  for (const { name, lockKey } of staleSkills) {
    const entry = lockKey ? lock.skills[lockKey] : undefined;
    // The skill may have been replaced while this run was waiting for confirmation.
    if (
      apply &&
      !isDeepStrictEqual(lockEntriesForSkill(currentLock, name), lockEntriesForSkill(lock, name))
    ) {
      skipped.add(name);
      continue;
    }

    const { canonicalDir, destinations } = getSkillDestinations(name, allAgents, cwd);
    for (const dest of destinations) {
      if (!(await lstat(dest).catch(() => null))) continue;
      const unmanaged = dest !== canonicalDir && (await isUnmanagedRepoDir(dest, cwd, entry));
      if (apply) {
        if (unmanaged && isOwnedBySync(entry)) {
          warn(diagnostics.SKILLS_REMOVE_UNMANAGED_DIR_KEPT({ path: shortenPath(dest, cwd) }));
          continue;
        }
        if (!(await foreignDestReason(dest, canonicalDir, entry, cwd))) {
          await rm(dest, { recursive: true, force: true });
        }
      } else if (!unmanaged && !(await foreignDestReason(dest, canonicalDir, entry, cwd))) {
        paths.push(toRelPosix(cwd, dest));
      }
    }

    if (apply) {
      if (lockKey) {
        delete lock.skills[lockKey];
        // Remove under the file lock: `lock` was read before sync started, so
        // writing it back would drop entries other processes added since.
        await removeSkillFromLocalLock(lockKey, cwd);
      }
      p.log.info(`Removed ${pc.cyan(name)} ${pc.dim('(no longer provided by a dependency)')}`);
    }
  }

  return { paths, skipped };
}

/**
 * Why sync must not install `name`, or null: a skill installed with
 * `skills add` is never shadowed, and a destination sync does not own is
 * never replaced.
 */
async function blockedReason(
  name: string,
  agentList: AgentType[],
  entry: LocalSkillLockEntry | undefined,
  cwd: string
): Promise<string | null> {
  if (entry && !isOwnedBySync(entry)) return `installed with \`skills add\` from ${entry.source}`;
  const { canonicalDir, destinations } = getSkillDestinations(name, agentList, cwd);
  for (const dest of destinations) {
    const reason = await foreignDestReason(dest, canonicalDir, entry, cwd);
    if (reason) return reason;
  }
  return null;
}

/** Under --frozen-lockfile, report `changes` and mark the run failed; true when there were any. */
function failOnFrozenLock(changes: string[]): boolean {
  if (changes.length === 0) return false;
  p.log.error(frozenLockfileError(changes));
  process.exitCode = 1;
  return true;
}

/** Under --frozen-lockfile, fetch each request at the commits its lock entries record. */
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
  fetched: pipeline.FetchedSource;
  prepared: pipeline.PreparedSource;
};

export async function runSync(_args: string[], options: SyncOptions = {}): Promise<void> {
  const prepared: PreparedRemoteRequest[] = [];
  try {
    await syncSkills(options, prepared);
  } finally {
    for (const { fetched } of prepared) await pipeline.releaseSource(fetched);
  }
}

async function syncSkills(
  options: SyncOptions,
  preparedRequests: PreparedRemoteRequest[]
): Promise<void> {
  const cwd = process.cwd();
  const canonicalPathFor = (name: string) => getCanonicalPath(name, { cwd });
  const installPathFor = (name: string, agent: AgentType) => getInstallPath(name, agent, { cwd });

  // Auto-enable non-interactive mode when running inside an AI agent
  const agentResult = await detectAgent();
  if (agentResult.isAgent) {
    options.yes = true;
    const detectedType = !options.agent?.length ? getAgentType(agentResult.agent.name) : null;
    if (detectedType) {
      options.agent = [...new Set([detectedType, ...getUniversalAgents()])];
    }
  }

  console.log();
  if (agentResult.isAgent) {
    agentDetectedNote(agentResult.agent.name, 'installing');
  } else {
    p.intro(pc.bgCyan(pc.black(' skills sync ')));
  }

  // 1. Discover skills from node_modules
  const spinner = p.spinner();
  spinner.start('Scanning node_modules for skills…');
  const discovery = await discoverNodeModuleSkills(cwd, options.recursive ?? false);

  if (discovery.errors.length > 0) {
    spinner.stop(pc.red('Could not discover skills from package.json'));
    for (const error of discovery.errors) p.log.error(formatError(error));
    p.outro(pc.red('Fix the package.json error and run sync again.'));
    process.exitCode = 1;
    return;
  }

  const discoveredSkills = discovery.skills.filter((skill) => allowedByFilters(skill, options));
  const filteredRemote = filterRemoteRequests(discovery.remote, options);

  spinner.stop(
    discoveredSkills.length > 0
      ? `Found ${pc.green(String(discoveredSkills.length))} skill${discoveredSkills.length > 1 ? 's' : ''} in node_modules`
      : pc.yellow('No skills found')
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
  for (const request of options.remote === false ? [] : filteredRemote) {
    const installed = await getInstalledRemoteSkills(request, localLock, cwd, options);
    const conflicts = installed?.some((skill) =>
      discoveredSkills.some((shipped) => sanitizeName(shipped.name) === sanitizeName(skill.name))
    );
    if (installed && !conflicts) installedClosures.set(request, installed);
    else remoteRequests.push(request);
  }
  const frozen = options.frozenLockfile ?? isCI();
  const failedRequests = new Set<FieldRemoteRequest>();
  const configGitignore = options.config?.gitignore;
  const gitignoreMode: GitignoreMode =
    options.gitignore ??
    (configGitignore === false ? 'never' : configGitignore === 'always' ? 'always' : 'auto');

  const syncGitignore = async (extra: SyncGitignoreOptions = {}): Promise<void> => {
    const dryRun = extra.dryRun ?? options.dryRun ?? false;
    if (gitignoreMode === 'never' || (gitignoreMode === 'auto' && frozen)) return;
    try {
      const currentLock = await readLocalLock(cwd).catch(() => localLock);
      const lockByName = new Map<string, LocalSkillLockEntry>();
      const activeSkillNames = new Set<string>();
      const preservedSkillNames = new Set<string>();

      for (const [key, entry] of Object.entries(currentLock.skills)) {
        const sanitized = sanitizeName(key);
        lockByName.set(sanitized, entry);
        (isOwnedBySync(entry) ? activeSkillNames : preservedSkillNames).add(sanitized);
      }

      const canonicalBase = getCanonicalSkillsDir(false, cwd);
      for (const name of await readdir(canonicalBase).catch(() => [])) {
        if (await linksIntoNodeModules(join(canonicalBase, name))) activeSkillNames.add(name);
      }
      for (const name of extra.extraActiveSkills ?? []) activeSkillNames.add(sanitizeName(name));
      if (dryRun) {
        for (const name of extra.prunedSkills ?? []) activeSkillNames.delete(sanitizeName(name));
      }

      const allAgents = Object.keys(agents) as AgentType[];
      const pathDirFlags = new Map<string, boolean>();
      for (const name of activeSkillNames) {
        const { canonicalDir, destinations } = getSkillDestinations(name, allAgents, cwd);
        const entry = lockByName.get(name);
        for (const dest of destinations) {
          const stat = await lstat(dest).catch(() => null);
          if (!stat || (await hasSymlinkParentDir(dest, cwd))) continue;
          if (!(await foreignDestReason(dest, canonicalDir, entry, cwd))) {
            recordPathDirFlag(pathDirFlags, toRelPosix(cwd, dest), stat.isDirectory());
          }
        }
      }
      for (const planned of extra.plannedPaths ?? []) {
        recordPathDirFlag(pathDirFlags, planned.relPath, planned.isDir);
      }

      const syncedPaths: SyncedSkillPath[] = [...pathDirFlags.entries()].map(
        ([relPath, isDir]) => ({ relPath, isDir })
      );
      const agentDirs = Object.values(agents).map((agent) => agent.skillsDir.replace(/\/+$/, ''));
      const knownSkillsDirs = new Set([toRelPosix(cwd, canonicalBase), ...agentDirs]);
      const prunedPaths = new Set(extra.prunedPaths ?? []);

      const result = await updateSyncGitignore({
        cwd,
        mode: gitignoreMode,
        frozen,
        dryRun,
        syncedPaths,
        activeSkillNames,
        preservedSkillNames,
        prunedPaths,
        knownSkillsDirs,
      });
      logGitignoreResult(result, dryRun);
    } catch (error) {
      p.log.warn(`Could not update .gitignore: ${pipeline.errorMessage(error)}`);
    }
  };

  // Find skills that sync installed earlier and nothing provides anymore.
  // A name is a candidate when its lock entry comes from node_modules, or from a
  // remote `skills` entry no longer requested, or when its canonical dir links into node_modules.
  // Needs the dependency closure of every remote request, so runs after those
  // still to install are prepared. True when a frozen lockfile would change.
  let staleSkills: StaleSkill[] = [];
  const findStale = async (): Promise<boolean> => {
    if (options.cleanup === false) return false;
    const activeDiscoveredNames = new Set(
      discoveredSkills.map((skill) => sanitizeName(skill.name))
    );
    const canonicalBase = getCanonicalSkillsDir(false, cwd);
    const staleLockKeys = new Map<string, string>();
    const nonStaleNames = new Set<string>();

    for (const [key, entry] of Object.entries(localLock.skills)) {
      const stillRequested = filteredRemote.some((request) => {
        if (!isFromRequest(entry, request)) return false;
        const items = preparedRequests.filter((item) => item.request === request);
        const selected =
          installedClosures.get(request) ??
          (items.length ? items.flatMap((item) => item.prepared.selected) : undefined);
        // Preserve the previous installation when this request failed preparation.
        return selected && !failedRequests.has(request)
          ? selected.some((skill) => sanitizeName(skill.name) === sanitizeName(key))
          : true;
      });
      // --no-remote leaves remote skills alone, both installing and removing
      const keepRemote =
        entry.sourceType !== 'node_modules' && (options.remote === false || stillRequested);
      if (isOwnedBySync(entry) && !keepRemote) {
        staleLockKeys.set(sanitizeName(key), key);
      } else {
        nonStaleNames.add(sanitizeName(key));
      }
    }

    const candidates = new Set(staleLockKeys.keys());
    for (const name of await readdir(canonicalBase).catch(() => [])) {
      if (await linksIntoNodeModules(join(canonicalBase, name))) candidates.add(name);
    }
    staleSkills = [...candidates]
      .filter((name) => !activeDiscoveredNames.has(name) && !nonStaleNames.has(name))
      .sort()
      .map((name) => ({ name, lockKey: staleLockKeys.get(name) }));

    const staleReasons = staleSkills.map(
      ({ name }) => `${name} is no longer provided by a dependency`
    );
    return frozen && failOnFrozenLock(staleReasons);
  };
  if (remoteRequests.length === 0 && (await findStale())) return;

  const cachedRemoteSkills: Array<{ skill: Skill; source: string }> = [];
  if (options.remote !== false) {
    const shippedNames = new Set(discoveredSkills.map((skill) => sanitizeName(skill.name)));
    for (const [name, entry] of Object.entries(localLock.skills)) {
      const matchesCachedRemote = filteredRemote.some(
        (request) =>
          !remoteRequests.includes(request) &&
          isFromRequest(entry, request) &&
          installedClosures
            .get(request)
            ?.some((skill) => sanitizeName(skill.name) === sanitizeName(name))
      );
      if (shippedNames.has(sanitizeName(name)) || !matchesCachedRemote) continue;
      const skill = await parseSkillMd(join(canonicalPathFor(name), 'SKILL.md'), {
        includeInternal: true,
      });
      if (skill) cachedRemoteSkills.push({ skill, source: entry.source });
    }
  }

  const hasCandidates =
    discoveredSkills.length > 0 || remoteRequests.length > 0 || cachedRemoteSkills.length > 0;
  if (!hasCandidates && staleSkills.length === 0) {
    await syncGitignore();
    p.outro(pc.dim('Nothing to sync.'));
    return;
  }

  // Show discovered skills
  for (const skill of discoveredSkills) {
    p.log.info(`${pc.cyan(skill.name)} ${pc.dim(`from ${skill.packageName}`)}`);
    if (skill.description) p.log.message(pc.dim(`  ${skill.description}`));
  }

  // 2. Select agents
  let targetAgents: AgentType[];
  const universalAgents = getUniversalAgents();
  const agentsConfig = options.config?.agents;
  const filterAllowed = <T extends string>(list: T[]): T[] =>
    agentsConfig ? list.filter((agent) => isAgentAllowed(agent, agentsConfig)) : list;
  const requestedAgents =
    options.agent ?? (agentsConfig?.default?.length ? [...agentsConfig.default] : undefined);

  if (!hasCandidates) {
    targetAgents = [];
  } else if (requestedAgents?.includes('*')) {
    targetAgents = filterAllowed(Object.keys(agents) as AgentType[]);
    p.log.info(`Installing to all ${targetAgents.length} agents`);
  } else if (requestedAgents?.length) {
    const validationError = validateRequestedAgents(requestedAgents, agentsConfig);
    if (validationError) {
      p.log.error(formatError(validationError));
      process.exit(1);
    }
    targetAgents = requestedAgents as AgentType[];
  } else {
    spinner.start('Loading agents…');
    const installedAgents = filterAllowed(await detectInstalledAgents());
    spinner.stop(`${Object.keys(agents).length} agents`);

    if (installedAgents.length === 0 && options.yes) {
      targetAgents = filterAllowed(universalAgents);
      p.log.info('Installing to universal agents');
    } else if (installedAgents.length === 1 || options.yes) {
      // Ensure universal agents are included
      targetAgents = [...new Set([...installedAgents, ...filterAllowed(universalAgents)])];
    } else {
      // No detected agents: offer all; several: offer the detected ones
      const nonUniversal = filterAllowed(getNonUniversalAgents());
      const selectableAgents = nonUniversal.filter(
        (agent) => installedAgents.length === 0 || installedAgents.includes(agent)
      );
      const selected = await promptWithUniversalLocked(selectableAgents, {
        universalAgents,
        visibleUniversalAgents: getVisibleUniversalAgents(),
        fallbackSelected: installedAgents.filter((agent) => !universalAgents.includes(agent)),
      });
      if (isCancelled(selected)) {
        p.cancel('Sync cancelled');
        process.exit(0);
      }
      targetAgents = filterAllowed(selected);
    }
  }

  // 3. Resolve conflicts for shipped skills, in order:
  //   1. a skill from a direct dependency wins over one from a transitive package
  //   2. two packages at the same depth shipping the same skill name install neither
  //   3. blockedReason: never shadow `skills add`, never replace what sync does not own
  // A shipped skill replaces one that a remote `skills` entry installed.
  const lockBySanitizedName = new Map(
    Object.entries(localLock.skills).map(([key, entry]) => [sanitizeName(key), entry])
  );
  const toInstall: PackageSkill[] = [];
  for (const [name, allForName] of Map.groupBy(discoveredSkills, (skill) =>
    sanitizeName(skill.name)
  )) {
    // A direct dependency (or the project's own field) wins over a transitive package
    const minDepth = Math.min(...allForName.map((skill) => skill.depth));
    const winners = allForName.filter((skill) => skill.depth === minDepth);
    for (const shadowed of allForName.filter((skill) => skill.depth !== minDepth)) {
      warnSkippedSkill(
        shadowed.name,
        `${winners[0]!.packageName} is closer to the project`,
        shadowed.packageName
      );
    }
    if (winners.length > 1) {
      const packageList = winners.map((skill) => skill.packageName).join(', ');
      for (const conflicted of winners) {
        warnSkippedSkill(
          conflicted.name,
          `shipped by ${packageList}; drop this one with --exclude ${conflicted.packageName}#${name}`,
          conflicted.packageName
        );
      }
      continue;
    }

    const winner = winners[0]!;
    const blocked = await blockedReason(name, targetAgents, lockBySanitizedName.get(name), cwd);
    if (blocked) warnSkippedSkill(winner.name, blocked, winner.packageName);
    else toInstall.push(winner);
  }

  const cachedToInstall: Array<{ skill: Skill; source: string; agents: AgentType[] }> = [];
  for (const cached of cachedRemoteSkills) {
    const missingAgents = targetAgents.filter(
      (agent) => !existsSync(installPathFor(cached.skill.name, agent))
    );
    if (missingAgents.length === 0) continue;
    const blocked = await blockedReason(
      cached.skill.name,
      missingAgents,
      localLock.skills[cached.skill.name],
      cwd
    );
    if (blocked) warnSkippedSkill(cached.skill.name, blocked);
    else cachedToInstall.push({ ...cached, agents: missingAgents });
  }

  if (frozen) {
    const changes: string[] = [];
    for (const skill of toInstall) {
      const computedHash = await computeSkillFolderHash(skill.path);
      const reason = lockChangeReason(localLock, skill.name, {
        computedHash,
        version: skill.packageVersion,
      });
      if (reason) changes.push(reason);
    }
    if (failOnFrozenLock(changes)) return;
  }

  const hasInstalls =
    toInstall.length > 0 || remoteRequests.length > 0 || cachedToInstall.length > 0;
  if (!hasInstalls && staleSkills.length === 0) {
    await syncGitignore();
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
  const fetchedSources = await pipeline.fetchSources(fetches.map(({ toFetch }) => toFetch));
  for (const [index, { request, toFetch }] of fetches.entries()) {
    const fetched = fetchedSources[index]!;
    const label = pipeline.getProjectLockSource(request.parsed);
    try {
      const prepared = await pipeline.prepareFetched(fetched, toFetch.skills);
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
        if (reason) p.log.warn(`Skipped ${name} from ${label}: ${reason}`);
        else selected.push(skill);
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
        if (!renamed.has(skill)) renamed.set(skill, pipeline.renameSkill(skill, name));
        return renamed.get(skill)!;
      };
      prepared.roots = prepared.roots.filter((root) => graph.includes(root)).map(rename);
      prepared.selected = graph.map(rename);
      for (const skill of prepared.selected) claimed.add(sanitizeName(skill.name));
      preparedRequests.push({ request, skills: toFetch.skills, fetched, prepared });
    } catch (error) {
      failedRequests.add(request);
      await pipeline.releaseSource(fetched);
      p.log.error(`Failed to install from ${label} (preparation): ${pipeline.errorMessage(error)}`);
      process.exitCode = 1;
    }
  }

  if (remoteRequests.length > 0 && (await findStale())) return;

  // 4. Build summary
  const useCopyMode = options.copy
    ? true
    : options.symlink
      ? false
      : options.config?.mode === 'copy';
  const mode: InstallMode = useCopyMode ? 'copy' : 'link';

  const removeVerb = options.dryRun ? 'Would remove' : 'Remove';
  const summaryLines = staleSkills.map(
    ({ name }) => `${removeVerb} ${pc.cyan(name)} ${pc.dim('(no longer provided by a dependency)')}`
  );
  for (const skill of toInstall) {
    const arrow = `${shortenPath(canonicalPathFor(skill.name), cwd)} ${mode === 'link' ? '→' : 'copied from'} ${shortenPath(skill.path, cwd)}`;
    summaryLines.push(
      `${pc.cyan(skill.name)} ${pc.dim(`← ${skill.packageName}`)}`,
      `  ${pc.dim(arrow)}`
    );
  }
  for (const { request, prepared } of preparedRequests) {
    summaryLines.push(`Skills: ${prepared.selected.map((s) => s.name).join(', ')}`);
    summaryLines.push(
      `${pc.cyan(pipeline.getProjectLockSource(request.parsed))} ${pc.dim(`← ${request.via} (remote)`)}`
    );
  }
  for (const cached of cachedToInstall) {
    summaryLines.push(
      `${pc.cyan(cached.skill.name)} ${pc.dim(`← ${cached.source} (cached), link to ${cached.agents.join(', ')}`)}`
    );
  }

  console.log();
  p.note(summaryLines.join('\n'), 'Sync Summary');

  if (options.dryRun) {
    const plannedFlags = new Map<string, boolean>();
    const plannedSkillNames = new Set<string>();
    const recordPlannedDest = async (destPath: string, isDir: boolean) => {
      if (!(await hasSymlinkParentDir(destPath, cwd))) {
        recordPathDirFlag(plannedFlags, toRelPosix(cwd, destPath), isDir);
      }
    };

    for (const skill of toInstall) {
      plannedSkillNames.add(sanitizeName(skill.name));
      for (const agent of targetAgents) {
        const agentMode = agents[agent].transformSkillMd ? 'copy' : mode;
        if (agentMode !== 'copy') await recordPlannedDest(canonicalPathFor(skill.name), false);
        if (!shouldSkipProjectAgentDir(agent, false, cwd, agentMode === 'copy')) {
          await recordPlannedDest(installPathFor(skill.name, agent), agentMode === 'copy');
        }
      }
    }
    for (const cached of cachedToInstall) {
      plannedSkillNames.add(sanitizeName(cached.skill.name));
      for (const agent of cached.agents) {
        await recordPlannedDest(installPathFor(cached.skill.name, agent), false);
      }
    }

    const { paths: prunedPaths } = await processStaleSkills(cwd, staleSkills, localLock, false);
    const plannedPaths: SyncedSkillPath[] = [...plannedFlags.entries()].map(([relPath, isDir]) => ({
      relPath,
      isDir,
    }));
    await syncGitignore({
      dryRun: true,
      extraActiveSkills: [...plannedSkillNames],
      prunedSkills: staleSkills.map(({ name }) => name),
      prunedPaths,
      plannedPaths,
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

  const { skipped: skippedStale } = await processStaleSkills(cwd, staleSkills, localLock, true);
  if (!hasInstalls) {
    await syncGitignore({ dryRun: false });
    p.outro(pc.green('Done!'));
    return;
  }

  // Re-read the lock after confirmation and cleanup so entries changed while
  // waiting for confirmation are respected during installation.
  localLock = await readLocalLock(cwd);
  const filterUnblocked = async <T>(
    items: T[],
    describe: (item: T) => [skillName: string, targetList: AgentType[], packageName?: string]
  ): Promise<T[]> => {
    const allowed: T[] = [];
    for (const item of items) {
      const [skillName, targetList, packageName] = describe(item);
      const blocked = await blockedReason(
        sanitizeName(skillName),
        targetList,
        findLockEntry(localLock, sanitizeName(skillName)),
        cwd
      );
      if (blocked) warnSkippedSkill(skillName, blocked, packageName);
      else allowed.push(item);
    }
    return allowed;
  };

  const activeCachedToInstall = await filterUnblocked(cachedToInstall, (item) => [
    item.skill.name,
    item.agents,
  ]);
  const activeToInstall = await filterUnblocked(toInstall, (skill) => [
    skill.name,
    targetAgents,
    skill.packageName,
  ]);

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

  const recordInstallResult = (
    skillName: string,
    packageName: string,
    agent: AgentType,
    result: Awaited<ReturnType<typeof installSkillForAgent>>
  ) => {
    results.push({
      skill: skillName,
      packageName,
      agent: agents[agent].displayName,
      success: result.success,
      path: result.path,
      canonicalPath: result.canonicalPath,
      error: result.error,
    });
  };

  // Group agents sharing the same base dir so concurrent installs never race on the same path.
  const runAgentsByBaseDir = async (
    agentList: AgentType[],
    runForAgent: (agent: AgentType) => Promise<void>
  ) => {
    const byBaseDir = new Map<string, AgentType[]>();
    for (const agent of agentList) {
      const baseDir = getAgentBaseDir(agent, false, cwd);
      const bucket = byBaseDir.get(baseDir);
      if (bucket) bucket.push(agent);
      else byBaseDir.set(baseDir, [agent]);
    }
    await Promise.all(
      [...byBaseDir.values()].map(async (bucket) => {
        for (const agent of bucket) {
          await runForAgent(agent);
        }
      })
    );
  };

  await Promise.all(
    activeCachedToInstall.map(async ({ skill, source, agents: missingAgents }) => {
      await runAgentsByBaseDir(missingAgents, async (agent) => {
        const result = await installSkillForAgent(skill, agent, {
          cwd,
          mode: 'symlink',
          createMissingAgentRoot: true,
        });
        recordInstallResult(skill.name, source, agent, result);
      });
    })
  );

  await Promise.all(
    activeToInstall.map(async (skill) => {
      const transformAgents = targetAgents.filter((agent) =>
        Boolean(agents[agent].transformSkillMd)
      );
      const standardAgents = targetAgents.filter((agent) => !agents[agent].transformSkillMd);
      const tasks: Promise<void>[] = [];

      // Agents that transform SKILL.md on install require independent copies (a link cannot rewrite it).
      for (const agent of transformAgents) {
        tasks.push(
          installSkillForAgent(skill, agent, {
            global: false,
            cwd,
            mode: 'copy',
            createMissingAgentRoot: true,
          }).then((result) => recordInstallResult(skill.name, skill.packageName, agent, result))
        );
      }

      if (standardAgents.length > 0) {
        const installBucketed = (agentList: AgentType[], canonicalAlreadyPrepared: boolean) =>
          runAgentsByBaseDir(agentList, async (agent) => {
            const result = await installSkillForAgent(skill, agent, {
              global: false,
              cwd,
              mode,
              // A copy has no shared .agents/skills copy to fall back on, so sync
              // keeps creating the agent's directory for it.
              createMissingAgentRoot: mode === 'copy',
              canonicalAlreadyPrepared,
            });
            recordInstallResult(skill.name, skill.packageName, agent, result);
          });

        if (mode === 'copy') {
          tasks.push(installBucketed(standardAgents, false));
        } else {
          // Prepare the shared canonical link/copy once, then link remaining agents in parallel.
          tasks.push(
            (async () => {
              let prepared = false;
              let remainingStart = standardAgents.length;
              for (let i = 0; i < standardAgents.length; i++) {
                const agent = standardAgents[i]!;
                const result = await installSkillForAgent(skill, agent, {
                  global: false,
                  cwd,
                  mode,
                  createMissingAgentRoot: false,
                });
                recordInstallResult(skill.name, skill.packageName, agent, result);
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
              if (prepared && remainingStart < standardAgents.length) {
                await installBucketed(standardAgents.slice(remainingStart), true);
              }
            })()
          );
        }
      }

      await Promise.all(tasks);
    })
  );

  spinner.stop('Sync complete');

  const successful = results.filter((result) => result.success);
  const failed = results.filter((result) => !result.success);
  const successfulSkillNames = new Set(successful.map((result) => result.skill));

  // 6. Update local lock file
  if (!frozen) {
    const skillsToLock = activeToInstall.filter((skill) => successfulSkillNames.has(skill.name));
    if (skillsToLock.length > 0) {
      try {
        const lockEntries = (
          await Promise.all(
            skillsToLock.map(async (skill) => {
              try {
                const eveCopy = successful.find(
                  (result) => result.skill === skill.name && result.agent === agents.eve.displayName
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
  const remoteInstalledNames: string[] = [];
  for (const { request, skills, fetched, prepared } of preparedRequests) {
    if (!prepared.selected.length) continue; // every skill was filtered or blocked
    const label = pipeline.getProjectLockSource(request.parsed);
    const outcome = await pipeline.installFromSource(fetched, {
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
    if (outcome.error) {
      p.log.error(`Failed to install from ${pc.cyan(label)}: ${outcome.error}`);
      process.exitCode = 1;
      continue;
    }
    if (outcome.installed.length > 0) {
      remoteInstalledNames.push(...outcome.installed);
      p.log.success(
        `Installed ${outcome.installed.map((name) => pc.cyan(name)).join(', ')} from ${label}`
      );
    }
    for (const failureLine of outcome.failed) p.log.error(failureLine);
    if (outcome.failed.length > 0) process.exitCode = 1;
  }

  // 8. Reconcile .gitignore for vendored skills
  await syncGitignore({
    dryRun: false,
    extraActiveSkills: [...successfulSkillNames, ...remoteInstalledNames],
  });

  // 9. Display results
  console.log();
  if (successful.length > 0) {
    const bySkill = Map.groupBy(successful, (result) => result.skill);
    const resultLines = [...bySkill.entries()].flatMap(([skillName, skillResults]) => [
      `${pc.green('✓')} ${skillName} ${pc.dim(`← ${skillResults[0]!.packageName}`)}`,
      ...(skillResults[0]!.canonicalPath
        ? [`  ${pc.dim(shortenPath(skillResults[0]!.canonicalPath, cwd))}`]
        : []),
    ]);
    p.note(
      resultLines.join('\n'),
      pc.green(`Synced ${bySkill.size} skill${bySkill.size !== 1 ? 's' : ''}`)
    );
  }

  if (failed.length > 0) {
    process.exitCode = 1;
    console.log();
    p.log.error(pc.red(`Failed to install ${failed.length}`));
    for (const result of failed) {
      p.log.message(`  ${pc.red('✗')} ${result.skill} → ${result.agent}: ${pc.dim(result.error)}`);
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
  p.outro(DONE_OUTRO);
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

const SYNC_OPTIONS = {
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
} as const;

export function parseSyncOptions(args: string[]): { options: SyncOptions } {
  // Allow bare `--gitignore` (without a value) as shorthand for `--gitignore=always`,
  // and track the order of `--gitignore` / `--no-gitignore` so the last flag wins.
  const normalizedArgs: string[] = [];
  let lastGitignoreFlag: 'gitignore' | 'no-gitignore' | undefined;
  let afterTerminator = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (afterTerminator || arg === '--') {
      afterTerminator = true;
      normalizedArgs.push(arg);
    } else if (arg === '--gitignore') {
      lastGitignoreFlag = 'gitignore';
      const next = args[i + 1];
      normalizedArgs.push(!next || next.startsWith('-') ? '--gitignore=always' : arg);
    } else {
      if (arg.startsWith('--gitignore=')) lastGitignoreFlag = 'gitignore';
      else if (arg === '--no-gitignore' || arg.startsWith('--no-gitignore=')) {
        lastGitignoreFlag = 'no-gitignore';
      }
      normalizedArgs.push(arg);
    }
  }

  const { values } = verifyCliArgs(normalizedArgs, SYNC_OPTIONS);

  let parsedGitignore: GitignoreMode | undefined;
  for (const raw of values.gitignore ?? []) {
    const mode = Object.hasOwn(GITIGNORE_MODES, raw) ? GITIGNORE_MODES[raw] : undefined;
    if (!mode) {
      throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
        option: '--gitignore',
        expected: "'auto', 'always', or 'never'",
      });
    }
    parsedGitignore = mode;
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
  if (lastGitignoreFlag === 'no-gitignore') options.gitignore = 'never';
  else if (parsedGitignore) options.gitignore = parsedGitignore;
  if (values['no-telemetry']) options.noTelemetry = true;
  if (values['no-config']) options.noConfig = true;
  if (values.recursive) options.recursive = true;
  if (values.agent) options.agent = values.agent;
  if (values.include) options.include = values.include;
  if (values.exclude) options.exclude = values.exclude;

  return { options };
}

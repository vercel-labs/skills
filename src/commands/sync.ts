import * as p from '@clack/prompts';
import { pc } from '../ui/color.ts';
import { agentDetectedNote, isInClackFlow, withClackWarnings } from '../ui/prompts.ts';
import { existsSync } from 'fs';
import { isDeepStrictEqual } from 'node:util';
import { glob, lstat, readdir, readFile, readlink, realpath, rm } from 'fs/promises';
import { basename, dirname, join, normalize, posix, relative, resolve, sep } from 'path';
import { formatList, shortenPath } from '../ui/format.ts';
import {
  filterSkills,
  hasSkillMd,
  isInternalSkill,
  parseSkillMd,
  shouldInstallInternalSkills,
} from '../skills/discovery.ts';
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
  /** Direct dependency skill names and their source packages, supplied only by install. */
  lockedDependencies?: ReadonlyMap<string, string>;
  frozenLockfile?: boolean;
  gitignore?: GitignoreMode;
  noTelemetry?: boolean;
  noConfig?: boolean;
  config?: SkillsConfig;
}

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

interface PackageSkill extends Skill {
  packageName: string;
  packageVersion?: string;
  skillPath: string;
  via?: string;
  /** 0 = direct dep or project `skills`; +1 per `npm:` hop. */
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

/** Match `<package>` or `<package>#<skill>` globs (npm package names never contain `#`). */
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

/**
 * Read the manifest of a dependency or workspace package. A missing file means
 * the package is not installed; one that exists but cannot be read or parsed is
 * recorded in `invalid`, because what it ships is unknown rather than gone.
 */
async function readPackageJsonOrRecord(
  dir: string,
  invalid: Map<string, Diagnostic>
): Promise<PackageJson | null> {
  try {
    return await readPackageJson(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      const path = join(dir, 'package.json');
      invalid.set(
        path,
        diagnostics.SKILLS_INVALID_PACKAGE_JSON({ path, reason: safeManifestErrorReason(error) })
      );
    }
    return null;
  }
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
      error: diagnostics.SKILLS_INVALID_PACKAGE_JSON({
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
      error: diagnostics.SKILLS_INVALID_PACKAGE_JSON({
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

function isFromRequest(entry: LocalSkillLockEntry, request: FieldRemoteRequest): boolean {
  const subpath = request.parsed.subpath?.replace(/\/+$/, '');
  return (
    entry.via !== undefined &&
    (!subpath || !entry.skillPath || entry.skillPath.startsWith(subpath + '/')) &&
    entry.source === pipeline.getProjectLockSource(request.parsed) &&
    entry.ref === request.parsed.ref
  );
}

function selectsLockedSkill(selected: string, name: string, entry: LocalSkillLockEntry): boolean {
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
  depth: number,
  invalid: Map<string, Diagnostic>
): Promise<PackageSkill[]> {
  const pkg = await readPackageJsonOrRecord(pkgDir, invalid);
  if (!pkg) return []; // not installed, or unreadable and recorded in `invalid`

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

/** Walk up `node_modules` from `realpath(from)` to support pnpm's isolated layout. */
function findInstalledPackage(from: string, packageName: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', packageName);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
}

function dependencyNames(pkg: PackageJson): Set<string> {
  return new Set(
    DEPENDENCY_FIELDS.flatMap((field) => Object.keys((pkg[field] as Record<string, string>) ?? {}))
  );
}

async function* findWorkspacePackages(
  cwd: string,
  pkg: PackageJson,
  invalid: Map<string, Diagnostic>
) {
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

  // Match both kinds of workspace globs against the manifest, so e.g. !**/test/**
  // also excludes the package at test/package.json itself.
  const included: string[] = [];
  const excluded: string[] = [];
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) excluded.push(posix.join(pattern.slice(1), 'package.json'));
    else included.push(posix.join(pattern, 'package.json'));
  }

  const dirs = new Set<string>();
  for await (const file of glob(included, {
    cwd,
    exclude: (filePath) => basename(filePath) === 'node_modules',
  })) {
    const manifest = file.split(sep).join('/');
    const dir = posix.dirname(manifest);
    if (dir !== '.' && !excluded.some((pattern) => posix.matchesGlob(manifest, pattern))) {
      dirs.add(join(cwd, dir));
    }
  }
  for (const dir of [...dirs].sort()) {
    const workspace = await readPackageJsonOrRecord(dir, invalid);
    if (workspace)
      yield { name: workspace.name ?? toRelPosix(cwd, dir), dir, pkg: workspace, depth: 1 };
  }
}

/** Discover skills in direct dependencies and transitive `npm:` targets declared in `package.json` `skills` fields. */
async function discoverNodeModuleSkills(
  cwd: string,
  { recursive, lockedDependencies, frozenLockfile }: SyncOptions
): Promise<{
  skills: PackageSkill[];
  remote: FieldRemoteRequest[];
  warnings: Diagnostic[];
  errors: Diagnostic[];
  /** An unreadable manifest or missing contributor package can hide transitive skills. */
  incomplete: boolean;
}> {
  const warnings: Diagnostic[] = [];
  const errors: Diagnostic[] = [];
  const invalidManifests = new Map<string, Diagnostic>();
  let missingDevPackage = false;
  const remoteByKey = new Map<string, FieldRemoteRequest>();

  const rootManifest = await readRootPackageJson(cwd);
  if (!rootManifest.pkg) {
    if (rootManifest.error) errors.push(rootManifest.error);
    return { skills: [], remote: [], warnings, errors, incomplete: false };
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

  const projects = [{ name: '.', dir: cwd, pkg: rootPkg, depth: 0 }];
  if (recursive) {
    for await (const project of findWorkspacePackages(cwd, rootPkg, invalidManifests)) {
      projects.push(project);
    }
  }

  const declarers: Array<{ name: string; dir: string; depth: number }> = [];
  for (const project of projects) {
    const installedPackages = [...dependencyNames(project.pkg)].flatMap((name) => {
      const dir = findInstalledPackage(project.dir, name);
      return dir ? [{ name, dir }] : [];
    });
    const shipped = await Promise.all(
      installedPackages.map((pkg) =>
        discoverPackageSkills(pkg.dir, pkg.name, project.depth, invalidManifests)
      )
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

    // Project `skills` field errors fail; dependency field errors only warn.
    const problems = declarer.name === '.' ? errors : warnings;
    const pkg =
      declarer.name === '.'
        ? rootPkg
        : await readPackageJsonOrRecord(declarer.dir, invalidManifests);

    const fields =
      declarer.dir === cwd ? (['skills', 'devSkills'] as const) : (['skills'] as const);

    const remote: RemoteSkillsRequest[] = [];
    const npm: Array<{ package: string; skills: string[]; optional: boolean }> = [];

    for (const field of fields) {
      const entries = pkg?.[field];

      if (entries === undefined) continue;

      if (!Array.isArray(entries)) {
        if (field === 'devSkills') errors.push(diagnostics.SKILLS_PACKAGE_DEV_SKILLS_NOT_ARRAY());
        else if (problems === errors) errors.push(diagnostics.SKILLS_PACKAGE_SKILLS_NOT_ARRAY());
        continue;
      }

      const requests = parseSkillsField(entries, declarer.name, field);
      problems.push(...requests.errors);

      remote.push(...requests.remote);
      for (const request of requests.npm) npm.push({ ...request, optional: field === 'devSkills' });
    }

    for (const request of remote) {
      const { url, ref, subpath } = request.parsed;
      const key = JSON.stringify([url, ref, subpath, request.skills]);
      const existing = remoteByKey.get(key);
      if (existing) {
        if (!existing.declarers.includes(declarer.name)) existing.declarers.push(declarer.name);
      } else {
        remoteByKey.set(key, { ...request, via: declarer.name, declarers: [declarer.name] });
      }
    }

    for (const request of npm) {
      const targetDir = findInstalledPackage(realDir, request.package);
      if (!targetDir) {
        if (request.optional) missingDevPackage = true;
        (request.optional ? warnings : problems).push(
          diagnostics.SKILLS_PACKAGE_SKILLS_UNRESOLVED_NPM({
            declarer: declarer.name,
            pkg: request.package,
          })
        );
        continue;
      }
      const found = await discoverPackageSkills(
        targetDir,
        request.package,
        declarer.depth,
        invalidManifests
      );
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

  // A lock written by sync -r may include dependencies declared only in workspaces.
  const missing = lockedDependencies && new Map(lockedDependencies);
  if (missing) {
    for (const skill of skills) missing.delete(skill.name);
  }
  if (missing?.size) {
    const sources = new Set(missing.values());
    const unresolved = new Map<string, string>();
    const scanned = new Set<string>();
    for await (const project of findWorkspacePackages(cwd, rootPkg, invalidManifests)) {
      for (const name of dependencyNames(project.pkg)) {
        if (!sources.has(name)) continue;
        const dir = findInstalledPackage(project.dir, name);
        if (!dir) {
          unresolved.set(name, project.name);
          continue;
        }
        const realDir = await realpath(dir).catch(() => dir);
        if (scanned.has(realDir)) continue;
        scanned.add(realDir);
        const found = await discoverPackageSkills(dir, name, project.depth, invalidManifests);
        await addUniqueSkills(found.filter((skill) => missing.get(skill.name) === name));
      }
    }

    // Another workspace may provide a dependency missing here. Only report unresolved skills.
    if (unresolved.size || invalidManifests.size) {
      for (const skill of skills) missing.delete(skill.name);
      for (const pkg of new Set(missing.values())) {
        const declarer = unresolved.get(pkg);
        if (declarer !== undefined) {
          errors.push(diagnostics.SKILLS_PACKAGE_SKILLS_UNRESOLVED_NPM({ declarer, pkg }));
        }
      }
      if (frozenLockfile && missing.size) errors.push(...invalidManifests.values());
    }
  }

  warnings.push(...invalidManifests.values());
  return {
    skills,
    remote: [...remoteByKey.values()],
    warnings,
    errors,
    incomplete: invalidManifests.size > 0 || missingDevPackage,
  };
}

async function matchesSyncHash(destPath: string, entry?: LocalSkillLockEntry): Promise<boolean> {
  if (!entry?.computedHash && !entry?.eveHash) return false;
  const hash = await computeSkillFolderHash(destPath).catch(() => undefined);
  return hash !== undefined && (hash === entry.computedHash || hash === entry.eveHash);
}

/** Return why `dest` is foreign, or `null` if sync owns it. Verifies hash for non-ASCII dirs (formerly `unnamed-skill`). */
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

/** Keep non-dot agent dirs (`skills`, `data/skills`, `agent/skills`) unless unmodified from what sync wrote (#1771). */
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

/** Delete stale sync-owned paths (or preview relative POSIX paths when `apply` is false); returns names skipped due to concurrent lock edits. */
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
    // Skip if the lock entry changed while awaiting confirmation.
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
        // Remove under file lock so concurrent lock additions are not overwritten.
        await removeSkillFromLocalLock(lockKey, cwd);
      }
      p.log.info(`Removed ${pc.cyan(name)} ${pc.dim('(no longer provided by a dependency)')}`);
    }
  }

  return { paths, skipped };
}

/** Return reason to skip `name` (never shadow `skills add` or foreign paths), or `null`. */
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

function failOnFrozenLock(changes: string[]): boolean {
  if (changes.length === 0) return false;
  p.log.error(frozenLockfileError(changes));
  process.exitCode = 1;
  return true;
}

export async function runSync(_args: string[], options: SyncOptions = {}): Promise<void> {
  if (!isInClackFlow()) return withClackWarnings(() => runSync(_args, options));
  const cwd = process.cwd();
  const canonicalPathFor = (name: string) => getCanonicalPath(name, { cwd });
  const installPathFor = (name: string, agent: AgentType) => getInstallPath(name, agent, { cwd });

  const agentResult = await detectAgent();
  console.log();
  if (agentResult.isAgent) {
    options.yes = true;
    agentDetectedNote(agentResult.agent.name, 'installing');
  } else {
    p.intro(pc.bgCyan(pc.black(' skills sync ')));
  }

  const spinner = p.spinner();
  spinner.start('Scanning node_modules for skills…');
  const discovery = await discoverNodeModuleSkills(cwd, options);

  if (discovery.errors.length > 0) {
    spinner.stop(pc.red('Could not discover skills from package.json'));
    for (const error of discovery.errors) p.log.error(formatError(error));
    const hint = options.lockedDependencies
      ? 'Check package.json and install any missing dependencies, then retry `skills install`.'
      : 'Fix the package.json error and run sync again.';
    p.outro(pc.red(hint));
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
  const frozen = options.frozenLockfile ?? isCI();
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

  // Collect stale sync-managed skills (removed node_modules or unrequested remote entries); skip if discovery was incomplete.
  let staleSkills: StaleSkill[] = [];
  if (options.cleanup !== false && !discovery.incomplete) {
    const activeDiscoveredNames = new Set(
      discoveredSkills.map((skill) => sanitizeName(skill.name))
    );
    const canonicalBase = getCanonicalSkillsDir(false, cwd);
    const staleLockKeys = new Map<string, string>();
    const nonStaleNames = new Set<string>();

    for (const [key, entry] of Object.entries(localLock.skills)) {
      const stillRequested = filteredRemote.some(
        (request) =>
          requestsLockedSkill(request, key, entry) && remoteAllowsSkill(request, key, options)
      );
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
    if (frozen && failOnFrozenLock(staleReasons)) return;
  }

  const refsBySource = new Map<string, Set<string | undefined>>();
  for (const request of filteredRemote) {
    const source = pipeline.getProjectLockSource(request.parsed);
    const refs = refsBySource.get(source) ?? new Set<string | undefined>();
    refs.add(request.parsed.ref);
    refsBySource.set(source, refs);
  }

  // A filtered lock can contain only part of a pack. Compare the full selection across refs.
  const needsFullSelection = (request: FieldRemoteRequest) =>
    !request.skills.length &&
    refsBySource.get(pipeline.getProjectLockSource(request.parsed))!.size > 1;

  const isCached = (name: string) => existsSync(join(canonicalPathFor(name), 'SKILL.md'));

  /** Skills a partly cached request still needs, or undefined when none of it is cached. */
  const missingSkills = (request: FieldRemoteRequest): string[] | undefined => {
    const matching = Object.entries(localLock.skills).filter(
      ([name, entry]) =>
        requestsLockedSkill(request, name, entry) && remoteAllowsSkill(request, name, options)
    );
    const byCache = Map.groupBy(matching, ([name]) => isCached(name));
    const installed = byCache.get(true);
    if (!installed) return undefined;

    return request.skills.length
      ? request.skills.filter(
          (selector) =>
            !installed.some(([name, entry]) => selectsLockedSkill(selector, name, entry))
        )
      : (byCache.get(false) ?? []).map(([name, entry]) => entry.skillName ?? name);
  };

  const remoteRequests = (options.remote === false ? [] : filteredRemote).flatMap(
    (request): Array<{ request: FieldRemoteRequest; missing?: string[] }> => {
      const missing = missingSkills(request);
      if (!missing || needsFullSelection(request)) return [{ request, missing }];
      // A whole-repo declaration can be partially cached. Fetch just the missing skills.
      return missing.length ? [{ request: { ...request, skills: missing } }] : [];
    }
  );

  const selectedRefs = new Map<string, string | undefined>();
  const conflicts = new Set<string>();
  const checkRef = (request: FieldRemoteRequest, name: string) => {
    const source = pipeline.getProjectLockSource(request.parsed);
    const key = JSON.stringify([source, sanitizeName(name)]);
    if (selectedRefs.has(key) && selectedRefs.get(key) !== request.parsed.ref)
      conflicts.add(source);
    selectedRefs.set(key, request.parsed.ref);
  };

  const cachedRemoteSkills: Array<{ skill: Skill; source: string }> = [];
  if (options.remote !== false) {
    const shippedNames = new Set(discoveredSkills.map((skill) => sanitizeName(skill.name)));
    for (const [name, entry] of Object.entries(localLock.skills)) {
      const cachedRequest = filteredRemote.find(
        (request) =>
          requestsLockedSkill(request, name, entry) && remoteAllowsSkill(request, name, options)
      );
      if (!cachedRequest || !isCached(name)) continue;
      checkRef(cachedRequest, entry.skillName ?? name);
      if (shippedNames.has(sanitizeName(name))) continue;
      const skill = await parseSkillMd(join(canonicalPathFor(name), 'SKILL.md'));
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

  for (const skill of discoveredSkills) {
    p.log.info(`${pc.cyan(skill.name)} ${pc.dim(`from ${skill.packageName}`)}`);
    if (skill.description) p.log.message(pc.dim(`  ${skill.description}`));
  }

  let targetAgents: AgentType[];
  const universalAgents = getUniversalAgents();
  const agentsConfig = options.config?.agents;
  const filterAllowed = <T extends string>(list: T[]): T[] =>
    agentsConfig ? list.filter((agent) => isAgentAllowed(agent, agentsConfig)) : list;
  const detectedType =
    agentResult.isAgent && !options.agent?.length ? getAgentType(agentResult.agent.name) : null;
  const requestedAgents =
    options.agent ?? (agentsConfig?.default?.length ? [...agentsConfig.default] : undefined);

  if (!hasCandidates) {
    targetAgents = [];
  } else if (detectedType) {
    targetAgents = filterAllowed([...new Set([detectedType, ...universalAgents])]);
    if (targetAgents.length === 0) {
      p.log.error(formatError(diagnostics.SKILLS_NO_TARGET_AGENTS()));
      process.exitCode = 1;
      return;
    }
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
    if (installedAgents.length > 1) {
      spinner.stop(
        `Detected ${installedAgents.length} agents: ${formatList(installedAgents.map((agent) => agents[agent].displayName))}`
      );
    } else if (typeof spinner.clear === 'function') {
      spinner.clear();
    } else {
      spinner.stop();
    }

    if (installedAgents.length === 0 && options.yes) {
      targetAgents = filterAllowed(universalAgents);
      p.log.info('Installing to universal agents');
    } else if (installedAgents.length === 1 || options.yes) {
      targetAgents = [...new Set([...installedAgents, ...filterAllowed(universalAgents)])];
    } else {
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

  // Conflict order: direct dep > transitive; same-depth collision installs neither; never shadow `skills add` or foreign paths.
  const lockBySanitizedName = new Map(
    Object.entries(localLock.skills).map(([key, entry]) => [sanitizeName(key), entry])
  );
  const toInstall: PackageSkill[] = [];
  for (const [name, allForName] of Map.groupBy(discoveredSkills, (skill) =>
    sanitizeName(skill.name)
  )) {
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
      // Skipping every workspace copy would bypass the frozen checks on toInstall.
      if (
        frozen &&
        options.lockedDependencies &&
        winners.some((skill) => skill.depth > 0 && !skill.via)
      ) {
        failOnFrozenLock([`${name} is provided by multiple workspace copies`]);
        return;
      }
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
  for (const { request } of remoteRequests) {
    summaryLines.push(
      `${pc.cyan(pipeline.getProjectLockSource(request.parsed))} ${pc.dim(`← ${request.via} (remote)`)}`
    );
  }
  for (const cached of cachedToInstall) {
    const agentNames = formatList(cached.agents.map((agent) => agents[agent].displayName));
    summaryLines.push(
      `${pc.cyan(cached.skill.name)} ${pc.dim(`← ${cached.source} (cached), ${useCopyMode ? 'copy' : 'link'} to ${agentNames}`)}`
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
        await recordPlannedDest(installPathFor(cached.skill.name, agent), useCopyMode);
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

  const remoteFetches = remoteRequests.flatMap(({ request, missing }) => {
    const lockEntries = frozen
      ? Object.entries(localLock.skills).filter(([name, entry]) =>
          requestsLockedSkill(request, name, entry)
        )
      : [];
    const allLocked =
      lockEntries.length > 0 &&
      request.skills.every((selector) =>
        lockEntries.some(([name, entry]) => selectsLockedSkill(selector, name, entry))
      );
    const toFetchList = allLocked
      ? [...Map.groupBy(lockEntries, ([, entry]) => entry.commit)].map(([commit, entries]) => ({
          ...request,
          parsed: { ...request.parsed, ref: commit ?? request.parsed.ref },
          skills: entries.map(([name, entry]) => entry.skillName ?? name),
        }))
      : [request];
    return toFetchList.map((toFetch) => {
      const skills =
        missing && toFetch.skills.length
          ? toFetch.skills.filter((name) => missing.includes(name))
          : (missing ?? toFetch.skills);
      return { request, toFetch, skills, cached: missing !== undefined && !skills.length };
    });
  });

  const fetchedRemoteSources = await pipeline.fetchSources(
    remoteFetches.map(({ toFetch }) => toFetch)
  );

  const wholePacks = new Map<FieldRemoteRequest, Set<string>>();
  let failedRefCheck = false;
  for (const [index, { request, toFetch }] of remoteFetches.entries()) {
    const fetched = fetchedRemoteSources[index]!;
    const source = pipeline.getProjectLockSource(request.parsed);
    if (refsBySource.get(source)!.size < 2) continue;
    if (!fetched.resolved) {
      p.log.error(`Failed to check refs for ${pc.cyan(source)}: ${fetched.error}`);
      failedRefCheck = true;
      continue;
    }
    const skills = fetched.resolved.skills;
    for (const skill of filterSkills(skills, toFetch.skills)) {
      const name = sanitizeName(skill.name);
      if (remoteAllowsSkill(request, name, options)) checkRef(request, name);
    }
    if (!needsFullSelection(request)) continue;

    // A frozen pack can span commits. Only names common to every snapshot
    // belong to the whole pack in addition to the explicitly locked names.
    const names = new Set(
      skills
        .filter((skill) => !isInternalSkill(skill.metadata) || shouldInstallInternalSkills())
        .map((skill) => sanitizeName(skill.name))
    );
    const previous = wholePacks.get(request);
    wholePacks.set(request, previous ? previous.intersection(names) : names);
  }
  for (const [request, names] of wholePacks) {
    for (const name of names) {
      if (remoteAllowsSkill(request, name, options)) checkRef(request, name);
    }
  }
  if (failedRefCheck || conflicts.size) {
    await Promise.all(fetchedRemoteSources.map(pipeline.releaseSource));
    for (const source of conflicts)
      p.log.error(formatError(diagnostics.SKILLS_PACKAGE_SKILLS_REF_CONFLICT({ source })));
    process.exitCode = 1;
    return;
  }

  const { skipped: skippedStale } = await processStaleSkills(cwd, staleSkills, localLock, true);
  if (!hasInstalls) {
    await syncGitignore({ dryRun: false });
    p.outro(pc.green('Done!'));
    return;
  }

  // Re-read lock after confirmation/cleanup to pick up concurrent edits.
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

  // Serialize agents sharing a base dir to prevent concurrent path races.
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
          mode: useCopyMode ? 'copy' : 'symlink',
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

      // Agents that rewrite SKILL.md require copies instead of symlinks.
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
              createMissingAgentRoot: mode === 'copy',
              canonicalAlreadyPrepared,
            });
            recordInstallResult(skill.name, skill.packageName, agent, result);
          });

        if (mode === 'copy') {
          tasks.push(installBucketed(standardAgents, false));
        } else {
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

  const claimedSkillNames = new Set(discoveredSkills.map((skill) => sanitizeName(skill.name)));
  const remoteInstalledNames: string[] = [];

  for (const [index, { request, skills, cached }] of remoteFetches.entries()) {
    if (cached) {
      await pipeline.releaseSource(fetchedRemoteSources[index]!);
      continue;
    }
    const label = pipeline.getProjectLockSource(request.parsed);
    const select = async (skills: Skill[], resolved: pipeline.ResolvedSkills): Promise<Skill[]> => {
      const selected: Skill[] = [];
      for (const found of skills) {
        const baseName = sanitizeName(found.name);
        if (!remoteAllowsSkill(request, baseName, options)) continue;

        const renamedMatch = Object.entries(localLock.skills).find(
          ([, entry]) =>
            entry.skillName !== undefined &&
            sanitizeName(entry.skillName) === baseName &&
            isFromRequest(entry, request)
        );
        const skill = renamedMatch ? pipeline.renameSkill(found, renamedMatch[0]) : found;
        const sanitizedName = sanitizeName(skill.name);
        const lockEntry = findLockEntry(localLock, sanitizedName);
        const blocked = await blockedReason(sanitizedName, targetAgents, lockEntry, cwd);
        const staleConflict = skippedStale.has(sanitizedName)
          ? 'ownership changed while waiting for confirmation'
          : null;
        const skipReason = claimedSkillNames.has(sanitizedName)
          ? 'another source in this sync provides it'
          : (blocked ?? staleConflict);

        if (skipReason) {
          p.log.warn(`Skipped ${pc.cyan(sanitizedName)} from ${label}: ${skipReason}`);
        } else {
          claimedSkillNames.add(sanitizedName);
          selected.push(pipeline.withLockedScope(resolved, skill, lockEntry));
        }
      }
      return selected;
    };

    const outcome = await pipeline.installFromSource(fetchedRemoteSources[index]!, {
      skills,
      agents: targetAgents,
      resolveVia: () => request.via,
      ...(useCopyMode && { installMode: 'copy' as const }),
      ...(frozen && { frozenLock: localLock }),
      select,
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

  await syncGitignore({
    dryRun: false,
    extraActiveSkills: [...successfulSkillNames, ...remoteInstalledNames],
  });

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
  // Map bare `--gitignore` to `--gitignore=always`; last gitignore flag wins.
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

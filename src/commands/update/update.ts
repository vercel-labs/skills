import { constants, existsSync, lstatSync, readdirSync, realpathSync, type Dirent } from 'fs';
import { access } from 'fs/promises';
import { basename, dirname, join, relative, sep } from 'path';
import * as p from '@clack/prompts';

import {
  readSkillLock,
  getGitHubToken,
  getSkillLockPath,
  addSkillToLock,
  type SkillLockEntry,
} from '../../lock/global.ts';
import {
  computeSkillFolderHash,
  getLocalLockPath,
  readLocalLock,
  getLockedSkillState,
  addSkillToLocalLock,
  addSkillsToLocalLock,
  pinLocalSkillCommits,
  readLocalLockForPinning,
  type LocalSkillLockEntry,
} from '../../lock/local.ts';
import {
  formatSourceInput,
  buildUpdateInstallSource,
  buildLocalUpdateSource,
  buildLocalCloneSource,
  buildGitHubCompareUrl,
  matchesUpdateSource,
  shouldUseFullDepthForUpdate,
  lockedSubpathForUpdate,
} from './source.ts';
import {
  cloneRepo,
  cleanupTempDir,
  getGitTreeHash,
  getHeadCommit,
  getRemoteHeadCommit,
} from '../../sources/git.ts';
import {
  discoverSkills,
  filterSkills,
  isInternalSkill,
  isSubpathSafe,
  parseSkillMd,
} from '../../skills/discovery.ts';
import { findSkillsDirPlugin } from '../../skills/plugin-manifest.ts';
import {
  fetchRepoTree,
  findSkillMdPaths,
  getSkillFolderHashFromTree,
  type RepoTree,
} from '../../sources/blob.ts';
import { httpConcurrency, mapConcurrent } from '../../utils/concurrency.ts';
import { parseSource } from '../../sources/parser.ts';
import {
  buildInstallTargets,
  defaultInstallMode,
  nonInteractiveTargetAgents,
  skipAgentsWithoutGlobalDir,
  type InstallTarget,
} from '../add/targets.ts';
import {
  downloadSkillPath,
  findPluginDestinationConflict,
  lockedPluginFields,
  renameSkill,
  sourceSkillHash,
  fetchSource,
  fetchSources,
  installFetched,
  installToTargets,
  recordGlobalWellKnownLock,
  recordProjectLock,
  releaseSource,
  type InstallPlacement,
  type PluginLockFields,
  type ResolvedSkills,
  type TargetInstallResult,
} from '../add/pipeline.ts';
import {
  confirmFlaggedSkill,
  findFlaggedAudits,
  type FlaggedSkillAudit,
} from '../../security/audit.ts';
import {
  resolveSkillLocations,
  resolveTreeSkillPath,
  type DiscoveredSkillLocation,
  type SkillLocationResolution,
} from './relocation.ts';
import {
  getCanonicalPath,
  getInstallPath,
  getSkillInstallUnit,
  isSkillInstalled,
  listInstalledSkills,
} from '../../agents/installer.ts';
import { shortenPath } from '../../ui/format.ts';
import { verifyCliArgs } from '../args.ts';
import {
  wellKnownProvider,
  computeWellKnownSkillDigest,
  wellKnownEntrySourceUrl,
} from '../../sources/wellknown.ts';
import { diagnostics, warn, withWarnings } from '../../diagnostics.ts';
import { removeCommand } from '../remove.ts';
import { sanitizeMetadata, sanitizeName } from '../../skills/sanitize.ts';
import { track } from '../../utils/telemetry.ts';
import {
  AGENT_PROJECT_SKILL_DIRS,
  agents,
  getEveSubagents,
  isUniversalAgent,
} from '../../agents/definitions.ts';
import type { AgentType, ParsedSource, Skill } from '../../types.ts';
import type { SkillsConfig } from '../../api/types.ts';
import { BOLD, CLEAR_LINE, DIM, RESET, TEXT } from '../../ui/color.ts';
import { pruneSkipReason, type PruneLockEntry } from './prune.ts';

type AnyLockEntry = SkillLockEntry | LocalSkillLockEntry;
type LockMap<V = AnyLockEntry> = Record<string, V>;
type FetchedSource = Awaited<ReturnType<typeof fetchSources>>[number];
type PlacementResolver = (
  name: string | undefined,
  subagents?: string[],
  installMode?: 'copy',
  targetNames?: Readonly<Record<string, string>>
) => Promise<InstallPlacement>;
type LockedItem<E = AnyLockEntry> = { name: string; entry: E };
type LegacyProjectSkill = LockedItem<LocalSkillLockEntry> & { source: string };
type UpdateCounts = { successCount: number; failCount: number };
type InstallOutcome = { ok: boolean; failed: string[]; error?: string };

interface UpdateContext {
  isGlobal: boolean;
  options: UpdateCheckOptions;
  counts: UpdateCounts;
  onDisk: Set<string>;
  placementFor: PlacementResolver;
  locks: LockMap;
}

interface ClonedSourceContext {
  tempDir: string;
  firstEntry: AnyLockEntry;
  source: string;
  discovered: Skill[];
  locations: DiscoveredSkillLocation[];
  resolution: SkillLocationResolution;
  cloneSource?: string;
  commit?: string;
}

/** The network half of a source check; `tempDir` is the caller's to clean up. */
type SourceCheckout =
  | { kind: 'tree'; tree: RepoTree; treePaths: Set<string> }
  | { kind: 'clone'; tempDir: string; note?: string; cloneSource?: string }
  | { kind: 'unchanged' }
  | { kind: 'error'; reason: 'missing-source-url' | 'fetch-failed' };

/** A locked direct download (raw SKILL.md, archive, Notion) and the hash it was installed at. */
interface DownloadUpdateItem {
  /** Installed name (the lock key). */
  name: string;
  entry: AnyLockEntry;
  hash: string;
}

type RecordDownloadUpdate = (
  item: DownloadUpdateItem,
  skillPath: string,
  hash: string,
  pluginFields: PluginLockFields
) => Promise<void>;

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const MAX_NEW_SKILL_NAMES = 5;

function logDim(message: string): void {
  console.log(`${DIM}${message}${RESET}`);
}

function logText(message: string): void {
  console.log(`${TEXT}${message}${RESET}`);
}

function printFetching(sourceCount: number): void {
  if (sourceCount === 0) return;
  logDim(`Fetching ${sourceCount} source${sourceCount === 1 ? '' : 's'}…`);
}

function printCheckingSource(source: string): void {
  process.stdout.write(`${CLEAR_LINE}${DIM}Checking skills from source: ${source}${RESET}\n`);
}

function isGitSourceType(sourceType: string): boolean {
  return sourceType === 'github' || sourceType === 'gitlab' || sourceType === 'git';
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** The name a lock item's skill has in its source. */
function sourceNameOf(item: { name: string; skillName?: string }): string {
  return item.skillName ?? item.name;
}

/** `skill` as the lock item installed it: under the item's name when it was renamed. */
function asLockedSkill<T extends Skill>(skill: T, name: string, skillName?: string): T {
  return skillName ? renameSkill(skill, name) : skill;
}

function warnSkillSkipped(name: string, reason: string): void {
  warn(diagnostics.SKILLS_SKILL_SKIPPED({ path: sanitizeMetadata(name), reason }));
}

function subagentsOf(entry: AnyLockEntry, isGlobal: boolean): string[] | undefined {
  return !isGlobal && 'subagents' in entry ? entry.subagents : undefined;
}

function trackedGitSourceKey(entry: AnyLockEntry): string {
  return `${entry.sourceType}\n${entry.sourceUrl || entry.source}\n${entry.ref ?? ''}`;
}

function appendToMapList<T>(map: Map<string, T[]>, key: string, value: T): void {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function addToMapSet(map: Map<string, Set<string>>, key: string, value: string): void {
  const existing = map.get(key);
  if (existing) {
    existing.add(value);
  } else {
    map.set(key, new Set([value]));
  }
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    appendToMapList(grouped, keyOf(item), item);
  }
  return grouped;
}

function countNormalizedSkillNames(skills: Skill[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const skill of skills) {
    const key = sanitizeName(skill.name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** Repo-relative `SKILL.md` path, with forward slashes, as the lock records it. */
function repoSkillMdPath(root: string, skillDir: string, skillMdFile = 'SKILL.md'): string {
  return join(relative(root, skillDir), skillMdFile).split(sep).join('/');
}

function cloneSkillLocations(tempDir: string, skills: Skill[]): DiscoveredSkillLocation[] {
  return skills.map((skill) => ({
    name: skill.name,
    skillPath: repoSkillMdPath(tempDir, skill.path, skill.skillMdFile),
  }));
}

function targetOutcome(results: TargetInstallResult[]): { ok: boolean; failed: string[] } {
  return {
    ok: results.some((result) => result.success),
    failed: results
      .filter((result) => !result.success)
      .map((result) => `${result.agent}: ${result.error}`),
  };
}

async function readScopeLock(isGlobal: boolean): Promise<LockMap> {
  return isGlobal ? (await readSkillLock()).skills : (await readLocalLock()).skills;
}

/** Skills present on disk in a scope; a locked skill missing here is reinstalled. */
async function installedSkillNames(isGlobal: boolean): Promise<Set<string>> {
  return new Set((await listInstalledSkills({ global: isGlobal })).map((skill) => skill.name));
}

function withTempDir<T>(tempDir: string, action: () => Promise<T>): Promise<T> {
  return action().finally(() => cleanupTempDir(tempDir));
}

/** Returns the resolved path, `''` on ENOENT, or `null` when it cannot be inspected. */
function tryRealpathSync(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch (error) {
    return isEnoent(error) ? '' : null;
  }
}

function isWithinRoot(realRoot: string, resolvedPath: string): boolean {
  const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  return resolvedPath === realRoot || resolvedPath.startsWith(prefix);
}

function isRealpathWithin(realRoot: string, targetPath: string): boolean {
  const resolved = tryRealpathSync(targetPath);
  return Boolean(resolved) && isWithinRoot(realRoot, resolved!);
}

/** Whether a skill directory and its SKILL.md both resolve inside the clone. */
function isSkillWithin(realRoot: string, skillDir: string, skillMdFile = 'SKILL.md'): boolean {
  return (
    isRealpathWithin(realRoot, skillDir) && isRealpathWithin(realRoot, join(skillDir, skillMdFile))
  );
}

function isPathOccupied(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch (error) {
    return !isEnoent(error);
  }
}

/** Whether a locked skill (including any pinned plugin target dirs) is present on disk. */
async function isLockedSkillOnDisk(
  skillName: string,
  entry: Pick<AnyLockEntry, 'targetNames' | 'installMode'>,
  global: boolean,
  onDisk: ReadonlySet<string>
): Promise<boolean> {
  if (onDisk.has(skillName)) return true;
  const targets = Object.entries(entry.targetNames ?? {});
  if (targets.length === 0) return false;
  for (const [agent, dest] of targets) {
    const agentType = agent as AgentType;
    if (!(agentType in agents)) return false;
    const existsAtAgent = await isSkillInstalled(dest, agentType, { global });
    if (existsAtAgent) continue;
    if (entry.installMode !== 'copy') {
      try {
        if (existsSync(getCanonicalPath(dest, { global, agent: agentType }))) continue;
      } catch {
        // Fall through to false
      }
    }
    return false;
  }
  return true;
}

function applyPluginLockFields<
  T extends { targetNames?: Record<string, string>; pluginHash?: string },
>(entry: T, fields: PluginLockFields): T {
  const next = { ...entry };
  if (fields.targetNames) next.targetNames = fields.targetNames;
  else delete next.targetNames;
  if (fields.pluginHash) next.pluginHash = fields.pluginHash;
  else delete next.pluginHash;
  return next;
}

async function hasPluginHashChanged(
  pluginRoot: string | undefined,
  expectedHash: string | undefined
): Promise<boolean> {
  if (expectedHash === undefined) return false;
  if (!pluginRoot) return true;
  const actualHash = await computeSkillFolderHash(pluginRoot).catch(() => null);
  return actualHash !== expectedHash;
}

/**
 * Persist and enforce per-target installation destinations during updates.
 *
 * - Explicit renames (`skill.renamedFrom`) always keep their chosen name.
 * - Persisted plugin destinations stay pinned unless a migration is approved.
 * - Migrating into another source's locked skill or an existing unrelated
 *   directory on disk requires explicit interactive confirmation (and is
 *   refused in non-interactive mode or with `--yes`).
 */
async function enforceUpdateDestinations(
  skill: Skill,
  ctx: {
    lockKey: string;
    entry: AnyLockEntry;
    allLocks: LockMap;
    placement: InstallPlacement;
    options: UpdateCheckOptions;
  }
): Promise<{ ok: true; skill: Skill } | { ok: false; reason: string }> {
  if (skill.renamedFrom) return { ok: true, skill };

  const lockedTargets: Record<string, string | null> = {};
  let hasLockedOverride = false;
  const cwd = ctx.placement.cwd || process.cwd();
  const global = ctx.placement.global;

  for (const target of ctx.placement.targets) {
    const { agent, subagent } = target;
    const upstreamUnit = getSkillInstallUnit(skill, agent);
    if (!upstreamUnit.plugin) continue;

    const upstreamDest = sanitizeName(upstreamUnit.name);
    const persistedPluginDest = ctx.entry.targetNames?.[agent]
      ? sanitizeName(ctx.entry.targetNames[agent])
      : undefined;
    if (persistedPluginDest !== undefined && upstreamDest === persistedPluginDest) continue;

    const expectedDest = persistedPluginDest ?? sanitizeName(ctx.lockKey);
    if (upstreamDest !== expectedDest) {
      const conflict = findPluginDestinationConflict(upstreamDest, {
        lockKey: ctx.lockKey,
        entry: ctx.entry,
        allLocks: ctx.allLocks,
        agent,
        subagent,
        mode: ctx.placement.mode,
        global,
        cwd,
      });
      if (conflict) {
        const conflictDetail = conflict.lockedBy
          ? `already owned by "${sanitizeMetadata(conflict.lockedBy.name)}" (${sanitizeMetadata(conflict.lockedBy.source)})`
          : `already exists at ${shortenPath(conflict.existingPath!, cwd)}`;
        const reason = `upstream plugin name "${sanitizeMetadata(upstreamDest)}" for ${agents[agent].displayName} conflicts with a destination that is ${conflictDetail}`;

        // Require explicit interactive confirmation before overwriting another
        // source's or unrelated existing directory. Never auto-approve with --yes.
        if (Boolean(process.stdin.isTTY) && !ctx.options.yes) {
          const confirmed = await p.confirm({
            message: `Updating ${sanitizeMetadata(ctx.lockKey)} wants to install plugin "${sanitizeMetadata(upstreamDest)}" for ${agents[agent].displayName}, which is ${conflictDetail}. Overwrite it?`,
            initialValue: false,
          });
          if (confirmed === true) {
            lockedTargets[agent] = upstreamDest;
            hasLockedOverride = true;
            continue;
          }
        }
        return { ok: false, reason };
      }
    }

    // Preserve the persisted destination (or plain-skill unit) instead of
    // letting upstream silently move or escalate the install unit.
    lockedTargets[agent] = persistedPluginDest ?? null;
    hasLockedOverride = true;
  }

  return { ok: true, skill: hasLockedOverride ? { ...skill, lockedTargets } : skill };
}

/** Resolve the nearest existing parent before writing into a project. */
function hasProjectParent(targetPath: string, projectRoot: string): boolean {
  for (let parent = dirname(targetPath); ; parent = dirname(parent)) {
    const resolved = tryRealpathSync(parent);
    if (resolved) return isWithinRoot(projectRoot, resolved);
    // A dangling symlink must not be treated as an absent directory.
    if (resolved === null || isPathOccupied(parent) || dirname(parent) === parent) return false;
  }
}

/**
 * Return the resolved path of `targetPath` when it exists and, in project scope
 * (`projectRoot` given), both `targetPath` and its parent stay strictly inside
 * `projectRoot`.
 */
function resolveContainedPath(targetPath: string, projectRoot?: string): string | null {
  const realTarget = tryRealpathSync(targetPath);
  if (!realTarget) return null;
  if (!projectRoot) return realTarget;
  const realParent = tryRealpathSync(dirname(targetPath));
  const isChild = (p: string) => p !== projectRoot && isWithinRoot(projectRoot, p);
  return realParent && isChild(realParent) && isChild(realTarget) ? realTarget : null;
}

function findSkillMdFileSync(dir: string): string | null {
  const exact = join(dir, 'SKILL.md');
  if (existsSync(exact)) return exact;
  try {
    const match = readdirSync(dir)
      .filter((name) => name.toLowerCase() === 'skill.md')
      .sort()[0];
    return match ? join(dir, match) : null;
  } catch {
    return null;
  }
}

function findPluginManifestFileSync(dir: string): string | null {
  const manifest = join(dir, '.claude-plugin', 'plugin.json');
  try {
    return lstatSync(manifest).isFile() ? manifest : null;
  } catch {
    return null;
  }
}

/**
 * Return the real path of an existing copied skill (or skills-dir plugin)
 * directory: a non-symlink directory containing a non-symlink `SKILL.md` (or
 * `.claude-plugin/plugin.json` when `isPlugin` is true), contained inside
 * `projectRoot` when checking project scope.
 */
function resolveExistingCopy(path: string, projectRoot?: string, isPlugin = false): string | null {
  try {
    if (!lstatSync(path).isDirectory()) return null;
    const real = resolveContainedPath(path, projectRoot);
    if (!real) return null;
    const markerPath = isPlugin ? findPluginManifestFileSync(real) : findSkillMdFileSync(real);
    if (!markerPath || !lstatSync(markerPath).isFile()) return null;
    if (projectRoot && resolveContainedPath(markerPath, projectRoot) === null) return null;
    return real;
  } catch {
    return null;
  }
}

function hasEveSkill(name: string, subagent: string | undefined, projectRoot: string): boolean {
  const path = getInstallPath(name, 'eve', { global: false, eveSubagent: subagent });
  if (resolveExistingCopy(path, projectRoot) !== null) return true;
  const flatPath = `${path}.md`;
  try {
    return lstatSync(flatPath).isFile() && resolveContainedPath(flatPath, projectRoot) !== null;
  } catch {
    return false;
  }
}

function hasCanonicalInstall(
  name: string,
  global: boolean,
  projectRoot?: string,
  isPlugin = false
): boolean {
  const canonicalPath = getCanonicalPath(name, { global });
  if (!existsSync(canonicalPath)) return false;
  const markerPath = isPlugin
    ? findPluginManifestFileSync(canonicalPath)
    : findSkillMdFileSync(canonicalPath);
  if (!markerPath || !existsSync(markerPath)) return false;
  if (global) return true;
  return (
    Boolean(projectRoot) &&
    resolveContainedPath(canonicalPath, projectRoot) !== null &&
    resolveContainedPath(markerPath, projectRoot) !== null
  );
}

/**
 * Agent folders that hold a real copy of `name` (deduplicated by real path),
 * including Eve's root or recorded subagent folders in project scope and any
 * persisted skills-dir plugin destinations in `targetNames`.
 */
function existingCopies(
  name: string,
  global: boolean,
  eveTargets: InstallTarget[] | undefined,
  projectRoot?: string,
  targetNames?: Readonly<Record<string, string>>
): InstallTarget[] {
  if (!global && !projectRoot) return [];
  const seen = new Set<string>();
  const targets: InstallTarget[] = [];
  for (const agent of Object.keys(agents) as AgentType[]) {
    if (agent === 'eve') continue;
    if (global && agents[agent].globalSkillsDir === undefined) continue;
    const pluginDest = targetNames?.[agent];
    const installName = pluginDest ?? name;
    const real = resolveExistingCopy(
      getInstallPath(installName, agent, { global }),
      projectRoot,
      pluginDest !== undefined
    );
    if (!real || seen.has(real)) continue;
    seen.add(real);
    targets.push({ agent });
  }
  if (projectRoot) {
    if (eveTargets) {
      if (
        targets.length > 0 ||
        eveTargets.some((t) => hasEveSkill(name, t.subagent, projectRoot))
      ) {
        targets.push(...eveTargets);
      }
    } else if (hasEveSkill(name, undefined, projectRoot)) {
      targets.push({ agent: 'eve' });
    }
  }
  return targets;
}

/**
 * Where an updated skill goes, keyed by its installed name (the lock key). An
 * installed skill is refreshed where it already is: the canonical folder, which
 * its agent links already point at (plus any independent Eve copy or canonical
 * skills-dir plugin folders), or the agent folders that hold a copy. Only a
 * skill missing from disk is placed like `add -y`. Eve fans out over the
 * subagents recorded at install time (`''` is the root agent).
 */
function placementResolver(global: boolean): PlacementResolver {
  let agentsPromise: Promise<AgentType[]> | undefined;
  return async (name, subagents, installMode, targetNames) => {
    const projectRoot = global ? undefined : tryRealpathSync(process.cwd()) || undefined;
    const hasSubagents = !global && !!subagents?.length;
    const eveSubagents = hasSubagents
      ? subagents.map((s) => (s === '' ? undefined : s))
      : [undefined];
    const toTargets = (agentTypes: AgentType[]) => buildInstallTargets(agentTypes, eveSubagents);
    const createMissingAgentRoot = (agent: AgentType) => hasSubagents && agent === 'eve';
    const filterProjectTargets = (
      targets: InstallTarget[],
      mode: InstallPlacement['mode']
    ): InstallTarget[] => {
      if (global || name === undefined) return targets;
      if (!projectRoot) return [];
      return targets.filter((t) => {
        const unitName = targetNames?.[t.agent] ?? name;
        if (
          mode !== 'copy' &&
          !hasProjectParent(
            getCanonicalPath(unitName, { global: false, agent: t.agent, eveSubagent: t.subagent }),
            projectRoot
          )
        ) {
          return false;
        }
        return hasProjectParent(
          getInstallPath(unitName, t.agent, { global: false, eveSubagent: t.subagent }),
          projectRoot
        );
      });
    };

    if (name !== undefined) {
      if (installMode !== 'copy') {
        const canonicalSkill = hasCanonicalInstall(name, global, projectRoot);
        const canonicalPluginAgents: AgentType[] = [];
        for (const [agent, dest] of Object.entries(targetNames ?? {})) {
          const agentType = agent as AgentType;
          if (!(agentType in agents)) continue;
          if (global && agents[agentType].globalSkillsDir === undefined) continue;
          if (hasCanonicalInstall(dest, global, projectRoot, true)) {
            canonicalPluginAgents.push(agentType);
          }
        }
        if (canonicalSkill || canonicalPluginAgents.length > 0) {
          const symlinkAgents: AgentType[] = [];
          if (canonicalSkill) {
            symlinkAgents.push('universal');
            const includeEve =
              hasSubagents ||
              (projectRoot !== undefined && hasEveSkill(name, undefined, projectRoot));
            if (includeEve) symlinkAgents.push('eve');
          }
          for (const agent of canonicalPluginAgents) {
            if (!symlinkAgents.includes(agent)) symlinkAgents.push(agent);
          }
          const targets = filterProjectTargets(toTargets(symlinkAgents), 'symlink');
          return { global, targets, mode: 'symlink', createMissingAgentRoot };
        }
      }
      // Explicit `--copy` and default-copy installs (which omit `installMode` and
      // have no canonical `.agents/skills/<name>` dir) refresh existing copies in place.
      const eveTargets = hasSubagents
        ? filterProjectTargets(toTargets(['eve']), 'copy')
        : undefined;
      const targets = existingCopies(name, global, eveTargets, projectRoot, targetNames);
      if (targets.length > 0) {
        return { global, targets, mode: 'copy', createMissingAgentRoot };
      }
    }

    agentsPromise ??= nonInteractiveTargetAgents(undefined, { preferEve: !global }).then(
      (detected) => skipAgentsWithoutGlobalDir(detected, { global })
    );
    let targetAgents = await agentsPromise;
    if (hasSubagents && !targetAgents.includes('eve')) targetAgents = [...targetAgents, 'eve'];
    const rawTargets = toTargets(targetAgents);
    const mode = installMode ?? defaultInstallMode(rawTargets, global);
    const targets = filterProjectTargets(rawTargets, mode);
    return {
      global,
      targets,
      mode,
      createMissingAgentRoot,
    };
  };
}

/** Print per-target failures and the skill's verdict, updating the running counts. */
function reportInstall(counts: UpdateCounts, name: string, outcome: InstallOutcome): void {
  const safeName = sanitizeMetadata(name);
  for (const failure of outcome.failed) {
    console.log(`  ${DIM}✗ ${failure}${RESET}`);
  }
  if (outcome.ok && !outcome.error) {
    console.log(`  ${TEXT}✓${RESET} Updated ${safeName}`);
    counts.successCount++;
  } else {
    const detail = outcome.error ? `: ${outcome.error}` : '';
    console.log(`  ${DIM}✗ Failed to update ${safeName}${detail}${RESET}`);
    counts.failCount++;
  }
}

async function installFetchedSkill(
  source: FetchedSource,
  name: string,
  skillName: string | undefined,
  placement: InstallPlacement
) {
  logText(`Updating ${sanitizeMetadata(name)}…`);
  return installFetched(source, {
    skills: [skillName ?? name],
    placement,
    select: async (skills) => skills.map((skill) => asLockedSkill(skill, name, skillName)),
  });
}

/**
 * Hold back skills the security audits flag: show the findings and, in an
 * interactive run, ask before installing each one. With --yes, install it.
 */
async function approveFlagged(
  skills: Skill[],
  flagged: Map<Skill, FlaggedSkillAudit>,
  options: UpdateCheckOptions
): Promise<boolean> {
  const prompt = !options.yes && Boolean(process.stdin.isTTY);
  for (const skill of skills) {
    const allowed = await confirmFlaggedSkill(flagged.get(skill), {
      prompt,
      message: (name) => `Install the update for ${name} anyway?`,
      onDecline: (name) => console.log(`  ${DIM}Skipped ${name}${RESET}`),
    });
    if (!allowed) return false;
  }
  return true;
}

function auditSkills(
  sources: Array<{ parsed: ParsedSource; skills: Skill[] }>,
  options: UpdateCheckOptions
): Promise<Map<Skill, FlaggedSkillAudit>> {
  if (options.bypassAudit || sources.length === 0) return Promise.resolve(new Map());
  return findFlaggedAudits(sources);
}

/**
 * Public GitHub lock entries use owner/repo shorthand to preserve the exact
 * skill subpath. Pin that shorthand to github.com so an ambient GH_HOST for a
 * GitHub Enterprise account cannot redirect an existing public installation.
 */
function parseUpdateSource(installUrl: string, sourceType: string): ParsedSource {
  return parseSource(installUrl, sourceType === 'github' ? { githubHost: 'github.com' } : {});
}

// ============================================
// Scope Detection and Prompt
// ============================================

export type UpdateScope = 'project' | 'global' | 'both';

export interface UpdateCheckOptions {
  global?: boolean;
  project?: boolean;
  yes?: boolean;
  prune?: boolean;
  /** Install newly discovered skills from tracked Git sources. */
  discover?: boolean;
  /** Skip skills.sh security audit checks. */
  bypassAudit?: boolean;
  /** Force skills.sh security audit checks (overrides `audit: false` in config). */
  audit?: boolean;
  /** Disable telemetry for this invocation (`--no-telemetry`). */
  noTelemetry?: boolean;
  /** Ignore local and global config files (`--no-config`). */
  noConfig?: boolean;
  /** Resolved CLI config from YAML files and curated env vars. */
  config?: SkillsConfig;
  /** Only look at entries from this lock source. */
  source?: string;
  /** Optional skill name(s) to filter on (positional args) */
  skills?: string[];
  /** Check mode: report each skill that has an update instead of installing it. */
  reportOutdated?: (name: string, compareUrl?: string) => void;
}

export function parseUpdateOptions(args: string[]): UpdateCheckOptions {
  const { values, positionals } = verifyCliArgs(args, {
    global: { type: 'boolean', short: 'g' },
    project: { type: 'boolean', short: 'p' },
    yes: { type: 'boolean', short: 'y' },
    prune: { type: 'boolean' },
    discover: { type: 'boolean' },
    'bypass-audit': { type: 'boolean' },
    audit: { type: 'boolean' },
    'no-telemetry': { type: 'boolean' },
    'no-config': { type: 'boolean' },
    source: { type: 'string', value: 'a skill source', single: true },
  });
  const options: UpdateCheckOptions = {};
  if (values.global) options.global = true;
  if (values.project) options.project = true;
  if (values.yes) options.yes = true;
  if (values.prune) options.prune = true;
  if (values.discover) options.discover = true;
  if (values['bypass-audit']) options.bypassAudit = true;
  if (values.audit) options.audit = true;
  if (values['no-telemetry']) options.noTelemetry = true;
  if (values['no-config']) options.noConfig = true;
  if (values.source) options.source = values.source;
  if (positionals.length > 0) options.skills = positionals;
  return options;
}

/**
 * Check whether the current working directory has project-level skills.
 * Returns true if either:
 * - skills-lock.json exists in cwd, OR
 * - .agents/skills/ contains at least one subdirectory with a SKILL.md
 */
export function hasProjectSkills(cwd?: string): boolean {
  const dir = cwd || process.cwd();
  if (existsSync(join(dir, 'skills-lock.json'))) return true;
  const skillsDir = join(dir, '.agents', 'skills');
  const hasSkillMd = (entry: Dirent) =>
    entry.isDirectory() && existsSync(join(skillsDir, entry.name, 'SKILL.md'));
  try {
    return readdirSync(skillsDir, { withFileTypes: true }).some(hasSkillMd);
  } catch {
    return false;
  }
}

/**
 * Determine the update/check scope via interactive prompt or auto-detection.
 */
export async function resolveUpdateScope(options: UpdateCheckOptions): Promise<UpdateScope> {
  if (options.skills?.length) {
    if (options.global) return 'global';
    if (options.project) return 'project';
    return 'both';
  }
  if (options.global && options.project) return 'both';
  if (options.global) return 'global';
  if (options.project) return 'project';
  if (options.config?.scope) return options.config.scope;

  if (options.yes || !process.stdin.isTTY) {
    return hasProjectSkills() ? 'project' : 'global';
  }

  const scope = await p.select({
    message: 'Update scope',
    options: [
      {
        value: 'project' as UpdateScope,
        label: 'Project',
        hint: 'Update skills in current directory',
      },
      {
        value: 'global' as UpdateScope,
        label: 'Global',
        hint: 'Update skills in home directory',
      },
      {
        value: 'both' as UpdateScope,
        label: 'Both',
        hint: 'Update all skills',
      },
    ],
  });

  if (p.isCancel(scope)) {
    p.cancel('Cancelled');
    process.exit(0);
  }

  return scope as UpdateScope;
}

export function matchesSkillFilter(name: string, filter?: string[]): boolean {
  if (!filter?.length) return true;
  const lower = name.toLowerCase();
  return filter.some((pattern) => pattern.toLowerCase() === lower);
}

export interface SkippedSkill {
  name: string;
  reason: string;
  sourceUrl: string;
  sourceType: string;
  ref?: string;
}

export function getSkipReason(entry: SkillLockEntry): string {
  if (entry.sourceType === 'local') return 'Local path';
  if (entry.sourceType === 'git') return 'Git URL';
  if (entry.sourceType === 'well-known') return 'Well-known skill';
  // Checked first: a migrated pre-v3 entry has no hash but is not a private repo.
  if (!entry.skillPath) return 'No skill path recorded';
  if (!entry.skillFolderHash) return 'Private or deleted repo';
  return 'No version tracking';
}

export function getInstallSource(skill: SkippedSkill): string {
  const url =
    skill.sourceType === 'well-known'
      ? skill.sourceUrl.split('/.well-known/')[0]!
      : skill.sourceUrl;
  return formatSourceInput(url, skill.ref);
}

export function printSkippedSkills(skipped: SkippedSkill[]): void {
  if (skipped.length === 0) return;
  console.log();
  logDim(`${skipped.length} skill(s) cannot be checked automatically:`);
  for (const [source, skills] of groupBy(skipped, getInstallSource)) {
    const names = skills.map((skill) => sanitizeMetadata(skill.name)).join(', ');
    console.log(`  ${TEXT}•${RESET} ${names} ${DIM}(${skills[0]!.reason})${RESET}`);
    console.log(`    ${DIM}To update: ${TEXT}npx skills add ${source} -g -y${RESET}`);
  }
}

function getProjectSkillsForUpdate(
  lockedSkills: LockMap<LocalSkillLockEntry>,
  options: UpdateCheckOptions
): LegacyProjectSkill[] {
  return Object.entries(lockedSkills).flatMap(([name, entry]) => {
    if (entry.sourceType === 'node_modules' || entry.sourceType === 'local') return [];
    if (!matchesSkillFilter(name, options.skills)) return [];
    if (!matchesUpdateSource(entry, options.source)) return [];
    return [{ name, source: entry.sourceUrl || entry.source, entry }];
  });
}

function printPruneTip(): void {
  console.log(
    `  ${DIM}Tip: To remove verified deleted skills, run${RESET} ${TEXT}npx skills update -p --prune${RESET}`
  );
}

export async function promptDeletions(
  source: string,
  deletedSkills: string[],
  isGlobal: boolean,
  options: UpdateCheckOptions,
  lockSkills?: Record<string, PruneLockEntry>,
  currentCheckout?: string
): Promise<void> {
  // Without a lock map the caller already selected the well-known group.
  if (options.source !== undefined && lockSkills) {
    deletedSkills = deletedSkills.filter((name) => {
      const entry = lockSkills[name];
      return (
        entry &&
        matchesUpdateSource(entry, options.source) &&
        matchesSkillFilter(name, options.skills)
      );
    });
  } else if (options.prune && options.skills?.length) {
    deletedSkills = deletedSkills.filter((name) => matchesSkillFilter(name, options.skills));
  }
  if (deletedSkills.length === 0) return;

  console.log();
  console.log(
    `${DIM}Warning:${RESET} The following skills from ${DIM}${source}${RESET} appear to have been deleted upstream:`
  );
  for (const skillName of deletedSkills) {
    console.log(`  ${DIM}•${RESET} ${skillName}`);
  }

  const removeSkill = (name: string, strict = false) => {
    console.log(`${DIM}Removing${RESET} ${strict ? sanitizeMetadata(name) : name}…`);
    return removeCommand([name], {
      yes: true,
      global: isGlobal,
      ...(strict && { failOnAgentError: true }),
    });
  };

  if (options.prune) {
    for (const name of deletedSkills) {
      const reason = await pruneSkipReason(name, isGlobal, lockSkills, currentCheckout);
      if (reason) {
        warnSkillSkipped(name, `cannot prune: ${reason}`);
      } else {
        await removeSkill(name, true);
      }
    }
    return;
  }

  if (options.yes || !process.stdin.isTTY) {
    logDim('Skipping deletion in non-interactive mode.');
    if (!isGlobal && currentCheckout) printPruneTip();
    return;
  }

  const confirmed = await p.confirm({
    message: 'Would you like to remove the local copies of these deleted skills?',
  });

  if (confirmed && !p.isCancel(confirmed)) {
    for (const skillName of deletedSkills) {
      await removeSkill(skillName);
    }
  } else if (!p.isCancel(confirmed) && !isGlobal && currentCheckout) {
    printPruneTip();
  }
}

export async function checkAndPromptForDeletions(
  source: string,
  allLockedForSource: string[],
  lockSkills: Record<string, PruneLockEntry>,
  isGlobal: boolean,
  options: UpdateCheckOptions,
  discovered: DiscoveredSkillLocation[],
  currentCheckout?: string
): Promise<SkillLocationResolution> {
  const resolution = resolveSkillLocations(allLockedForSource, lockSkills, discovered);

  if (resolution.ambiguousSkills.length > 0) {
    console.log();
    console.log(
      `${DIM}Warning:${RESET} Multiple current paths match these skills from ${DIM}${source}${RESET}; skipping them rather than deleting or migrating the wrong skill:`
    );
    for (const name of resolution.ambiguousSkills) {
      console.log(`  ${DIM}•${RESET} ${sanitizeMetadata(name)}`);
    }
  }

  await promptDeletions(
    source,
    resolution.deletedSkills,
    isGlobal,
    options,
    lockSkills,
    currentCheckout
  );
  return resolution;
}

export interface WellKnownUpdateItem {
  /** Installed name (the lock key). */
  name: string;
  /** Name the endpoint publishes the skill under, when installed with `--rename`. */
  skillName?: string;
  digest: string;
  subagents?: string[];
  installMode?: 'copy';
}

export type WellKnownCheckResult =
  | { status: 'error' }
  | { status: 'current'; newSkills: string[] }
  | {
      status: 'changed';
      changedSkills: string[];
      removedSkills: string[];
      newSkills: string[];
    };

export async function checkWellKnownForUpdates(
  baseUrl: string,
  items: WellKnownUpdateItem[],
  lockedNames: ReadonlySet<string> = new Set(items.map(sourceNameOf)),
  namesByArtifactUrl?: ReadonlyMap<string, ReadonlySet<string>>
): Promise<WellKnownCheckResult> {
  const indexResult = await wellKnownProvider
    .fetchIndex(baseUrl, { updateCheck: true })
    .catch(() => null);
  if (!indexResult) return { status: 'error' };

  const byName = new Map(indexResult.entries.map((entry) => [entry.name, entry]));
  const removedSkills: string[] = [];
  const changedSkills: string[] = [];
  const needsContentCheck: WellKnownUpdateItem[] = [];

  for (const item of items) {
    const entry = byName.get(sourceNameOf(item));
    if (!entry) {
      removedSkills.push(item.name);
    } else if (entry.version !== '0.2.0') {
      needsContentCheck.push(item);
    } else if (!item.digest || entry.digest !== item.digest) {
      changedSkills.push(item.name);
    }
  }

  const newSkills = indexResult.entries
    .filter(
      (entry) =>
        !lockedNames.has(entry.name) &&
        !namesByArtifactUrl?.get(wellKnownEntrySourceUrl(entry))?.has(entry.name)
    )
    .map((entry) => entry.name);

  if (needsContentCheck.length > 0) {
    const tracked = new Set(needsContentCheck.map(sourceNameOf));
    // An incomplete download says nothing about upstream changes, so skip the skill.
    const incomplete = new Set<string>();
    const fetchedEntries = await Promise.all(
      indexResult.entries
        .filter((entry) => tracked.has(entry.name))
        .map((entry) =>
          wellKnownProvider.fetchSkillByEntry(entry).catch((error) => {
            if (diagnostics.SKILLS_WELLKNOWN_FILE_FETCH_FAILED.is(error)) {
              incomplete.add(entry.name);
            }
            return null;
          })
        )
    );
    const skills = fetchedEntries.filter(
      (skill): skill is NonNullable<typeof skill> => skill !== null
    );
    if (skills.length === 0) return { status: 'error' };
    const digests = new Map(
      skills.map((skill) => [skill.installName, computeWellKnownSkillDigest(skill)])
    );
    for (const item of needsContentCheck) {
      const sourceName = sourceNameOf(item);
      if (incomplete.has(sourceName)) continue;
      const digest = digests.get(sourceName);
      if (!digest || !item.digest || digest !== item.digest) {
        changedSkills.push(item.name);
      }
    }
  }

  if (changedSkills.length === 0 && removedSkills.length === 0) {
    return { status: 'current', newSkills };
  }
  return { status: 'changed', changedSkills, removedSkills, newSkills };
}

function printNewWellKnownSkills(baseUrl: string, newSkills: string[], isGlobal: boolean): void {
  if (newSkills.length === 0) return;
  const names = newSkills.map(sanitizeMetadata);
  console.log(
    `  ${DIM}${newSkills.length} new skill(s) available from this source:${RESET} ${names.join(', ')}`
  );
  console.log(
    `    ${DIM}To install: ${TEXT}npx skills add ${baseUrl} --skill ${names.join(' ')}${isGlobal ? ' -g' : ''}${RESET}`
  );
}

export async function processWellKnownUpdates(
  groups: Map<string, WellKnownUpdateItem[]>,
  isGlobal: boolean,
  options: UpdateCheckOptions,
  lockedSkills: LockMap = {}
): Promise<{ successCount: number; failCount: number; changed: boolean }> {
  const counts = { successCount: 0, failCount: 0 };
  let changed = false;
  if (groups.size === 0) return { ...counts, changed };

  const entries = [...groups];
  const collectionKey = (url: string) => {
    const parsed = URL.parse(url);
    return parsed ? parsed.origin + parsed.pathname.replace(/\/$/, '') : url;
  };
  const lockedNames = new Map<string, Set<string>>();
  const namesByArtifactUrl = new Map<string, Set<string>>();
  for (const [name, entry] of Object.entries(lockedSkills)) {
    if (entry?.sourceType !== 'well-known') continue;
    const sourceName = entry.skillName ?? name;
    const collectionUrl = isGlobal
      ? 'sourceBaseUrl' in entry
        ? entry.sourceBaseUrl
        : undefined
      : entry.sourceUrl;
    if (collectionUrl) addToMapSet(lockedNames, collectionKey(collectionUrl), sourceName);
    if (isGlobal && entry.sourceUrl) addToMapSet(namesByArtifactUrl, entry.sourceUrl, sourceName);
  }

  printFetching(entries.length);
  const results = await mapConcurrent(entries, ([baseUrl, items]) =>
    checkWellKnownForUpdates(
      baseUrl,
      items,
      lockedNames.get(collectionKey(baseUrl)),
      namesByArtifactUrl
    )
  );

  const pending: Array<{
    baseUrl: string;
    itemByName: Map<string, WellKnownUpdateItem>;
    changedSkills: string[];
  }> = [];

  for (const [index, [baseUrl, items]] of entries.entries()) {
    printCheckingSource(baseUrl);
    const result = results[index]!;
    if (result.status === 'error') {
      console.log(`  ${DIM}✗ Failed to check skills from ${baseUrl}${RESET}`);
      continue;
    }
    if (result.status === 'current') {
      printNewWellKnownSkills(baseUrl, result.newSkills, isGlobal);
      continue;
    }

    changed = true;
    await promptDeletions(baseUrl, result.removedSkills, isGlobal, options);
    printNewWellKnownSkills(baseUrl, result.newSkills, isGlobal);
    if (result.changedSkills.length === 0) continue;

    if (options.reportOutdated) {
      for (const name of result.changedSkills) options.reportOutdated(name);
    } else {
      pending.push({
        baseUrl,
        itemByName: new Map(items.map((item) => [item.name, item])),
        changedSkills: result.changedSkills,
      });
    }
  }

  const fetched = await fetchSources(
    pending.map(({ baseUrl, itemByName, changedSkills }) => ({
      parsed: parseSource(baseUrl),
      skills: changedSkills.map((name) => {
        const item = itemByName.get(name);
        return item ? sourceNameOf(item) : name;
      }),
    }))
  );
  const placementFor = placementResolver(isGlobal);

  for (const [index, { baseUrl, itemByName, changedSkills }] of pending.entries()) {
    const source = fetched[index]!;
    try {
      // One install per skill: each may record different Eve subagents.
      for (const name of changedSkills) {
        const item: WellKnownUpdateItem = itemByName.get(name) ?? { name, digest: '' };
        const placement = await placementFor(
          item.name,
          isGlobal ? undefined : item.subagents,
          item.installMode
        );
        const outcome = await installFetchedSkill(source, item.name, item.skillName, placement);
        if (isGlobal) {
          await recordGlobalWellKnownLock(baseUrl, outcome.installed, {
            installMode: item.installMode,
          });
        } else {
          await recordProjectLock(source, outcome.installed, undefined, {
            installMode: item.installMode,
          });
        }
        reportInstall(counts, name, { ok: outcome.installed.length > 0, ...outcome });
      }
    } finally {
      await releaseSource(source);
    }
  }

  return { ...counts, changed };
}

/**
 * Download each locked URL again and reinstall the skills whose content hash
 * changed or whose folder is gone. `record` writes the new lock entry.
 */
async function processDownloadUpdates(
  items: DownloadUpdateItem[],
  isGlobal: boolean,
  options: UpdateCheckOptions,
  allLocks: LockMap,
  record: RecordDownloadUpdate
): Promise<{ successCount: number; failCount: number; upToDateCount: number }> {
  const counts = { successCount: 0, failCount: 0 };
  let upToDateCount = 0;
  if (items.length === 0) return { ...counts, upToDateCount };

  const groups = [...groupBy(items, (item) => item.entry.sourceUrl!)];
  const fetched = await fetchSources(
    groups.map(([url, group]) => ({
      parsed: { type: 'download' as const, url },
      skills: group.map((item) => item.entry.skillName ?? item.name),
      fullDepth: true,
    }))
  );
  const onDisk = await installedSkillNames(isGlobal);
  const placementFor = placementResolver(isGlobal);

  for (const [index, [url, group]] of groups.entries()) {
    const source = fetched[index]!;
    printCheckingSource(url);
    if (!source.resolved) {
      counts.failCount += group.length;
      console.log(`  ${DIM}✗ Failed to check skills from ${url}: ${source.error}${RESET}`);
      continue;
    }

    const resolved = source.resolved;
    const rootDir = resolved.rootDir!;
    try {
      for (const item of group) {
        const { name, entry } = item;
        // Prefer the locked SKILL.md path when several skills in the download share a name.
        const named = resolved.skills.filter((skill) => skill.name === (entry.skillName ?? name));
        const skill =
          named.find(
            (candidate) =>
              downloadSkillPath(rootDir, candidate.path, candidate.skillMdFile) === entry.skillPath
          ) ?? named[0];
        if (!skill) {
          counts.failCount++;
          console.log(`  ${DIM}✗ ${sanitizeMetadata(name)} is no longer in this download${RESET}`);
          continue;
        }
        const locked = asLockedSkill(skill, name, entry.skillName);
        const hash = await sourceSkillHash(locked);
        const pluginChanged = await hasPluginHashChanged(
          locked.renamedFrom ? undefined : locked.pluginRoot,
          entry.pluginHash
        );
        const presentOnDisk = await isLockedSkillOnDisk(name, entry, isGlobal, onDisk);
        if (hash === item.hash && !pluginChanged && presentOnDisk) {
          upToDateCount++;
          continue;
        }
        if (options.reportOutdated) {
          options.reportOutdated(name);
          continue;
        }
        logText(`Updating ${sanitizeMetadata(name)}…`);
        const placement = await placementFor(
          name,
          subagentsOf(entry, isGlobal),
          entry.installMode,
          entry.targetNames
        );
        const checked = await enforceUpdateDestinations(locked, {
          lockKey: name,
          entry,
          allLocks,
          placement,
          options,
        });
        if (!checked.ok) {
          reportInstall(counts, name, { ok: false, failed: [], error: checked.reason });
          continue;
        }
        const results = await installToTargets(resolved, [checked.skill], placement);
        const outcome = targetOutcome(results);
        if (outcome.ok) {
          const pluginFields = await lockedPluginFields(checked.skill, results);
          await record(
            item,
            downloadSkillPath(rootDir, skill.path, skill.skillMdFile),
            hash,
            pluginFields
          );
        }
        reportInstall(counts, name, outcome);
      }
    } finally {
      await releaseSource(source);
    }
  }

  return { ...counts, upToDateCount };
}

function trackedSourceNewSkillContext(
  entry: AnyLockEntry,
  locks: LockMap,
  isGlobal: boolean,
  resolvedPaths?: Iterable<string>
) {
  const matchSource = (other: AnyLockEntry) =>
    resolvedPaths
      ? trackedGitSourceKey(other) === trackedGitSourceKey(entry)
      : other.source === entry.source && other.ref === entry.ref;
  const sourceEntries = Object.entries(locks).filter(([, value]) => matchSource(value));
  const placements = new Set(
    sourceEntries.map(([, value]) =>
      JSON.stringify([
        value.installMode ?? 'default',
        isGlobal ? [] : [...(subagentsOf(value, false) ?? [])].sort(),
      ])
    )
  );
  // Any locked name, plus the original names of this source's renamed skills and
  // any persisted per-target plugin directory names.
  const lockedNames = new Set([
    ...Object.keys(locks).map(sanitizeName),
    ...Object.values(locks).flatMap((value) =>
      Object.values(value.targetNames ?? {}).map(sanitizeName)
    ),
    ...sourceEntries.map(([name, value]) => sanitizeName(value.skillName ?? name)),
  ]);
  const lockedSourcePaths = new Set([
    ...(resolvedPaths ?? []),
    ...sourceEntries.flatMap(([, { skillPath }]) =>
      skillPath ? [skillPath.replaceAll('\\', '/')] : []
    ),
  ]);
  return { placements, lockedNames, lockedSourcePaths };
}

function printNewGitSkillsTip(source: string, newSkills: string[], isGlobal: boolean): void {
  if (newSkills.length === 0) return;
  const names = newSkills.map(sanitizeMetadata).filter(Boolean);
  const shown = names.slice(0, MAX_NEW_SKILL_NAMES);
  const extra = names.length - shown.length;
  const listed =
    shown.length === 0 ? '' : ` ${shown.join(', ')}${extra > 0 ? `, and ${extra} more` : ''}`;
  const scopeFlag = isGlobal ? '-g' : '-p';
  const indent = isGlobal ? '  ' : '';
  const label =
    newSkills.length === 1 ? '1 new skill available' : `${newSkills.length} new skills available`;
  if (!isGlobal) console.log();
  console.log(
    `${indent}${DIM}${label} from ${sanitizeMetadata(source)}${listed ? ':' : ''}${RESET}${listed}`
  );
  console.log(
    `${indent}  ${DIM}Tip: To install new skills, run${RESET} ${TEXT}npx skills update ${scopeFlag} --discover${RESET}`
  );
}

/** New skills in a GitHub repo tree that `--discover` could install. */
function findNewGitHubTreeSkills(
  tree: RepoTree,
  entry: SkillLockEntry,
  locks: LockMap<SkillLockEntry>,
  onDisk: ReadonlySet<string>
): string[] {
  const { placements, lockedNames, lockedSourcePaths } = trackedSourceNewSkillContext(
    entry,
    locks,
    true
  );
  if (placements.size > 1) return [];
  const skillPaths = findSkillMdPaths(tree);
  if (skillPaths.length === 0) return [];

  const lockedPaths = new Set([...lockedSourcePaths].map((path) => path.toLowerCase()));
  // Match discoverSkills() without --full-depth: a root SKILL.md hides nested skills.
  // The tree has no frontmatter, so the tip can only count that unnamed skill.
  if (skillPaths.some((path) => path.toLowerCase() === 'skill.md')) {
    return lockedPaths.has('skill.md') ? [] : [''];
  }

  // Folder names stand in for frontmatter names, which this path does not fetch.
  const knownNames = new Set<string>([
    ...lockedNames,
    ...[...onDisk].map(sanitizeName),
    ...[...lockedSourcePaths].flatMap((path) => {
      const dir = dirname(path);
      return dir === '.' ? [] : [sanitizeName(basename(dir))];
    }),
  ]);
  const hasProjectLock = tree.tree.some(
    (item) => item.type === 'blob' && item.path === 'skills-lock.json'
  );
  const found: string[] = [];
  for (const skillPath of skillPaths) {
    const normalized = skillPath.replaceAll('\\', '/');
    if (lockedPaths.has(normalized.toLowerCase())) continue;
    if (
      hasProjectLock &&
      AGENT_PROJECT_SKILL_DIRS.some((dir) => normalized.startsWith(`${dir}/`))
    ) {
      continue;
    }
    const name = basename(dirname(normalized));
    const key = sanitizeName(name);
    if (knownNames.has(key)) continue;
    knownNames.add(key);
    found.push(name);
  }
  return found;
}

/**
 * Find (or with `--discover`, install) genuinely new skills in a cloned Git source
 * without replacing any existing target or lock entry. Returns true when a tip was printed.
 */
async function handleNewGitSkills(
  context: UpdateContext,
  clone: ClonedSourceContext
): Promise<boolean> {
  const { isGlobal, options, counts, onDisk } = context;
  const { tempDir, firstEntry, source, discovered, resolution, commit } = clone;
  if (!isGitSourceType(firstEntry.sourceType)) return false;

  const locks = options.discover ? await readScopeLock(isGlobal) : context.locks;
  const { placements, lockedNames, lockedSourcePaths } = trackedSourceNewSkillContext(
    firstEntry,
    locks,
    isGlobal,
    resolution.resolvedPaths.values()
  );
  if (!options.discover && placements.size > 1) return false;

  // Reuse the ordinary add search for new installs. The wider update scan is
  // needed for relocations and name collisions, including skills outside that search.
  // A tip scan must not fail the update or warn about unrelated files.
  const scan = () => discoverSkills(tempDir, undefined, { includeDuplicateNames: true });
  const candidates = options.discover
    ? await scan()
    : await withWarnings(undefined, scan).catch(() => []);
  const realRoot = realpathSync(tempDir);
  const unseenCandidates = candidates.filter(
    (skill) =>
      !isInternalSkill(skill.metadata) &&
      !lockedNames.has(sanitizeName(skill.name)) &&
      !lockedSourcePaths.has(repoSkillMdPath(tempDir, skill.path, skill.skillMdFile))
  );

  if (!options.discover) {
    const candidateCounts = countNormalizedSkillNames(candidates);
    const onDiskNames = new Set([...onDisk].map(sanitizeName));
    const found = unseenCandidates
      .filter((skill) => {
        const key = sanitizeName(skill.name);
        return (
          !onDiskNames.has(key) &&
          candidateCounts.get(key) === 1 &&
          isSkillWithin(realRoot, skill.path, skill.skillMdFile)
        );
      })
      .map((skill) => skill.name);
    printNewGitSkillsTip(source, found, isGlobal);
    return found.length > 0;
  }

  const newCommit =
    commit ?? (isGlobal ? ((await getHeadCommit(tempDir)) ?? undefined) : undefined);
  const discoveredCounts = countNormalizedSkillNames(discovered);
  const cwd = process.cwd();
  const projectRoot = realpathSync(cwd);
  const subagents = subagentsOf(firstEntry, isGlobal);
  const resolved: ResolvedSkills = { skills: candidates, tempDir, blobResult: null };
  const placement = await placementResolver(isGlobal)(undefined, subagents, firstEntry.installMode);

  for (const skill of unseenCandidates) {
    const sanitizedName = sanitizeName(skill.name);
    const skillPath = repoSkillMdPath(tempDir, skill.path, skill.skillMdFile);

    if (placements.size > 1) {
      warnSkillSkipped(
        skill.name,
        'tracked skills from this source have different install placements'
      );
      continue;
    }
    if (discoveredCounts.get(sanitizedName) !== 1) {
      warnSkillSkipped(skill.name, 'multiple discovered skills have the same install name');
      continue;
    }
    if (
      !isSkillWithin(realRoot, skill.path, skill.skillMdFile) ||
      placement.targets.some((target) => {
        const unit = getSkillInstallUnit(skill, target.agent);
        return unit.plugin && !isRealpathWithin(realRoot, unit.sourceDir);
      })
    ) {
      warnSkillSkipped(skill.name, 'the source resolves outside the repository');
      continue;
    }

    const unitNames = new Set<string>([
      sanitizedName,
      ...placement.targets.map((target) =>
        sanitizeName(getSkillInstallUnit(skill, target.agent).name)
      ),
    ]);
    if ([...unitNames].some((unitName) => lockedNames.has(unitName))) {
      warnSkillSkipped(skill.name, 'an install destination is already locked by another skill');
      continue;
    }

    const writePaths = new Set<string>();
    const checkPaths = new Set<string>();
    for (const unitName of unitNames) {
      const canonicalPath = getCanonicalPath(unitName, { global: isGlobal });
      writePaths.add(canonicalPath);
      checkPaths.add(canonicalPath);
      // A name already used by another agent should not become a second,
      // unrelated installation just because that agent is not selected today.
      for (const config of Object.values(agents)) {
        const skillsDir = isGlobal ? config.globalSkillsDir : join(cwd, config.skillsDir);
        if (skillsDir) checkPaths.add(join(skillsDir, unitName));
      }
      if (!isGlobal) {
        for (const subagent of getEveSubagents()) {
          checkPaths.add(getInstallPath(unitName, 'eve', { eveSubagent: subagent }));
        }
      }
    }
    for (const target of placement.targets) {
      const unitName = getSkillInstallUnit(skill, target.agent).name;
      const targetPath = getInstallPath(unitName, target.agent, {
        global: isGlobal,
        eveSubagent: target.subagent,
      });
      writePaths.add(targetPath);
      checkPaths.add(targetPath);
    }

    if (
      !isGlobal &&
      [...writePaths].some((targetPath) => !hasProjectParent(targetPath, projectRoot))
    ) {
      warnSkillSkipped(
        skill.name,
        'an install path resolves outside the project or cannot be inspected'
      );
      continue;
    }
    if ([...checkPaths].some(isPathOccupied)) {
      warnSkillSkipped(skill.name, 'an install path already exists');
      continue;
    }

    const useGitTreeHash = isGlobal && firstEntry.sourceType === 'github';
    const folderHash = await (
      useGitTreeHash ? getGitTreeHash(tempDir, skillPath) : sourceSkillHash(skill)
    ).catch(() => null);
    if (!folderHash) {
      warnSkillSkipped(skill.name, 'the source content cannot be verified');
      continue;
    }

    try {
      // A discovery cannot retry over its own untracked files. Check the lock
      // before installing, and record the skill only after a successful copy.
      await access(isGlobal ? getSkillLockPath() : getLocalLockPath(), constants.W_OK);
      const results = await installToTargets(resolved, [skill], placement);
      const outcome = targetOutcome(results);
      for (const failure of outcome.failed) {
        warnSkillSkipped(skill.name, sanitizeMetadata(failure));
      }
      if (!outcome.ok) {
        counts.failCount++;
        continue;
      }

      const pluginFields = await lockedPluginFields(skill, results);
      const commonFields = {
        source: firstEntry.source,
        sourceType: firstEntry.sourceType,
        sourceUrl: firstEntry.sourceUrl,
        ref: firstEntry.ref,
        commit: newCommit,
        skillPath,
        ...(firstEntry.installMode && { installMode: firstEntry.installMode }),
        ...pluginFields,
      };
      if (isGlobal) {
        await addSkillToLock(skill.name, {
          ...commonFields,
          sourceUrl: firstEntry.sourceUrl!,
          skillFolderHash: folderHash,
          pluginName: skill.pluginName && sanitizeMetadata(skill.pluginName),
        });
      } else {
        await addSkillToLocalLock(skill.name, {
          ...commonFields,
          computedHash: folderHash,
          ...(subagents && { subagents }),
        });
      }
      console.log(`  ${TEXT}✓${RESET} Installed new skill ${sanitizeMetadata(skill.name)}`);
      counts.successCount++;
    } catch (error) {
      warnSkillSkipped(
        skill.name,
        `installation or lock update failed: ${sanitizeMetadata(String(error))}`
      );
      counts.failCount++;
    }
  }

  return false;
}

/**
 * The clone's skills with their repo-relative SKILL.md paths, for resolving
 * locked paths against. Discovery walks a bounded depth, so each locked
 * folder is checked as well: a skill still there is current, not relocated
 * to a same-name folder discovery did reach.
 */
async function discoverCloneSkills(
  tempDir: string,
  lockedPaths: Array<string | undefined>
): Promise<{ skills: Skill[]; locations: DiscoveredSkillLocation[] }> {
  const skills = await discoverSkills(tempDir, undefined, {
    fullDepth: true,
    includeDuplicateNames: true,
    knownSkillDirs: lockedPaths.flatMap((skillPath) => (skillPath ? [dirname(skillPath)] : [])),
  });
  // A SKILL.md linked to a host file would lend its local name and metadata to
  // the update and to the audit request that follows it.
  const realRoot = realpathSync(tempDir);
  const contained = skills.filter((skill) =>
    isSkillWithin(realRoot, skill.path, skill.skillMdFile)
  );
  return { skills: contained, locations: cloneSkillLocations(tempDir, contained) };
}

/** Select from this checkout by the same subpath and requested name as a frozen restore. */
async function findRestorableProjectSkill(
  tempDir: string,
  name: string,
  entry: LocalSkillLockEntry,
  commit: string
): Promise<Skill | undefined> {
  if (!entry.skillPath || !isSubpathSafe(tempDir, entry.skillPath)) return;
  const skillMdPath = join(tempDir, entry.skillPath);
  if (!isSkillWithin(realpathSync(tempDir), dirname(skillMdPath), basename(skillMdPath))) return;

  const source = buildLocalUpdateSource({ ...entry, ref: commit });
  if (!source) return;
  let restore: ParsedSource;
  try {
    restore = parseSource(source);
  } catch {
    return;
  }
  if (restore.ref !== commit) return;

  const sourceName = sourceNameOf({ name, skillName: entry.skillName });
  const { resolved } = await fetchSource({
    parsed: { type: 'local', url: tempDir, localPath: tempDir, subpath: restore.subpath },
    skills: [sourceName],
  });
  const selected = filterSkills(resolved?.skills ?? [], [sourceName]);
  const match = selected[0];
  if (
    selected.length === 1 &&
    match?.name === sourceName &&
    join(match.path, match.skillMdFile ?? 'SKILL.md') === skillMdPath
  ) {
    return match;
  }
}

async function readLockedSkills(
  tempDir: string,
  lockSkills: Record<string, { skillPath?: string }>,
  names: string[]
): Promise<Skill[] | null> {
  const realRoot = realpathSync(tempDir);
  const validatedPaths: string[] = [];
  for (const name of names) {
    const skillPath = lockSkills[name]?.skillPath;
    if (!skillPath || !isSubpathSafe(tempDir, skillPath)) return null;
    let skillMdPath = join(tempDir, skillPath);
    if (!existsSync(skillMdPath)) return null;
    // On case-insensitive filesystems, existsSync matches `skill.md` via `SKILL.md`.
    // Resolve the actual filename casing when the directory is readable so the lock heals.
    try {
      const dir = dirname(skillMdPath);
      const expected = basename(skillMdPath);
      const entries = readdirSync(dir);
      if (!entries.includes(expected)) {
        const lower = expected.toLowerCase();
        const matches = entries.filter((entry) => entry.toLowerCase() === lower);
        if (matches.length !== 1) return null;
        skillMdPath = join(dir, matches[0]!);
      }
    } catch {
      // Directory unreadable or mocked in unit tests; proceed with skillMdPath.
    }
    // The lexical check above does not see symlinks; a linked skill directory
    // or SKILL.md could point at host files outside the clone.
    if (!isSkillWithin(realRoot, dirname(skillMdPath), basename(skillMdPath))) return null;
    validatedPaths.push(skillMdPath);
  }
  // An unparseable locked skill may have moved; let full discovery decide.
  const parsed = await Promise.all(validatedPaths.map((skillMdPath) => parseSkillMd(skillMdPath)));
  if (parsed.some((skill) => !skill)) return null;
  const skills = parsed as Skill[];
  await Promise.all(
    skills.map(async (skill) => {
      const skillsDirPlugin = await findSkillsDirPlugin(skill.path, tempDir);
      if (skillsDirPlugin) {
        skill.pluginName = skillsDirPlugin.name;
        skill.pluginRoot = skillsDirPlugin.root;
      }
    })
  );
  return skills;
}

/**
 * Record the commit that installed, unpinned Git skills `names` match, so the
 * next restore is reproducible. A skill is pinned only when every installed
 * copy matches the lock and a frozen restore at the tracked ref's current
 * commit would select the same path with the same content. Existing pins are
 * never changed, and the lock is written only when a pin is added. Returns
 * how many skills were pinned.
 */
export async function pinProjectSkillCommits(names: string[], cwd: string): Promise<number> {
  if (names.length === 0) return 0;
  const lock = await readLocalLockForPinning(cwd);
  const entries = getProjectSkillsForUpdate(lock.skills, { skills: names }).filter(
    ({ entry }) =>
      isGitSourceType(entry.sourceType) && entry.skillPath && entry.computedHash && !entry.commit
  );
  if (entries.length === 0) return 0;

  const installedAt = new Map<string, Set<string>>();
  await listInstalledSkills({
    global: false,
    cwd,
    onSkillDirectory: (skillDir, name = basename(skillDir)) => {
      for (const key of [sanitizeName(basename(skillDir)), sanitizeName(name)]) {
        addToMapSet(installedAt, key, skillDir);
      }
    },
  });

  const groups = [...groupBy(entries, (item) => trackedGitSourceKey(item.entry)).values()];
  const groupsOfPins = await mapConcurrent(groups, async (group) => {
    const firstEntry = group[0]!.entry;
    const cloneUrl = buildLocalCloneSource(firstEntry);
    // Pinning is best effort: a source that cannot be fetched stays unpinned
    const tempDir = cloneUrl ? await cloneRepo(cloneUrl, firstEntry.ref).catch(() => null) : null;
    if (!tempDir) return [];
    return withTempDir(tempDir, async () => {
      const commit = await getHeadCommit(tempDir);
      if (!commit) return [];
      const pins: Array<{ name: string; entry: LocalSkillLockEntry; commit: string }> = [];
      for (const { name, entry } of group) {
        const paths = installedAt.get(sanitizeName(name));
        if (!paths) continue;
        const states = await Promise.all(
          Array.from(paths, (installPath) => getLockedSkillState(name, entry, cwd, installPath))
        );
        if (states.some((state) => state !== 'tracked')) continue;
        const skill = await findRestorableProjectSkill(tempDir, name, entry, commit);
        if (!skill) continue;
        const hash = await sourceSkillHash(asLockedSkill(skill, name, entry.skillName)).catch(
          () => null
        );
        if (hash !== entry.computedHash) continue;
        if (await hasPluginHashChanged(skill.pluginRoot, entry.pluginHash)) continue;
        pins.push({ name, entry, commit });
      }
      return pins;
    });
  });

  return pinLocalSkillCommits(groupsOfPins.flat(), cwd);
}

/**
 * GitHub sources are checked through the Trees API unless a locked skill path
 * no longer exists there (a rename), in which case the repo is cloned to
 * relocate it. Other sources are always cloned.
 */
async function fetchGlobalSource(
  entry: SkillLockEntry,
  lockedSkillPaths: Array<string | undefined>,
  discover = false
): Promise<SourceCheckout> {
  let note: string | undefined;
  try {
    if (entry.sourceType === 'github' && !discover) {
      const tree = await fetchRepoTree(entry.source, entry.ref, getGitHubToken);
      if (tree) {
        const treePaths = new Set(
          tree.tree.filter((item) => item.type === 'blob').map((item) => item.path)
        );
        if (
          lockedSkillPaths.every(
            (skillPath) => !skillPath || resolveTreeSkillPath(treePaths, skillPath) !== null
          )
        ) {
          return { kind: 'tree', tree, treePaths };
        }
        note = 'Skill paths changed; resolving via Git clone';
      } else {
        note = 'GitHub API unavailable; checking via Git clone';
      }
    }
    const tempDir = await cloneRepo(entry.sourceUrl || entry.source, entry.ref);
    return { kind: 'clone', tempDir, note };
  } catch {
    return { kind: 'error', reason: 'fetch-failed' };
  }
}

async function applyProjectClone(
  context: UpdateContext,
  clone: ClonedSourceContext,
  items: LockedItem<LocalSkillLockEntry>[]
): Promise<number> {
  const { options, counts, onDisk, placementFor } = context;
  const { tempDir, discovered, locations, resolution, cloneSource, commit } = clone;
  const deleted = new Set(resolution.deletedSkills);
  const skillAt = new Map(discovered.map((skill, index) => [locations[index]!.skillPath, skill]));
  const resolved: ResolvedSkills = { skills: discovered, tempDir, blobResult: null };

  const hashedSkills = await Promise.all(
    items.map(async (item) => {
      if (deleted.has(item.name)) return null;
      const skillPath = resolution.resolvedPaths.get(item.name);
      const current = skillPath && skillAt.get(skillPath);
      if (!skillPath || !current) return null;

      // Hash the clone the same way `add` records computedHash, so an
      // unchanged skill is not reinstalled. Root blob installs only record
      // SKILL.md, so compare just that file for them.
      const locked = asLockedSkill(current, item.name, item.entry.skillName);
      const skillFileScope = item.entry.computedHashScope === 'skill-file';
      const [lockedHash, pluginChanged, presentOnDisk] = await Promise.all([
        sourceSkillHash(locked, skillFileScope ? basename(skillPath) : undefined).catch(() => null),
        hasPluginHashChanged(
          locked.renamedFrom ? undefined : locked.pluginRoot,
          item.entry.pluginHash
        ),
        isLockedSkillOnDisk(item.name, item.entry, false, onDisk),
      ]);
      return { item, skillPath, locked, skillFileScope, lockedHash, pluginChanged, presentOnDisk };
    })
  );

  const pending: Array<{
    item: LockedItem<LocalSkillLockEntry>;
    skillPath: string;
    locked: Skill;
    computedHash: string | null;
  }> = [];
  const pinsToWrite: Array<{ name: string; entry: LocalSkillLockEntry }> = [];
  let upToDateCount = 0;

  for (const hashed of hashedSkills) {
    if (!hashed) continue;
    const { item, skillPath, locked, skillFileScope, lockedHash, pluginChanged, presentOnDisk } =
      hashed;
    const changed =
      skillPath !== item.entry.skillPath || lockedHash !== item.entry.computedHash || pluginChanged;

    if (!changed && presentOnDisk) {
      upToDateCount++;
      // Pin a lock written before commits were recorded, so restores stop following the branch
      if (
        commit &&
        !item.entry.commit &&
        !options.reportOutdated &&
        (await findRestorableProjectSkill(tempDir, item.name, item.entry, commit))
      ) {
        pinsToWrite.push({ name: item.name, entry: { ...item.entry, commit } });
      }
      continue;
    }

    if (options.reportOutdated) {
      const compareUrl = changed
        ? buildGitHubCompareUrl(cloneSource!, item.entry.commit, commit)
        : undefined;
      options.reportOutdated(item.name, compareUrl);
      continue;
    }

    pending.push({
      item,
      skillPath,
      locked,
      computedHash: skillFileScope ? null : lockedHash,
    });
  }

  if (pinsToWrite.length > 0) {
    await addSkillsToLocalLock(pinsToWrite);
  }

  // Check every update against the security audits before installing any.
  const auditInputs =
    pending.length > 0
      ? [{ parsed: parseSource(cloneSource!), skills: pending.map(({ locked }) => locked) }]
      : [];
  const flagged = await auditSkills(auditInputs, options);

  for (const { item, skillPath, locked, computedHash: initialHash } of pending) {
    if (!(await approveFlagged([locked], flagged, options))) continue;
    logText(`Updating ${sanitizeMetadata(item.name)}…`);
    const placement = await placementFor(
      item.name,
      item.entry.subagents,
      item.entry.installMode,
      item.entry.targetNames
    );
    const checked = await enforceUpdateDestinations(locked, {
      lockKey: item.name,
      entry: item.entry,
      allLocks: context.locks,
      placement,
      options,
    });
    if (!checked.ok) {
      reportInstall(counts, item.name, { ok: false, failed: [], error: checked.reason });
      continue;
    }
    const results = await installToTargets(resolved, [checked.skill], placement);
    const outcome = targetOutcome(results);
    if (outcome.ok) {
      // The reinstall copies the whole cloned folder, so record its folder
      // hash and drop any narrower scope from a previous blob install.
      const computedHash =
        item.entry.computedHashScope === 'skill-file'
          ? await sourceSkillHash(checked.skill).catch(() => null)
          : initialHash;
      if (computedHash) {
        const pluginFields = await lockedPluginFields(checked.skill, results);
        const { computedHashScope: _scope, ...entry } = item.entry;
        await addSkillToLocalLock(
          item.name,
          applyPluginLockFields(
            {
              ...entry,
              skillPath,
              computedHash,
              // Drop a stale commit when the new one cannot be read
              commit,
            },
            pluginFields
          )
        );
      }
    }
    reportInstall(counts, item.name, outcome);
  }

  return upToDateCount;
}

async function applyGlobalUpdates(
  context: UpdateContext,
  updates: Array<{ name: string; entry: SkillLockEntry; skillFolderHash: string }>
): Promise<void> {
  const { options, counts, placementFor } = context;
  logText(`Found ${updates.length} global update(s)`);
  console.log();

  // Each update is fetched on its own (its skill folder as the subpath), as
  // `add` would, so eligible GitHub repos take the blob fast path.
  const installable = updates.flatMap((update) => {
    const installUrl = buildUpdateInstallSource(update.entry);
    if (installUrl) return [{ ...update, installUrl }];
    counts.failCount++;
    console.log(
      `  ${DIM}✗ Cannot update ${sanitizeMetadata(update.name)}: lock file is missing sourceUrl for this generic Git source${RESET}`
    );
    return [];
  });

  const fetched = await fetchSources(
    installable.map(({ entry, name, installUrl }) => {
      const parsed = parseUpdateSource(installUrl, entry.sourceType);
      const lockedSubpath = lockedSubpathForUpdate(entry);
      return {
        parsed: lockedSubpath ? { ...parsed, subpath: lockedSubpath } : parsed,
        skills: [entry.skillName ?? name],
        fullDepth: shouldUseFullDepthForUpdate(entry),
      };
    })
  );

  // Check every update against the security audits before installing any.
  const toInstall = installable.map(({ name, entry }, index) =>
    filterSkills(fetched[index]!.resolved?.skills ?? [], [entry.skillName ?? name]).map((skill) =>
      asLockedSkill(skill, name, entry.skillName)
    )
  );
  const flagged = await auditSkills(
    toInstall.map((skills, index) => ({ parsed: fetched[index]!.parsed, skills })),
    options
  );

  for (const [index, { name, entry, skillFolderHash }] of installable.entries()) {
    const source = fetched[index]!;
    if (!(await approveFlagged(toInstall[index]!, flagged, options))) {
      await releaseSource(source);
      continue;
    }
    logText(`Updating ${sanitizeMetadata(name)}…`);
    const placement = await placementFor(name, undefined, entry.installMode, entry.targetNames);
    const outcome = await installFetched(source, {
      skills: [entry.skillName ?? name],
      placement,
      select: async (skills) => {
        const enforced: Skill[] = [];
        for (const skill of skills) {
          const lockedSkill = asLockedSkill(skill, name, entry.skillName);
          const check = await enforceUpdateDestinations(lockedSkill, {
            lockKey: name,
            entry,
            allLocks: context.locks,
            placement,
            options,
          });
          if (!check.ok) throw new Error(check.reason);
          enforced.push(check.skill);
        }
        return enforced;
      },
    });
    await releaseSource(source);
    if (outcome.installed.length > 0) {
      const installedEntry = outcome.installed[0]!;
      // Drop a stale commit when the new one is unknown
      await addSkillToLock(
        name,
        applyPluginLockFields(
          { ...entry, skillFolderHash, commit: source.resolved?.commit },
          installedEntry
        )
      );
    }
    reportInstall(counts, name, { ok: outcome.installed.length > 0, ...outcome });
  }
}

/**
 * Fast path: when not discovering new skills, check remote HEAD via `git ls-remote`
 * for project groups whose locked skills all share a pinned 40-char commit and exist
 * on disk. If the remote tip still matches that commit, skip cloning completely.
 */
async function findUnchangedProjectGroups(
  groups: Array<{
    items: LockedItem[];
    allLockedForSource: string[];
    cloneSource: string | null;
  }>,
  currentLocks: LockMap,
  onDisk: ReadonlySet<string>,
  cwd: string
): Promise<Set<number>> {
  const unchangedGroups = new Set<number>();
  await mapConcurrent(
    groups.map((group, index) => ({ group, index })),
    async ({ group, index }) => {
      const { items, allLockedForSource, cloneSource } = group;
      if (cloneSource === null) return;
      const pinnedCommit = items[0]!.entry.commit;
      if (!pinnedCommit || !COMMIT_SHA_RE.test(pinnedCommit)) return;
      const normalizedPin = pinnedCommit.toLowerCase();
      const allLockedMatchPin = allLockedForSource.every(
        (name) => currentLocks[name]?.commit?.toLowerCase() === normalizedPin
      );
      if (!allLockedMatchPin) return;
      const allReadyOnDisk = items.every(
        ({ name, entry }) =>
          Boolean((entry as LocalSkillLockEntry).computedHash) &&
          !entry.pluginHash &&
          !entry.targetNames &&
          onDisk.has(name)
      );
      if (!allReadyOnDisk) return;

      // Also verify installed copies still match their locked computedHash;
      // if skills-lock.json has a stale/edited hash (or local files differ),
      // clone and compare against upstream as usual.
      const states = await Promise.all(
        items.map(({ name, entry }) => getLockedSkillState(name, entry as LocalSkillLockEntry, cwd))
      );
      if (states.some((state) => state !== 'tracked')) return;

      const remoteCommit = await getRemoteHeadCommit(cloneSource, items[0]!.entry.ref);
      if (remoteCommit && remoteCommit === normalizedPin) {
        unchangedGroups.add(index);
      }
    },
    httpConcurrency()
  );
  return unchangedGroups;
}

async function updateScopeSkills(
  isGlobal: boolean,
  options: UpdateCheckOptions = {}
): Promise<{ successCount: number; failCount: number; count: number }> {
  const allLocked = await readScopeLock(isGlobal);
  const counts: UpdateCounts = { successCount: 0, failCount: 0 };

  const selected: Array<LockedItem & { source: string }> = isGlobal
    ? Object.entries(allLocked).flatMap(([name, entry]) =>
        entry &&
        matchesSkillFilter(name, options.skills) &&
        matchesUpdateSource(entry, options.source)
          ? [{ name, source: entry.source, entry }]
          : []
      )
    : getProjectSkillsForUpdate(allLocked as LockMap<LocalSkillLockEntry>, options);

  if (isGlobal ? Object.keys(allLocked).length === 0 : selected.length === 0) {
    if (!options.skills && !options.source) {
      logDim(isGlobal ? 'No global skills tracked in lock file.' : 'No project skills to update.');
      const prefix = isGlobal ? '' : 'project ';
      const flag = isGlobal ? ' -g' : '';
      console.log(
        `${DIM}Install ${prefix}skills with${RESET} ${TEXT}npx skills add <package>${flag}${RESET}`
      );
    }
    return { ...counts, count: 0 };
  }

  const wellKnownGroups = new Map<string, WellKnownUpdateItem[]>();
  const downloadItems: DownloadUpdateItem[] = [];
  const gitItems: LockedItem[] = [];
  const skipped: SkippedSkill[] = [];
  const legacy: LegacyProjectSkill[] = [];

  for (const item of selected) {
    const { name, entry } = item;
    const wellKnownUrl = isGlobal ? (entry as SkillLockEntry).sourceBaseUrl : entry.sourceUrl;
    const hash = isGlobal
      ? (entry as SkillLockEntry).skillFolderHash
      : (entry as LocalSkillLockEntry).computedHash;

    if (entry.sourceType === 'well-known' && wellKnownUrl && entry.wellKnownDigest) {
      appendToMapList(wellKnownGroups, wellKnownUrl, {
        name,
        skillName: entry.skillName,
        digest: entry.wellKnownDigest,
        subagents: subagentsOf(entry, isGlobal),
        installMode: entry.installMode,
      });
    } else if (entry.sourceType === 'download' && entry.sourceUrl) {
      downloadItems.push({ name, entry, hash });
    } else if (isGlobal && (!entry.skillPath || (!hash && !isGitSourceType(entry.sourceType)))) {
      // A missing hash marks an entry migrated from an older lock. Git sources
      // can still be checked from their skill path, and the reinstall fills the
      // hash in. Other source types have no way to recover it.
      const globalEntry = entry as SkillLockEntry;
      skipped.push({
        name,
        reason: getSkipReason(globalEntry),
        sourceUrl: globalEntry.sourceUrl,
        sourceType: entry.sourceType,
        ref: entry.ref,
      });
    } else if (!isGlobal && !entry.skillPath) {
      legacy.push(item as LegacyProjectSkill);
    } else {
      gitItems.push({ name, entry });
    }
  }

  const wellKnownCount = [...wellKnownGroups.values()].reduce(
    (sum, items) => sum + items.length,
    0
  );
  const cwd = process.cwd();

  if (!isGlobal) {
    if (gitItems.length === 0 && wellKnownCount === 0 && downloadItems.length === 0) {
      logDim('No project skills can be updated in place.');
      printLegacyProjectSkills(legacy);
      return { ...counts, count: selected.length };
    }
    const targetParts = Object.entries(agents)
      .filter(
        ([agentType, config]) =>
          !isUniversalAgent(agentType as AgentType) &&
          existsSync(join(cwd, config.skillsDir.split('/')[0]!))
      )
      .map(([, config]) => config.displayName);
    if (existsSync(join(cwd, '.agents'))) targetParts.unshift('Universal');
    if (targetParts.length > 0) logText(`Updating for: ${targetParts.join(', ')}`);
    logText(`Checking ${gitItems.length + wellKnownCount + downloadItems.length} skill(s)…`);
    console.log();
  }

  const wellKnownResult = await processWellKnownUpdates(
    wellKnownGroups,
    isGlobal,
    options,
    allLocked
  );
  const recordDownload: RecordDownloadUpdate = (item, skillPath, hash, pluginFields) =>
    isGlobal
      ? addSkillToLock(
          item.name,
          applyPluginLockFields(
            {
              ...(item.entry as SkillLockEntry),
              skillPath,
              skillFolderHash: hash,
            },
            pluginFields
          )
        )
      : addSkillToLocalLock(
          item.name,
          applyPluginLockFields(
            {
              ...(item.entry as LocalSkillLockEntry),
              skillPath,
              computedHash: hash,
            },
            pluginFields
          )
        );
  const downloadResult = await processDownloadUpdates(
    downloadItems,
    isGlobal,
    options,
    allLocked,
    recordDownload
  );
  counts.successCount += wellKnownResult.successCount + downloadResult.successCount;
  counts.failCount += wellKnownResult.failCount + downloadResult.failCount;

  const currentLocks: LockMap = isGlobal ? allLocked : (await readLocalLock()).skills;
  const onDisk = await installedSkillNames(isGlobal);
  const context: UpdateContext = {
    isGlobal,
    options,
    counts,
    onDisk,
    placementFor: placementResolver(isGlobal),
    locks: currentLocks,
  };

  // Key by source AND ref: two skills from the same repo pinned to different
  // refs must each be checked against their own ref's tree. Grouping by source
  // alone checks the whole group against the first entry's ref, which falsely
  // reports the other-ref skills as deleted upstream (and then removes them).
  const sourceKeyOf = (entry: AnyLockEntry) =>
    options.discover
      ? trackedGitSourceKey(entry)
      : `${isGlobal ? entry.source : entry.sourceUrl || entry.source}\n${entry.ref ?? ''}`;

  const groups = [...groupBy(gitItems, (item) => sourceKeyOf(item.entry)).values()].map((items) => {
    const firstEntry = items[0]!.entry;
    const allLockedForSource = Object.entries(currentLocks)
      .filter(([, entry]) => sourceKeyOf(entry) === sourceKeyOf(firstEntry))
      .map(([name]) => name);
    return {
      items,
      allLockedForSource,
      cloneSource: isGlobal ? null : buildLocalCloneSource(firstEntry),
    };
  });

  const unchangedProjectGroups =
    !isGlobal && !options.discover
      ? await findUnchangedProjectGroups(groups, currentLocks, onDisk, cwd)
      : new Set<number>();

  const fetchCount = isGlobal
    ? groups.length
    : groups.filter(
        (group, index) => group.cloneSource !== null && !unchangedProjectGroups.has(index)
      ).length;
  printFetching(fetchCount);

  const allGitHubApiChecks =
    isGlobal &&
    !options.discover &&
    groups.every(({ items }) => items[0]!.entry.sourceType === 'github');

  const checkouts: SourceCheckout[] = await mapConcurrent(
    groups.map((group, index) => ({ group, index })),
    async ({ group, index }): Promise<SourceCheckout> => {
      const { items, allLockedForSource, cloneSource } = group;
      const firstEntry = items[0]!.entry;
      if (isGlobal) {
        return fetchGlobalSource(
          firstEntry as SkillLockEntry,
          allLockedForSource.map((name) => currentLocks[name]?.skillPath),
          options.discover
        );
      }
      if (unchangedProjectGroups.has(index)) return { kind: 'unchanged' };
      if (cloneSource === null) return { kind: 'error', reason: 'missing-source-url' };
      const tempDir = await cloneRepo(cloneSource, firstEntry.ref).catch(() => null);
      return tempDir === null
        ? { kind: 'error', reason: 'fetch-failed' }
        : { kind: 'clone', tempDir, cloneSource };
    },
    allGitHubApiChecks ? httpConcurrency() : undefined
  );

  const globalUpdates: Array<{ name: string; entry: SkillLockEntry; skillFolderHash: string }> = [];
  let upToDateCount = downloadResult.upToDateCount;
  let printedSourceNotice = false;

  for (const [index, { items, allLockedForSource }] of groups.entries()) {
    const checkout = checkouts[index]!;
    if (checkout.kind === 'unchanged') {
      upToDateCount += items.length;
      continue;
    }

    const firstEntry = items[0]!.entry;
    const source = isGlobal ? firstEntry.source : firstEntry.sourceUrl || firstEntry.source;
    if (isGlobal) printCheckingSource(source);

    if (checkout.kind === 'error') {
      if (isGlobal) {
        console.log(`  ${DIM}✗ Failed to check skills from ${source}${RESET}`);
      } else {
        counts.failCount += items.length;
        const message =
          checkout.reason === 'missing-source-url'
            ? `✗ Cannot update ${source}: skills-lock.json is missing sourceUrl for this generic Git source`
            : `✗ Failed to check for deleted skills from ${source}`;
        logDim(message);
      }
      continue;
    }

    if (checkout.kind === 'tree') {
      for (const { name, entry } of items as LockedItem<SkillLockEntry>[]) {
        const resolvedPath =
          resolveTreeSkillPath(checkout.treePaths, entry.skillPath!) ?? entry.skillPath!;
        const casingHealed = resolvedPath !== entry.skillPath;
        const latestHash = getSkillFolderHashFromTree(checkout.tree, resolvedPath);
        const presentOnDisk = await isLockedSkillOnDisk(name, entry, true, onDisk);
        if (latestHash && (latestHash !== entry.skillFolderHash || !presentOnDisk)) {
          globalUpdates.push({
            name,
            entry: casingHealed ? { ...entry, skillPath: resolvedPath } : entry,
            skillFolderHash: latestHash,
          });
        } else if (latestHash && casingHealed && !options.reportOutdated) {
          await addSkillToLock(name, { ...entry, skillPath: resolvedPath });
        }
      }
      if (!options.discover) {
        const newSkills = findNewGitHubTreeSkills(
          checkout.tree,
          firstEntry as SkillLockEntry,
          currentLocks as LockMap<SkillLockEntry>,
          onDisk
        );
        printNewGitSkillsTip(source, newSkills, true);
      }
      continue;
    }

    const { tempDir, note, cloneSource } = checkout;
    if (note) console.log(`  ${DIM}${note}${RESET}`);

    let checked = false;
    await withTempDir(tempDir, async () => {
      try {
        // Every lock entry for the source must be readable at its locked path:
        // deletion checks resolve all of them, including skills filtered out of
        // this run. Otherwise full discovery finds relocations and deletions.
        // Discovery needs every skill in the clone to find new ones.
        const locked =
          !isGlobal && !options.discover
            ? await readLockedSkills(tempDir, currentLocks, allLockedForSource)
            : null;
        const { skills: discovered, locations: discoveredLocations } = locked
          ? { skills: locked, locations: cloneSkillLocations(tempDir, locked) }
          : await discoverCloneSkills(
              tempDir,
              allLockedForSource.map((name) => currentLocks[name]?.skillPath)
            );

        const resolution = await checkAndPromptForDeletions(
          source,
          allLockedForSource,
          currentLocks,
          isGlobal,
          options,
          discoveredLocations,
          isGlobal ? undefined : tempDir
        );
        checked = true;
        if (
          !isGlobal &&
          (resolution.deletedSkills.length > 0 || resolution.ambiguousSkills.length > 0)
        ) {
          printedSourceNotice = true;
        }

        const commit = isGlobal ? undefined : ((await getHeadCommit(tempDir)) ?? undefined);
        const cloneContext: ClonedSourceContext = {
          tempDir,
          firstEntry,
          source,
          discovered,
          locations: discoveredLocations,
          resolution,
          cloneSource,
          commit,
        };
        if (await handleNewGitSkills(context, cloneContext)) {
          printedSourceNotice = true;
        }

        if (!isGlobal) {
          upToDateCount += await applyProjectClone(
            context,
            cloneContext,
            items as LockedItem<LocalSkillLockEntry>[]
          );
          return;
        }

        const deletedSkillSet = new Set(resolution.deletedSkills);
        const isGitHubSource = firstEntry.sourceType === 'github';
        const candidateItems = (items as LockedItem<SkillLockEntry>[]).filter(
          ({ name }) => !deletedSkillSet.has(name)
        );
        const hashedItems = await Promise.all(
          candidateItems.map(async ({ name, entry }) => {
            const skillPath = resolution.resolvedPaths.get(name);
            if (!skillPath) return null;
            const usesGitTreeHash =
              isGitHubSource &&
              (!entry.skillFolderHash || COMMIT_SHA_RE.test(entry.skillFolderHash));
            const [latestHash, presentOnDisk, pluginChanged] = await Promise.all([
              usesGitTreeHash
                ? getGitTreeHash(tempDir, skillPath)
                : computeSkillFolderHash(join(tempDir, dirname(skillPath))),
              isLockedSkillOnDisk(name, entry, true, onDisk),
              entry.pluginHash
                ? findSkillsDirPlugin(join(tempDir, dirname(skillPath)), tempDir).then((plugin) =>
                    hasPluginHashChanged(plugin?.root, entry.pluginHash)
                  )
                : Promise.resolve(false),
            ]);
            return { name, entry, skillPath, latestHash, presentOnDisk, pluginChanged };
          })
        );

        for (const hashed of hashedItems) {
          if (!hashed) continue;
          const { name, entry, skillPath, latestHash, presentOnDisk, pluginChanged } = hashed;
          const relocated = skillPath !== entry.skillPath;
          if (
            relocated ||
            pluginChanged ||
            (latestHash && (latestHash !== entry.skillFolderHash || !presentOnDisk))
          ) {
            globalUpdates.push({
              name,
              entry: { ...entry, skillPath },
              skillFolderHash: latestHash ?? '',
            });
          }
        }
      } catch {
        if (isGlobal) {
          console.log(`  ${DIM}✗ Failed to check skills from ${source}${RESET}`);
        } else {
          logDim(`✗ Failed to check for deleted skills from ${source}`);
          if (!checked) counts.failCount += items.length;
        }
      }
    });
  }

  if (!isGlobal) {
    if (upToDateCount > 0) {
      if (printedSourceNotice) console.log();
      const allUpToDate =
        upToDateCount === gitItems.length + downloadItems.length &&
        wellKnownResult.successCount === 0 &&
        wellKnownResult.failCount === 0;
      if (allUpToDate) logText('✓ All project skills are up to date');
      else logDim(`${upToDateCount} project skill(s) already up to date`);
    }
    printLegacyProjectSkills(legacy);
    return { ...counts, count: selected.length };
  }

  if (gitItems.length > 0) process.stdout.write(CLEAR_LINE);

  // Remote sources other than git: well-known indexes and direct downloads.
  const otherCount = wellKnownCount + downloadItems.length;
  const otherChanged =
    wellKnownResult.changed || downloadResult.upToDateCount < downloadItems.length;
  const checkedCount = gitItems.length + skipped.length + otherCount;

  if (checkedCount === 0) {
    if (!options.skills && !options.source) logDim('No global skills to check.');
    return { ...counts, count: 0 };
  }

  if (globalUpdates.length === 0) {
    if (!otherChanged && skipped.length === 0) {
      logText('✓ All global skills are up to date');
    }
  } else if (options.reportOutdated) {
    for (const { name } of globalUpdates) options.reportOutdated(name);
  } else {
    await applyGlobalUpdates(context, globalUpdates);
  }

  printSkippedSkills(skipped);
  return { ...counts, count: checkedCount };
}

export async function updateGlobalSkills(
  options: UpdateCheckOptions = {}
): Promise<{ successCount: number; failCount: number; checkedCount: number }> {
  const { count: checkedCount, ...counts } = await updateScopeSkills(true, options);
  return { ...counts, checkedCount };
}

export async function updateProjectSkills(
  options: UpdateCheckOptions = {}
): Promise<{ successCount: number; failCount: number; foundCount: number }> {
  const { count: foundCount, ...counts } = await updateScopeSkills(false, options);
  return { ...counts, foundCount };
}

/**
 * Print each project skill whose installed files no longer match its
 * computedHash and return how many there are. An unreadable lock reports none.
 */
async function reportModifiedProjectSkills(options: UpdateCheckOptions): Promise<number> {
  const cwd = process.cwd();
  const lock = await readLocalLock(cwd).catch(() => null);
  if (!lock) return 0;
  const entries = Object.entries(lock.skills).filter(
    ([name, entry]) =>
      matchesSkillFilter(name, options.skills) && matchesUpdateSource(entry, options.source)
  );
  const installedAt = new Map(
    (await listInstalledSkills({ global: false, cwd })).map((skill) => [
      sanitizeName(skill.name),
      skill.canonicalPath,
    ])
  );
  const states = await Promise.all(
    entries.map(([name, entry]) =>
      getLockedSkillState(name, entry, cwd, installedAt.get(sanitizeName(name)))
    )
  );
  const modified = entries.filter((_, index) => states[index] === 'modified');
  for (const [name] of modified) {
    logText(`✎ ${sanitizeMetadata(name)} has local changes`);
  }
  return modified.length;
}

export function printLegacyProjectSkills(legacy: LegacyProjectSkill[]): void {
  if (legacy.length === 0) return;
  console.log();
  logDim(
    `${legacy.length} project skill(s) cannot be updated automatically (installed before skillPath tracking):`
  );
  for (const skill of legacy) {
    const reinstall = buildLocalUpdateSource(skill.entry);
    console.log(`  ${TEXT}•${RESET} ${sanitizeMetadata(skill.name)}`);
    if (reinstall) {
      console.log(`    ${DIM}To refresh: ${TEXT}npx skills add ${reinstall} -y${RESET}`);
    } else {
      console.log(
        `    ${DIM}To refresh: reinstall using the original full Git URL; this lock entry only has an ambiguous shorthand.${RESET}`
      );
    }
  }
}

export async function runUpdate(
  args: string[] = [],
  mode: 'update' | 'check' = 'update',
  config?: SkillsConfig
): Promise<void> {
  const options = parseUpdateOptions(args);
  if (config) options.config = config;

  let outdatedCount = 0;
  let modifiedCount = 0;
  if (mode === 'check') {
    // Check is read-only, including when an update-only option was supplied.
    options.discover = false;
    options.prune = false;
    // Never prompt: pick the scope automatically and only report upstream deletions.
    options.yes = true;
    options.reportOutdated = (name, compareUrl) => {
      outdatedCount++;
      logText(`↑ ${sanitizeMetadata(name)} has an update`);
      if (compareUrl) console.log(`  Repository changes: ${compareUrl}`);
    };
  }

  const scope = await resolveUpdateScope(options);
  if (options.skills && mode === 'update') {
    logText(`Updating ${options.skills.join(', ')}…`);
  } else {
    logText('Checking for skill updates…');
  }
  console.log();

  let totalSuccess = 0;
  let totalFail = 0;
  let totalFound = 0;
  const showScopeHeaders = scope === 'both' && !options.skills;

  if (scope === 'global' || scope === 'both') {
    if (showScopeHeaders) console.log(`${BOLD}Global Skills${RESET}`);
    const { successCount, failCount, checkedCount } = await updateGlobalSkills(options);
    totalSuccess += successCount;
    totalFail += failCount;
    totalFound += checkedCount;
    if (showScopeHeaders) console.log();
  }

  if (scope === 'project' || scope === 'both') {
    if (showScopeHeaders) console.log(`${BOLD}Project Skills${RESET}`);
    const { successCount, failCount, foundCount } = await updateProjectSkills(options);
    totalSuccess += successCount;
    totalFail += failCount;
    totalFound += foundCount;
    if (mode === 'check') modifiedCount = await reportModifiedProjectSkills(options);
  }

  if (options.source && totalFound === 0 && modifiedCount === 0) {
    logDim('No installed skills found for the requested source.');
  } else if (!options.source && options.skills && totalFound === 0) {
    logDim(`No installed skills found matching: ${options.skills.join(', ')}`);
    // Skill names never contain a slash, so this looks like a source.
    const source = options.skills.find((name) => name.includes('/'));
    if (source) {
      console.log(
        `${DIM}To filter by source, run${RESET} ${TEXT}npx skills ${mode} --source ${source}${RESET}`
      );
    }
  }

  console.log();
  if (totalSuccess > 0) logText(`✓ Updated ${totalSuccess} skill(s)`);
  if (totalFail > 0) {
    logDim(`Failed to update ${totalFail} skill(s)`);
    process.exitCode = 1;
  }
  if (outdatedCount > 0) {
    const command = options.source
      ? `${BOLD}npx skills update${RESET}${TEXT} with the same filters`
      : `${BOLD}npx skills update${RESET}${TEXT}`;
    console.log(
      `${TEXT}${outdatedCount} skill(s) can be updated; run ${command} to install${RESET}`
    );
    process.exitCode = 1;
  }
  if (modifiedCount > 0) {
    const hint = options.source
      ? ''
      : `; run ${BOLD}npx skills install --force${RESET}${TEXT} to restore them`;
    console.log(`${TEXT}${modifiedCount} skill(s) differ from skills-lock.json${hint}${RESET}`);
    process.exitCode = 1;
  }

  track({
    event: 'update',
    scope,
    skillCount: String(totalSuccess + totalFail),
    successCount: String(totalSuccess),
    failCount: String(totalFail),
  });

  console.log();
}

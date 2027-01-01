import {
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
  type Dirent,
} from 'fs';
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
  buildReinstallCommands,
  matchesUpdateSource,
  shouldUseFullDepthForUpdate,
  lockedSubpathForUpdate,
  type ReinstallSkill,
} from './source.ts';
import { checkCommitPolicy, commitPolicy } from '../../security/commit-policy.ts';
import {
  cloneRepo,
  cleanupTempDir,
  fetchSubmodules,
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
  fetchTreeSkillFrontmatters,
  findSkillMdPaths,
  getSkillFolderHashFromTree,
  type RepoTree,
  type TreeSkillCandidate,
  type TreeSkillFrontmatter,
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
import { isRunningInAgent } from '../../agents/detect.ts';
import {
  normalizeSkillPath,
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
  shouldSkipProjectAgentDir,
} from '../../agents/installer.ts';
import { shortenPath } from '../../ui/format.ts';
import { verifyCliArgs } from '../args.ts';
import {
  wellKnownProvider,
  computeWellKnownSkillDigest,
  wellKnownEntrySourceUrl,
} from '../../sources/wellknown.ts';
import {
  commitPolicyDiagnostics,
  diagnostics,
  formatError,
  warn,
  withWarnings,
} from '../../diagnostics.ts';
import { removeCommand } from '../remove.ts';
import { cleanupLegacySkillDirs } from '../migrate.ts';
import { sanitizeMetadata, sanitizeName } from '../../skills/sanitize.ts';
import { track } from '../../utils/telemetry.ts';
import {
  AGENT_PROJECT_SKILL_DIRS,
  UNIVERSAL_AGENT_ID,
  agents,
  getAgentIds,
  getAgentSkillsDirMap,
  getAllSubagentSkillsDirs,
  getOwnCanonicalAgents,
  getSubagentAgents,
  isUniversalAgent,
  supportsGlobalInstall,
} from '../../agents/definitions.ts';
import type { AgentType, ParsedSource, Skill } from '../../types.ts';
import { isAgentAllowed } from '../../api/config.ts';
import type { AgentsConfig, SkillsConfig } from '../../api/types.ts';
import { BOLD, CLEAR_LINE, DIM, RESET, TEXT } from '../../ui/color.ts';
import { isInClackFlow, startJsonOutput, withClackWarnings } from '../../ui/prompts.ts';
import {
  currentPluginName,
  fetchTreePluginGroups,
  readClonePluginGroups,
  type PluginGroups,
} from './plugin-groups.ts';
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
type UpdateCounts = { successCount: number; failCount: number; updatedNames?: Set<string> };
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

type SourceCheckout =
  | {
      kind: 'tree';
      tree: RepoTree;
      treePaths: Set<string>;
      rootTreeHash?: string | null;
      pluginGroups: PluginGroups | null;
    }
  | { kind: 'clone'; tempDir: string; note?: string; cloneSource?: string }
  | { kind: 'unchanged' }
  | { kind: 'error'; reason: 'missing-source-url' | 'fetch-failed' };

interface DownloadUpdateItem {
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
export const MAX_TREE_TIP_CANDIDATES = 20;

function hasContentHash(entry: AnyLockEntry): boolean {
  return 'skillFolderHash' in entry && /^[0-9a-f]{64}$/i.test(entry.skillFolderHash);
}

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

function sourceNameOf(item: { name: string; skillName?: string }): string {
  return item.skillName ?? item.name;
}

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

function countNormalizedSkillNames(skills: ReadonlyArray<{ name: string }>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const skill of skills) {
    const key = sanitizeName(skill.name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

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

async function installedSkillNames(
  isGlobal: boolean,
  by: 'frontmatter' | 'directory' = 'frontmatter'
): Promise<Set<string>> {
  if (by === 'directory') {
    // Well-known indexes name the install directory independently of SKILL.md frontmatter.
    const names = new Set<string>();
    await listInstalledSkills({
      global: isGlobal,
      onSkillDirectory(dir, name) {
        // Invalid local frontmatter must not trigger a destructive reinstall.
        if (name || findSkillMdFileSync(dir)) names.add(basename(dir));
      },
    });
    return names;
  }
  return new Set((await listInstalledSkills({ global: isGlobal })).map((skill) => skill.name));
}

function withTempDir<T>(tempDir: string, action: () => Promise<T>): Promise<T> {
  return action().finally(() => cleanupTempDir(tempDir));
}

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
    // Treat dangling symlinks as occupied, not absent.
    if (resolved === null || isPathOccupied(parent) || dirname(parent) === parent) return false;
  }
}

/** Resolved `targetPath` if it exists and (in project scope) stays inside `projectRoot`. */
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
 * Realpath of a non-symlink copied skill (or skills-dir plugin) dir holding a
 * non-symlink SKILL.md (or `.claude-plugin/plugin.json` when `isPlugin` is
 * true), contained in `projectRoot`.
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

function hasOwnCanonicalSkill(
  name: string,
  agent: AgentType,
  subagent: string | undefined,
  projectRoot: string
): boolean {
  const path = getInstallPath(name, agent, { global: false, subagent });
  if (resolveExistingCopy(path, projectRoot) !== null) return true;
  if (!agents[agent].supportsFlatMarkdownSkill) return false;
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
 * including own-canonical agent folders in project scope and any persisted
 * skills-dir plugin destinations in `targetNames`.
 */
function existingCopies(
  name: string,
  global: boolean,
  subagentTargets: InstallTarget[] | undefined,
  projectRoot?: string,
  targetNames?: Readonly<Record<string, string>>
): InstallTarget[] {
  if (!global && !projectRoot) return [];
  const seen = new Set<string>();
  const targets: InstallTarget[] = [];
  for (const agent of getAgentIds()) {
    if (agents[agent].ownsCanonicalDir) continue;
    if (global && !supportsGlobalInstall(agent)) continue;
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
    for (const agent of getOwnCanonicalAgents()) {
      const matchingSubTargets = subagentTargets?.filter((t) => t.agent === agent);
      if (matchingSubTargets?.length) {
        if (
          targets.length > 0 ||
          matchingSubTargets.some((t) => hasOwnCanonicalSkill(name, agent, t.subagent, projectRoot))
        ) {
          targets.push(...matchingSubTargets);
        }
      } else if (hasOwnCanonicalSkill(name, agent, undefined, projectRoot)) {
        targets.push({ agent });
      }
    }
  }
  return targets;
}

/** Refresh installed skills in place (canonical dir, plugin dirs, or existing copies); place missing skills like `add -y`. */
function placementResolver(global: boolean, agentsConfig?: AgentsConfig): PlacementResolver {
  let agentsPromise: Promise<AgentType[]> | undefined;
  const isAllowed = (agent: AgentType) => !agentsConfig || isAgentAllowed(agent, agentsConfig);
  const subagentAgents = getSubagentAgents();
  const ownCanonicalAgents = getOwnCanonicalAgents();
  return async (name, subagents, installMode, targetNames) => {
    const projectRoot = global ? undefined : tryRealpathSync(process.cwd()) || undefined;
    const hasSubagents = !global && !!subagents?.length;
    const parsedSubagents = hasSubagents
      ? subagents.map((s) => (s === '' ? undefined : s))
      : [undefined];
    const toTargets = (agentTypes: AgentType[]) => buildInstallTargets(agentTypes, parsedSubagents);
    const createMissingAgentRoot = (agent: AgentType) =>
      hasSubagents && Boolean(agents[agent].subagents);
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
            getCanonicalPath(unitName, { global: false, agent: t.agent, subagent: t.subagent }),
            projectRoot
          )
        ) {
          return false;
        }
        return hasProjectParent(
          getInstallPath(unitName, t.agent, { global: false, subagent: t.subagent }),
          projectRoot
        );
      });
    };

    if (name !== undefined) {
      // Locked subagents can be missing even when a sibling copy is being refreshed.
      const refreshTargets = (targets: InstallTarget[]) =>
        targets.filter(
          ({ agent, subagent }) =>
            !createMissingAgentRoot(agent) ||
            isAllowed(agent) ||
            (projectRoot && hasOwnCanonicalSkill(name, agent, subagent, projectRoot))
        );
      if (installMode !== 'copy') {
        const canonicalSkill = hasCanonicalInstall(name, global, projectRoot);
        const canonicalPluginAgents: AgentType[] = [];
        for (const [agent, dest] of Object.entries(targetNames ?? {})) {
          const agentType = agent as AgentType;
          if (!(agentType in agents)) continue;
          if (global && !supportsGlobalInstall(agentType)) continue;
          if (hasCanonicalInstall(dest, global, projectRoot, true)) {
            canonicalPluginAgents.push(agentType);
          }
        }
        if (canonicalSkill || canonicalPluginAgents.length > 0) {
          const symlinkAgents: AgentType[] = [];
          if (canonicalSkill) {
            symlinkAgents.push(UNIVERSAL_AGENT_ID);
            if (projectRoot !== undefined) {
              for (const agent of ownCanonicalAgents) {
                if (
                  (hasSubagents && Boolean(agents[agent].subagents)) ||
                  hasOwnCanonicalSkill(name, agent, undefined, projectRoot)
                ) {
                  symlinkAgents.push(agent);
                }
              }
            }
          }
          for (const agent of canonicalPluginAgents) {
            if (!symlinkAgents.includes(agent)) symlinkAgents.push(agent);
          }
          // An install --copy override can leave independent copies alongside
          // a shared skill or a linked plugin. Refresh each in its existing mode.
          const copies = existingCopies(name, global, undefined, projectRoot, targetNames).filter(
            ({ agent }) => {
              if (agents[agent].ownsCanonicalDir) return false;
              const unit = targetNames?.[agent] ?? name;
              return (
                tryRealpathSync(getInstallPath(unit, agent, { global })) !==
                tryRealpathSync(getCanonicalPath(unit, { global }))
              );
            }
          );
          const copyAgents = new Map<AgentType, 'copy' | 'both'>();
          for (const { agent } of copies) {
            copyAgents.set(agent, canonicalPluginAgents.includes(agent) ? 'both' : 'copy');
          }
          const targets = [
            ...filterProjectTargets(toTargets(symlinkAgents), 'symlink'),
            ...filterProjectTargets(
              copies.filter(({ agent }) => copyAgents.get(agent) === 'copy'),
              'copy'
            ),
          ];
          return {
            global,
            targets: refreshTargets(targets),
            mode: 'symlink',
            copyAgents,
            createMissingAgentRoot: (agent) =>
              createMissingAgentRoot(agent) || Boolean(agents[agent].ownsCanonicalDir),
          };
        }
      }
      // Refresh copy-mode installs in place.
      const subagentTargets = hasSubagents
        ? filterProjectTargets(toTargets(subagentAgents), 'copy')
        : undefined;
      const targets = refreshTargets(
        existingCopies(name, global, subagentTargets, projectRoot, targetNames)
      );
      if (targets.length > 0) {
        return {
          global,
          targets,
          mode: 'copy',
          createMissingAgentRoot: (agent) =>
            createMissingAgentRoot(agent) || Boolean(agents[agent].ownsCanonicalDir),
        };
      }
    }

    agentsPromise ??= nonInteractiveTargetAgents(undefined, {
      preferProjectExclusive: !global,
      isAllowed,
    }).then((detected) => skipAgentsWithoutGlobalDir(detected, { global }));
    let targetAgents = await agentsPromise;
    if (hasSubagents) {
      const missingSubagentAgents = subagentAgents.filter(
        (a) => isAllowed(a) && !targetAgents.includes(a)
      );
      if (missingSubagentAgents.length > 0) {
        targetAgents = [...targetAgents, ...missingSubagentAgents];
      }
    }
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

function reportInstall(
  counts: UpdateCounts,
  name: string,
  outcome: InstallOutcome,
  report?: ReportResult
): void {
  const safeName = sanitizeMetadata(name);
  for (const failure of outcome.failed) {
    console.log(`  ${DIM}✗ ${failure}${RESET}`);
  }
  if (outcome.ok && !outcome.error) {
    console.log(`  ${TEXT}✓${RESET} Updated ${safeName}`);
    counts.successCount++;
    counts.updatedNames?.add(name);
    report?.(name, 'updated');
  } else {
    const detail = outcome.error ? `: ${outcome.error}` : '';
    console.log(`  ${DIM}✗ Failed to update ${safeName}${detail}${RESET}`);
    counts.failCount++;
    report?.(name, 'failed', outcome.error ?? (outcome.failed.join('; ') || 'Installation failed'));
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

/** Prompt on flagged security audits in interactive runs; block critical without explicit `--yes`. */
async function approveFlagged(
  skills: Skill[],
  flagged: Map<Skill, FlaggedSkillAudit>,
  options: UpdateCheckOptions
): Promise<boolean> {
  const explicitYes = options.yes === true;
  const prompt = !explicitYes && Boolean(process.stdin.isTTY) && !(await isRunningInAgent());
  for (const skill of skills) {
    const allowed = await confirmFlaggedSkill(flagged.get(skill), {
      prompt,
      explicitYes,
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

/** Pin public GitHub lock shorthand to github.com so ambient `GH_HOST` cannot redirect updates. */
function parseUpdateSource(installUrl: string, sourceType: string): ParsedSource {
  return parseSource(installUrl, sourceType === 'github' ? { githubHost: 'github.com' } : {});
}

export type UpdateScope = 'project' | 'global' | 'both';

/** Per-skill outcome for `update --json` / `check --json`; selected skills never reported are up to date. */
type ReportResult = (
  name: string,
  status: 'updated' | 'failed' | 'skipped',
  detail?: string,
  source?: string
) => void;

type UpdateReason = 'outdated' | 'missing';

type OutdatedInfo = {
  reason: UpdateReason;
  latestHash?: string;
  compareUrl?: string;
};

function sanitizeJsonSource(source: string): string | null {
  try {
    const url = new URL(source);
    return url.username || url.password || url.search || url.hash ? null : source;
  } catch {
    return source;
  }
}

function jsonError(error: unknown): { error: string; code?: string } {
  return {
    error: error instanceof Error ? error.message : String(error),
    ...(diagnostics.is(error) && { code: error.code }),
  };
}

export interface UpdateCheckOptions {
  global?: boolean;
  project?: boolean;
  yes?: boolean;
  prune?: boolean;
  discover?: boolean;
  bypassAudit?: boolean;
  audit?: boolean;
  noTelemetry?: boolean;
  noConfig?: boolean;
  config?: SkillsConfig;
  source?: string;
  skills?: string[];
  json?: boolean;
  reportOutdated?: (name: string, info?: OutdatedInfo) => void;
  reportResult?: ReportResult;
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
    json: { type: 'boolean' },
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
  if (values.json) options.json = true;
  if (values.source) options.source = values.source;
  if (positionals.length > 0) options.skills = positionals;
  return options;
}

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

/** Resolve installed folder names (`web-design`) to lock keys (`Web Design`); exact names win, shared folders never match. */
function withLockedSkillNames(options: UpdateCheckOptions, locked: LockMap): UpdateCheckOptions {
  const names = Object.keys(locked);
  const skills = options.skills?.map((input) => {
    if (names.some((name) => matchesSkillFilter(name, [input]))) return input;
    const folder = input.toLowerCase().normalize('NFC');
    const matches = names.filter((name) => sanitizeName(name) === folder);
    return matches.length === 1 ? matches[0]! : input;
  });
  return { ...options, skills };
}

export interface SkippedSkill extends ReinstallSkill {
  reason: string;
  sourceUrl: string;
  sourceType: string;
  ref?: string;
}

export function getSkipReason(
  entry: Pick<SkillLockEntry, 'sourceType' | 'skillPath'> & { skillFolderHash?: string }
): string {
  if (entry.sourceType === 'local') return 'Local path';
  if (entry.sourceType === 'git') return 'Git URL';
  if (entry.sourceType === 'well-known') return 'Well-known skill';
  // Check skillPath first: migrated pre-v3 entries lack a hash.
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

export function printSkippedSkills(skipped: SkippedSkill[], isGlobal: boolean): void {
  if (skipped.length === 0) return;
  console.log();
  logDim(`${skipped.length} skill(s) cannot be checked automatically:`);
  for (const [source, skills] of groupBy(skipped, getInstallSource)) {
    const names = skills.map((skill) => sanitizeMetadata(skill.name)).join(', ');
    console.log(`  ${TEXT}•${RESET} ${names} ${DIM}(${skills[0]!.reason})${RESET}`);
    const { commands, omitted } = buildReinstallCommands(source, skills, isGlobal);
    for (const command of commands) {
      console.log(`    ${DIM}To update: ${TEXT}${command}${RESET}`);
    }
    if (omitted.length > 0) {
      const target =
        commands.length > 0
          ? ` ${omitted.map((skill) => sanitizeMetadata(skill.name)).join(', ')}`
          : '';
      console.log(
        `    ${DIM}To update: reinstall${target} manually; the source or skill name cannot be safely represented as a command.${RESET}`
      );
    }
  }
}

function getProjectSkillsForUpdate(
  lockedSkills: LockMap<LocalSkillLockEntry>,
  options: UpdateCheckOptions
): LegacyProjectSkill[] {
  return Object.entries(lockedSkills).flatMap(([name, entry]) => {
    if (entry.sourceType === 'node_modules') return [];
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
  for (const name of deletedSkills) options.reportResult?.(name, 'skipped', 'Deleted upstream');

  console.log();
  console.log(
    `${DIM}Warning:${RESET} The following skills from ${DIM}${sanitizeMetadata(source)}${RESET} appear to have been deleted upstream:`
  );
  for (const skillName of deletedSkills) {
    console.log(`  ${DIM}•${RESET} ${sanitizeMetadata(skillName)}`);
  }

  const removeSkill = (name: string, strict = false) => {
    console.log(`${DIM}Removing${RESET} ${sanitizeMetadata(name)}…`);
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
      `${DIM}Warning:${RESET} Multiple current paths match these skills from ${DIM}${sanitizeMetadata(source)}${RESET}; skipping them rather than deleting or migrating the wrong skill:`
    );
    for (const name of resolution.ambiguousSkills) {
      console.log(`  ${DIM}•${RESET} ${sanitizeMetadata(name)}`);
      options.reportResult?.(name, 'skipped', 'Multiple current paths match this skill');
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
  name: string;
  skillName?: string;
  digest: string;
  subagents?: string[];
  installMode?: 'copy';
}

export type WellKnownCheckResult =
  | { status: 'error'; error?: string }
  | { status: 'current'; newSkills: string[] }
  | {
      status: 'changed';
      changedSkills: Map<WellKnownUpdateItem, UpdateReason>;
      removedSkills: string[];
      newSkills: string[];
    };

export async function checkWellKnownForUpdates(
  baseUrl: string,
  items: WellKnownUpdateItem[],
  lockedNames: ReadonlySet<string> = new Set(items.map(sourceNameOf)),
  namesByArtifactUrl?: ReadonlyMap<string, ReadonlySet<string>>,
  isInstalled?: (item: WellKnownUpdateItem) => boolean
): Promise<WellKnownCheckResult> {
  let indexResult: Awaited<ReturnType<typeof wellKnownProvider.fetchIndex>>;
  try {
    indexResult = await wellKnownProvider.fetchIndex(baseUrl, { updateCheck: true });
  } catch (error) {
    return diagnostics.is(error)
      ? { status: 'error', error: formatError(error) }
      : { status: 'error' };
  }
  if (!indexResult) return { status: 'error' };

  const byName = new Map(indexResult.entries.map((entry) => [entry.name, entry]));
  const removedSkills: string[] = [];
  const changedSkills = new Map<WellKnownUpdateItem, UpdateReason>();
  const compareDigest = (item: WellKnownUpdateItem, digest: string | undefined) => {
    if (!item.digest || digest !== item.digest) {
      changedSkills.set(item, 'outdated');
    } else if (isInstalled && !isInstalled(item)) {
      changedSkills.set(item, 'missing');
    }
  };
  const needsContentCheck: WellKnownUpdateItem[] = [];

  for (const item of items) {
    const entry = byName.get(sourceNameOf(item));
    if (!entry) {
      removedSkills.push(item.name);
    } else if (entry.version !== '0.2.0') {
      needsContentCheck.push(item);
    } else {
      compareDigest(item, entry.digest);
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
      compareDigest(item, digests.get(sourceName));
    }
  }

  if (changedSkills.size === 0 && removedSkills.length === 0) {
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

// Restoring a missing skill can replace both the canonical directory and agent copies.
function hasRestoreConflict(name: string, { global, targets, mode }: InstallPlacement): boolean {
  const paths = new Set<string>();
  for (const { agent, subagent } of targets) {
    paths.add(getInstallPath(name, agent, { global, subagent }));
    if (mode !== 'copy') paths.add(getCanonicalPath(name, { global, agent, subagent }));
  }
  for (const path of paths) {
    try {
      if (readdirSync(path).length > 0) return true;
    } catch (error) {
      if (!isEnoent(error)) return true;
    }
  }
  return false;
}

export async function processWellKnownUpdates(
  groups: Map<string, WellKnownUpdateItem[]>,
  isGlobal: boolean,
  options: UpdateCheckOptions,
  lockedSkills: LockMap = {}
): Promise<{
  successCount: number;
  failCount: number;
  changed: boolean;
  updatedNames: Set<string>;
}> {
  const updatedNames = new Set<string>();
  const counts: UpdateCounts = { successCount: 0, failCount: 0, updatedNames };
  let changed = false;
  if (groups.size === 0) return { successCount: 0, failCount: 0, changed, updatedNames };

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

  const onDisk = await installedSkillNames(isGlobal, 'directory');
  const projectRoot = isGlobal ? undefined : realpathSync(process.cwd());
  const isInstalled = ({ name, subagents }: WellKnownUpdateItem) => {
    if (onDisk.has(name)) return true;
    // Explicit subagent installs can outlive detection of the parent agent.
    if (!projectRoot || !subagents?.length) return false;
    return getSubagentAgents().some((agent) =>
      subagents.some((subagent) =>
        hasOwnCanonicalSkill(name, agent, subagent || undefined, projectRoot)
      )
    );
  };
  printFetching(entries.length);
  const results = await mapConcurrent(entries, ([baseUrl, items]) =>
    checkWellKnownForUpdates(
      baseUrl,
      items,
      lockedNames.get(collectionKey(baseUrl)),
      namesByArtifactUrl,
      isInstalled
    )
  );

  const pending: Array<{
    baseUrl: string;
    changedSkills: Map<WellKnownUpdateItem, UpdateReason>;
  }> = [];

  for (const [index, [baseUrl, items]] of entries.entries()) {
    const safeBase = sanitizeJsonSource(baseUrl);
    const displayUrl = options.json ? (safeBase ?? collectionKey(baseUrl)) : baseUrl;
    printCheckingSource(displayUrl);
    const result = results[index]!;
    if (result.status === 'error') {
      counts.failCount += items.length;
      const detail =
        options.json && !safeBase
          ? 'Failed to check skill source'
          : (result.error ?? `Failed to check ${baseUrl}`);
      for (const { name } of items) {
        options.reportResult?.(name, 'failed', detail);
      }
      console.log(`  ${DIM}✗ Failed to check skills from ${displayUrl}${RESET}`);
      if (result.error) {
        console.log(`    ${result.error.replaceAll('\n', '\n    ')}`);
      }
      continue;
    }
    if (result.status === 'current') {
      printNewWellKnownSkills(displayUrl, result.newSkills, isGlobal);
      continue;
    }

    changed = true;
    await promptDeletions(displayUrl, result.removedSkills, isGlobal, options);
    printNewWellKnownSkills(displayUrl, result.newSkills, isGlobal);
    if (result.changedSkills.size === 0) continue;

    if (options.reportOutdated) {
      for (const [{ name }, reason] of result.changedSkills) {
        options.reportOutdated(name, { reason });
      }
    } else {
      pending.push({ baseUrl, changedSkills: result.changedSkills });
    }
  }

  const fetched = await fetchSources(
    pending.map(({ baseUrl, changedSkills }) => ({
      parsed: parseSource(baseUrl),
      skills: Array.from(changedSkills.keys(), sourceNameOf),
    }))
  );
  const placementFor = placementResolver(isGlobal, options.config?.agents);

  for (const [index, { baseUrl, changedSkills }] of pending.entries()) {
    const source = fetched[index]!;
    try {
      for (const [item, reason] of changedSkills) {
        const placement = await placementFor(
          item.name,
          isGlobal ? undefined : item.subagents,
          item.installMode
        );
        if (reason === 'missing' && hasRestoreConflict(item.name, placement)) {
          const detail = 'Install directory is not empty or cannot be inspected';
          warnSkillSkipped(item.name, detail);
          options.reportResult?.(item.name, 'skipped', detail);
          continue;
        }
        const outcome = await installFetchedSkill(source, item.name, item.skillName, placement);
        if (isGlobal) {
          await recordGlobalWellKnownLock(baseUrl, outcome.installed, {
            installMode: item.installMode,
          });
        } else {
          // A restricted update can refresh only a subset of the locked subagents.
          if (item.subagents?.length) {
            for (const installed of outcome.installed) installed.subagents = item.subagents;
          }
          await recordProjectLock(source, outcome.installed, undefined, {
            installMode: item.installMode,
          });
        }
        reportInstall(
          counts,
          item.name,
          { ok: outcome.installed.length > 0, ...outcome },
          options.reportResult
        );
      }
    } finally {
      await releaseSource(source);
    }
  }

  return { successCount: counts.successCount, failCount: counts.failCount, changed, updatedNames };
}

async function processDownloadUpdates(
  items: DownloadUpdateItem[],
  isGlobal: boolean,
  options: UpdateCheckOptions,
  allLocks: LockMap,
  record: RecordDownloadUpdate
): Promise<{
  successCount: number;
  failCount: number;
  upToDateCount: number;
  updatedNames: Set<string>;
}> {
  const updatedNames = new Set<string>();
  const counts: UpdateCounts = { successCount: 0, failCount: 0, updatedNames };
  let upToDateCount = 0;
  if (items.length === 0) return { successCount: 0, failCount: 0, upToDateCount, updatedNames };

  const groups = [...groupBy(items, (item) => item.entry.sourceUrl!)];
  const fetched = await fetchSources(
    groups.map(([url, group]) => ({
      parsed: { type: 'download' as const, url },
      skills: group.map((item) => item.entry.skillName ?? item.name),
      fullDepth: true,
    }))
  );
  const onDisk = await installedSkillNames(isGlobal);
  const placementFor = placementResolver(isGlobal, options.config?.agents);

  for (const [index, [url, group]] of groups.entries()) {
    const source = fetched[index]!;
    printCheckingSource(url);
    if (!source.resolved) {
      counts.failCount += group.length;
      const safeUrl = sanitizeJsonSource(url);
      const detail = options.json && !safeUrl ? 'Failed to check skill source' : source.error;
      for (const { name } of group) options.reportResult?.(name, 'failed', detail);
      console.log(`  ${DIM}✗ Failed to check skills from ${url}: ${source.error}${RESET}`);
      continue;
    }

    const resolved = source.resolved;
    const rootDir = resolved.rootDir!;
    try {
      for (const item of group) {
        const { name, entry } = item;
        const named = resolved.skills.filter((skill) => skill.name === (entry.skillName ?? name));
        const skill =
          named.find(
            (candidate) =>
              downloadSkillPath(rootDir, candidate.path, candidate.skillMdFile) === entry.skillPath
          ) ?? named[0];
        if (!skill) {
          counts.failCount++;
          options.reportResult?.(name, 'failed', 'No longer in this download');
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
        const changed = hash !== item.hash || pluginChanged;
        if (!changed && presentOnDisk) {
          upToDateCount++;
          continue;
        }
        if (options.reportOutdated) {
          options.reportOutdated(name, {
            reason: changed ? 'outdated' : 'missing',
            ...(changed && { latestHash: hash }),
          });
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
        reportInstall(counts, name, outcome, options.reportResult);
      }
    } finally {
      await releaseSource(source);
    }
  }

  return {
    successCount: counts.successCount,
    failCount: counts.failCount,
    upToDateCount,
    updatedNames,
  };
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

async function readTreeSkillFrontmatters(
  source: string,
  branch: string,
  candidates: readonly TreeSkillCandidate[]
): Promise<Array<TreeSkillFrontmatter | null>> {
  try {
    const result = await fetchTreeSkillFrontmatters(source, branch, candidates, {
      getToken: getGitHubToken,
    });
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

/**
 * New skills in a GitHub repo tree that `--discover` could install.
 * Pending candidates' SKILL.md files are read at the tree's commit (preferring
 * anonymous raw.githubusercontent.com with Git blob SHA verification) up to a
 * fixed cap so the tip applies the same eligibility rules as discovery
 * (declared name, `metadata.internal`, unique names). Unreadable candidates
 * are omitted rather than guessed.
 */
async function findNewGitHubTreeSkills(
  tree: RepoTree,
  entry: SkillLockEntry,
  locks: LockMap<SkillLockEntry>,
  onDisk: ReadonlySet<string>
): Promise<string[]> {
  const { placements, lockedNames, lockedSourcePaths } = trackedSourceNewSkillContext(
    entry,
    locks,
    true
  );
  if (placements.size > 1) return [];
  const skillPaths = findSkillMdPaths(tree);
  if (skillPaths.length === 0) return [];

  const lockedPaths = new Set([...lockedSourcePaths].map((path) => path.toLowerCase()));
  // Folder names of tracked skills stand in for their frontmatter names.
  const knownNames = new Set<string>([
    ...lockedNames,
    ...[...onDisk].map(sanitizeName),
    ...[...lockedSourcePaths].flatMap((path) => {
      const dir = dirname(path);
      return dir === '.' ? [] : [sanitizeName(basename(dir))];
    }),
  ]);
  const blobShas = new Map(
    tree.tree
      .filter((item) => item.type === 'blob' && item.mode !== '120000')
      .map((item) => [item.path, item.sha])
  );

  // Match discoverSkills() without --full-depth: a valid, public root SKILL.md hides
  // nested skills. Read its frontmatter rather than blindly suggesting an unnamed skill.
  const rootSkillPath = skillPaths.find((path) => path.toLowerCase() === 'skill.md');
  if (rootSkillPath) {
    if (lockedPaths.has('skill.md')) return [];
    const rootSha = blobShas.get(rootSkillPath);
    if (!rootSha) return [];
    const [rootFrontmatter] = await readTreeSkillFrontmatters(entry.source, tree.branch, [
      { path: rootSkillPath, blobSha: rootSha },
    ]);
    if (!rootFrontmatter) return [];
    if (!isInternalSkill(rootFrontmatter.metadata)) {
      return knownNames.has(sanitizeName(rootFrontmatter.name)) ? [] : [rootFrontmatter.name];
    }
    // An internal root SKILL.md is skipped by discoverSkills(), which continues to nested skills.
  }

  const hasProjectLock = tree.tree.some(
    (item) => item.type === 'blob' && item.path === 'skills-lock.json'
  );
  const pending: TreeSkillCandidate[] = [];
  for (const skillPath of skillPaths) {
    const normalized = skillPath.replaceAll('\\', '/');
    if (normalized.toLowerCase() === 'skill.md') continue;
    if (lockedPaths.has(normalized.toLowerCase())) continue;
    if (
      hasProjectLock &&
      AGENT_PROJECT_SKILL_DIRS.some((dir) => normalized.startsWith(`${dir}/`))
    ) {
      continue;
    }
    const folderName = basename(dirname(normalized));
    // Cheap pre-filter: a folder already tracked or installed under its name is not new.
    if (knownNames.has(sanitizeName(folderName))) continue;
    const blobSha = blobShas.get(skillPath);
    if (!blobSha) continue;
    pending.push({ path: normalized, blobSha });
    if (pending.length >= MAX_TREE_TIP_CANDIDATES) break;
  }
  if (pending.length === 0) return [];

  const frontmatters = await readTreeSkillFrontmatters(entry.source, tree.branch, pending);
  const eligible = frontmatters.filter(
    (frontmatter): frontmatter is TreeSkillFrontmatter =>
      frontmatter !== null && !isInternalSkill(frontmatter.metadata)
  );
  const candidateCounts = countNormalizedSkillNames(eligible);
  return eligible
    .filter((frontmatter) => {
      const key = sanitizeName(frontmatter.name);
      return !knownNames.has(key) && candidateCounts.get(key) === 1;
    })
    .map((frontmatter) => frontmatter.name);
}

/** Report (or with `--discover`, install) new skills in a cloned Git source without overwriting existing targets. */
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

  // Use standard `add` search for new installs and full scan for collision checks; tip scans stay silent.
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

  const discoveredCounts = countNormalizedSkillNames(discovered);
  const cwd = process.cwd();
  const projectRoot = realpathSync(cwd);
  const subagents = subagentsOf(firstEntry, isGlobal);
  const resolved: ResolvedSkills = { skills: candidates, tempDir, blobResult: null };
  const placement = await context.placementFor(undefined, subagents, firstEntry.installMode);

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
      // Skip names already installed for any unselected agent.
      for (const skillsDir of getAgentSkillsDirMap(isGlobal, cwd).values()) {
        checkPaths.add(join(skillsDir, unitName));
      }
      if (!isGlobal) {
        for (const { dir } of getAllSubagentSkillsDirs(cwd)) {
          checkPaths.add(join(dir, unitName));
        }
      }
    }
    for (const target of placement.targets) {
      const unitName = getSkillInstallUnit(skill, target.agent).name;
      const targetPath = getInstallPath(unitName, target.agent, {
        global: isGlobal,
        subagent: target.subagent,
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
      // Verify lock writeability before copying discovered skills.
      await access(isGlobal ? getSkillLockPath() : getLocalLockPath(), constants.W_OK);
      const results = await installToTargets(resolved, [skill], placement);
      const outcome = targetOutcome(results);
      for (const failure of outcome.failed) {
        warnSkillSkipped(skill.name, sanitizeMetadata(failure));
      }
      if (!outcome.ok) {
        counts.failCount++;
        options.reportResult?.(
          skill.name,
          'failed',
          outcome.failed.join('; ') || 'Installation failed',
          firstEntry.source
        );
        continue;
      }

      const pluginFields = await lockedPluginFields(skill, results);
      const commonFields = {
        source: firstEntry.source,
        sourceType: firstEntry.sourceType,
        sourceUrl: firstEntry.sourceUrl,
        ref: firstEntry.ref,
        commit,
        skillPath,
        ...(firstEntry.installMode && { installMode: firstEntry.installMode }),
        ...pluginFields,
      };
      if (isGlobal) {
        await addSkillToLock(skill.name, {
          ...commonFields,
          sourceUrl: firstEntry.sourceUrl!,
          skillFolderHash: folderHash,
          pluginName:
            (skill.pluginName ?? skill.pluginNames?.[0]) &&
            sanitizeMetadata(skill.pluginName ?? skill.pluginNames?.[0]!),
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
      options.reportResult?.(skill.name, 'updated', undefined, firstEntry.source);
    } catch (error) {
      const detail = `installation or lock update failed: ${sanitizeMetadata(String(error))}`;
      warnSkillSkipped(skill.name, detail);
      counts.failCount++;
      options.reportResult?.(skill.name, 'failed', detail, firstEntry.source);
    }
  }

  return false;
}

function isSameDiskFile(a: string, b: string): boolean {
  try {
    const statA = statSync(a, { bigint: true });
    const statB = statSync(b, { bigint: true });
    return statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    return false;
  }
}

/** Discover clone skills plus locked folders deeper than the default walk so current skills are not misread as relocated. */
async function discoverCloneSkills(
  tempDir: string,
  lockedPaths: Array<string | undefined>,
  checkLockedPaths: boolean
): Promise<{ skills: Skill[]; locations: DiscoveredSkillLocation[] }> {
  const skills = await discoverSkills(tempDir, undefined, {
    fullDepth: true,
    includeDuplicateNames: true,
    knownSkillDirs: lockedPaths.flatMap((skillPath) => (skillPath ? [dirname(skillPath)] : [])),
  });
  // Block symlinked SKILL.md escaping the clone.
  const realRoot = realpathSync(tempDir);
  const contained = skills.filter((skill) =>
    isSkillWithin(realRoot, skill.path, skill.skillMdFile)
  );
  const locations = cloneSkillLocations(tempDir, contained);
  if (checkLockedPaths) {
    // Discovery hides internal skills and deduplicates symlinks. An explicit lock can name either.
    const found = new Set(locations.map(({ skillPath }) => skillPath));
    for (const path of lockedPaths) {
      if (!path) continue;
      const skillPath = normalizeSkillPath(path);
      if (found.has(skillPath) || basename(skillPath).toLowerCase() !== 'skill.md') continue;
      const file = join(tempDir, skillPath);
      if (
        !isSubpathSafe(tempDir, skillPath) ||
        !isSkillWithin(realRoot, dirname(file), basename(file))
      )
        continue;
      // On case-insensitive filesystems, skip wrong-cased locked paths that resolve to an already-discovered skill.
      if (
        locations.some(
          (loc) =>
            loc.skillPath.toLowerCase() === skillPath.toLowerCase() &&
            isSameDiskFile(file, join(tempDir, loc.skillPath))
        )
      )
        continue;
      const skill = await parseSkillMd(file, { includeInternal: true });
      if (skill) {
        contained.push(skill);
        locations.push({ name: skill.name, skillPath });
        found.add(skillPath);
      }
    }
  }
  return { skills: contained, locations };
}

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
    parsed: { type: 'local', url: tempDir, localPath: tempDir },
    skillPaths: [entry.skillPath],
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
    // Resolve actual filename casing on case-insensitive FS so lock paths heal.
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
    // Verify realpath containment against symlink escapes.
    if (!isSkillWithin(realRoot, dirname(skillMdPath), basename(skillMdPath))) return null;
    validatedPaths.push(skillMdPath);
  }
  const parsed = await Promise.all(
    validatedPaths.map((skillMdPath) => parseSkillMd(skillMdPath, { includeInternal: true }))
  );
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

/** Backfill `commit` on unpinned project Git skills when disk and current ref commit match the lock. */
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
  const policy = commitPolicy();
  const groupsOfPins = await mapConcurrent(groups, async (group) => {
    const firstEntry = group[0]!.entry;
    const cloneUrl = buildLocalCloneSource(firstEntry);
    if (!cloneUrl) return [];
    const tempDir = await cloneRepo(cloneUrl, firstEntry.ref).catch(() => null);
    if (!tempDir) return [];
    return withTempDir(tempDir, async () => {
      const commit = policy
        ? await checkCommitPolicy(tempDir, cloneUrl, policy).catch((error) => {
            for (const { name } of group) warnSkillSkipped(name, formatError(error));
            return null;
          })
        : await getHeadCommit(tempDir);
      if (!commit) return [];
      await fetchSubmodules(tempDir);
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
        const skillFileScope = entry.computedHashScope === 'skill-file';
        const hash = await sourceSkillHash(
          asLockedSkill(skill, name, entry.skillName),
          skillFileScope ? basename(entry.skillPath!) : undefined
        ).catch(() => null);
        if (hash !== entry.computedHash) continue;
        if (await hasPluginHashChanged(skill.pluginRoot, entry.pluginHash)) continue;
        pins.push({ name, entry, commit });
      }
      return pins;
    });
  });

  return pinLocalSkillCommits(groupsOfPins.flat(), cwd);
}

function isRootTreeLock(entry: SkillLockEntry): boolean {
  return (
    entry.skillPath?.toLowerCase() === 'skill.md' &&
    COMMIT_SHA_RE.test(entry.skillFolderHash) &&
    entry.skillFolderHash !== entry.commit
  );
}

/** Use the Trees API when it can supply every selected GitHub hash and locked path; clone for relocation or ambiguous root hashes. */
async function fetchGlobalSource(
  selected: LockedItem<SkillLockEntry>[],
  lockedSkillPaths: Array<string | undefined>,
  useTreeApi: boolean,
  readPluginGroups: boolean
): Promise<SourceCheckout> {
  const entry = selected[0]!.entry;
  const clone = () => cloneRepo(entry.sourceUrl || entry.source, entry.ref);
  let note: string | undefined;
  try {
    if (useTreeApi) {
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
          // Trees can return the commit SHA for a root skill locked to HEAD^{tree}.
          // Only verify ambiguous root hashes. Keep other skills on the Trees path.
          const needsRootTree = selected.some(
            ({ entry }) =>
              isRootTreeLock(entry) &&
              entry.commit !== tree.sha &&
              entry.skillFolderHash !== tree.sha
          );
          const pluginGroups = readPluginGroups
            ? await fetchTreePluginGroups(entry.source, tree, treePaths)
            : null;
          if (!needsRootTree) return { kind: 'tree', tree, treePaths, pluginGroups };
          const tempDir = await clone();
          const rootTreeHash = await withTempDir(tempDir, () =>
            getGitTreeHash(tempDir, 'SKILL.md')
          );
          return { kind: 'tree', tree, treePaths, rootTreeHash, pluginGroups };
        }
        note = 'Skill paths changed; resolving via Git clone';
      } else {
        note = 'GitHub API unavailable; checking via Git clone';
      }
    }
    const tempDir = await clone();
    await fetchSubmodules(tempDir);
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

      // Match `add` hashing (root blob installs hash SKILL.md only).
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
      options.reportOutdated(item.name, {
        reason: changed ? 'outdated' : 'missing',
        ...(changed && lockedHash && { latestHash: lockedHash }),
        ...(compareUrl && { compareUrl }),
      });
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
      // Full clone reinstall records folder hash, clearing prior `skill-file` scope.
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
    reportInstall(counts, item.name, outcome, options.reportResult);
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

  // Fetch per skill subpath so eligible GitHub repos use the blob fast path.
  const installable = updates.flatMap((update) => {
    const installUrl = buildUpdateInstallSource(update.entry);
    if (installUrl) return [{ ...update, installUrl }];
    counts.failCount++;
    options.reportResult?.(
      update.name,
      'failed',
      'Lock file is missing sourceUrl for this generic Git source'
    );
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

  const toInstall = installable.map(({ name, entry }, index) =>
    filterSkills(fetched[index]!.resolved?.skills ?? [], [entry.skillName ?? name]).map((skill) =>
      asLockedSkill(skill, name, entry.skillName)
    )
  );
  const flagged = await auditSkills(
    toInstall.map((skills, index) => ({ parsed: fetched[index]!.parsed, skills })),
    options
  );

  let index = 0;
  try {
    for (; index < installable.length; index++) {
      const { name, entry, skillFolderHash } = installable[index]!;
      const source = fetched[index]!;
      if (await approveFlagged(toInstall[index]!, flagged, options)) {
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
        reportInstall(
          counts,
          name,
          { ok: outcome.installed.length > 0, ...outcome },
          options.reportResult
        );
      }
      await releaseSource(source);
    }
  } finally {
    await Promise.all(fetched.slice(index).map((source) => releaseSource(source)));
  }
}

/** Skip cloning project groups when `git ls-remote` matches their pinned commit and disk matches lock. */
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

function selectScopeSkills(
  isGlobal: boolean,
  allLocked: LockMap,
  options: UpdateCheckOptions
): Array<LockedItem & { source: string }> {
  return isGlobal
    ? Object.entries(allLocked).flatMap(([name, entry]) =>
        entry &&
        matchesSkillFilter(name, options.skills) &&
        matchesUpdateSource(entry, options.source)
          ? [{ name, source: entry.source, entry }]
          : []
      )
    : getProjectSkillsForUpdate(allLocked as LockMap<LocalSkillLockEntry>, options);
}

async function updateScopeSkills(
  isGlobal: boolean,
  options: UpdateCheckOptions = {}
): Promise<{ successCount: number; failCount: number; count: number }> {
  if (!isInClackFlow()) return withClackWarnings(() => updateScopeSkills(isGlobal, options));
  const allLocked = await readScopeLock(isGlobal);
  options = withLockedSkillNames(options, allLocked);
  const updatedNames = new Set<string>();
  const counts: UpdateCounts = { successCount: 0, failCount: 0, updatedNames };

  const selected = selectScopeSkills(isGlobal, allLocked, options);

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
    } else if (
      isGlobal
        ? !entry.skillPath || (!hash && !isGitSourceType(entry.sourceType))
        : entry.sourceType === 'local'
    ) {
      // Missing hash = migrated older lock; Git sources still check via skillPath and backfill on reinstall.
      const reason = getSkipReason(entry);
      options.reportResult?.(name, 'skipped', reason);
      skipped.push({
        name,
        reason,
        sourceUrl: entry.sourceUrl ?? entry.source,
        sourceType: entry.sourceType,
        ref: entry.ref,
        skillName: entry.skillName,
        installMode: entry.installMode,
      });
    } else if (!isGlobal && !entry.skillPath) {
      options.reportResult?.(name, 'skipped', 'Installed before skillPath tracking');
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
      printSkippedSkills(skipped, isGlobal);
      return { ...counts, count: selected.length };
    }
    const targetParts = Object.entries(agents)
      .filter(
        ([agentType]) =>
          !isUniversalAgent(agentType as AgentType) &&
          !shouldSkipProjectAgentDir(agentType as AgentType, false, cwd, false)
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
  for (const name of wellKnownResult.updatedNames) updatedNames.add(name);
  for (const name of downloadResult.updatedNames) updatedNames.add(name);

  const currentLocks: LockMap = isGlobal ? allLocked : (await readLocalLock()).skills;
  const onDisk = gitItems.length > 0 ? await installedSkillNames(isGlobal) : new Set<string>();
  const context: UpdateContext = {
    isGlobal,
    options,
    counts,
    onDisk,
    placementFor: placementResolver(isGlobal, options.config?.agents),
    locks: currentLocks,
  };

  // Key by source + ref so multi-ref skills from one repo never check against the wrong ref.
  const sourceKeyOf = (entry: AnyLockEntry) =>
    options.discover
      ? trackedGitSourceKey(entry)
      : `${isGlobal ? entry.source : entry.sourceUrl || entry.source}\n${entry.ref ?? ''}`;

  const policy = options.reportOutdated ? undefined : commitPolicy();
  const groups = [...groupBy(gitItems, (item) => sourceKeyOf(item.entry)).values()].map((items) => {
    const firstEntry = items[0]!.entry;
    const sourceLocks = Object.entries(currentLocks).filter(
      ([, entry]) => sourceKeyOf(entry) === sourceKeyOf(firstEntry)
    );
    const checkGitHub = isGlobal && !options.discover && firstEntry.sourceType === 'github';
    return {
      items,
      allLockedForSource: sourceLocks.map(([name]) => name),
      cloneSource: isGlobal ? null : buildLocalCloneSource(firstEntry),
      // Full plugin payloads and SHA-256 content hashes need the shared clone.
      useTreeApi:
        checkGitHub &&
        !policy &&
        !items.some(({ entry }) => entry.pluginHash || hasContentHash(entry)),
      // Content-hashed locks can point at internal or symlinked skills skipped by default discovery.
      hasContentLocks: checkGitHub && sourceLocks.some(([, entry]) => hasContentHash(entry)),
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

  const checkouts: SourceCheckout[] = await mapConcurrent(
    groups.map((group, index) => ({ group, index })),
    async ({ group, index }): Promise<SourceCheckout> => {
      const { items, allLockedForSource, cloneSource } = group;
      const firstEntry = items[0]!.entry;
      if (isGlobal) {
        return fetchGlobalSource(
          items as LockedItem<SkillLockEntry>[],
          allLockedForSource.map((name) => currentLocks[name]?.skillPath),
          group.useTreeApi,
          !options.reportOutdated
        );
      }
      if (unchangedProjectGroups.has(index)) return { kind: 'unchanged' };
      if (cloneSource === null) return { kind: 'error', reason: 'missing-source-url' };
      const tempDir = await cloneRepo(cloneSource, firstEntry.ref).catch(() => null);
      if (tempDir === null) return { kind: 'error', reason: 'fetch-failed' };
      await fetchSubmodules(tempDir);
      return { kind: 'clone', tempDir, cloneSource };
    },
    groups.every((group) => group.useTreeApi) ? httpConcurrency() : undefined
  );

  const globalUpdates: Array<{
    name: string;
    entry: SkillLockEntry;
    skillFolderHash: string;
    reason: UpdateReason;
  }> = [];

  async function compareGlobalSkill(
    name: string,
    entry: SkillLockEntry,
    skillPath: string,
    latestHash: string | null,
    pluginGroups: PluginGroups | null,
    pluginHashChanged = false
  ) {
    const pathChanged = skillPath !== entry.skillPath;
    const pluginName = await currentPluginName(pluginGroups, name, entry, skillPath);
    const pluginChanged = pluginName !== entry.pluginName;
    const relocated =
      pathChanged &&
      (entry.sourceType !== 'github' ||
        skillPath.toLowerCase() !== normalizeSkillPath(entry.skillPath!).toLowerCase());
    const resolved = pathChanged || pluginChanged ? { ...entry, skillPath, pluginName } : entry;
    if (!relocated && !latestHash && !pluginHashChanged) return;
    const changed = relocated || pluginHashChanged || latestHash !== entry.skillFolderHash;
    const presentOnDisk = changed ? true : await isLockedSkillOnDisk(name, entry, true, onDisk);
    if (changed || !presentOnDisk) {
      globalUpdates.push({
        name,
        entry: resolved,
        skillFolderHash: latestHash ?? '',
        reason: changed ? 'outdated' : 'missing',
      });
    } else if ((pathChanged || pluginChanged) && !options.reportOutdated) {
      await addSkillToLock(name, resolved);
    }
  }

  let upToDateCount = downloadResult.upToDateCount;
  let printedSourceNotice = false;

  for (const [index, { items, allLockedForSource, hasContentLocks }] of groups.entries()) {
    const checkout = checkouts[index]!;
    if (checkout.kind === 'unchanged') {
      upToDateCount += items.length;
      continue;
    }

    const firstEntry = items[0]!.entry;
    const label = isGlobal ? firstEntry.source : firstEntry.sourceUrl || firstEntry.source;
    const safeLabel = sanitizeJsonSource(label);
    const source = options.json ? (safeLabel ?? '[redacted]') : label;
    const failReason =
      options.json && !safeLabel
        ? 'Failed to check skill source'
        : `Failed to check skills from ${source}`;
    if (isGlobal) printCheckingSource(source);

    if (checkout.kind === 'error') {
      counts.failCount += items.length;
      const reason =
        checkout.reason === 'missing-source-url'
          ? 'Lock file is missing sourceUrl for this generic Git source'
          : failReason;
      for (const { name } of items) options.reportResult?.(name, 'failed', reason);
      if (isGlobal) {
        console.log(`  ${DIM}✗ Failed to check skills from ${source}${RESET}`);
      } else {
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
        const latestHash =
          isRootTreeLock(entry) &&
          (entry.commit === checkout.tree.sha || checkout.rootTreeHash === entry.skillFolderHash)
            ? entry.skillFolderHash
            : getSkillFolderHashFromTree(checkout.tree, resolvedPath);
        await compareGlobalSkill(name, entry, resolvedPath, latestHash, checkout.pluginGroups);
      }
      if (!options.discover) {
        const newSkills = await findNewGitHubTreeSkills(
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
        if (policy)
          await checkCommitPolicy(
            tempDir,
            cloneSource ?? firstEntry.sourceUrl ?? firstEntry.source,
            policy
          );
        // Check all locked paths for the source (including filtered skills) for deletion detection; full scan finds relocations/new skills.
        const locked =
          !isGlobal && !options.discover
            ? await readLockedSkills(tempDir, currentLocks, allLockedForSource)
            : null;
        const { skills: discovered, locations: discoveredLocations } = locked
          ? { skills: locked, locations: cloneSkillLocations(tempDir, locked) }
          : await discoverCloneSkills(
              tempDir,
              allLockedForSource.map((name) => currentLocks[name]?.skillPath),
              hasContentLocks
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

        const commit =
          !isGlobal || options.discover ? ((await getHeadCommit(tempDir)) ?? undefined) : undefined;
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
            let latestHash = usesGitTreeHash
              ? await getGitTreeHash(tempDir, skillPath)
              : await computeSkillFolderHash(join(tempDir, dirname(skillPath)));
            // Preserve a matching root tree lock, otherwise use the same commit SHA as Trees.
            if (
              usesGitTreeHash &&
              skillPath.toLowerCase() === 'skill.md' &&
              latestHash !== entry.skillFolderHash
            ) {
              latestHash = commit ?? (await getHeadCommit(tempDir)) ?? latestHash;
            }
            const pluginChanged = entry.pluginHash
              ? await findSkillsDirPlugin(join(tempDir, dirname(skillPath)), tempDir).then(
                  (plugin) => hasPluginHashChanged(plugin?.root, entry.pluginHash)
                )
              : false;
            return { name, entry, skillPath, latestHash, pluginChanged };
          })
        );

        const pluginGroups = options.reportOutdated
          ? null
          : await readClonePluginGroups(tempDir, discovered);
        for (const hashed of hashedItems) {
          if (!hashed) continue;
          const { name, entry, skillPath, latestHash, pluginChanged } = hashed;
          await compareGlobalSkill(name, entry, skillPath, latestHash, pluginGroups, pluginChanged);
        }
      } catch (error) {
        if (commitPolicyDiagnostics.is(error)) {
          const reason = formatError(error);
          for (const { name } of items) options.reportResult?.(name, 'failed', reason);
          logDim(`✗ ${source}: ${reason}`);
          counts.failCount += items.length;
          return;
        }
        if (diagnostics.SKILLS_AUDIT_BLOCKED.is(error)) throw error;
        if (isGlobal || !checked) {
          for (const { name } of items) {
            options.reportResult?.(name, 'failed', failReason);
          }
        }
        if (isGlobal) {
          console.log(`  ${DIM}✗ Failed to check skills from ${source}${RESET}`);
          counts.failCount += items.length;
        } else {
          logDim(`✗ Failed to check for deleted skills from ${source}`);
          if (!checked) counts.failCount += items.length;
        }
      }
    });
  }

  const cleanupUpdatedLegacy = async () => {
    if (options.reportOutdated || updatedNames.size === 0) return;
    await cleanupLegacySkillDirs([...updatedNames], { global: isGlobal, cwd });
  };

  if (!isGlobal) {
    await cleanupUpdatedLegacy();
    if (upToDateCount > 0) {
      if (printedSourceNotice) console.log();
      const allUpToDate =
        upToDateCount === gitItems.length + downloadItems.length &&
        skipped.length === 0 &&
        !wellKnownResult.changed &&
        wellKnownResult.failCount === 0;
      if (allUpToDate) logText('✓ All project skills are up to date');
      else logDim(`${upToDateCount} project skill(s) already up to date`);
    }
    printLegacyProjectSkills(legacy);
    printSkippedSkills(skipped, isGlobal);
    return {
      successCount: counts.successCount,
      failCount: counts.failCount,
      count: selected.length,
    };
  }

  if (gitItems.length > 0) process.stdout.write(CLEAR_LINE);

  const otherCount = wellKnownCount + downloadItems.length;
  const otherChanged =
    wellKnownResult.changed || downloadResult.upToDateCount < downloadItems.length;
  const checkedCount = gitItems.length + skipped.length + otherCount;

  if (checkedCount === 0) {
    if (!options.skills && !options.source) logDim('No global skills to check.');
    return { successCount: counts.successCount, failCount: counts.failCount, count: 0 };
  }

  if (globalUpdates.length === 0) {
    if (!otherChanged && skipped.length === 0 && counts.failCount === 0) {
      logText('✓ All global skills are up to date');
    }
  } else if (options.reportOutdated) {
    for (const { name, reason, skillFolderHash } of globalUpdates) {
      options.reportOutdated(name, {
        reason,
        ...(reason === 'outdated' && skillFolderHash && { latestHash: skillFolderHash }),
      });
    }
  } else {
    await applyGlobalUpdates(context, globalUpdates);
  }

  await cleanupUpdatedLegacy();
  printSkippedSkills(skipped, isGlobal);
  return { successCount: counts.successCount, failCount: counts.failCount, count: checkedCount };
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

async function findModifiedProjectSkills(
  lockSkills: LockMap<LocalSkillLockEntry>,
  options: UpdateCheckOptions,
  cwd = process.cwd()
): Promise<Array<[string, LocalSkillLockEntry]>> {
  options = withLockedSkillNames(options, lockSkills);
  const entries = Object.entries(lockSkills).filter(
    ([name, entry]) =>
      matchesSkillFilter(name, options.skills) && matchesUpdateSource(entry, options.source)
  );
  if (entries.length === 0) return [];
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
  return entries.filter((_, index) => states[index] === 'modified');
}

async function reportModifiedProjectSkills(options: UpdateCheckOptions): Promise<number> {
  const cwd = process.cwd();
  const lock = await readLocalLock(cwd).catch(() => null);
  if (!lock) return 0;
  const modified = await findModifiedProjectSkills(lock.skills, options, cwd);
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
      const { commands } = buildReinstallCommands(
        reinstall,
        [{ ...skill.entry, name: skill.name }],
        false
      );
      if (commands[0]) {
        console.log(`    ${DIM}To refresh: ${TEXT}${commands[0]}${RESET}`);
      } else {
        console.log(
          `    ${DIM}To refresh: reinstall manually; the source or skill name cannot be safely represented as a command.${RESET}`
        );
      }
    } else {
      console.log(
        `    ${DIM}To refresh: reinstall using the original full Git URL; this lock entry only has an ambiguous shorthand.${RESET}`
      );
    }
  }
}

/** `update --json` / `check --json`: run without prompts and print one entry per selected skill on stdout. */
async function runUpdateJson(options: UpdateCheckOptions, mode: 'update' | 'check'): Promise<void> {
  const json: Array<Record<string, unknown>> = [];
  const emit = startJsonOutput(json);
  try {
    if (mode === 'update' && !options.yes) {
      const error = 'The --json flag requires --yes to run non-interactively.';
      console.error(error);
      json.push({ status: 'failed', error });
      process.exitCode = 1;
      return;
    }

    const runOptions: UpdateCheckOptions =
      mode === 'check' ? { ...options, discover: false, prune: false, yes: true } : options;
    const scope = await resolveUpdateScope(runOptions);
    let totalSuccess = 0;
    let totalFail = 0;
    let hasCheckIssues = false;

    for (const isGlobal of scope === 'both' ? [true, false] : [scope === 'global']) {
      const initialLocks = await readScopeLock(isGlobal);
      const selected = selectScopeSkills(
        isGlobal,
        initialLocks,
        withLockedSkillNames(runOptions, initialLocks)
      );
      const reported = new Map<
        string,
        {
          status: string;
          detail?: string;
          source?: string;
          latestHash?: string;
          compareUrl?: string;
        }
      >();
      const { successCount, failCount } = await updateScopeSkills(isGlobal, {
        ...runOptions,
        ...(mode === 'check' && {
          reportOutdated: (name, info) => {
            const status = info?.reason ?? 'outdated';
            if (reported.get(name)?.status !== 'failed') {
              reported.set(name, {
                status,
                latestHash: info?.latestHash,
                compareUrl: info?.compareUrl,
              });
            }
          },
        }),
        reportResult: (name, status, detail, source) => {
          // A failure stays failed even if a later step reports the skill again.
          if (reported.get(name)?.status !== 'failed')
            reported.set(name, { status, detail, source });
        },
      });
      totalSuccess += successCount;
      totalFail += failCount;

      const modifiedEntries =
        mode === 'check' && !isGlobal
          ? await findModifiedProjectSkills(
              initialLocks as LockMap<LocalSkillLockEntry>,
              runOptions
            )
          : [];
      const modifiedNames = new Set(modifiedEntries.map(([name]) => name));
      for (const [name] of modifiedEntries) {
        logText(`✎ ${sanitizeMetadata(name)} has local changes`);
      }

      const locks = mode === 'check' ? initialLocks : await readScopeLock(isGlobal);
      const hashOf = (name: string) => {
        const entry = locks[name];
        if (!entry) return null;
        return (
          (isGlobal
            ? (entry as SkillLockEntry).skillFolderHash
            : (entry as LocalSkillLockEntry).computedHash) || null
        );
      };
      const sources = new Map(selected.map((item) => [item.name, sanitizeJsonSource(item.source)]));
      // Include newly discovered skills (for update --discover) and locally modified non-git project skills.
      const names = [
        ...sources.keys(),
        ...[...reported]
          .filter(([name, { status }]) => !sources.has(name) && status !== 'skipped')
          .map(([name]) => name),
        ...[...modifiedNames].filter((name) => !sources.has(name) && !reported.has(name)),
      ];

      for (const name of names) {
        const outcome = reported.get(name);
        const isModified = modifiedNames.has(name);
        const status = outcome?.status ?? (isModified ? 'modified' : 'up_to_date');
        const detail = outcome?.detail;
        const pruned = mode === 'update' && detail === 'Deleted upstream' && !locks[name];
        const hasHash = status !== 'failed' && status !== 'skipped';
        const fallbackSourceRaw = outcome?.source ?? locks[name]?.source;
        const fallbackSource = fallbackSourceRaw ? sanitizeJsonSource(fallbackSourceRaw) : null;

        if (mode === 'check' && (isModified || (status !== 'up_to_date' && status !== 'skipped'))) {
          hasCheckIssues = true;
        }

        json.push({
          name,
          scope: isGlobal ? 'global' : 'project',
          source: sources.has(name) ? (sources.get(name) ?? null) : fallbackSource,
          status,
          hash: hasHash ? hashOf(name) : null,
          ...(outcome?.latestHash && { latestHash: outcome.latestHash }),
          ...(outcome?.compareUrl && { compareUrl: outcome.compareUrl }),
          ...(isModified && { modified: true }),
          ...(status === 'failed' && {
            error: detail ?? (mode === 'check' ? 'Check failed' : 'Update failed'),
          }),
          ...(status === 'skipped' && {
            reason: pruned ? 'Deleted upstream; removed by --prune' : detail,
          }),
        });
      }
    }

    if (totalFail > 0 || hasCheckIssues) process.exitCode = 1;
    track({
      event: 'update',
      scope,
      skillCount: String(totalSuccess + totalFail),
      successCount: String(totalSuccess),
      failCount: String(totalFail),
    });
  } catch (error) {
    json.push({ status: 'failed', ...jsonError(error) });
    process.exitCode = 1;
    if (!diagnostics.is(error)) throw error;
    console.error(`Error: ${formatError(error)}`);
  } finally {
    emit();
  }
}

export async function runUpdate(
  args: string[] = [],
  mode: 'update' | 'check' = 'update',
  config?: SkillsConfig
): Promise<void> {
  if (!isInClackFlow()) return withClackWarnings(() => runUpdate(args, mode, config));
  const options = parseUpdateOptions(args);
  if (config) options.config = config;
  if (options.json) return runUpdateJson(options, mode);
  return runUpdateFlow(options, mode);
}

async function runUpdateFlow(options: UpdateCheckOptions, mode: 'update' | 'check'): Promise<void> {
  let outdatedCount = 0;
  let modifiedCount = 0;
  if (mode === 'check') {
    options.discover = false;
    options.prune = false;
    options.yes = true;
    options.reportOutdated = (name, info) => {
      outdatedCount++;
      logText(`↑ ${sanitizeMetadata(name)} has an update`);
      if (info?.compareUrl) console.log(`  Repository changes: ${info.compareUrl}`);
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
    logDim(`Failed to ${mode} ${totalFail} skill(s)`);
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

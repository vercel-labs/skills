import { constants, existsSync, lstatSync, readdirSync, realpathSync } from 'fs';
import { access } from 'fs/promises';
import { basename, join, dirname, relative, sep } from 'path';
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
} from '../add/targets.ts';
import {
  downloadSkillPath,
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
  type DiscoveredSkillLocation,
  type SkillLocationResolution,
} from './relocation.ts';
import { getCanonicalPath, getInstallPath, listInstalledSkills } from '../../agents/installer.ts';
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

function printFetching(sourceCount: number): void {
  if (sourceCount === 0) return;
  console.log(`${DIM}Fetching ${sourceCount} source${sourceCount === 1 ? '' : 's'}…${RESET}`);
}

/**
 * Where a reinstalled skill goes: what `add -y` would pick, with Eve fanned
 * out over the subagents recorded at install time (`''` is the root agent)
 * and the install mode the user chose. A global update does not prioritize Eve
 * and skips agents without a global directory when another target can take it.
 */
function placementResolver(
  global: boolean
): (subagents?: string[], installMode?: 'copy') => Promise<InstallPlacement> {
  let agentsPromise: Promise<AgentType[]> | undefined;
  return async (subagents, installMode) => {
    agentsPromise ??= nonInteractiveTargetAgents(undefined, { preferEve: !global }).then(
      (detected) => skipAgentsWithoutGlobalDir(detected, { global })
    );
    let targetAgents = await agentsPromise;
    const hasSubagents = !global && !!subagents?.length;
    if (hasSubagents && !targetAgents.includes('eve')) targetAgents = [...targetAgents, 'eve'];
    const targets = buildInstallTargets(
      targetAgents,
      hasSubagents ? subagents.map((s) => (s === '' ? undefined : s)) : [undefined]
    );
    return {
      global,
      targets,
      mode: installMode ?? defaultInstallMode(targets, global),
      createMissingAgentRoot: (agent) => hasSubagents && agent === 'eve',
    };
  };
}

/** Print per-target failures and the skill's verdict; true when at least one target took it. */
function reportInstall(
  name: string,
  outcome: { ok: boolean; failed: string[]; error?: string }
): boolean {
  const safeName = sanitizeMetadata(name);
  for (const failure of outcome.failed) console.log(`  ${DIM}✗ ${failure}${RESET}`);
  if (outcome.ok && !outcome.error) {
    console.log(`  ${TEXT}✓${RESET} Updated ${safeName}`);
    return true;
  }
  console.log(
    `  ${DIM}✗ Failed to update ${safeName}${outcome.error ? `: ${outcome.error}` : ''}${RESET}`
  );
  return false;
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

/** Skills present on disk in a scope; a locked skill missing here is reinstalled. */
async function installedSkillNames(global: boolean): Promise<Set<string>> {
  return new Set((await listInstalledSkills({ global })).map((skill) => skill.name));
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
    knownSkillDirs: lockedPaths.flatMap((path) => (path ? [dirname(path)] : [])),
  });
  // A SKILL.md linked to a host file would lend its local name and metadata to
  // the update and to the audit request that follows it.
  const realRoot = realpathSync(tempDir);
  const contained = skills.filter((skill) => isSkillWithin(realRoot, skill.path));
  return { skills: contained, locations: cloneSkillLocations(tempDir, contained) };
}

/** Repo-relative `SKILL.md` path, with forward slashes, as the lock records it. */
function repoSkillMdPath(root: string, skillDir: string): string {
  return join(relative(root, skillDir), 'SKILL.md').split(sep).join('/');
}

function cloneSkillLocations(tempDir: string, skills: Skill[]): DiscoveredSkillLocation[] {
  return skills.map((skill) => ({
    name: skill.name,
    skillPath: repoSkillMdPath(tempDir, skill.path),
  }));
}

function targetOutcome(results: TargetInstallResult[]): { ok: boolean; failed: string[] } {
  return {
    ok: results.some((r) => r.success),
    failed: results.filter((r) => !r.success).map((r) => `${r.agent}: ${r.error}`),
  };
}

/** Resolve the nearest existing parent before writing into a project. */
function hasProjectParent(path: string, project: string): boolean {
  let parent = dirname(path);
  while (true) {
    try {
      const resolved = realpathSync(parent);
      return resolved === project || resolved.startsWith(project + sep);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      try {
        // A dangling symlink must not be treated as an absent directory.
        lstatSync(parent);
        return false;
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
      const next = dirname(parent);
      if (next === parent) return false;
      parent = next;
    }
  }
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

/**
 * Public GitHub lock entries use owner/repo shorthand to preserve the exact
 * skill subpath. Pin that shorthand to github.com so an ambient GH_HOST for a
 * GitHub Enterprise account cannot redirect an existing public installation.
 */
function parseUpdateSource(installUrl: string, sourceType: string) {
  return parseSource(installUrl, sourceType === 'github' ? { githubHost: 'github.com' } : {});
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

  // Check 1: skills-lock.json exists
  const lockPath = join(dir, 'skills-lock.json');
  if (existsSync(lockPath)) {
    return true;
  }

  // Check 2: .agents/skills/ has at least one skill
  const skillsDir = join(dir, '.agents', 'skills');
  try {
    const entries = readdirSync(skillsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const skillMd = join(skillsDir, entry.name, 'SKILL.md');
        if (existsSync(skillMd)) {
          return true;
        }
      }
    }
  } catch {
    // Directory doesn't exist
  }

  return false;
}

/**
 * Determine the update/check scope via interactive prompt or auto-detection.
 */
export async function resolveUpdateScope(options: UpdateCheckOptions): Promise<UpdateScope> {
  if (options.skills && options.skills.length > 0) {
    if (options.global) return 'global';
    if (options.project) return 'project';
    return 'both';
  }

  if (options.global && options.project) {
    return 'both';
  }
  if (options.global) {
    return 'global';
  }
  if (options.project) {
    return 'project';
  }
  if (options.config?.scope) {
    return options.config.scope;
  }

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
  if (!filter || filter.length === 0) return true;
  const lower = name.toLowerCase();
  return filter.some((f) => f.toLowerCase() === lower);
}

export interface SkippedSkill {
  name: string;
  reason: string;
  sourceUrl: string;
  sourceType: string;
  ref?: string;
}

export function getSkipReason(entry: SkillLockEntry): string {
  if (entry.sourceType === 'local') {
    return 'Local path';
  }
  if (entry.sourceType === 'git') {
    return 'Git URL';
  }
  if (entry.sourceType === 'well-known') {
    return 'Well-known skill';
  }
  // Checked first: a migrated pre-v3 entry has no hash but is not a private repo.
  if (!entry.skillPath) {
    return 'No skill path recorded';
  }
  if (!entry.skillFolderHash) {
    return 'Private or deleted repo';
  }
  return 'No version tracking';
}

export function getInstallSource(skill: SkippedSkill): string {
  let url = skill.sourceUrl;
  if (skill.sourceType === 'well-known') {
    const idx = url.indexOf('/.well-known/');
    if (idx !== -1) {
      url = url.slice(0, idx);
    }
  }
  return formatSourceInput(url, skill.ref);
}

export function printSkippedSkills(skipped: SkippedSkill[]): void {
  if (skipped.length === 0) return;
  console.log();
  console.log(`${DIM}${skipped.length} skill(s) cannot be checked automatically:${RESET}`);

  const grouped = new Map<string, SkippedSkill[]>();
  for (const skill of skipped) {
    const source = getInstallSource(skill);
    const existing = grouped.get(source) || [];
    existing.push(skill);
    grouped.set(source, existing);
  }

  for (const [source, skills] of grouped) {
    if (skills.length === 1) {
      const skill = skills[0]!;
      console.log(
        `  ${TEXT}•${RESET} ${sanitizeMetadata(skill.name)} ${DIM}(${skill.reason})${RESET}`
      );
    } else {
      const reason = skills[0]!.reason;
      const names = skills.map((s) => sanitizeMetadata(s.name)).join(', ');
      console.log(`  ${TEXT}•${RESET} ${names} ${DIM}(${reason})${RESET}`);
    }
    console.log(`    ${DIM}To update: ${TEXT}npx skills add ${source} -g -y${RESET}`);
  }
}

function getProjectSkillsForUpdate(
  lockedSkills: Record<string, LocalSkillLockEntry>,
  options: UpdateCheckOptions
) {
  const skills: Array<{ name: string; source: string; entry: LocalSkillLockEntry }> = [];

  for (const [name, entry] of Object.entries(lockedSkills)) {
    if (!matchesSkillFilter(name, options.skills)) continue;
    if (entry.sourceType === 'node_modules' || entry.sourceType === 'local') {
      continue;
    }
    if (!matchesUpdateSource(entry, options.source)) continue;
    skills.push({ name, source: entry.sourceUrl || entry.source, entry });
  }

  return skills;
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
  for (const s of deletedSkills) {
    console.log(`  ${DIM}•${RESET} ${s}`);
  }

  const isNonInteractive = options.yes || !process.stdin.isTTY;

  if (options.prune) {
    for (const name of deletedSkills) {
      const reason = await pruneSkipReason(name, isGlobal, lockSkills, currentCheckout);
      if (reason) {
        warn(
          diagnostics.SKILLS_SKILL_SKIPPED({
            path: sanitizeMetadata(name),
            reason: `cannot prune: ${reason}`,
          })
        );
        continue;
      }
      console.log(`${DIM}Removing${RESET} ${sanitizeMetadata(name)}…`);
      await removeCommand([name], { yes: true, global: isGlobal, failOnAgentError: true });
    }
    return;
  }

  if (isNonInteractive) {
    console.log(`${DIM}Skipping deletion in non-interactive mode.${RESET}`);
    if (!isGlobal && currentCheckout) printPruneTip();
    return;
  }

  const confirmed = await p.confirm({
    message: `Would you like to remove the local copies of these deleted skills?`,
  });

  if (confirmed && !p.isCancel(confirmed)) {
    for (const s of deletedSkills) {
      console.log(`${DIM}Removing${RESET} ${s}…`);
      await removeCommand([s], { yes: true, global: isGlobal });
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
}

/** The name a lock item's skill has in its source. */
function sourceNameOf(item: { name: string; skillName?: string }): string {
  return item.skillName ?? item.name;
}

/** `skill` as the lock item installed it: under the item's name when it was renamed. */
function asLocked<T extends Skill>(skill: T, item: { name: string; skillName?: string }): T {
  return item.skillName ? renameSkill(skill, item.name) : skill;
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
  let indexResult: Awaited<ReturnType<typeof wellKnownProvider.fetchIndex>>;
  try {
    indexResult = await wellKnownProvider.fetchIndex(baseUrl, { updateCheck: true });
  } catch {
    return { status: 'error' };
  }
  if (!indexResult) return { status: 'error' };

  const byName = new Map(indexResult.entries.map((entry) => [entry.name, entry]));
  const removedSkills = items
    .filter((item) => !byName.has(sourceNameOf(item)))
    .map((item) => item.name);
  const newSkills = indexResult.entries
    .filter(
      (entry) =>
        !lockedNames.has(entry.name) &&
        !namesByArtifactUrl?.get(wellKnownEntrySourceUrl(entry))?.has(entry.name)
    )
    .map((entry) => entry.name);
  const changedSkills: string[] = [];
  const needsContentCheck: WellKnownUpdateItem[] = [];

  for (const item of items) {
    const entry = byName.get(sourceNameOf(item));
    if (!entry) continue;
    if (entry.version === '0.2.0') {
      if (!item.digest || entry.digest !== item.digest) {
        changedSkills.push(item.name);
      }
    } else {
      needsContentCheck.push(item);
    }
  }

  if (needsContentCheck.length > 0) {
    const tracked = new Set(needsContentCheck.map(sourceNameOf));
    // An incomplete download says nothing about upstream changes, so skip the skill.
    const incomplete = new Set<string>();
    const skills = (
      await Promise.all(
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
      )
    ).filter((skill): skill is NonNullable<typeof skill> => skill !== null);
    if (skills.length === 0) return { status: 'error' };
    const digests = new Map(
      skills.map((skill) => [skill.installName, computeWellKnownSkillDigest(skill)])
    );
    for (const item of needsContentCheck) {
      if (incomplete.has(sourceNameOf(item))) continue;
      const digest = digests.get(sourceNameOf(item));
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

function printNewSkills(baseUrl: string, newSkills: string[], isGlobal: boolean): void {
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
  lockedSkills: Record<string, SkillLockEntry | LocalSkillLockEntry> = {}
): Promise<{ successCount: number; failCount: number; changed: boolean }> {
  let successCount = 0;
  let failCount = 0;
  let changed = false;
  if (groups.size === 0) return { successCount, failCount, changed };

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
    if (collectionUrl) {
      const key = collectionKey(collectionUrl);
      const names = lockedNames.get(key) ?? new Set<string>();
      names.add(sourceName);
      lockedNames.set(key, names);
    }
    if (isGlobal && entry.sourceUrl) {
      const names = namesByArtifactUrl.get(entry.sourceUrl) ?? new Set<string>();
      names.add(sourceName);
      namesByArtifactUrl.set(entry.sourceUrl, names);
    }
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

  const pending: Array<{ baseUrl: string; items: WellKnownUpdateItem[]; changedSkills: string[] }> =
    [];
  for (const [index, [baseUrl, items]] of entries.entries()) {
    process.stdout.write(`${CLEAR_LINE}${DIM}Checking skills from source: ${baseUrl}${RESET}\n`);

    const result = results[index]!;

    if (result.status === 'error') {
      console.log(`  ${DIM}✗ Failed to check skills from ${baseUrl}${RESET}`);
      continue;
    }

    if (result.status === 'current') {
      printNewSkills(baseUrl, result.newSkills, isGlobal);
      continue;
    }

    changed = true;

    await promptDeletions(baseUrl, result.removedSkills, isGlobal, options);
    printNewSkills(baseUrl, result.newSkills, isGlobal);

    if (result.changedSkills.length > 0) {
      if (options.reportOutdated) {
        for (const name of result.changedSkills) options.reportOutdated(name);
      } else {
        pending.push({ baseUrl, items, changedSkills: result.changedSkills });
      }
    }
  }

  const fetched = await fetchSources(
    pending.map(({ baseUrl, items, changedSkills }) => {
      const itemByName = new Map(items.map((item) => [item.name, item]));
      return {
        parsed: parseSource(baseUrl),
        skills: changedSkills.map((name) => {
          const item = itemByName.get(name);
          return item ? sourceNameOf(item) : name;
        }),
      };
    })
  );
  const placementFor = placementResolver(isGlobal);

  for (const [index, { baseUrl, items, changedSkills }] of pending.entries()) {
    const source = fetched[index]!;
    const itemByName = new Map(items.map((item) => [item.name, item]));
    // One install per skill: each may record different Eve subagents.
    for (const name of changedSkills) {
      console.log(`${TEXT}Updating ${sanitizeMetadata(name)}…${RESET}`);
      const item: WellKnownUpdateItem = itemByName.get(name) ?? { name, digest: '' };
      const outcome = await installFetched(source, {
        skills: [sourceNameOf(item)],
        placement: await placementFor(isGlobal ? undefined : item.subagents),
        select: async (skills) => skills.map((skill) => asLocked(skill, item)),
      });
      if (isGlobal) await recordGlobalWellKnownLock(baseUrl, outcome.installed);
      else await recordProjectLock(source, outcome.installed);
      if (reportInstall(name, { ok: outcome.installed.length > 0, ...outcome })) successCount++;
      else failCount++;
    }
    await releaseSource(source);
  }

  return { successCount, failCount, changed };
}

/** A locked direct download (raw SKILL.md, archive, Notion) and the hash it was installed at. */
interface DownloadUpdateItem {
  /** Installed name (the lock key). */
  name: string;
  /** Name of the skill in the download, when installed with `--rename`. */
  skillName?: string;
  /** URL that fetches the download again. */
  url: string;
  skillPath?: string;
  hash: string;
  subagents?: string[];
  installMode?: 'copy';
}

/**
 * The skill in a fresh download that a lock entry points at: the one with its
 * name, preferring the locked SKILL.md path when several share the name.
 */
function findDownloadedSkill(resolved: ResolvedSkills, item: DownloadUpdateItem) {
  const named = resolved.skills.filter((skill) => skill.name === sourceNameOf(item));
  return (
    named.find((skill) => downloadSkillPath(resolved.rootDir!, skill.path) === item.skillPath) ??
    named[0]
  );
}

/**
 * Download each locked URL again and reinstall the skills whose content hash
 * changed or whose folder is gone. `record` writes the new lock entry.
 */
async function processDownloadUpdates(
  items: DownloadUpdateItem[],
  isGlobal: boolean,
  options: UpdateCheckOptions,
  record: (item: DownloadUpdateItem, skillPath: string, hash: string) => Promise<void>
): Promise<{ successCount: number; failCount: number; upToDateCount: number }> {
  let successCount = 0;
  let failCount = 0;
  let upToDateCount = 0;
  if (items.length === 0) return { successCount, failCount, upToDateCount };

  const byUrl = new Map<string, DownloadUpdateItem[]>();
  for (const item of items) byUrl.set(item.url, [...(byUrl.get(item.url) ?? []), item]);
  const groups = [...byUrl];
  const fetched = await fetchSources(
    groups.map(([url, group]) => ({
      parsed: { type: 'download' as const, url },
      skills: group.map(sourceNameOf),
      fullDepth: true,
    }))
  );
  const onDisk = await installedSkillNames(isGlobal);
  const placementFor = placementResolver(isGlobal);

  for (const [index, [url, group]] of groups.entries()) {
    const source = fetched[index]!;
    process.stdout.write(`${CLEAR_LINE}${DIM}Checking skills from source: ${url}${RESET}\n`);
    if (!source.resolved) {
      failCount += group.length;
      console.log(`  ${DIM}✗ Failed to check skills from ${url}: ${source.error}${RESET}`);
      continue;
    }
    try {
      for (const item of group) {
        const skill = findDownloadedSkill(source.resolved, item);
        if (!skill) {
          failCount++;
          console.log(
            `  ${DIM}✗ ${sanitizeMetadata(item.name)} is no longer in this download${RESET}`
          );
          continue;
        }
        const hash = await sourceSkillHash(asLocked(skill, item));
        if (hash === item.hash && onDisk.has(item.name)) {
          upToDateCount++;
          continue;
        }
        if (options.reportOutdated) {
          options.reportOutdated(item.name);
          continue;
        }

        console.log(`${TEXT}Updating ${sanitizeMetadata(item.name)}…${RESET}`);
        const results = await installToTargets(
          source.resolved,
          [asLocked(skill, item)],
          await placementFor(isGlobal ? undefined : item.subagents, item.installMode)
        );
        const outcome = targetOutcome(results);
        if (outcome.ok) {
          await record(item, downloadSkillPath(source.resolved.rootDir!, skill.path), hash);
        }
        if (reportInstall(item.name, outcome)) successCount++;
        else failCount++;
      }
    } finally {
      await releaseSource(source);
    }
  }

  return { successCount, failCount, upToDateCount };
}

const MAX_NEW_SKILL_NAMES = 5;

function trackedGitSourceKey(entry: LocalSkillLockEntry | SkillLockEntry): string {
  return `${entry.sourceType}\n${entry.sourceUrl || entry.source}\n${entry.ref ?? ''}`;
}

function trackedSourceNewSkillContext(
  entry: LocalSkillLockEntry | SkillLockEntry,
  locks: Record<string, LocalSkillLockEntry | SkillLockEntry>,
  resolvedPaths: Iterable<string>,
  global: boolean,
  matchSource: (other: LocalSkillLockEntry | SkillLockEntry) => boolean = (other) =>
    trackedGitSourceKey(other) === trackedGitSourceKey(entry)
) {
  const sourceEntries = Object.entries(locks).filter(([, value]) => matchSource(value));
  const placements = new Set(
    sourceEntries.map(([, value]) =>
      JSON.stringify([
        value.installMode ?? 'default',
        global ? [] : [...('subagents' in value ? (value.subagents ?? []) : [])].sort(),
      ])
    )
  );
  // Any locked name, plus the original names of this source's renamed skills.
  const lockedNames = new Set([
    ...Object.keys(locks).map(sanitizeName),
    ...sourceEntries.map(([name, value]) => sanitizeName(value.skillName ?? name)),
  ]);
  const lockedSourcePaths = new Set([
    ...resolvedPaths,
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

/** New skills in a cloned Git source that `--discover` could install. */
async function findNewGitSkills(
  tempDir: string,
  entry: LocalSkillLockEntry | SkillLockEntry,
  locks: Record<string, LocalSkillLockEntry | SkillLockEntry>,
  resolvedPaths: Iterable<string>,
  onDisk: ReadonlySet<string>,
  global: boolean
): Promise<string[]> {
  if (!['github', 'gitlab', 'git'].includes(entry.sourceType)) return [];
  const { placements, lockedNames, lockedSourcePaths } = trackedSourceNewSkillContext(
    entry,
    locks,
    resolvedPaths,
    global
  );
  if (placements.size > 1) return [];
  // A tip scan must not fail the update or warn about unrelated files.
  const candidates = await withWarnings(undefined, () =>
    discoverSkills(tempDir, undefined, { includeDuplicateNames: true })
  ).catch(() => []);
  if (candidates.length === 0) return [];

  const counts = new Map<string, number>();
  for (const skill of candidates) {
    const key = sanitizeName(skill.name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const onDiskNames = new Set([...onDisk].map(sanitizeName));
  const root = realpathSync(tempDir);
  const found: string[] = [];
  for (const skill of candidates) {
    const name = sanitizeName(skill.name);
    const skillPath = repoSkillMdPath(tempDir, skill.path);
    if (
      isInternalSkill(skill.metadata) ||
      lockedNames.has(name) ||
      lockedSourcePaths.has(skillPath) ||
      onDiskNames.has(name) ||
      counts.get(name) !== 1 ||
      !isSkillWithin(root, skill.path)
    ) {
      continue;
    }
    found.push(skill.name);
  }
  return found;
}

/** New skills in a GitHub repo tree that `--discover` could install. */
function findNewGitHubTreeSkills(
  tree: RepoTree,
  entry: SkillLockEntry,
  locks: Record<string, SkillLockEntry>,
  onDisk: ReadonlySet<string>
): string[] {
  const { placements, lockedNames, lockedSourcePaths } = trackedSourceNewSkillContext(
    entry,
    locks,
    [],
    true,
    (other) => other.source === entry.source && other.ref === entry.ref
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
  const known = new Set<string>([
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
    if (known.has(key)) continue;
    known.add(key);
    found.push(name);
  }
  return found;
}

/** Install genuinely new names without replacing any existing target or lock entry. */
async function installNewGitSkills(
  discovered: Skill[],
  tempDir: string,
  entry: LocalSkillLockEntry | SkillLockEntry,
  resolvedPaths: Iterable<string>,
  global: boolean,
  commit: string | undefined
): Promise<{ successCount: number; failCount: number }> {
  let successCount = 0;
  let failCount = 0;
  if (!['github', 'gitlab', 'git'].includes(entry.sourceType)) return { successCount, failCount };
  const locks: Record<string, LocalSkillLockEntry | SkillLockEntry> = global
    ? (await readSkillLock()).skills
    : (await readLocalLock()).skills;
  const { placements, lockedNames, lockedSourcePaths } = trackedSourceNewSkillContext(
    entry,
    locks,
    resolvedPaths,
    global
  );
  const counts = new Map<string, number>();
  for (const skill of discovered) {
    const key = sanitizeName(skill.name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  // Reuse the ordinary add search for new installs. The wider update scan is
  // needed for relocations and name collisions, including skills outside that search.
  const candidates = await discoverSkills(tempDir, undefined, { includeDuplicateNames: true });
  const root = realpathSync(tempDir);
  const project = realpathSync(process.cwd());
  const resolved: ResolvedSkills = { skills: candidates, tempDir, blobResult: null };
  const placement = await placementResolver(global)(
    global ? undefined : 'subagents' in entry ? entry.subagents : undefined,
    entry.installMode
  );

  for (const skill of candidates) {
    const name = sanitizeName(skill.name);
    const skillPath = repoSkillMdPath(tempDir, skill.path);
    if (
      isInternalSkill(skill.metadata) ||
      lockedNames.has(name) ||
      lockedSourcePaths.has(skillPath)
    )
      continue;
    if (placements.size > 1) {
      warn(
        diagnostics.SKILLS_SKILL_SKIPPED({
          path: sanitizeMetadata(skill.name),
          reason: 'tracked skills from this source have different install placements',
        })
      );
      continue;
    }
    if (counts.get(name) !== 1) {
      warn(
        diagnostics.SKILLS_SKILL_SKIPPED({
          path: sanitizeMetadata(skill.name),
          reason: 'multiple discovered skills have the same install name',
        })
      );
      continue;
    }
    if (!isSkillWithin(root, skill.path)) {
      warn(
        diagnostics.SKILLS_SKILL_SKIPPED({
          path: sanitizeMetadata(skill.name),
          reason: 'the source resolves outside the repository',
        })
      );
      continue;
    }
    const canonical = getCanonicalPath(skill.name, { global });
    const paths = new Set<string>([canonical]);
    const writePaths = new Set<string>([canonical]);
    // A name already used by another agent should not become a second,
    // unrelated installation just because that agent is not selected today.
    for (const config of Object.values(agents)) {
      const dir = global ? config.globalSkillsDir : join(process.cwd(), config.skillsDir);
      if (dir) paths.add(join(dir, name));
    }
    if (!global) {
      for (const subagent of getEveSubagents()) {
        paths.add(getInstallPath(skill.name, 'eve', { eveSubagent: subagent }));
      }
    }
    for (const target of placement.targets) {
      const targetPath = getInstallPath(skill.name, target.agent, {
        global,
        eveSubagent: target.subagent,
      });
      paths.add(targetPath);
      writePaths.add(targetPath);
    }
    if (!global && [...writePaths].some((path) => !hasProjectParent(path, project))) {
      warn(
        diagnostics.SKILLS_SKILL_SKIPPED({
          path: sanitizeMetadata(skill.name),
          reason: 'an install path resolves outside the project or cannot be inspected',
        })
      );
      continue;
    }
    const occupied = [...paths].some((path) => {
      try {
        lstatSync(path);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT';
      }
    });
    if (occupied) {
      warn(
        diagnostics.SKILLS_SKILL_SKIPPED({
          path: sanitizeMetadata(skill.name),
          reason: 'an install path already exists',
        })
      );
      continue;
    }
    const folderHash = await (
      global && entry.sourceType === 'github'
        ? getGitTreeHash(tempDir, skillPath)
        : sourceSkillHash(skill)
    ).catch(() => null);
    if (!folderHash) {
      warn(
        diagnostics.SKILLS_SKILL_SKIPPED({
          path: sanitizeMetadata(skill.name),
          reason: 'the source content cannot be verified',
        })
      );
      continue;
    }
    try {
      // A discovery cannot retry over its own untracked files. Check the lock
      // before installing, and record the skill only after a successful copy.
      await access(global ? getSkillLockPath() : getLocalLockPath(), constants.W_OK);
      const results = await installToTargets(resolved, [skill], placement);
      const outcome = targetOutcome(results);
      for (const failure of outcome.failed) {
        warn(
          diagnostics.SKILLS_SKILL_SKIPPED({
            path: sanitizeMetadata(skill.name),
            reason: sanitizeMetadata(failure),
          })
        );
      }
      if (!outcome.ok) {
        failCount++;
        continue;
      }
      if (global) {
        const globalEntry = entry as SkillLockEntry;
        await addSkillToLock(skill.name, {
          source: globalEntry.source,
          sourceType: globalEntry.sourceType,
          sourceUrl: globalEntry.sourceUrl,
          ref: globalEntry.ref,
          commit,
          skillPath,
          skillFolderHash: folderHash,
          pluginName: skill.pluginName && sanitizeMetadata(skill.pluginName),
          ...(globalEntry.installMode && { installMode: globalEntry.installMode }),
        });
      } else {
        const localEntry = entry as LocalSkillLockEntry;
        await addSkillToLocalLock(skill.name, {
          source: localEntry.source,
          sourceType: localEntry.sourceType,
          sourceUrl: localEntry.sourceUrl,
          ref: localEntry.ref,
          commit,
          skillPath,
          computedHash: folderHash,
          ...(localEntry.installMode && { installMode: localEntry.installMode }),
          ...(localEntry.subagents && { subagents: localEntry.subagents }),
        });
      }
      console.log(`  ${TEXT}✓${RESET} Installed new skill ${sanitizeMetadata(skill.name)}`);
      successCount++;
    } catch (error) {
      warn(
        diagnostics.SKILLS_SKILL_SKIPPED({
          path: sanitizeMetadata(skill.name),
          reason: `installation or lock update failed: ${sanitizeMetadata(String(error))}`,
        })
      );
      failCount++;
    }
  }
  return { successCount, failCount };
}

/** The network half of a source check; `tempDir` is the caller's to clean up. */
type SourceCheckout = { tree: RepoTree } | { tempDir: string; note?: string } | { error: true };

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
        const treePaths = new Set(tree.tree.filter((e) => e.type === 'blob').map((e) => e.path));
        if (lockedSkillPaths.every((path) => !path || treePaths.has(path))) return { tree };
        note = 'Skill paths changed; resolving via Git clone';
      } else {
        note = 'GitHub API unavailable; checking via Git clone';
      }
    }
    return { tempDir: await cloneRepo(entry.sourceUrl || entry.source, entry.ref), note };
  } catch {
    return { error: true };
  }
}

export async function updateGlobalSkills(
  options: UpdateCheckOptions = {}
): Promise<{ successCount: number; failCount: number; checkedCount: number }> {
  const lock = await readSkillLock();
  const skillNames = Object.keys(lock.skills);
  let successCount = 0;
  let failCount = 0;

  if (skillNames.length === 0) {
    if (!options.skills && !options.source) {
      console.log(`${DIM}No global skills tracked in lock file.${RESET}`);
      console.log(`${DIM}Install skills with${RESET} ${TEXT}npx skills add <package> -g${RESET}`);
    }
    return { successCount, failCount, checkedCount: 0 };
  }

  const updates: Array<{
    name: string;
    entry: SkillLockEntry;
    /** Upstream hash of the skill folder, recorded once the reinstall succeeds. */
    skillFolderHash: string;
  }> = [];
  const skipped: SkippedSkill[] = [];
  const checkable: Array<{ name: string; entry: SkillLockEntry }> = [];
  const wellKnownGroups = new Map<string, WellKnownUpdateItem[]>();
  const downloadItems: DownloadUpdateItem[] = [];

  for (const skillName of skillNames) {
    if (!matchesSkillFilter(skillName, options.skills)) continue;

    const entry = lock.skills[skillName];
    if (!entry || !matchesUpdateSource(entry, options.source)) continue;

    if (entry.sourceType === 'well-known' && entry.sourceBaseUrl && entry.wellKnownDigest) {
      const group = wellKnownGroups.get(entry.sourceBaseUrl) || [];
      group.push({ name: skillName, skillName: entry.skillName, digest: entry.wellKnownDigest });
      wellKnownGroups.set(entry.sourceBaseUrl, group);
      continue;
    }

    if (entry.sourceType === 'download' && entry.sourceUrl) {
      downloadItems.push({
        name: skillName,
        skillName: entry.skillName,
        url: entry.sourceUrl,
        skillPath: entry.skillPath,
        hash: entry.skillFolderHash,
        installMode: entry.installMode,
      });
      continue;
    }

    // A missing hash marks an entry migrated from an older lock. Git sources
    // can still be checked from their skill path, and the reinstall fills the
    // hash in. Other source types have no way to recover it.
    const gitSource = ['github', 'gitlab', 'git'].includes(entry.sourceType);
    if (!entry.skillPath || (!entry.skillFolderHash && !gitSource)) {
      skipped.push({
        name: skillName,
        reason: getSkipReason(entry),
        sourceUrl: entry.sourceUrl,
        sourceType: entry.sourceType,
        ref: entry.ref,
      });
      continue;
    }

    checkable.push({ name: skillName, entry });
  }

  const wellKnownCount = Array.from(wellKnownGroups.values()).reduce(
    (sum, items) => sum + items.length,
    0
  );
  const {
    successCount: wkSuccessCount,
    failCount: wkFailCount,
    changed: wkChanged,
  } = await processWellKnownUpdates(wellKnownGroups, true, options, lock.skills);
  successCount += wkSuccessCount;
  failCount += wkFailCount;

  const downloads = await processDownloadUpdates(
    downloadItems,
    true,
    options,
    (item, skillPath, skillFolderHash) =>
      addSkillToLock(item.name, { ...lock.skills[item.name]!, skillPath, skillFolderHash })
  );
  successCount += downloads.successCount;
  failCount += downloads.failCount;
  // Remote sources other than git: well-known indexes and direct downloads.
  const otherCount = wellKnownCount + downloadItems.length;
  const otherChanged = wkChanged || downloads.upToDateCount < downloadItems.length;

  // Key by source AND ref: two skills from the same repo pinned to different
  // refs must each be checked against their own ref's tree. Grouping by source
  // alone checks the whole group against the first entry's ref, which falsely
  // reports the other-ref skills as deleted upstream (and then removes them).
  const bySource = new Map<string, typeof checkable>();
  const globalSourceKey = (entry: SkillLockEntry) =>
    options.discover ? trackedGitSourceKey(entry) : `${entry.source}\n${entry.ref ?? ''}`;
  for (const item of checkable) {
    const key = globalSourceKey(item.entry);
    const existing = bySource.get(key) || [];
    existing.push(item);
    bySource.set(key, existing);
  }

  const lockedNamesFor = (first: SkillLockEntry) =>
    Object.entries(lock.skills)
      .filter(([_, entry]) => globalSourceKey(entry) === globalSourceKey(first))
      .map(([name, _]) => name);

  const onDisk = await installedSkillNames(true);
  const groups = [...bySource.values()];
  printFetching(groups.length);
  const allGitHubApiChecks =
    !options.discover &&
    groups.every((itemsForSource) => itemsForSource[0]!.entry.sourceType === 'github');
  const checkouts = await mapConcurrent(
    groups,
    (itemsForSource) => {
      const firstEntry = itemsForSource[0]!.entry;
      return fetchGlobalSource(
        firstEntry,
        lockedNamesFor(firstEntry).map((name) => lock.skills[name]?.skillPath),
        options.discover
      );
    },
    allGitHubApiChecks ? httpConcurrency() : undefined
  );

  for (const [index, itemsForSource] of groups.entries()) {
    const firstEntry = itemsForSource[0]!.entry;
    const source = firstEntry.source;
    const isGitHubSource = firstEntry.sourceType === 'github';
    const checkout = checkouts[index]!;

    process.stdout.write(`${CLEAR_LINE}${DIM}Checking skills from source: ${source}${RESET}\n`);

    if ('error' in checkout) {
      console.log(`  ${DIM}✗ Failed to check skills from ${source}${RESET}`);
      continue;
    }

    if ('tree' in checkout) {
      for (const { name: skillName, entry } of itemsForSource) {
        const latestHash = getSkillFolderHashFromTree(checkout.tree, entry.skillPath!);
        if (latestHash && (latestHash !== entry.skillFolderHash || !onDisk.has(skillName))) {
          updates.push({ name: skillName, entry, skillFolderHash: latestHash });
        }
      }
      if (!options.discover) {
        const newSkills = findNewGitHubTreeSkills(checkout.tree, firstEntry, lock.skills, onDisk);
        printNewGitSkillsTip(source, newSkills, true);
      }
      continue;
    }

    const { tempDir, note } = checkout;
    if (note) console.log(`  ${DIM}${note}${RESET}`);

    try {
      const { skills: discovered, locations: discoveredLocations } = await discoverCloneSkills(
        tempDir,
        lockedNamesFor(firstEntry).map((name) => lock.skills[name]?.skillPath)
      );

      const resolution = await checkAndPromptForDeletions(
        source,
        lockedNamesFor(firstEntry),
        lock.skills,
        true,
        options,
        discoveredLocations
      );

      if (options.discover) {
        const added = await installNewGitSkills(
          discovered,
          tempDir,
          firstEntry,
          resolution.resolvedPaths.values(),
          true,
          (await getHeadCommit(tempDir)) ?? undefined
        );
        successCount += added.successCount;
        failCount += added.failCount;
      } else {
        const newSkills = await findNewGitSkills(
          tempDir,
          firstEntry,
          lock.skills,
          resolution.resolvedPaths.values(),
          onDisk,
          true
        );
        printNewGitSkillsTip(source, newSkills, true);
      }

      const deletedSkillSet = new Set(resolution.deletedSkills);

      const candidateItems = itemsForSource.filter(({ name }) => !deletedSkillSet.has(name));
      const hashedItems = await Promise.all(
        candidateItems.map(async ({ name: skillName, entry }) => {
          const skillPath = resolution.resolvedPaths.get(skillName);
          if (!skillPath) return null;

          const usesGitTreeHash =
            isGitHubSource &&
            (!entry.skillFolderHash || /^[0-9a-f]{40}$/i.test(entry.skillFolderHash));
          const latestHash = usesGitTreeHash
            ? await getGitTreeHash(tempDir, skillPath)
            : await computeSkillFolderHash(join(tempDir, dirname(skillPath)));
          return { skillName, entry, skillPath, latestHash };
        })
      );

      for (const item of hashedItems) {
        if (!item) continue;
        const { skillName, entry, skillPath, latestHash } = item;
        const relocated = skillPath !== entry.skillPath;
        if (
          relocated ||
          (latestHash && (latestHash !== entry.skillFolderHash || !onDisk.has(skillName)))
        ) {
          updates.push({
            name: skillName,
            entry: { ...entry, skillPath },
            skillFolderHash: latestHash ?? '',
          });
        }
      }
    } catch (error) {
      console.log(`  ${DIM}✗ Failed to check skills from ${source}${RESET}`);
    } finally {
      await cleanupTempDir(tempDir);
    }
  }

  if (checkable.length > 0) {
    process.stdout.write(CLEAR_LINE);
  }

  const checkedCount = checkable.length + skipped.length + otherCount;

  if (checkable.length === 0 && skipped.length === 0 && otherCount === 0) {
    if (!options.skills && !options.source) {
      console.log(`${DIM}No global skills to check.${RESET}`);
    }
    return { successCount, failCount, checkedCount: 0 };
  }

  if (updates.length === 0) {
    if (!otherChanged && skipped.length === 0) {
      console.log(`${TEXT}✓ All global skills are up to date${RESET}`);
    }
    printSkippedSkills(skipped);
    return { successCount, failCount, checkedCount };
  }

  if (options.reportOutdated) {
    for (const { name } of updates) options.reportOutdated(name);
    printSkippedSkills(skipped);
    return { successCount, failCount, checkedCount };
  }

  console.log(`${TEXT}Found ${updates.length} global update(s)${RESET}`);
  console.log();

  // Each update is fetched on its own (its skill folder as the subpath), as
  // `add` would, so eligible GitHub repos take the blob fast path.
  const installable = updates.flatMap((update) => {
    const installUrl = buildUpdateInstallSource(update.entry);
    if (installUrl) return [{ ...update, installUrl }];
    failCount++;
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
  const placementFor = placementResolver(true);
  // Check every update against the security audits before installing any.
  const toInstall = installable.map(({ name, entry }, index) =>
    filterSkills(fetched[index]!.resolved?.skills ?? [], [entry.skillName ?? name]).map((skill) =>
      asLocked(skill, { name, skillName: entry.skillName })
    )
  );
  const flagged = options.bypassAudit
    ? new Map<Skill, FlaggedSkillAudit>()
    : await findFlaggedAudits(
        toInstall.map((skills, index) => ({ parsed: fetched[index]!.parsed, skills }))
      );

  for (const [index, { name, entry, skillFolderHash }] of installable.entries()) {
    const source = fetched[index]!;
    if (!(await approveFlagged(toInstall[index]!, flagged, options))) {
      await releaseSource(source);
      continue;
    }
    console.log(`${TEXT}Updating ${sanitizeMetadata(name)}…${RESET}`);
    const outcome = await installFetched(source, {
      skills: [entry.skillName ?? name],
      placement: await placementFor(undefined, entry.installMode),
      select: async (skills) =>
        skills.map((skill) => asLocked(skill, { name, skillName: entry.skillName })),
    });
    await releaseSource(source);
    if (outcome.installed.length > 0) {
      // Drop a stale commit when the new one is unknown
      await addSkillToLock(name, { ...entry, skillFolderHash, commit: source.resolved?.commit });
    }
    if (reportInstall(name, { ok: outcome.installed.length > 0, ...outcome })) successCount++;
    else failCount++;
  }

  printSkippedSkills(skipped);
  return { successCount, failCount, checkedCount };
}

function isRealpathWithin(realRoot: string, path: string): boolean {
  try {
    const real = realpathSync(path);
    return real === realRoot || real.startsWith(realRoot + sep);
  } catch {
    return false;
  }
}

/** Whether a skill directory and its SKILL.md both resolve inside the clone. */
function isSkillWithin(realRoot: string, skillDir: string): boolean {
  return (
    isRealpathWithin(realRoot, skillDir) && isRealpathWithin(realRoot, join(skillDir, 'SKILL.md'))
  );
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
  if (!isSkillWithin(realpathSync(tempDir), dirname(skillMdPath))) return;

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
    join(match.path, 'SKILL.md') === skillMdPath
  )
    return match;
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
    const skillMdPath = join(tempDir, skillPath);
    if (!existsSync(skillMdPath)) return null;
    // The lexical check above does not see symlinks; a linked skill directory
    // or SKILL.md could point at host files outside the clone.
    if (!isSkillWithin(realRoot, dirname(skillMdPath))) return null;
    validatedPaths.push(skillMdPath);
  }
  // An unparseable locked skill may have moved; let full discovery decide.
  const parsed = await Promise.all(validatedPaths.map((p) => parseSkillMd(p)));
  if (parsed.some((skill) => !skill)) return null;
  return parsed as Skill[];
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
      ['github', 'gitlab', 'git'].includes(entry.sourceType) &&
      entry.skillPath &&
      entry.computedHash &&
      !entry.commit
  );
  const groups = new Map<string, typeof entries>();
  for (const item of entries) {
    const key = trackedGitSourceKey(item.entry);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  if (entries.length === 0) return 0;
  const installedAt = new Map<string, Set<string>>();
  await listInstalledSkills({
    global: false,
    cwd,
    onSkillDirectory: (path, name = basename(path)) => {
      for (const key of [sanitizeName(basename(path)), sanitizeName(name)]) {
        const paths = installedAt.get(key) ?? new Set<string>();
        paths.add(path);
        installedAt.set(key, paths);
      }
    },
  });

  const groupsOfPins = await mapConcurrent([...groups.values()], async (group) => {
    const first = group[0]!.entry;
    const url = buildLocalCloneSource(first);
    // Pinning is best effort: a source that cannot be fetched stays unpinned
    const tempDir = url ? await cloneRepo(url, first.ref).catch(() => null) : null;
    if (!tempDir) return [];
    try {
      const commit = await getHeadCommit(tempDir);
      if (!commit) return [];
      const pins: Array<{ name: string; entry: LocalSkillLockEntry; commit: string }> = [];
      for (const { name, entry } of group) {
        const paths = installedAt.get(sanitizeName(name));
        if (!paths) continue;
        const states = await Promise.all(
          Array.from(paths, (path) => getLockedSkillState(name, entry, cwd, path))
        );
        if (states.some((state) => state !== 'tracked')) continue;
        const skill = await findRestorableProjectSkill(tempDir, name, entry, commit);
        if (!skill) continue;
        const hash = await sourceSkillHash(
          asLocked(skill, { name, skillName: entry.skillName })
        ).catch(() => null);
        if (hash === entry.computedHash) pins.push({ name, entry, commit });
      }
      return pins;
    } finally {
      await cleanupTempDir(tempDir);
    }
  });

  return pinLocalSkillCommits(groupsOfPins.flat(), cwd);
}

export async function updateProjectSkills(
  options: UpdateCheckOptions = {}
): Promise<{ successCount: number; failCount: number; foundCount: number }> {
  const { skills: lockedSkills } = await readLocalLock();
  const projectSkills = getProjectSkillsForUpdate(lockedSkills, options);
  let successCount = 0;
  let failCount = 0;

  if (projectSkills.length === 0) {
    if (!options.skills && !options.source) {
      console.log(`${DIM}No project skills to update.${RESET}`);
      console.log(
        `${DIM}Install project skills with${RESET} ${TEXT}npx skills add <package>${RESET}`
      );
    }
    return { successCount, failCount, foundCount: 0 };
  }

  const wellKnownGroups = new Map<string, WellKnownUpdateItem[]>();
  const nonWellKnown: typeof projectSkills = [];
  const downloadItems: DownloadUpdateItem[] = [];
  for (const skill of projectSkills) {
    const { entry } = skill;
    if (entry.sourceType === 'download' && entry.sourceUrl) {
      downloadItems.push({
        name: skill.name,
        skillName: entry.skillName,
        url: entry.sourceUrl,
        skillPath: entry.skillPath,
        hash: entry.computedHash,
        subagents: entry.subagents,
        installMode: entry.installMode,
      });
    } else if (entry.sourceType === 'well-known' && entry.sourceUrl && entry.wellKnownDigest) {
      const group = wellKnownGroups.get(entry.sourceUrl) || [];
      group.push({
        name: skill.name,
        skillName: entry.skillName,
        digest: entry.wellKnownDigest,
        subagents: entry.subagents,
      });
      wellKnownGroups.set(entry.sourceUrl, group);
    } else {
      nonWellKnown.push(skill);
    }
  }
  const wellKnownCount = Array.from(wellKnownGroups.values()).reduce(
    (sum, items) => sum + items.length,
    0
  );

  const updatable = nonWellKnown.filter((s) => s.entry.skillPath);
  const legacy = nonWellKnown.filter((s) => !s.entry.skillPath);

  if (updatable.length === 0 && wellKnownCount === 0 && downloadItems.length === 0) {
    console.log(`${DIM}No project skills can be updated in place.${RESET}`);
    printLegacyProjectSkills(legacy);
    return { successCount, failCount, foundCount: projectSkills.length };
  }

  const cwd = process.cwd();
  const targetAgentNames: string[] = [];
  let hasUniversal = false;

  for (const [type, config] of Object.entries(agents)) {
    if (isUniversalAgent(type as AgentType)) {
      if (!hasUniversal && existsSync(join(cwd, '.agents'))) {
        hasUniversal = true;
      }
    } else {
      const agentRoot = config.skillsDir.split('/')[0]!;
      if (existsSync(join(cwd, agentRoot))) {
        targetAgentNames.push(config.displayName);
      }
    }
  }

  const targetParts: string[] = [];
  if (hasUniversal) targetParts.push('Universal');
  targetParts.push(...targetAgentNames);

  if (targetParts.length > 0) {
    console.log(`${TEXT}Updating for: ${targetParts.join(', ')}${RESET}`);
  }

  console.log(
    `${TEXT}Checking ${updatable.length + wellKnownCount + downloadItems.length} skill(s)…${RESET}`
  );
  console.log();

  const { successCount: wkSuccessCount, failCount: wkFailCount } = await processWellKnownUpdates(
    wellKnownGroups,
    false,
    options,
    lockedSkills
  );
  successCount += wkSuccessCount;
  failCount += wkFailCount;

  const entryOf = new Map(projectSkills.map((skill) => [skill.name, skill.entry]));
  const downloads = await processDownloadUpdates(
    downloadItems,
    false,
    options,
    (item, skillPath, computedHash) =>
      addSkillToLocalLock(item.name, { ...entryOf.get(item.name)!, skillPath, computedHash })
  );
  successCount += downloads.successCount;
  failCount += downloads.failCount;

  // Key by source AND ref (see updateGlobalSkills) so skills from one repo
  // pinned to different refs are each checked against their own ref's tree.
  const bySource = new Map<string, typeof updatable>();
  const projectSourceKey = (entry: LocalSkillLockEntry) =>
    options.discover
      ? trackedGitSourceKey(entry)
      : `${entry.sourceUrl || entry.source}\n${entry.ref ?? ''}`;
  for (const skill of updatable) {
    const key = projectSourceKey(skill.entry);
    const existing = bySource.get(key) || [];
    existing.push(skill);
    bySource.set(key, existing);
  }

  const localLock = await readLocalLock();
  const onDisk = await installedSkillNames(false);
  const placementFor = placementResolver(false);
  let upToDateCount = downloads.upToDateCount;
  let printedSourceNotice = false;

  const groups = [...bySource.values()].map((skillsForSource) => {
    const firstEntry = skillsForSource[0]!.entry;
    const allLockedForSource = Object.entries(localLock.skills)
      .filter(([_, entry]) => projectSourceKey(entry) === projectSourceKey(firstEntry))
      .map(([name, _]) => name);
    return {
      skillsForSource,
      allLockedForSource,
      cloneSource: buildLocalCloneSource(firstEntry),
    };
  });

  // Fast path: when not discovering new skills, check remote HEAD via `git ls-remote`
  // for groups whose locked skills all share a pinned 40-char commit and exist on disk.
  // If the remote tip still matches that commit, skip cloning the repository completely.
  const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
  const unchangedGroups = new Set<number>();
  if (!options.discover) {
    await mapConcurrent(
      groups.map((group, index) => ({ group, index })),
      async ({ group, index }) => {
        const { skillsForSource, allLockedForSource, cloneSource } = group;
        if (cloneSource === null) return;
        const pinnedCommit = skillsForSource[0]!.entry.commit;
        if (!pinnedCommit || !COMMIT_SHA_RE.test(pinnedCommit)) return;
        const normalizedPin = pinnedCommit.toLowerCase();
        const allLockedMatchPin = allLockedForSource.every(
          (name) => localLock.skills[name]?.commit?.toLowerCase() === normalizedPin
        );
        if (!allLockedMatchPin) return;
        const allReadyOnDisk = skillsForSource.every(
          (skill) => Boolean(skill.entry.computedHash) && onDisk.has(skill.name)
        );
        if (!allReadyOnDisk) return;

        // Also verify installed copies still match their locked computedHash;
        // if skills-lock.json has a stale/edited hash (or local files differ),
        // clone and compare against upstream as usual.
        const states = await Promise.all(
          skillsForSource.map((skill) => getLockedSkillState(skill.name, skill.entry, cwd))
        );
        if (states.some((state) => state !== 'tracked')) return;

        const remoteCommit = await getRemoteHeadCommit(cloneSource, skillsForSource[0]!.entry.ref);
        if (remoteCommit && remoteCommit === normalizedPin) {
          unchangedGroups.add(index);
        }
      },
      httpConcurrency()
    );
  }

  printFetching(
    groups.filter((group, index) => group.cloneSource !== null && !unchangedGroups.has(index))
      .length
  );
  // Clone dir per group; null when the source is unresolvable, unchanged, or the clone failed.
  const clones = await mapConcurrent(
    groups.map((group, index) => ({ ...group, index })),
    ({ skillsForSource, cloneSource, index }) =>
      cloneSource === null || unchangedGroups.has(index)
        ? Promise.resolve(null)
        : cloneRepo(cloneSource, skillsForSource[0]!.entry.ref).catch(() => null)
  );

  for (const [index, { skillsForSource, allLockedForSource, cloneSource }] of groups.entries()) {
    if (unchangedGroups.has(index)) {
      upToDateCount += skillsForSource.length;
      continue;
    }
    const firstEntry = skillsForSource[0]!.entry;
    const source = firstEntry.sourceUrl || firstEntry.source;

    const tempDir = clones[index]!;

    if (cloneSource === null) {
      failCount += skillsForSource.length;
      console.log(
        `${DIM}✗ Cannot update ${source}: skills-lock.json is missing sourceUrl for this generic Git source${RESET}`
      );
      continue;
    }

    if (tempDir === null) {
      failCount += skillsForSource.length;
      console.log(`${DIM}✗ Failed to check for deleted skills from ${source}${RESET}`);
      continue;
    }

    let checked = false;
    try {
      // Every lock entry for the source must be readable at its locked path:
      // deletion checks resolve all of them, including skills filtered out of
      // this run. Otherwise full discovery finds relocations and deletions.
      // Discovery needs every skill in the clone to find new ones.
      const locked = options.discover
        ? null
        : await readLockedSkills(tempDir, localLock.skills, allLockedForSource);
      const { skills: discovered, locations: discoveredLocations } = locked
        ? { skills: locked, locations: cloneSkillLocations(tempDir, locked) }
        : await discoverCloneSkills(
            tempDir,
            allLockedForSource.map((name) => localLock.skills[name]?.skillPath)
          );

      const resolution = await checkAndPromptForDeletions(
        source,
        allLockedForSource,
        localLock.skills,
        false,
        options,
        discoveredLocations,
        tempDir
      );
      checked = true;
      if (resolution.deletedSkills.length > 0 || resolution.ambiguousSkills.length > 0) {
        printedSourceNotice = true;
      }
      const deleted = new Set(resolution.deletedSkills);
      const skillAt = new Map(discovered.map((s, i) => [discoveredLocations[i]!.skillPath, s]));
      const resolved: ResolvedSkills = { skills: discovered, tempDir, blobResult: null };
      const commit = (await getHeadCommit(tempDir)) ?? undefined;
      if (options.discover) {
        const added = await installNewGitSkills(
          discovered,
          tempDir,
          firstEntry,
          resolution.resolvedPaths.values(),
          false,
          commit
        );
        successCount += added.successCount;
        failCount += added.failCount;
      } else {
        const newSkills = await findNewGitSkills(
          tempDir,
          firstEntry,
          localLock.skills,
          resolution.resolvedPaths.values(),
          onDisk,
          false
        );
        if (newSkills.length > 0) printedSourceNotice = true;
        printNewGitSkillsTip(source, newSkills, false);
      }

      const pending: Array<{
        skill: (typeof skillsForSource)[number];
        skillPath: string;
        locked: Skill;
        computedHash: string | null;
      }> = [];
      const hashedSkills = await Promise.all(
        skillsForSource.map(async (skill) => {
          if (deleted.has(skill.name)) return null;
          const skillPath = resolution.resolvedPaths.get(skill.name);
          const current = skillPath && skillAt.get(skillPath);
          if (!skillPath || !current) return null;

          // Hash the clone the same way `add` records computedHash, so an
          // unchanged skill is not reinstalled.
          const locked = asLocked(current, { name: skill.name, skillName: skill.entry.skillName });
          const computedHash = await sourceSkillHash(locked).catch(() => null);
          return { skill, skillPath, locked, computedHash };
        })
      );

      const pinsToWrite: Array<{ name: string; entry: LocalSkillLockEntry }> = [];
      for (const item of hashedSkills) {
        if (!item) continue;
        const { skill, skillPath, locked, computedHash } = item;
        const changed =
          skillPath !== skill.entry.skillPath || computedHash !== skill.entry.computedHash;
        if (!changed && onDisk.has(skill.name)) {
          upToDateCount++;
          // Pin a lock written before commits were recorded, so restores stop following the branch
          if (
            commit &&
            !skill.entry.commit &&
            !options.reportOutdated &&
            (await findRestorableProjectSkill(tempDir, skill.name, skill.entry, commit))
          ) {
            pinsToWrite.push({ name: skill.name, entry: { ...skill.entry, commit } });
          }
          continue;
        }
        if (options.reportOutdated) {
          options.reportOutdated(
            skill.name,
            changed ? buildGitHubCompareUrl(cloneSource, skill.entry.commit, commit) : undefined
          );
          continue;
        }
        pending.push({ skill, skillPath, locked, computedHash });
      }
      if (pinsToWrite.length > 0) {
        await addSkillsToLocalLock(pinsToWrite);
      }

      // Check every update against the security audits before installing any.
      const flagged =
        options.bypassAudit || pending.length === 0
          ? new Map<Skill, FlaggedSkillAudit>()
          : await findFlaggedAudits([
              {
                parsed: parseSource(cloneSource),
                skills: pending.map(({ locked }) => locked),
              },
            ]);
      for (const { skill, skillPath, locked, computedHash } of pending) {
        if (!(await approveFlagged([locked], flagged, options))) continue;
        console.log(`${TEXT}Updating ${sanitizeMetadata(skill.name)}…${RESET}`);
        const results = await installToTargets(
          resolved,
          [locked],
          await placementFor(skill.entry.subagents, skill.entry.installMode)
        );
        const outcome = targetOutcome(results);
        if (outcome.ok && computedHash) {
          await addSkillToLocalLock(skill.name, {
            ...skill.entry,
            skillPath,
            computedHash,
            // Drop a stale commit when the new one cannot be read
            commit,
          });
        }
        if (reportInstall(skill.name, outcome)) successCount++;
        else failCount++;
      }
    } catch {
      console.log(`${DIM}✗ Failed to check for deleted skills from ${source}${RESET}`);
      if (!checked) failCount += skillsForSource.length;
    } finally {
      await cleanupTempDir(tempDir);
    }
  }

  if (upToDateCount > 0) {
    if (printedSourceNotice) console.log();
    if (
      upToDateCount === updatable.length + downloadItems.length &&
      wkSuccessCount === 0 &&
      wkFailCount === 0
    ) {
      console.log(`${TEXT}✓ All project skills are up to date${RESET}`);
    } else {
      console.log(`${DIM}${upToDateCount} project skill(s) already up to date${RESET}`);
    }
  }

  printLegacyProjectSkills(legacy);
  return { successCount, failCount, foundCount: projectSkills.length };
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
    console.log(`${TEXT}✎ ${sanitizeMetadata(name)} has local changes${RESET}`);
  }
  return modified.length;
}

export function printLegacyProjectSkills(
  legacy: Array<{ name: string; source: string; entry: LocalSkillLockEntry }>
): void {
  if (legacy.length === 0) return;
  console.log();
  console.log(
    `${DIM}${legacy.length} project skill(s) cannot be updated automatically (installed before skillPath tracking):${RESET}`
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
      console.log(`${TEXT}↑ ${sanitizeMetadata(name)} has an update${RESET}`);
      if (compareUrl) console.log(`  Repository changes: ${compareUrl}`);
    };
  }
  const scope = await resolveUpdateScope(options);

  if (options.skills && mode === 'update') {
    console.log(`${TEXT}Updating ${options.skills.join(', ')}…${RESET}`);
  } else {
    console.log(`${TEXT}Checking for skill updates…${RESET}`);
  }
  console.log();

  let totalSuccess = 0;
  let totalFail = 0;
  let totalFound = 0;

  if (scope === 'global' || scope === 'both') {
    if (scope === 'both' && !options.skills) {
      console.log(`${BOLD}Global Skills${RESET}`);
    }
    const { successCount, failCount, checkedCount } = await updateGlobalSkills(options);
    totalSuccess += successCount;
    totalFail += failCount;
    totalFound += checkedCount;
    if (scope === 'both' && !options.skills) {
      console.log();
    }
  }

  if (scope === 'project' || scope === 'both') {
    if (scope === 'both' && !options.skills) {
      console.log(`${BOLD}Project Skills${RESET}`);
    }
    const { successCount, failCount, foundCount } = await updateProjectSkills(options);
    totalSuccess += successCount;
    totalFail += failCount;
    totalFound += foundCount;
    if (mode === 'check') modifiedCount = await reportModifiedProjectSkills(options);
  }

  if (options.source && totalFound === 0 && modifiedCount === 0) {
    console.log(`${DIM}No installed skills found for the requested source.${RESET}`);
  } else if (!options.source && options.skills && totalFound === 0) {
    console.log(`${DIM}No installed skills found matching: ${options.skills.join(', ')}${RESET}`);
    // Skill names never contain a slash, so this looks like a source.
    const source = options.skills.find((name) => name.includes('/'));
    if (source) {
      console.log(
        `${DIM}To filter by source, run${RESET} ${TEXT}npx skills ${mode} --source ${source}${RESET}`
      );
    }
  }

  console.log();
  if (totalSuccess > 0) {
    console.log(`${TEXT}✓ Updated ${totalSuccess} skill(s)${RESET}`);
  }
  if (totalFail > 0) {
    console.log(`${DIM}Failed to update ${totalFail} skill(s)${RESET}`);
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

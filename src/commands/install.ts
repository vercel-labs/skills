import { existsSync } from 'fs';
import { lstat, realpath } from 'fs/promises';
import * as p from '@clack/prompts';
import { pc } from '../ui/color.ts';
import { formatList } from '../ui/format.ts';
import { isInClackFlow, withClackWarnings } from '../ui/prompts.ts';
import {
  addSkillsToLocalLock,
  computeSkillFolderHash,
  getLockedSkillState,
  readLocalLock,
  type LocalSkillLockEntry,
  type LocalSkillLockFile,
} from '../lock/local.ts';
import {
  fetchSources,
  findPluginDestinationConflict,
  getSkillSourcePath,
  installFromSource,
  projectPlacement,
  renameSkill,
  withLockedScope,
  type ResolvedSkills,
} from './add/pipeline.ts';
import { verifyCliArgs } from './args.ts';
import { runSync } from './sync.ts';
import {
  agents,
  detectInstalledAgents,
  getUniversalAgents,
  isUniversalAgent,
} from '../agents/definitions.ts';
import { diagnostics, formatError } from '../diagnostics.ts';
import { buildLocalCloneSource, formatSourceInput } from './update/source.ts';
import { normalizeSkillPath, resolveSkillLocations } from './update/relocation.ts';
import { pinProjectSkillCommits } from './update/update.ts';
import { parseSource } from '../sources/parser.ts';
import { filterSkills } from '../skills/discovery.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { isCI } from '../utils/ci.ts';
import {
  getCanonicalPath,
  getInstallPath,
  getSkillInstallUnit,
  installSkillForAgent,
  isSkillsDirPluginAgent,
  resolveParentSymlinks,
  sanitizeName,
} from '../agents/installer.ts';
import { getLastSelectedAgents } from '../lock/global.ts';
import { isAgentAllowed } from '../api/config.ts';
import type { AgentsConfig, SkillsConfig } from '../api/types.ts';
import type { AgentType, Skill } from '../types.ts';

function formatSkillNames(names: string[]): string {
  return names.map((name) => pc.cyan(sanitizeMetadata(name))).join(', ');
}

function formatSkillCount(count: number): string {
  return `${pc.cyan(String(count))} skill${count === 1 ? '' : 's'}`;
}

export interface InstallFromLockOptions {
  agent?: string[];
  copy?: boolean;
  dryRun?: boolean;
  frozenLockfile?: boolean;
  force?: boolean;
  noConfig?: boolean;
  noTelemetry?: boolean;
}

interface SkillResolution {
  missing: string[];
  ambiguous: string[];
  relocated: Array<{ name: string; from: string; to: string }>;
}

interface SourceRestoreGroup {
  source: string;
  lockedRef?: { ref?: string };
  copy: boolean;
  download: boolean;
  wellKnown: boolean;
  subagents?: string[];
  skills: string[];
  entries: Record<string, LocalSkillLockEntry>;
}

/**
 * Locked SKILL.md paths to read directly instead of walking the repository.
 * Only usable when every entry in the group records its `skillPath`.
 */
function lockedSkillPaths(group: SourceRestoreGroup): string[] | undefined {
  if (group.wellKnown) return undefined;
  const paths = Object.values(group.entries).map((entry) => entry.skillPath);
  if (paths.length === 0 || !paths.every((path): path is string => Boolean(path))) {
    return undefined;
  }
  return [...new Set(paths)];
}

/**
 * Select the locked skills a source should install. Exact locked paths win;
 * moved skills relocate by unique source name; missing or ambiguous entries
 * are reported without aborting sibling skills in the same group.
 */
function selectLockedSkills(
  skills: Skill[],
  resolved: ResolvedSkills,
  entries: Record<string, LocalSkillLockEntry>
): { selected: Skill[]; resolution: SkillResolution } {
  const pathToSkill = new Map<string, Skill>();
  const discovered: Array<{ name: string; skillPath: string }> = [];
  for (const skill of skills) {
    const skillPath = getSkillSourcePath(resolved, skill);
    if (!skillPath) continue;
    const normalized = normalizeSkillPath(skillPath);
    pathToSkill.set(normalized, skill);
    discovered.push({ name: skill.name, skillPath: normalized });
  }

  const locations = resolveSkillLocations(Object.keys(entries), entries, discovered);
  const selected: Skill[] = [];
  const missing = [...locations.deletedSkills];
  const ambiguous = [...locations.ambiguousSkills];
  const relocated: SkillResolution['relocated'] = [];

  // Bind every selected skill to its lock key so upstream frontmatter cannot
  // retarget another installed skill (and case-only renames stay preserved).
  for (const [lockKey, skillPath] of locations.resolvedPaths) {
    const entry = entries[lockKey]!;
    const skill = pathToSkill.get(normalizeSkillPath(skillPath));
    if (!skill) {
      missing.push(lockKey);
      continue;
    }
    selected.push(withLockedScope(resolved, renameSkill(skill, lockKey), entry));
    if (entry.skillPath && normalizeSkillPath(entry.skillPath) !== normalizeSkillPath(skillPath)) {
      relocated.push({ name: lockKey, from: entry.skillPath, to: skillPath });
    }
  }

  // Entries without a recorded skillPath (local, well-known, older locks) match by name.
  for (const [lockKey, entry] of Object.entries(entries)) {
    if (entry.skillPath) continue;
    const sourceName = entry.skillName ?? lockKey;
    const matches = filterSkills(skills, [sourceName]);
    if (matches.length === 0) {
      missing.push(lockKey);
    } else if (matches.length > 1) {
      ambiguous.push(lockKey);
    } else {
      selected.push(renameSkill(matches[0]!, lockKey));
    }
  }

  return { selected, resolution: { missing, ambiguous, relocated } };
}

const INSTALL_OPTIONS = {
  agent: { type: 'list', short: 'a', value: 'an agent name' },
  copy: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  'frozen-lockfile': { type: 'boolean' },
  'no-frozen-lockfile': { type: 'boolean' },
  force: { type: 'boolean' },
  'no-config': { type: 'boolean' },
  'no-telemetry': { type: 'boolean' },
} as const;

/** Non-interactive restore targets: `--agent` > `config.agents.default` > last `add` selection > detected agents (+ universal). */
export async function resolveRestoreAgents(
  requested: string[] | undefined,
  cwd: string,
  agentsConfig?: AgentsConfig
): Promise<AgentType[]> {
  const validAgents = Object.keys(agents) as AgentType[];
  const filterAllowed = (list: AgentType[]): AgentType[] =>
    agentsConfig ? list.filter((agent) => isAgentAllowed(agent, agentsConfig)) : list;

  if (requested?.includes('*')) return filterAllowed(validAgents);

  let chosen: AgentType[];
  if (requested && requested.length > 0) {
    const invalid = requested.filter((agent) => !validAgents.includes(agent as AgentType));
    if (invalid.length > 0)
      throw diagnostics.SKILLS_INVALID_AGENTS({ invalid, valid: validAgents });
    if (agentsConfig) {
      const disallowed = requested.filter((agent) => !isAgentAllowed(agent, agentsConfig));
      if (disallowed.length > 0) {
        throw diagnostics.SKILLS_AGENT_NOT_ALLOWED({ agents: disallowed });
      }
    }
    chosen = requested as AgentType[];
  } else if (agentsConfig?.default && agentsConfig.default.length > 0) {
    chosen = filterAllowed(agentsConfig.default as AgentType[]);
  } else {
    const lastSelected = (await getLastSelectedAgents().catch(() => undefined))?.filter((agent) =>
      validAgents.includes(agent as AgentType)
    ) as AgentType[] | undefined;
    const candidates =
      lastSelected && lastSelected.length > 0 ? lastSelected : await detectInstalledAgents(cwd);
    chosen = filterAllowed(candidates);
  }

  return [...new Set([...chosen, ...filterAllowed(getUniversalAgents())])];
}

export function parseInstallOptions(args: string[]): { options: InstallFromLockOptions } {
  const { values } = verifyCliArgs(args, INSTALL_OPTIONS);
  const options: InstallFromLockOptions = {};
  if (values.agent) options.agent = values.agent;
  if (values.copy) options.copy = true;
  if (values['dry-run']) options.dryRun = true;
  if (values['frozen-lockfile']) options.frozenLockfile = true;
  if (values['no-frozen-lockfile']) options.frozenLockfile = false;
  if (values.force) options.force = true;
  if (values['no-config']) options.noConfig = true;
  if (values['no-telemetry']) options.noTelemetry = true;
  return { options };
}

/** Restore project skills from `skills-lock.json` grouped by source; source failures isolate to their entries and exit 1. `node_modules` entries delegate to sync. */
export async function runInstallFromLock(
  args: string[],
  config?: SkillsConfig,
  parsedOptions?: InstallFromLockOptions
): Promise<void> {
  if (!isInClackFlow()) {
    return withClackWarnings(() => runInstallFromLock(args, config, parsedOptions));
  }
  const cwd = process.cwd();
  const installOptions = parsedOptions ?? parseInstallOptions(args).options;
  const frozen = installOptions.frozenLockfile ?? isCI();
  const dryRun = Boolean(installOptions.dryRun);
  const force = Boolean(installOptions.force);
  const overrideMode: 'copy' | 'symlink' | undefined = installOptions.copy
    ? 'copy'
    : config?.mode === 'copy' || config?.mode === 'symlink'
      ? config.mode
      : undefined;

  const lock = await readLocalLock(cwd, { persistMigration: !frozen && !dryRun });
  const skillEntries = Object.entries(lock.skills);

  if (skillEntries.length === 0) {
    if (frozen) {
      p.log.error(
        'Cannot install with --frozen-lockfile because skills-lock.json is absent or has no skills'
      );
      process.exitCode = 1;
      return;
    }
    p.log.warn('No project skills found in skills-lock.json');
    p.log.info(
      `Add project-level skills with ${pc.cyan('npx skills add <package>')} (without ${pc.cyan('-g')})`
    );
    return;
  }

  let targetAgents: AgentType[];
  try {
    targetAgents = await resolveRestoreAgents(installOptions.agent, cwd, config?.agents);
  } catch (error) {
    p.log.error(formatError(error));
    process.exitCode = 1;
    return;
  }
  const linkedAgents = targetAgents.filter((agent) => !isUniversalAgent(agent));

  const nodeModuleSkills: string[] = [];
  const lockedDependencies = new Map<string, string>();
  const alreadyInstalled: string[] = [];
  const modifiedSkills: string[] = [];
  const failedSkills: string[] = [];
  const sourceGroups = new Map<string, SourceRestoreGroup>();

  for (const [skillName, entry] of skillEntries) {
    if (entry.sourceType === 'node_modules') {
      nodeModuleSkills.push(skillName);
      if (!entry.via) lockedDependencies.set(skillName, entry.source);
      continue;
    }

    if (!force) {
      const state = await getLockedInstallState(skillName, entry, targetAgents, cwd);
      if (state === 'tracked') {
        alreadyInstalled.push(skillName);
        continue;
      }
      if (state === 'modified') modifiedSkills.push(skillName);
    }

    // Fetch downloads by URL as-is; group Git sources by repository at their locked commit/ref.
    const download = entry.sourceType === 'download';
    const wellKnown = entry.sourceType === 'well-known';
    const copy = overrideMode ? overrideMode === 'copy' : entry.installMode === 'copy';
    const pinned = !download && Boolean(entry.commit);
    let installSource: string | null;
    if (download) {
      installSource = entry.sourceUrl ?? null;
    } else {
      const cloneSource = buildLocalCloneSource(entry);
      installSource = cloneSource
        ? formatSourceInput(cloneSource, entry.commit ?? entry.ref)
        : null;
    }

    if (!installSource) {
      p.log.error(
        formatError(
          diagnostics.SKILLS_LOCK_MISSING_SOURCE_URL({
            skill: pc.cyan(sanitizeMetadata(skillName)),
          })
        )
      );
      failedSkills.push(skillName);
      continue;
    }

    const groupKey = JSON.stringify([
      copy,
      entry.sourceType,
      installSource,
      pinned && entry.ref,
      entry.subagents,
    ]);
    let group = sourceGroups.get(groupKey);
    if (!group) {
      group = {
        source: installSource,
        ...(pinned && { lockedRef: { ref: entry.ref } }),
        copy,
        download,
        wellKnown,
        subagents: entry.subagents,
        skills: [],
        entries: Object.create(null) as Record<string, LocalSkillLockEntry>,
      };
      sourceGroups.set(groupKey, group);
    }

    group.skills.push(skillName);
    group.entries[skillName] = entry;
  }

  if (alreadyInstalled.length > 0) {
    p.log.info(
      `${formatSkillCount(alreadyInstalled.length)} already installed ${pc.dim('(use --force to reinstall)')}`
    );
  }

  if (modifiedSkills.length > 0) {
    const verb = modifiedSkills.length === 1 ? 'does' : 'do';
    const action = dryRun ? 'would restore' : 'restoring';
    p.log.warn(
      `${formatSkillNames(modifiedSkills)} ${verb} not match skills-lock.json; ${action} the locked version`
    );
  }

  const remoteCount = skillEntries.length - nodeModuleSkills.length - alreadyInstalled.length;
  if (remoteCount > 0) {
    p.log.info(
      `${dryRun ? 'Would restore' : 'Restoring'} ${formatSkillCount(remoteCount)} from skills-lock.json into ${pc.dim('.agents/skills/')}`
    );
  }

  if (linkedAgents.length > 0 && (remoteCount > 0 || alreadyInstalled.length > 0)) {
    const agentNames = formatList(linkedAgents.map((agent) => agents[agent].displayName));
    const [planned, active] =
      overrideMode === 'copy' ? ['Would copy', 'Copying'] : ['Would link', 'Linking'];
    p.log.info(`${dryRun ? planned : active} to ${agentNames}`);
  }

  if (dryRun) {
    for (const { source, copy, skills } of sourceGroups.values()) {
      p.log.message(
        `${formatSkillNames(skills)} ${pc.dim(`from ${sanitizeMetadata(source)}${copy ? ' (copy)' : ''}`)}`
      );
    }
    sourceGroups.clear();
  } else {
    await linkInstalledSkills(alreadyInstalled, lock, linkedAgents, cwd, overrideMode);
  }

  const requests = [...sourceGroups.values()].map((group) => {
    const skillPaths = lockedSkillPaths(group);
    return {
      group,
      parsed: group.download
        ? { type: 'download' as const, url: group.source }
        : parseSource(group.source),
      skills: group.skills.map((name) => group.entries[name]?.skillName ?? name),
      includeInternal: true,
      ...(skillPaths && { skillPaths }),
      ...(group.download && !skillPaths && { fullDepth: true }),
    };
  });

  const fetched = await fetchSources(requests);
  let restoredCount = 0;
  const pendingLockUpdates: Array<{ name: string; entry: LocalSkillLockEntry }> = [];

  for (const [index, { group }] of requests.entries()) {
    const fetchedSource = fetched[index]!;
    const installTarget = group.lockedRef
      ? { ...fetchedSource, parsed: { ...fetchedSource.parsed, ref: group.lockedRef.ref } }
      : fetchedSource;

    const needsDestinationCheck = !frozen && targetAgents.some(isSkillsDirPluginAgent);
    let resolution: SkillResolution = { missing: [], ambiguous: [], relocated: [] };
    const result = await installFromSource(installTarget, {
      skills: [],
      select: async (found, resolved) => {
        const selection = selectLockedSkills(found, resolved, group.entries);
        resolution = selection.resolution;
        if (!needsDestinationCheck) return selection.selected;
        return selection.selected.map((skill) =>
          enforceRestoreDestinations(
            skill,
            lock,
            targetAgents,
            group.copy ? 'copy' : 'symlink',
            cwd
          )
        );
      },
      agents: targetAgents,
      subagents: group.subagents,
      resolveVia: (name) => lock.skills[name]?.via,
      recordLock: false,
      ...(group.copy && { installMode: 'copy' as const }),
      ...(frozen && { frozenLock: lock }),
    });
    if (result.error) {
      p.log.error(
        `Failed to restore ${formatSkillNames(group.skills)} from ${pc.cyan(sanitizeMetadata(group.source))}: ${result.error}`
      );
      failedSkills.push(...group.skills);
      continue;
    }

    if (result.lockEntries) {
      for (const { name, entry } of result.lockEntries) {
        const lockedMode = group.entries[name]?.installMode;
        pendingLockUpdates.push({
          name,
          entry: lockedMode ? { ...entry, installMode: lockedMode } : entry,
        });
      }
    }

    for (const item of resolution.relocated) {
      p.log.info(
        `${pc.cyan(sanitizeMetadata(item.name))} moved to ${pc.dim(sanitizeMetadata(item.to))}`
      );
    }

    restoredCount += result.installed.length;
    if (result.installed.length > 0) {
      p.log.success(`Restored ${formatSkillNames(result.installed)}`);
    }

    if (resolution.missing.length > 0) {
      p.log.error(
        `${formatSkillNames(resolution.missing)} not found in ${pc.cyan(sanitizeMetadata(group.source))}`
      );
      failedSkills.push(...resolution.missing);
    }

    for (const name of resolution.ambiguous) {
      p.log.error(
        `Cannot restore ${pc.cyan(sanitizeMetadata(name))} from ${pc.cyan(sanitizeMetadata(group.source))}: more than one skill in the source has that name`
      );
      failedSkills.push(name);
    }

    for (const failure of result.failed) {
      p.log.error(failure);
    }
    if (result.failed.length > 0) process.exitCode = 1;
  }

  // One lock write for the whole restore; a frozen lock is never touched.
  if (!frozen && !dryRun && pendingLockUpdates.length > 0) {
    try {
      await addSkillsToLocalLock(pendingLockUpdates, cwd);
    } catch (error) {
      p.log.error(`Failed to update skills-lock.json: ${formatError(error)}`);
      process.exitCode = 1;
    }
  }

  if (!frozen && !dryRun) {
    try {
      const pinnedCount = await pinProjectSkillCommits(alreadyInstalled, cwd);
      if (pinnedCount > 0) {
        p.log.info(
          `Recorded the installed commit for ${formatSkillCount(pinnedCount)} in skills-lock.json`
        );
      }
    } catch (error) {
      p.log.warn(`Could not record installed commits: ${formatError(error)}`);
    }
  }

  if (nodeModuleSkills.length > 0) {
    p.log.info(`${formatSkillCount(nodeModuleSkills.length)} from node_modules`);
    try {
      await runSync(args, {
        lockedDependencies,
        dryRun,
        frozenLockfile: frozen,
        yes: true,
        agent: targetAgents,
        ...(installOptions.copy && { copy: true }),
        ...(config && { config }),
      });
    } catch (error) {
      p.log.error(
        `Failed to sync node_modules skills: ${error instanceof Error ? formatError(error) : 'Unknown error'}`
      );
      failedSkills.push(...nodeModuleSkills);
    }
  }

  if (failedSkills.length > 0) {
    const prefix =
      restoredCount > 0
        ? `Restored ${restoredCount} skill${restoredCount === 1 ? '' : 's'}; failed`
        : 'Failed';
    p.log.error(
      `${prefix} to restore ${failedSkills.length} skill${failedSkills.length === 1 ? '' : 's'} from skills-lock.json: ${formatSkillNames(failedSkills)}`
    );
    process.exitCode = 1;
  }
}

/**
 * Enforce persisted per-target destinations during non-frozen restore so an
 * upstream `plugin.json.name` change cannot overwrite another source's skill.
 */
function enforceRestoreDestinations(
  skill: Skill,
  lock: LocalSkillLockFile,
  targetAgents: readonly AgentType[],
  mode: 'copy' | 'symlink',
  cwd: string
): Skill {
  if (skill.renamedFrom) return skill;
  const entry = lock.skills[skill.name];
  if (!entry) return skill;

  const lockedTargets: Record<string, string | null> = {};
  let hasOverride = false;
  for (const agent of targetAgents) {
    const unit = getSkillInstallUnit(skill, agent);
    if (!unit.plugin) continue;

    const upstreamDest = sanitizeName(unit.name);
    const persisted = entry.targetNames?.[agent]
      ? sanitizeName(entry.targetNames[agent])
      : undefined;
    if (persisted) {
      if (upstreamDest !== persisted) {
        // Keep the persisted destination instead of following an upstream plugin rename.
        lockedTargets[agent] = persisted;
        hasOverride = true;
      }
      continue;
    }

    // No plugin destination was previously pinned for this agent: refuse if the
    // upstream plugin name collides with another source or an existing directory.
    const conflict = findPluginDestinationConflict(upstreamDest, {
      lockKey: skill.name,
      entry,
      allLocks: lock.skills,
      agent,
      mode,
      global: false,
      cwd,
    });
    if (conflict?.lockedBy) {
      throw new Error(
        `Cannot restore ${skill.name}: upstream plugin destination "${upstreamDest}" for ${agent} conflicts with locked skill "${conflict.lockedBy.name}" (${conflict.lockedBy.source})`
      );
    }
    if (conflict?.existingPath && upstreamDest !== sanitizeName(skill.name)) {
      throw new Error(
        `Cannot restore ${skill.name}: upstream plugin destination "${upstreamDest}" for ${agent} already exists on disk`
      );
    }
  }

  return hasOverride ? { ...skill, lockedTargets } : skill;
}

/**
 * Check whether every required install unit for `skillName` is present and
 * matches its locked hash (including `pluginHash` for pinned plugin targets).
 */
async function getLockedInstallState(
  skillName: string,
  entry: LocalSkillLockEntry,
  targetAgents: readonly AgentType[],
  cwd: string
): Promise<'tracked' | 'missing' | 'modified'> {
  let hasMissing = false;
  let checkedNonPlugin = false;
  for (const agent of targetAgents) {
    const targetName = entry.targetNames?.[agent];
    if (targetName) {
      const dir =
        entry.installMode === 'copy'
          ? getInstallPath(targetName, agent, { cwd })
          : getCanonicalPath(targetName, { cwd, agent });
      if (!existsSync(dir)) {
        hasMissing = true;
        continue;
      }
      if (!entry.pluginHash) return 'modified';
      const hash = await computeSkillFolderHash(dir).catch(() => null);
      if (hash !== entry.pluginHash) return 'modified';
    } else if (!checkedNonPlugin) {
      checkedNonPlugin = true;
      const state = await getLockedSkillState(skillName, entry, cwd);
      if (state === 'modified') return 'modified';
      if (state !== 'tracked') hasMissing = true;
    }
  }
  return hasMissing ? 'missing' : 'tracked';
}

async function linksToSharedCopy(installPath: string, sharedPath: string): Promise<boolean> {
  const stats = await lstat(installPath).catch(() => undefined);
  if (!stats?.isSymbolicLink()) return false;
  const [installLocation, sharedLocation, installTarget, sharedTarget] = await Promise.all([
    resolveParentSymlinks(installPath),
    resolveParentSymlinks(sharedPath),
    realpath(installPath),
    realpath(sharedPath),
  ]);
  return installLocation !== sharedLocation && installTarget === sharedTarget;
}

/** Add missing agent symlinks/copies for already-installed skills. */
async function linkInstalledSkills(
  skillNames: string[],
  lock: Awaited<ReturnType<typeof readLocalLock>>,
  targetAgents: AgentType[],
  cwd: string,
  overrideMode?: 'copy' | 'symlink'
): Promise<void> {
  for (const name of skillNames) {
    const entry = lock.skills[name];
    const mode = overrideMode ?? (entry?.installMode === 'copy' ? 'copy' : 'symlink');
    const { targets } = projectPlacement(targetAgents, mode, entry?.subagents);
    for (const { agent, subagent } of targets) {
      const pluginTarget = entry?.targetNames?.[agent];
      const targetName = pluginTarget ?? name;
      const path = getCanonicalPath(targetName, { cwd });
      const installPath = getInstallPath(targetName, agent, { cwd, subagent });
      if (
        existsSync(installPath) &&
        !(mode === 'copy' && (await linksToSharedCopy(installPath, path)))
      ) {
        continue;
      }
      const skill: Skill = pluginTarget
        ? { name, description: '', path, pluginName: targetName, pluginRoot: path }
        : { name, description: '', path };
      const result = await installSkillForAgent(skill, agent, {
        cwd,
        subagent,
        mode,
        createMissingAgentRoot: true,
      });
      if (!result.success) {
        p.log.error(
          `Failed to link ${pc.cyan(sanitizeMetadata(name))} to ${agents[agent].displayName}: ${result.error}`
        );
        process.exitCode = 1;
      }
    }
  }
}

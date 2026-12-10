import { existsSync, lstatSync } from 'fs';
import * as p from '@clack/prompts';
import { pc } from '../ui/color.ts';
import {
  computeSkillFolderHash,
  getLockedSkillState,
  readLocalLock,
  type LocalSkillLockEntry,
  type LocalSkillLockFile,
} from '../lock/local.ts';
import { fetchSources, installFromSource, renameSkill } from './add/pipeline.ts';
import { verifyCliArgs } from './args.ts';
import { runSync } from './sync.ts';
import {
  agents,
  detectInstalledAgents,
  getUniversalAgents,
  isUniversalAgent,
} from '../agents/definitions.ts';
import { diagnostics, formatError } from '../diagnostics.ts';
import { buildLocalUpdateSource } from './update/source.ts';
import { pinProjectSkillCommits } from './update/update.ts';
import { parseSource } from '../sources/parser.ts';
import { isCI } from '../utils/ci.ts';
import {
  getCanonicalPath,
  getInstallPath,
  getSkillInstallUnit,
  installSkillForAgent,
  isSkillsDirPluginAgent,
  sanitizeName,
} from '../agents/installer.ts';
import { getLastSelectedAgents } from '../lock/global.ts';
import { isAgentAllowed } from '../api/config.ts';
import type { AgentsConfig, SkillsConfig } from '../api/types.ts';
import type { AgentType, Skill } from '../types.ts';

function formatSkillNames(names: string[]): string {
  return names.map((name) => pc.cyan(name)).join(', ');
}

function formatSkillCount(count: number): string {
  return `${pc.cyan(String(count))} skill${count === 1 ? '' : 's'}`;
}

export interface InstallFromLockOptions {
  agent?: string[];
  dryRun?: boolean;
  frozenLockfile?: boolean;
  force?: boolean;
  noConfig?: boolean;
  noTelemetry?: boolean;
}

interface SourceRestoreGroup {
  source: string;
  /** Set when `source` is pinned to the locked commit: the ref the lock keeps tracking. */
  lockedRef?: { ref?: string };
  copy: boolean;
  download: boolean;
  /** Lock keys: the installed names. */
  skills: string[];
  /** Installed names per lowercased source name; a renamed skill differs from its source name. */
  installNames: Map<string, string[]>;
}

const INSTALL_OPTIONS = {
  agent: { type: 'list', short: 'a', value: 'an agent name' },
  'dry-run': { type: 'boolean' },
  'frozen-lockfile': { type: 'boolean' },
  'no-frozen-lockfile': { type: 'boolean' },
  force: { type: 'boolean' },
  'no-config': { type: 'boolean' },
  'no-telemetry': { type: 'boolean' },
} as const;

/**
 * The agents a restore installs to, without prompting: `--agent` when given,
 * else `config.agents.default`, else the last selection saved by `skills add`,
 * else the agents detected on this machine. Universal agents are always
 * included, so with nothing else the restore only fills `.agents/skills/`.
 */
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
  if (values['dry-run']) options.dryRun = true;
  if (values['frozen-lockfile']) options.frozenLockfile = true;
  if (values['no-frozen-lockfile']) options.frozenLockfile = false;
  if (values.force) options.force = true;
  if (values['no-config']) options.noConfig = true;
  if (values['no-telemetry']) options.noTelemetry = true;
  return { options };
}

/**
 * Install the skills from the local skills-lock.json that are not already in
 * .agents/skills/ (all of them with --force) into the agents picked by
 * `resolveRestoreAgents`, honouring each entry's recorded `installMode`.
 * Skills already installed only get the agent links they are missing.
 * Groups skills by source and installs each group. A source that cannot be
 * fetched, or no longer has a locked skill, fails only its own entries: the
 * rest are restored, failed entries keep their lock entries unchanged, and the
 * command ends with a summary and exit code 1.
 *
 * node_modules skills are handled via sync.
 */
export async function runInstallFromLock(
  args: string[],
  config?: SkillsConfig,
  parsedOptions?: InstallFromLockOptions
): Promise<void> {
  const cwd = process.cwd();
  const installOptions = parsedOptions ?? parseInstallOptions(args).options;
  const frozen = installOptions.frozenLockfile ?? isCI();
  const dryRun = Boolean(installOptions.dryRun);
  const force = Boolean(installOptions.force);

  // A v1 lock is rewritten as v2 unless this run must not write the lock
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
  const alreadyInstalled: string[] = [];
  // Installed, but the files no longer match the lock; restored over
  const modifiedSkills: string[] = [];
  // Lock entries that could not be restored; their lock entries are left untouched
  const failedSkills: string[] = [];
  // Keyed by source, install mode, download, and pinned ref, so copied skills stay copies
  const sourceGroups = new Map<string, SourceRestoreGroup>();

  for (const [skillName, entry] of skillEntries) {
    if (entry.sourceType === 'node_modules') {
      nodeModuleSkills.push(skillName);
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

    // A download is fetched again from its URL as-is; it has no folder or ref to append.
    // A Git source is fetched at its locked commit, so upstream changes cannot break the restore.
    const download = entry.sourceType === 'download';
    const copy = entry.installMode === 'copy';
    const pinned = !download && Boolean(entry.commit);
    const installSource = download
      ? (entry.sourceUrl ?? null)
      : buildLocalUpdateSource({ ...entry, ref: entry.commit ?? entry.ref });

    if (!installSource) {
      p.log.error(
        formatError(diagnostics.SKILLS_LOCK_MISSING_SOURCE_URL({ skill: pc.cyan(skillName) }))
      );
      failedSkills.push(skillName);
      continue;
    }

    const groupKey = `${copy ? 'copy' : 'symlink'}:${download ? 'download' : 'source'}:${installSource}\n${pinned ? (entry.ref ?? '') : ''}`;
    let group = sourceGroups.get(groupKey);
    if (!group) {
      group = {
        source: installSource,
        ...(pinned && { lockedRef: { ref: entry.ref } }),
        copy,
        download,
        skills: [],
        installNames: new Map(),
      };
      sourceGroups.set(groupKey, group);
    }

    group.skills.push(skillName);
    const sourceName = (entry.skillName ?? skillName).toLowerCase();
    group.installNames.set(sourceName, [...(group.installNames.get(sourceName) ?? []), skillName]);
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
    const agentNames = linkedAgents.map((agent) => agents[agent].displayName).join(', ');
    p.log.info(`${dryRun ? 'Would link' : 'Linking'} to ${agentNames}`);
  }

  if (dryRun) {
    for (const { source, copy, skills } of sourceGroups.values()) {
      p.log.message(
        `${formatSkillNames(skills)} ${pc.dim(`from ${source}${copy ? ' (copy)' : ''}`)}`
      );
    }
    // Nothing is fetched or installed; node_modules entries below are reported by sync's own dry run.
    sourceGroups.clear();
  } else {
    await linkInstalledSkills(alreadyInstalled, lock, linkedAgents, cwd);
  }

  // Download every source at once, then install them in order
  const requests = [...sourceGroups.values()].map((group) => ({
    group,
    parsed: group.download
      ? { type: 'download' as const, url: group.source }
      : parseSource(group.source),
    // Fetch renamed skills by the name their source uses
    skills: group.skills.map((name) => lock.skills[name]?.skillName ?? name),
    // A pack or archive can hold its skills at any depth.
    ...(group.download && { fullDepth: true }),
  }));

  const fetched = await fetchSources(requests);
  let restoredCount = 0;

  for (const [index, { group, skills: sourceNames }] of requests.entries()) {
    const fetchedSource = fetched[index]!;
    const installTarget = group.lockedRef
      ? { ...fetchedSource, parsed: { ...fetchedSource.parsed, ref: group.lockedRef.ref } }
      : fetchedSource;

    const hasRenamedSkill = group.skills.some((name) => lock.skills[name]?.skillName);
    const needsDestinationCheck = !frozen && targetAgents.some(isSkillsDirPluginAgent);
    const selectSkills = async (found: Skill[]) => {
      const mapped = hasRenamedSkill
        ? found.flatMap((skill) =>
            (group.installNames.get(skill.name.toLowerCase()) ?? [skill.name]).map((name) =>
              name.toLowerCase() === skill.name.toLowerCase() ? skill : renameSkill(skill, name)
            )
          )
        : found;
      if (!needsDestinationCheck) return mapped;
      return mapped.map((skill) =>
        enforceRestoreDestinations(skill, lock, targetAgents, group.copy ? 'copy' : 'symlink', cwd)
      );
    };

    const result = await installFromSource(installTarget, {
      skills: sourceNames,
      // Install each found skill under every name the lock has it as, enforcing
      // persisted plugin destinations during non-frozen restores.
      ...((hasRenamedSkill || needsDestinationCheck) && { select: selectSkills }),
      agents: targetAgents,
      ...(group.copy && { installMode: 'copy' as const }),
      ...(frozen && { frozenLock: lock }),
    });
    if (result.error) {
      p.log.error(
        `Failed to restore ${formatSkillNames(group.skills)} from ${pc.cyan(group.source)}: ${result.error}`
      );
      failedSkills.push(...group.skills);
      continue;
    }

    restoredCount += result.installed.length;
    p.log.success(`Restored ${formatSkillNames(result.installed)}`);

    // A skill renamed or removed upstream is missing from the source
    const installedNames = new Set(result.installed.map((name) => name.toLowerCase()));
    const notFound = group.skills.filter((name) => !installedNames.has(name.toLowerCase()));
    if (notFound.length > 0) {
      p.log.error(`${formatSkillNames(notFound)} not found in ${pc.cyan(group.source)}`);
      failedSkills.push(...notFound);
    }

    for (const failure of result.failed) {
      p.log.error(failure);
    }
    if (result.failed.length > 0) process.exitCode = 1;
  }

  // Restored skills record their commit; also pin installed Git skills an older lock left unpinned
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

  // Handle node_modules skills via sync
  if (nodeModuleSkills.length > 0) {
    p.log.info(`${formatSkillCount(nodeModuleSkills.length)} from node_modules`);
    try {
      await runSync(args, {
        dryRun,
        frozenLockfile: frozen,
        yes: true,
        agent: targetAgents,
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

function pathExistsLstat(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function lockSourceKey(
  entry: Pick<LocalSkillLockEntry, 'sourceType' | 'sourceUrl' | 'source' | 'ref'>
): string {
  return `${entry.sourceType}\n${entry.sourceUrl || entry.source}\n${entry.ref ?? ''}`;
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
    const ownSource = lockSourceKey(entry);
    const lockConflict = Object.entries(lock.skills).find(([otherKey, otherEntry]) => {
      if (otherKey === skill.name) return false;
      const sameSource = lockSourceKey(otherEntry) === ownSource;
      const otherDest = otherEntry.targetNames?.[agent]
        ? sanitizeName(otherEntry.targetNames[agent])
        : undefined;
      if (!sameSource) {
        return sanitizeName(otherKey) === upstreamDest || otherDest === upstreamDest;
      }
      return sanitizeName(otherKey) === upstreamDest && otherDest !== upstreamDest;
    });
    if (lockConflict) {
      throw new Error(
        `Cannot restore ${skill.name}: upstream plugin destination "${upstreamDest}" for ${agent} conflicts with locked skill "${lockConflict[0]}" (${lockConflict[1].source})`
      );
    }

    const ownedBySibling = Object.entries(lock.skills).some(
      ([otherKey, otherEntry]) =>
        otherKey !== skill.name &&
        lockSourceKey(otherEntry) === ownSource &&
        otherEntry.targetNames?.[agent] &&
        sanitizeName(otherEntry.targetNames[agent]) === upstreamDest
    );
    const agentPath = getInstallPath(upstreamDest, agent, { cwd });
    const canonicalPath = mode !== 'copy' ? getCanonicalPath(upstreamDest, { cwd, agent }) : null;
    if (
      !ownedBySibling &&
      upstreamDest !== sanitizeName(skill.name) &&
      (pathExistsLstat(agentPath) || (canonicalPath !== null && pathExistsLstat(canonicalPath)))
    ) {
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

/**
 * Give already installed skills the agent links they lack: a symlink to the
 * canonical copy, or a copy when the entry was installed with `--copy`. Agent
 * dirs that already hold the skill are left as they are.
 */
async function linkInstalledSkills(
  skillNames: string[],
  lock: Awaited<ReturnType<typeof readLocalLock>>,
  targetAgents: AgentType[],
  cwd: string
): Promise<void> {
  for (const name of skillNames) {
    const entry = lock.skills[name];
    const mode = entry?.installMode === 'copy' ? 'copy' : 'symlink';
    for (const agent of targetAgents) {
      const targetName = entry?.targetNames?.[agent] ?? name;
      const isPlugin = Boolean(entry?.targetNames?.[agent]);
      const path = getCanonicalPath(targetName, { cwd });
      if (existsSync(getInstallPath(targetName, agent, { cwd }))) continue;
      const skill: Skill = isPlugin
        ? { name, description: '', path, pluginName: targetName, pluginRoot: path }
        : { name, description: '', path };
      const result = await installSkillForAgent(skill, agent, {
        cwd,
        mode,
        createMissingAgentRoot: true,
      });
      if (!result.success) {
        p.log.error(
          `Failed to link ${pc.cyan(name)} to ${agents[agent].displayName}: ${result.error}`
        );
        process.exitCode = 1;
      }
    }
  }
}

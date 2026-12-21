import { existsSync } from 'fs';
import * as p from '@clack/prompts';
import { pc } from '../ui/color.ts';
import { isInClackFlow, withClackWarnings } from '../ui/prompts.ts';
import { getLockedSkillState, readLocalLock } from '../lock/local.ts';
import { fetchSources, installFromSource, projectPlacement, renameSkill } from './add/pipeline.ts';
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
import { getCanonicalPath, getInstallPath, installSkillForAgent } from '../agents/installer.ts';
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
  lockedRef?: { ref?: string };
  copy: boolean;
  download: boolean;
  subagents?: string[];
  skills: string[];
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
  const modifiedSkills: string[] = [];
  const failedSkills: string[] = [];
  const sourceGroups = new Map<string, SourceRestoreGroup>();

  for (const [skillName, entry] of skillEntries) {
    if (entry.sourceType === 'node_modules') {
      nodeModuleSkills.push(skillName);
      continue;
    }

    if (!force) {
      const state = await getLockedSkillState(skillName, entry, cwd);
      if (state === 'tracked') {
        alreadyInstalled.push(skillName);
        continue;
      }
      if (state === 'modified') modifiedSkills.push(skillName);
    }

    // Fetch downloads by URL as-is; fetch Git sources at their locked commit.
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

    const groupKey = JSON.stringify([
      copy,
      download,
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
        subagents: entry.subagents,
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
    sourceGroups.clear();
  } else {
    await linkInstalledSkills(alreadyInstalled, lock, linkedAgents, cwd);
  }

  const requests = [...sourceGroups.values()].map((group) => ({
    group,
    parsed: group.download
      ? { type: 'download' as const, url: group.source }
      : parseSource(group.source),
    skills: group.skills.map((name) => lock.skills[name]?.skillName ?? name),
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
    const selectRenamedSkills = async (found: Skill[]) =>
      found.flatMap((skill) =>
        (group.installNames.get(skill.name.toLowerCase()) ?? [skill.name]).map((name) =>
          name.toLowerCase() === skill.name.toLowerCase() ? skill : renameSkill(skill, name)
        )
      );

    const result = await installFromSource(installTarget, {
      skills: sourceNames,
      ...(hasRenamedSkill && { select: selectRenamedSkills }),
      agents: targetAgents,
      subagents: group.subagents,
      resolveVia: (name) => lock.skills[name]?.via,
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

/** Add missing agent symlinks/copies for already-installed skills without touching existing agent dirs. */
async function linkInstalledSkills(
  skillNames: string[],
  lock: Awaited<ReturnType<typeof readLocalLock>>,
  targetAgents: AgentType[],
  cwd: string
): Promise<void> {
  for (const name of skillNames) {
    const path = getCanonicalPath(name, { cwd });
    const mode = lock.skills[name]?.installMode === 'copy' ? 'copy' : 'symlink';
    const { targets } = projectPlacement(targetAgents, mode, lock.skills[name]?.subagents);
    for (const { agent, subagent } of targets) {
      if (existsSync(getInstallPath(name, agent, { cwd, subagent }))) continue;
      const result = await installSkillForAgent({ name, description: '', path }, agent, {
        cwd,
        subagent,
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

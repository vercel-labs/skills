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
import { runSync, parseSyncOptions } from './sync.ts';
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
import type { AgentType, Skill } from '../types.ts';

/**
 * The agents a restore installs to, without prompting: `--agent` when given,
 * else the last selection saved by `skills add`, else the agents detected on
 * this machine. Universal agents are always included, so with nothing else the
 * restore only fills `.agents/skills/`.
 */
export async function resolveRestoreAgents(
  requested: string[] | undefined,
  cwd: string
): Promise<AgentType[]> {
  const valid = Object.keys(agents) as AgentType[];
  if (requested?.includes('*')) return valid;
  let chosen: AgentType[];
  if (requested && requested.length > 0) {
    const invalid = requested.filter((a) => !valid.includes(a as AgentType));
    if (invalid.length > 0) throw diagnostics.SKILLS_INVALID_AGENTS({ invalid, valid });
    chosen = requested as AgentType[];
  } else {
    const last = (await getLastSelectedAgents().catch(() => undefined))?.filter((a) =>
      valid.includes(a as AgentType)
    ) as AgentType[] | undefined;
    chosen = last && last.length > 0 ? last : await detectInstalledAgents(cwd);
  }
  return [...new Set([...chosen, ...getUniversalAgents()])];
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
export async function runInstallFromLock(args: string[]): Promise<void> {
  const cwd = process.cwd();
  const { options: syncOptions } = parseSyncOptions(args);
  const frozen = syncOptions.frozenLockfile ?? isCI();
  const force = args.includes('--force');
  // A v1 lock is rewritten as v2 unless this run must not write the lock
  const lock = await readLocalLock(cwd, { persistMigration: !frozen && !syncOptions.dryRun });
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
    targetAgents = await resolveRestoreAgents(syncOptions.agent, cwd);
  } catch (error) {
    p.log.error(formatError(error));
    process.exitCode = 1;
    return;
  }
  const linkedAgents = targetAgents.filter((agent) => !isUniversalAgent(agent));

  // Separate node_modules skills from remote skills
  const nodeModuleSkills: string[] = [];
  const alreadyInstalled: string[] = [];
  // Installed, but the files no longer match the lock; restored over
  const modifiedSkills: string[] = [];
  // Lock entries that could not be restored; their lock entries are left untouched
  const failedSkills: string[] = [];
  // Keyed by source, install mode, download, and pinned ref, so copied skills stay copies
  const bySource = new Map<
    string,
    {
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
  >();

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
    const pinned = entry.sourceType !== 'download' && !!entry.commit;
    const installSource =
      entry.sourceType === 'download'
        ? (entry.sourceUrl ?? null)
        : buildLocalUpdateSource({ ...entry, ref: entry.commit ?? entry.ref });
    if (!installSource) {
      p.log.error(
        formatError(diagnostics.SKILLS_LOCK_MISSING_SOURCE_URL({ skill: pc.cyan(skillName) }))
      );
      failedSkills.push(skillName);
      continue;
    }
    const copy = entry.installMode === 'copy';
    const download = entry.sourceType === 'download';
    const key = `${copy ? 'copy' : 'symlink'}:${download ? 'download' : 'source'}:${installSource}\n${pinned ? (entry.ref ?? '') : ''}`;
    const group = bySource.get(key) ?? {
      source: installSource,
      ...(pinned && { lockedRef: { ref: entry.ref } }),
      copy,
      download,
      skills: [] as string[],
      installNames: new Map<string, string[]>(),
    };
    group.skills.push(skillName);
    const sourceName = (entry.skillName ?? skillName).toLowerCase();
    group.installNames.set(sourceName, [...(group.installNames.get(sourceName) ?? []), skillName]);
    bySource.set(key, group);
  }

  if (alreadyInstalled.length > 0) {
    p.log.info(
      `${pc.cyan(String(alreadyInstalled.length))} skill${alreadyInstalled.length !== 1 ? 's' : ''} already installed ${pc.dim('(use --force to reinstall)')}`
    );
  }

  if (modifiedSkills.length > 0) {
    p.log.warn(
      `${modifiedSkills.map((name) => pc.cyan(name)).join(', ')} ${modifiedSkills.length === 1 ? 'does' : 'do'} not match skills-lock.json; ${syncOptions.dryRun ? 'would restore' : 'restoring'} the locked version`
    );
  }

  const remoteCount = skillEntries.length - nodeModuleSkills.length - alreadyInstalled.length;
  if (remoteCount > 0) {
    p.log.info(
      `${syncOptions.dryRun ? 'Would restore' : 'Restoring'} ${pc.cyan(String(remoteCount))} skill${remoteCount !== 1 ? 's' : ''} from skills-lock.json into ${pc.dim('.agents/skills/')}`
    );
  }
  if (linkedAgents.length > 0 && (remoteCount > 0 || alreadyInstalled.length > 0)) {
    p.log.info(
      `${syncOptions.dryRun ? 'Would link' : 'Linking'} to ${linkedAgents.map((a) => agents[a].displayName).join(', ')}`
    );
  }
  if (syncOptions.dryRun) {
    for (const { source, copy, skills } of bySource.values()) {
      p.log.message(
        `${skills.map((name) => pc.cyan(name)).join(', ')} ${pc.dim(`from ${source}${copy ? ' (copy)' : ''}`)}`
      );
    }
    // Nothing is fetched or installed; node_modules entries below are reported by sync's own dry run.
    bySource.clear();
  } else {
    await linkInstalledSkills(alreadyInstalled, lock, linkedAgents, cwd);
  }

  // Download every source at once, then install them in order
  const requests = [...bySource.values()].map(
    ({ source, lockedRef, copy, download, skills, installNames }) => ({
      source,
      lockedRef,
      copy,
      parsed: download ? { type: 'download' as const, url: source } : parseSource(source),
      // Fetch renamed skills by the name their source uses
      skills: skills.map((name) => lock.skills[name]?.skillName ?? name),
      lockKeys: skills,
      installNames,
      // A pack or archive can hold its skills at any depth.
      ...(download && { fullDepth: true }),
    })
  );
  const fetched = await fetchSources(requests);
  let restoredCount = 0;
  for (const [
    index,
    { source, lockedRef, copy, skills: sourceNames, lockKeys: skills, installNames },
  ] of requests.entries()) {
    const fetchedSource = fetched[index]!;
    const hasRenames = skills.some((name) => lock.skills[name]?.skillName);
    const needsDestinationCheck = !frozen && targetAgents.some(isSkillsDirPluginAgent);
    // Fetched at the locked commit; the lock keeps tracking the branch or tag it came from.
    const result = await installFromSource(
      lockedRef
        ? { ...fetchedSource, parsed: { ...fetchedSource.parsed, ref: lockedRef.ref } }
        : fetchedSource,
      {
        skills: sourceNames,
        // Install each found skill under every name the lock has it as, enforcing
        // persisted plugin destinations during non-frozen restores.
        ...((hasRenames || needsDestinationCheck) && {
          select: async (found: Skill[]) => {
            const mapped = hasRenames
              ? found.flatMap((skill) =>
                  (installNames.get(skill.name.toLowerCase()) ?? [skill.name]).map((name) =>
                    name.toLowerCase() === skill.name.toLowerCase()
                      ? skill
                      : renameSkill(skill, name)
                  )
                )
              : found;
            if (!needsDestinationCheck) return mapped;
            return mapped.map((skill) =>
              enforceRestoreDestinations(skill, lock, targetAgents, copy ? 'copy' : 'symlink', cwd)
            );
          },
        }),
        agents: targetAgents,
        ...(copy && { installMode: 'copy' as const }),
        ...(frozen && { frozenLock: lock }),
      }
    );
    if (result.error) {
      p.log.error(
        `Failed to restore ${skills.map((name) => pc.cyan(name)).join(', ')} from ${pc.cyan(source)}: ${result.error}`
      );
      failedSkills.push(...skills);
      continue;
    }
    restoredCount += result.installed.length;
    p.log.success(`Restored ${result.installed.map((name) => pc.cyan(name)).join(', ')}`);
    // A skill renamed or removed upstream is missing from the source
    const installedNames = new Set(result.installed.map((name) => name.toLowerCase()));
    const notFound = skills.filter((name) => !installedNames.has(name.toLowerCase()));
    if (notFound.length > 0) {
      p.log.error(
        `${notFound.map((name) => pc.cyan(name)).join(', ')} not found in ${pc.cyan(source)}`
      );
      failedSkills.push(...notFound);
    }
    for (const failure of result.failed) p.log.error(failure);
    if (result.failed.length > 0) process.exitCode = 1;
  }

  // Restored skills record their commit; also pin installed Git skills an older lock left unpinned
  if (!frozen && !syncOptions.dryRun) {
    try {
      const pinned = await pinProjectSkillCommits(alreadyInstalled, cwd);
      if (pinned > 0) {
        p.log.info(
          `Recorded the installed commit for ${pc.cyan(String(pinned))} skill${pinned !== 1 ? 's' : ''} in skills-lock.json`
        );
      }
    } catch (error) {
      p.log.warn(`Could not record installed commits: ${formatError(error)}`);
    }
  }

  // Handle node_modules skills via sync
  if (nodeModuleSkills.length > 0) {
    p.log.info(
      `${pc.cyan(String(nodeModuleSkills.length))} skill${nodeModuleSkills.length !== 1 ? 's' : ''} from node_modules`
    );
    try {
      await runSync(args, {
        ...syncOptions,
        frozenLockfile: frozen,
        yes: true,
        agent: targetAgents,
      });
    } catch (error) {
      p.log.error(
        `Failed to sync node_modules skills: ${error instanceof Error ? formatError(error) : 'Unknown error'}`
      );
      failedSkills.push(...nodeModuleSkills);
    }
  }

  if (failedSkills.length > 0) {
    const restored =
      restoredCount > 0
        ? `Restored ${restoredCount} skill${restoredCount !== 1 ? 's' : ''}; failed`
        : 'Failed';
    p.log.error(
      `${restored} to restore ${failedSkills.length} skill${failedSkills.length !== 1 ? 's' : ''} from skills-lock.json: ${failedSkills.map((name) => pc.cyan(name)).join(', ')}`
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

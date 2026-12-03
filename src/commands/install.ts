import { existsSync } from 'fs';
import * as p from '@clack/prompts';
import { pc } from '../ui/color.ts';
import {
  addSkillsToLocalLock,
  getLockedSkillState,
  readLocalLock,
  type LocalSkillLockEntry,
} from '../lock/local.ts';
import {
  fetchSources,
  getSkillSourcePath,
  installFromSource,
  renameSkill,
  type ResolvedSkills,
} from './add/pipeline.ts';
import { runSync, parseSyncOptions } from './sync.ts';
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
import { isCI } from '../utils/ci.ts';
import { getCanonicalPath, getInstallPath, installSkillForAgent } from '../agents/installer.ts';
import { getLastSelectedAgents } from '../lock/global.ts';
import type { AgentType, Skill } from '../types.ts';

interface SkillResolution {
  missing: string[];
  ambiguous: string[];
  relocated: Array<{ name: string; from: string; to: string }>;
}

interface RestoreSourceGroup {
  source: string;
  /** Set when `source` is pinned to the locked commit: the ref the lock keeps tracking. */
  lockedRef?: { ref?: string };
  copy: boolean;
  download: boolean;
  wellKnown: boolean;
  /** Lock keys: the installed names. */
  skills: string[];
  /** Lock entries keyed by installed name. */
  entries: Record<string, LocalSkillLockEntry>;
}

/**
 * Locked SKILL.md paths to read directly instead of walking the repository.
 * Avoids parsing (and warning about) unrelated broken skills. Only usable when
 * every entry in the group records its `skillPath`.
 */
function lockedSkillPaths(group: RestoreSourceGroup): string[] | undefined {
  if (group.wellKnown) return undefined;
  const paths = Object.values(group.entries).map((entry) => entry.skillPath);
  if (paths.length === 0 || !paths.every((path): path is string => Boolean(path))) {
    return undefined;
  }
  return [...new Set(paths)];
}

/**
 * Select the locked skills a source should install.
 *
 * An exact locked path wins; a skill that moved is found by its unique source
 * name; a skill that is gone or ambiguous is reported instead of aborting the
 * rest of the group.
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

  const asLockedName = (skill: Skill, lockKey: string, entry: LocalSkillLockEntry): Skill =>
    entry.skillName !== undefined ? renameSkill(skill, lockKey) : skill;

  for (const [lockKey, skillPath] of locations.resolvedPaths) {
    const entry = entries[lockKey]!;
    const skill = pathToSkill.get(normalizeSkillPath(skillPath));
    if (!skill) {
      missing.push(lockKey);
      continue;
    }
    selected.push(asLockedName(skill, lockKey, entry));
    if (entry.skillPath && normalizeSkillPath(entry.skillPath) !== normalizeSkillPath(skillPath)) {
      relocated.push({ name: lockKey, from: entry.skillPath, to: skillPath });
    }
  }

  // Entries without a recorded skillPath (local sources, well-known, older locks) match by name.
  for (const [lockKey, entry] of Object.entries(entries)) {
    if (entry.skillPath) continue;
    const sourceName = entry.skillName ?? lockKey;
    const matches = filterSkills(skills, [sourceName]);
    if (matches.length === 0) {
      missing.push(lockKey);
    } else if (matches.length > 1) {
      ambiguous.push(lockKey);
    } else {
      selected.push(asLockedName(matches[0]!, lockKey, entry));
    }
  }

  return { selected, resolution: { missing, ambiguous, relocated } };
}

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
  // Keyed by repository/URL, ref/commit, source type, and install mode so every
  // skill from the same repository shares one clone and discovery pass.
  const bySource = new Map<string, RestoreSourceGroup>();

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

    // A download is fetched again from its URL as-is; it has no folder or ref to append.
    // A Git source is grouped by repository and fetched at its locked commit (or ref),
    // so multiple skills from one repo share a single clone.
    const download = entry.sourceType === 'download';
    const wellKnown = entry.sourceType === 'well-known';
    const pinned = !download && !!entry.commit;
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
        formatError(diagnostics.SKILLS_LOCK_MISSING_SOURCE_URL({ skill: pc.cyan(skillName) }))
      );
      failedSkills.push(skillName);
      continue;
    }
    const copy = entry.installMode === 'copy';
    const key = `${copy ? 'copy' : 'symlink'}:${entry.sourceType}:${installSource}\n${pinned ? (entry.ref ?? '') : ''}`;
    const group = bySource.get(key) ?? {
      source: installSource,
      ...(pinned && { lockedRef: { ref: entry.ref } }),
      copy,
      download,
      wellKnown,
      skills: [] as string[],
      entries: Object.create(null) as Record<string, LocalSkillLockEntry>,
    };
    group.skills.push(skillName);
    group.entries[skillName] = entry;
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
  const requests = [...bySource.values()].map((group) => {
    const skillPaths = lockedSkillPaths(group);
    return {
      group,
      parsed: group.download
        ? { type: 'download' as const, url: group.source }
        : parseSource(group.source),
      // Fetch renamed skills by the name their source uses
      skills: group.skills.map((name) => group.entries[name]?.skillName ?? name),
      includeInternal: true,
      ...(skillPaths && { skillPaths }),
      // A pack or archive without locked paths can hold its skills at any depth.
      ...(group.download && !skillPaths && { fullDepth: true }),
    };
  });
  const fetched = await fetchSources(requests);
  let restoredCount = 0;
  const pendingLockUpdates = new Map<string, LocalSkillLockEntry>();
  for (const [index, { group }] of requests.entries()) {
    const { source, lockedRef, copy, skills, entries } = group;
    const fetchedSource = fetched[index]!;
    let resolution: SkillResolution = { missing: [], ambiguous: [], relocated: [] };
    // Fetched at the locked commit; the lock keeps tracking the branch or tag it came from.
    const result = await installFromSource(
      lockedRef
        ? { ...fetchedSource, parsed: { ...fetchedSource.parsed, ref: lockedRef.ref } }
        : fetchedSource,
      {
        skills: [],
        select: async (found: Skill[], resolved: ResolvedSkills) => {
          const selection = selectLockedSkills(found, resolved, entries);
          resolution = selection.resolution;
          return selection.selected;
        },
        agents: targetAgents,
        recordLock: false,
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
    if (result.lockEntries) {
      for (const [name, entry] of Object.entries(result.lockEntries)) {
        pendingLockUpdates.set(name, entry);
      }
    }
    for (const item of resolution.relocated) {
      p.log.info(`${pc.cyan(item.name)} moved to ${pc.dim(item.to)}`);
    }
    restoredCount += result.installed.length;
    if (result.installed.length > 0) {
      p.log.success(`Restored ${result.installed.map((name) => pc.cyan(name)).join(', ')}`);
    }
    // A skill renamed or removed upstream is missing from the source
    const installedNames = new Set(result.installed.map((name) => name.toLowerCase()));
    const reported = new Set([...resolution.missing, ...resolution.ambiguous]);
    const notFound = [
      ...resolution.missing,
      ...skills.filter((name) => !installedNames.has(name.toLowerCase()) && !reported.has(name)),
    ];
    if (notFound.length > 0) {
      p.log.error(
        `${notFound.map((name) => pc.cyan(name)).join(', ')} not found in ${pc.cyan(source)}`
      );
      failedSkills.push(...notFound);
    }
    for (const name of resolution.ambiguous) {
      p.log.error(
        `Cannot restore ${pc.cyan(name)} from ${pc.cyan(source)}: more than one skill in the source has that name`
      );
      failedSkills.push(name);
    }
    for (const failure of result.failed) p.log.error(failure);
    if (result.failed.length > 0) process.exitCode = 1;
  }

  // One lock write for the whole restore; a frozen lock is never touched.
  if (!frozen && !syncOptions.dryRun && pendingLockUpdates.size > 0) {
    try {
      await addSkillsToLocalLock(Object.fromEntries(pendingLockUpdates), cwd);
    } catch (error) {
      p.log.error(`Failed to update skills-lock.json: ${formatError(error)}`);
      process.exitCode = 1;
    }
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
    const path = getCanonicalPath(name, { cwd });
    const mode = lock.skills[name]?.installMode === 'copy' ? 'copy' : 'symlink';
    for (const agent of targetAgents) {
      if (existsSync(getInstallPath(name, agent, { cwd }))) continue;
      const result = await installSkillForAgent({ name, description: '', path }, agent, {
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

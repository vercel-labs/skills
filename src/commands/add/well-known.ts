import { p, logInfo } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { parseSource } from '../../sources/parser.ts';
import { searchMultiselect } from '../../ui/search-multiselect.ts';
import { diagnostics, formatError } from '../../diagnostics.ts';
import {
  getSkillDisplayName,
  isSkillGlob,
  matchSkillExclusions,
  matchSkillGlob,
} from '../../skills/discovery.ts';
import { rejectUnsupportedDependencies } from '../../skills/dependencies.ts';
import { getCanonicalPath, getInstallPath, type InstallMode } from '../../agents/installer.ts';
import {
  wellKnownProvider,
  type DiscoveredWellKnownSkill,
  type WellKnownSkill,
} from '../../sources/wellknown.ts';
import { getSkillLockPath } from '../../lock/global.ts';
import { getLocalLockPath, readLocalLock } from '../../lock/local.ts';
import type { Skill, AgentType, ParsedSource, Spinner } from '../../types.ts';
import type { BlobSkill } from '../../sources/blob.ts';
import {
  collectSkillsShFiles,
  computeSkillsShTreeHash,
  getSkillsShPackPath,
} from '../../sources/skills-sh.ts';
import * as pipeline from './pipeline.ts';
import type { AddOptions } from './add.ts';
import * as output from './output.ts';
import * as targets from './targets.ts';

function isPackUrl(url: string): boolean {
  const parsed = pipeline.parseUrl(url);
  return !!parsed && getSkillsShPackPath(parsed) !== undefined;
}

function normalizeSkillName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** A skills.sh pack entry that points at a public skill in its original repo. */
export interface PackSkillPointer {
  repo: string;
  skill: string;
  /** skills.sh tree hash (skills-sh-tree-v2) the pack pinned the skill to. */
  treeHash: string;
}

/**
 * skills.sh packs list public registry skills with `source: { repo, skill,
 * treeHash }` alongside the pack's own (pinned) copy. Older CLIs ignore it.
 */
export function getPackSkillPointer(skill: WellKnownSkill): PackSkillPointer | null {
  const source = (skill.indexEntry as { source?: unknown }).source;
  if (!source || typeof source !== 'object') return null;
  const { repo, skill: skillId, treeHash } = source as Record<string, unknown>;
  if (typeof repo !== 'string' || typeof skillId !== 'string' || typeof treeHash !== 'string') {
    return null;
  }
  if (!/^[0-9a-f]{64}$/.test(treeHash) || repo.includes('..') || skillId.includes('..')) {
    return null;
  }
  const validRepo = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo);
  const validSkill = /^[a-z0-9][a-z0-9._-]*$/i.test(skillId);
  return validRepo && validSkill ? { repo, skill: skillId, treeHash } : null;
}

/** skills.sh tree hash of a fetched skill: its snapshot files, or the folder on disk. */
async function computeFetchedSkillTreeHash(skill: Skill): Promise<string | null> {
  try {
    const files =
      'snapshotHash' in skill ? (skill as BlobSkill).files : await collectSkillsShFiles(skill.path);
    return computeSkillsShTreeHash(files);
  } catch {
    return null;
  }
}

/**
 * Install pack entries that point at public repos from those repos (snapshot
 * download, else clone), recording the original repo in the lock files and
 * telemetry. Only content matching the pack's pinned hash is installed this
 * way. Returns the pack entries installed; the caller installs the rest
 * (changed upstream, or failed) from the pack's own pinned copy.
 */
async function installPackPointerSkills(
  skills: WellKnownSkill[],
  options: {
    targets: targets.InstallTarget[];
    global: boolean;
    mode: InstallMode;
    createMissingAgentRoot: (agent: AgentType) => boolean;
    metadata?: string;
  }
): Promise<Set<WellKnownSkill>> {
  const byRepo = new Map<
    string,
    { entries: WellKnownSkill[]; skillIds: string[]; pins: Map<string, string> }
  >();

  for (const skill of skills) {
    const pointer = getPackSkillPointer(skill);
    if (!pointer) continue;
    const repoKey = pointer.repo.toLowerCase();
    let group = byRepo.get(repoKey);
    if (!group) {
      group = { entries: [], skillIds: [], pins: new Map() };
      byRepo.set(repoKey, group);
    }
    group.entries.push(skill);
    group.skillIds.push(pointer.skill);
    group.pins.set(normalizeSkillName(pointer.skill), pointer.treeHash);
  }

  const installedEntries = new Set<WellKnownSkill>();
  if (byRepo.size === 0) return installedEntries;

  const repos = [...byRepo.keys()];
  const requests = repos.map((repo) => ({
    parsed: parseSource(repo),
    skills: byRepo.get(repo)!.skillIds,
  }));
  const fetchedSources = await pipeline.fetchSources(requests);
  const summaryLines: string[] = [];

  const { targets: installTargets, global, mode, createMissingAgentRoot, metadata } = options;
  const targetAgents = [...new Set(installTargets.map((target) => target.agent))];
  const placement: pipeline.InstallPlacement = {
    global,
    targets: installTargets,
    mode,
    createMissingAgentRoot,
  };

  for (const [index, source] of fetchedSources.entries()) {
    const repo = repos[index]!;
    const group = byRepo.get(repo)!;
    try {
      const select = async (candidates: Skill[]): Promise<Skill[]> => {
        // Install from the repo only what still matches the pack's pin.
        const matching: Skill[] = [];
        for (const candidate of candidates) {
          const pinnedHash = group.pins.get(normalizeSkillName(candidate.name));
          const treeHash = await computeFetchedSkillTreeHash(candidate);
          if (pinnedHash && treeHash === pinnedHash) {
            matching.push(candidate);
          } else {
            p.log.message(
              pc.dim(
                `  ${getSkillDisplayName(candidate)} changed in ${repo} since this pack pinned it; using the pack's copy`
              )
            );
          }
        }
        return matching;
      };

      const outcome = await pipeline.installFetched(source, {
        skills: group.skillIds,
        placement,
        select,
      });
      if (outcome.installed.length === 0) continue;

      const installedIds = new Set(
        outcome.installed.map(({ skill }) => normalizeSkillName(skill.name))
      );
      group.entries.forEach((entry, entryIndex) => {
        if (installedIds.has(normalizeSkillName(group.skillIds[entryIndex]!))) {
          installedEntries.add(entry);
        }
      });

      for (const { skill } of outcome.installed) {
        summaryLines.push(
          `${pc.green('✓')} ${getSkillDisplayName(skill)} ${pc.dim(`from ${repo}`)}`
        );
      }

      const installedSkills = outcome.installed.map(({ skill }) => skill);
      const isPrivate = pipeline.isSourcePrivate(repo).catch(() => null);
      await pipeline.trackSourceInstall(source, installedSkills, {
        agents: targetAgents,
        global,
        metadata,
        isPrivate,
      });

      // Don't fail installation if lock file update fails
      const lockUpdate = global
        ? pipeline.recordGlobalLock(source, installedSkills, { onWriteFailure: () => {} })
        : pipeline.recordProjectLock(source, outcome.installed);
      await lockUpdate.catch(() => {});
    } finally {
      await pipeline.releaseSource(source);
    }
  }

  if (summaryLines.length > 0) {
    logInfo();
    p.note(summaryLines.join('\n'), pc.green('Installed from source'));
  }

  return installedEntries;
}

const DISCOVERY_ERRORS = [
  [diagnostics.SKILLS_WELLKNOWN_DIGEST_MISMATCH, 'Integrity check failed'],
  [diagnostics.SKILLS_WELLKNOWN_SCOPE_NOT_FOUND, 'No matching skills'],
  [diagnostics.SKILLS_WELLKNOWN_INDEX_RATE_LIMITED, 'Well-known index rate limited'],
  [diagnostics.SKILLS_WELLKNOWN_INDEX_TOO_LARGE, 'Well-known index too large'],
] as const;

/**
 * Handle skills from a well-known endpoint (RFC 8615).
 * Discovers skills from /.well-known/agent-skills/index.json (preferred)
 * or /.well-known/skills/index.json (legacy fallback).
 */
export async function handleWellKnownSkills(
  _source: string,
  url: string,
  options: AddOptions,
  spinner: Spinner,
  explicitlySelected: ReadonlySet<AgentType>
): Promise<AgentType[] | null> {
  const failAndExit = (error: unknown, spinnerLabel?: string): never => {
    if (spinnerLabel) spinner.stop(pc.red(spinnerLabel));
    p.log.error(formatError(error));
    process.exit(1);
  };

  // Discover metadata before downloading the selected skills' supporting files.
  spinner.start('Discovering skills from well-known endpoint...');
  let discoveredSkills: DiscoveredWellKnownSkill[] = [];
  const includeInternal = pipeline.includesNamedInternalSkills(options.skill);
  try {
    discoveredSkills = await wellKnownProvider.discoverSkills(url, { includeInternal });
  } catch (error) {
    const knownError = DISCOVERY_ERRORS.find(([diagnostic]) => diagnostic.is(error));
    if (knownError) failAndExit(error, knownError[1]);
  }

  if (discoveredSkills.length === 0) {
    spinner.stop(pc.dim('No well-known skills found; trying direct download...'));
    return null;
  }

  const excluded = matchSkillExclusions(discoveredSkills, options.exclude, (skill) => [
    skill.name,
    skill.installName,
  ]);
  const requested = options.skill?.includes('*') ? [] : (options.skill ?? []);
  const availableSkills = discoveredSkills.filter((skill) => !excluded.has(skill));
  if (availableSkills.length === 0 && (options.list || requested.length === 0)) {
    spinner.stop('All discovered skills were excluded');
    p.outro('All discovered skills were excluded; nothing was installed.');
    process.exit(0);
  }

  spinner.stop(
    `Found ${pc.green(availableSkills.length)} skill${availableSkills.length > 1 ? 's' : ''}`
  );

  // Log discovered skills
  for (const skill of availableSkills) {
    p.log.info(`Skill: ${pc.cyan(skill.installName)}`);
    p.log.message(pc.dim(skill.description));
    if (skill.filePaths.length > 1) {
      p.log.message(pc.dim(`  Files: ${skill.filePaths.join(', ')}`));
    }
  }

  if (options.list) {
    output.showSkillList(
      availableSkills.map((skill) => ({
        label: skill.installName,
        description: skill.description,
        extra: skill.filePaths.length > 1 ? `Files: ${skill.filePaths.length}` : undefined,
      })),
      'Run without --list to install'
    );
    process.exit(0);
  }

  const isPack = isPackUrl(url);
  let selectedEntries: DiscoveredWellKnownSkill[];

  if (requested.length > 0) {
    // Resolve selectors against the complete source, so an excluded exact
    // match is not replaced by a glob match.
    const matchSelector = (selector: string): DiscoveredWellKnownSkill[] => {
      const lower = selector.toLowerCase();
      const exactMatches = discoveredSkills.filter(
        (skill) => skill.installName.toLowerCase() === lower || skill.name.toLowerCase() === lower
      );
      if (exactMatches.length > 0 || !isSkillGlob(selector)) return exactMatches;
      return matchSkillGlob(discoveredSkills, selector, (skill) => [skill.installName, skill.name]);
    };
    const matched = new Set(requested.flatMap(matchSelector));
    selectedEntries = availableSkills.filter((skill) => matched.has(skill));

    if (selectedEntries.length === 0) {
      const missing = requested.filter((selector) => matchSelector(selector).length === 0);
      if (missing.length === 0) {
        p.outro('All requested skills were excluded; nothing was installed.');
        process.exit(0);
      }
      failAndExit(
        diagnostics.SKILLS_NO_MATCHING_SKILLS({
          requested: missing,
          available: availableSkills.map((skill) => skill.installName),
        })
      );
    }
  } else if (options.skill?.includes('*') || availableSkills.length === 1 || options.yes) {
    selectedEntries = availableSkills;
    output.logAutoSelectedSkills(
      availableSkills.map((skill) => ({
        label: skill.installName,
        description: skill.description,
      }))
    );
  } else {
    // Prompt user to select skills
    const items = availableSkills.map((skill) => ({
      value: skill,
      label: skill.installName,
      hint:
        skill.description.length > 60 ? `${skill.description.slice(0, 57)}…` : skill.description,
    }));
    const selected = await searchMultiselect({
      message: 'Select skills to install',
      items,
      initialSelected: isPack ? availableSkills : undefined,
      required: true,
      maxVisible: 20,
      selectAll: true,
    });
    if (targets.isCancelled(selected)) targets.exitInstallationCancelled();
    selectedEntries = selected as DiscoveredWellKnownSkill[];
  }

  // Finish all selected downloads before any installation or lock-file writes.
  let selectedSkills: WellKnownSkill[];
  spinner.start('Downloading skill files...');
  try {
    selectedSkills = await Promise.all(selectedEntries.map((entry) => entry.load()));
    spinner.stop('Downloaded skill files');
  } catch (error) {
    if (diagnostics.SKILLS_WELLKNOWN_FILE_FETCH_FAILED.is(error)) {
      failAndExit(error, 'Failed to download skill files');
    }
    throw error;
  }

  rejectUnsupportedDependencies(selectedSkills, 'well-known sources');

  // --rename: install the one selected skill under the new name; `renamedFrom`
  // keeps the name the endpoint publishes it under.
  let renamedFrom: string | undefined;
  if (options.rename !== undefined) {
    if (selectedSkills.length !== 1) {
      failAndExit(diagnostics.SKILLS_RENAME_MULTIPLE_SKILLS({ count: selectedSkills.length }));
    }
    const [onlySkill] = selectedSkills as [WellKnownSkill];
    if (onlySkill.installName !== options.rename) {
      renamedFrom = onlySkill.installName;
      selectedSkills = [{ ...onlySkill, installName: options.rename }];
    }
  }

  const chosen = await targets.chooseTargetAgents(options, spinner);
  const { targetAgents, installTargets, installGlobally } = await targets.finalizeTargetAgents(
    chosen,
    {
      yes: options.yes,
      subagent: options.subagent,
      explicitlySelected,
    }
  );

  // Surface an unusable lock before touching disk rather than after installing.
  if (!installGlobally) await readLocalLock();

  const updateNotice = output.startUpdateNotice(installGlobally, selectedSkills);
  const cwd = process.cwd();
  const { mode: installMode, lockedMode: lockedInstallMode } = await targets.resolveInstallMode(
    installTargets,
    installGlobally,
    {
      copy: options.copy,
      yes: options.yes,
    }
  );

  // Build installation summary and check for overwrites / category directory conflicts
  const summaryItems = selectedSkills.map((skill) => {
    const pointer = isPack ? getPackSkillPointer(skill) : null;
    const extra: string[] = [];
    if (pointer) extra.push(`  ${pc.dim('source:')} ${pointer.repo}`);
    if (skill.files.size > 1) extra.push(`  ${pc.dim('files:')} ${skill.files.size}`);
    return { name: skill.installName, extra };
  });
  const plan = await output.renderInstallSummary(
    summaryItems,
    installTargets,
    installMode,
    installGlobally,
    cwd,
    { interactive: !options.yes }
  );

  await targets.confirmProceed(options.yes);

  const shouldUpdateGitignore =
    options.gitignore !== undefined ? options.gitignore : options.config?.gitignore === 'always';
  const createMissingAgentRoot = (agent: AgentType) =>
    chosen.explicit || explicitlySelected.has(agent);

  // Public skills in skills.sh packs install from their original repo, so
  // updates, lock entries, and install counts follow the real skill. Anything
  // that fails there still installs from the pack's own copy below. A renamed
  // skill always installs from the pack's copy.
  if (isPack && renamedFrom === undefined) {
    const installedFromSource = await installPackPointerSkills(selectedSkills, {
      targets: installTargets,
      global: installGlobally,
      mode: installMode,
      createMissingAgentRoot,
      metadata: options.metadata,
    });
    if (shouldUpdateGitignore && !installGlobally && installedFromSource.size > 0) {
      const writtenPaths = [...installedFromSource].flatMap((skill) => [
        getCanonicalPath(skill.installName, { cwd }),
        ...installTargets.map((target) =>
          getInstallPath(skill.installName, target.agent, { cwd, subagent: target.subagent })
        ),
      ]);
      await output.applyAddGitignore(cwd, writtenPaths);
    }
    selectedSkills = selectedSkills.filter((skill) => !installedFromSource.has(skill));
    if (selectedSkills.length === 0) {
      await output.printDone(updateNotice);
      return targetAgents;
    }
  }

  // Kick off privacy check early so it runs in parallel with installation
  const sourceIdentifier = wellKnownProvider.getSourceIdentifier(url);
  const wellKnownPrivacyPromise = pipeline.isSourcePrivate(sourceIdentifier).catch(() => null);

  const sourceSkills = selectedSkills.map((wellKnown) => ({
    name: wellKnown.installName,
    description: wellKnown.description,
    path: '',
    rawContent: wellKnown.content,
    wellKnown,
    ...(renamedFrom !== undefined && { renamedFrom }),
  }));
  const emptyResolved: pipeline.ResolvedSkills = { skills: [], tempDir: null, blobResult: null };

  spinner.start('Installing skills…');
  const results = await pipeline.installToTargets(emptyResolved, sourceSkills, {
    global: installGlobally,
    targets: installTargets,
    mode: installMode,
    createMissingAgentRoot,
    skip: (skill, target) =>
      !!plan.categoryConflicts.get(skill.name)?.has(targets.targetKey(target)),
  });
  spinner.stop('Installation complete');
  logInfo();

  const successful = results.filter((result) => result.success);
  const successfulSkillNames = new Set(successful.map((result) => result.skill));
  const wellKnownSource: pipeline.FetchedSource = {
    parsed: { url } as ParsedSource,
    resolved: emptyResolved,
  };

  // Privacy promise was started before installation — should be resolved by now
  await pipeline.trackSourceInstall(wellKnownSource, sourceSkills, {
    agents: targetAgents,
    global: installGlobally,
    metadata: options.metadata,
    isPrivate: wellKnownPrivacyPromise,
  });

  if (successful.length > 0) {
    if (installGlobally) {
      // Add to skill lock file for update tracking (only for global installs)
      const installedWellKnown = sourceSkills
        .filter((skill) => successfulSkillNames.has(skill.name))
        .map((skill) => ({ skill, hash: '' }));
      await pipeline.recordGlobalWellKnownLock(url, installedWellKnown, {
        ...lockedInstallMode,
        onWriteFailure: pipeline.createLockWriteFailureHandler(getSkillLockPath()),
      });
    } else {
      // Add to local lock file for project-scoped installs
      const writtenResults = successful.filter((result) => !result.skipped || result.canonicalPath);
      const installed = await pipeline.collectInstalled(sourceSkills, writtenResults);
      await pipeline.recordProjectLock(wellKnownSource, installed, undefined, {
        cwd,
        ...lockedInstallMode,
        onWriteFailure: pipeline.createLockWriteFailureHandler(getLocalLockPath(cwd)),
      });
      // Update .gitignore for project-scoped installs when --gitignore or config `gitignore: always` is set
      if (shouldUpdateGitignore) await output.applyResultsGitignore(cwd, successful);
    }
  }

  await output.finishAddInstall(
    results,
    targetAgents,
    installGlobally,
    cwd,
    plan.categoryConflicts,
    updateNotice
  );
  return targetAgents;
}

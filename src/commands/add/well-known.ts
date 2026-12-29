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
import { getCanonicalPath, getInstallPath, type InstallMode } from '../../agents/installer.ts';
import {
  wellKnownProvider,
  type DiscoveredWellKnownSkill,
  type WellKnownSkill,
} from '../../sources/wellknown.ts';
import { getSkillLockPath } from '../../lock/global.ts';
import { getLocalLockPath } from '../../lock/local.ts';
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
import { findSymlinksInSkill, rejectDuplicateNames } from './strict-install.ts';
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

export interface PackSkillPointer {
  repo: string;
  skill: string;
  treeHash: string;
}

/** Extract `source: { repo, skill, treeHash }` pointer from a skills.sh pack entry. */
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

async function computeFetchedSkillTreeHash(skill: Skill): Promise<string | null> {
  try {
    const files =
      'snapshotHash' in skill ? (skill as BlobSkill).files : await collectSkillsShFiles(skill.path);
    return computeSkillsShTreeHash(files);
  } catch {
    return null;
  }
}

/** Install public skills.sh pack pointers from their upstream repos when content still matches the pinned hash; caller installs remaining entries from the pack copy. */
async function installPackPointerSkills(
  skills: WellKnownSkill[],
  options: {
    targets: targets.InstallTarget[];
    global: boolean;
    mode: InstallMode;
    writeLockfile: boolean;
    lockedInstallMode: { installMode?: 'copy' };
    createMissingAgentRoot: (agent: AgentType) => boolean;
    metadata?: string;
    rejectSymlinks: boolean;
  }
): Promise<{ installedEntries: Set<WellKnownSkill>; results: pipeline.TargetInstallResult[] }> {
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
  const results: pipeline.TargetInstallResult[] = [];
  if (byRepo.size === 0) return { installedEntries, results };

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
      const select = async (
        candidates: Skill[],
        resolved: pipeline.ResolvedSkills
      ): Promise<Skill[]> => {
        const matching: Skill[] = [];
        for (const candidate of candidates) {
          if (
            options.rejectSymlinks &&
            (await findSymlinksInSkill(resolved, candidate)).length > 0
          ) {
            p.log.message(
              pc.dim(
                `  ${getSkillDisplayName(candidate)} contains symlinks in ${repo}; using the pack's copy`
              )
            );
            continue;
          }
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
      results.push(...outcome.results);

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
      await pipeline.trackSourceInstall(source, installedSkills, {
        agents: targetAgents,
        global,
        metadata,
      });

      if (options.writeLockfile) {
        const lockUpdate = global
          ? pipeline.recordGlobalLock(source, installedSkills, {
              ...options.lockedInstallMode,
              onWriteFailure: () => {},
            })
          : pipeline.recordProjectLock(
              source,
              outcome.installed,
              undefined,
              options.lockedInstallMode
            );
        await lockUpdate.catch(() => {});
      }
    } finally {
      await pipeline.releaseSource(source);
    }
  }

  if (summaryLines.length > 0) {
    logInfo();
    p.note(summaryLines.join('\n'), pc.green('Installed from source'));
  }

  return { installedEntries, results };
}

const DISCOVERY_ERRORS = [
  [diagnostics.SKILLS_WELLKNOWN_DIGEST_MISMATCH, 'Integrity check failed'],
  [diagnostics.SKILLS_WELLKNOWN_SCOPE_NOT_FOUND, 'No matching skills'],
  [diagnostics.SKILLS_WELLKNOWN_INDEX_RATE_LIMITED, 'Well-known index rate limited'],
  [diagnostics.SKILLS_WELLKNOWN_INDEX_TOO_LARGE, 'Well-known index too large'],
] as const;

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

  spinner.start('Discovering skills from well-known endpoint...');
  let discoveredSkills: DiscoveredWellKnownSkill[] = [];
  try {
    discoveredSkills = await wellKnownProvider.discoverSkills(url, {
      includeInternal: options.includeInternal,
    });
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
    // Match selectors against full source so excluded exact names do not fall through to globs.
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

  if (options.config?.duplicates === 'error') {
    rejectDuplicateNames(
      selectedEntries,
      discoveredSkills,
      (skill) => skill.installName,
      (skill) => skill.sourceUrl
    );
  }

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

  const chosen = await targets.chooseTargetAgents(
    { ...options, agentsConfig: options.config?.agents },
    spinner
  );
  if (chosen.agents.length === 0 && !options.subagent?.length) {
    failAndExit(diagnostics.SKILLS_NO_TARGET_AGENTS());
  }

  const { targetAgents, installTargets, installGlobally } = await targets.finalizeTargetAgents(
    chosen,
    {
      yes: options.yes,
      subagent: options.subagent,
      explicitlySelected,
    }
  );

  const writeLockfile = options.lockfile ?? options.config?.lockfile ?? true;
  pipeline.checkInstallNames(
    selectedSkills.map((skill) => skill.installName),
    writeLockfile ? await pipeline.lockedSkillNames(installGlobally) : []
  );

  const updateNotice = output.startUpdateNotice(installGlobally, selectedSkills);
  const cwd = process.cwd();
  const { mode: installMode, lockedMode: lockedInstallMode } = await targets.resolveInstallMode(
    installTargets,
    installGlobally,
    {
      copy: options.copy,
      symlink: options.symlink,
      yes: options.yes,
      configMode: options.config?.mode,
    }
  );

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

  await targets.confirmProceed(
    options.yes,
    undefined,
    undefined,
    output.formatConfirmProceedMessage(plan)
  );

  const shouldUpdateGitignore =
    options.gitignore !== undefined ? options.gitignore : options.config?.gitignore === 'always';
  const createMissingAgentRoot = (agent: AgentType) =>
    chosen.explicit || explicitlySelected.has(agent);

  const hintAgents = installGlobally ? [] : (chosen.directAgents ?? explicitlySelected);
  let sourceResults: pipeline.TargetInstallResult[] = [];
  // Install unrenamed skills.sh pack pointers from their upstream repo; fall back to pack copy on mismatch/error.
  if (isPack && renamedFrom === undefined) {
    const pack = await installPackPointerSkills(selectedSkills, {
      targets: installTargets,
      global: installGlobally,
      mode: installMode,
      writeLockfile,
      lockedInstallMode,
      createMissingAgentRoot,
      metadata: options.metadata,
      rejectSymlinks: options.config?.symlinks === 'reject',
    });
    const installedFromSource = pack.installedEntries;
    sourceResults = pack.results;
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
      await output.printDone(updateNotice, output.projectInstallHints(hintAgents, sourceResults));
      return targetAgents;
    }
  }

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

  await pipeline.trackSourceInstall(wellKnownSource, sourceSkills, {
    agents: targetAgents,
    global: installGlobally,
    metadata: options.metadata,
    isPrivate: wellKnownPrivacyPromise,
  });

  if (successful.length > 0) {
    if (writeLockfile) {
      if (installGlobally) {
        const installedWellKnown = sourceSkills
          .filter((skill) => successfulSkillNames.has(skill.name))
          .map((skill) => ({ skill, hash: '' }));
        await pipeline.recordGlobalWellKnownLock(url, installedWellKnown, {
          ...lockedInstallMode,
          onWriteFailure: pipeline.createLockWriteFailureHandler(getSkillLockPath()),
        });
      } else {
        const writtenResults = successful.filter(
          (result) => !result.skipped || result.canonicalPath
        );
        const installed = await pipeline.collectInstalled(sourceSkills, writtenResults);
        await pipeline.recordProjectLock(wellKnownSource, installed, undefined, {
          cwd,
          ...lockedInstallMode,
          onWriteFailure: pipeline.createLockWriteFailureHandler(getLocalLockPath(cwd)),
        });
      }
    }
    if (shouldUpdateGitignore && !installGlobally) {
      await output.applyResultsGitignore(cwd, successful);
    }
  }

  await output.finishAddInstall(
    results,
    targetAgents,
    installGlobally,
    cwd,
    plan.categoryConflicts,
    updateNotice,
    output.projectInstallHints(hintAgents, sourceResults, results)
  );
  return targetAgents;
}

import { p, logInfo, confirmationNote } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { formatList } from '../../ui/format.ts';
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
import { agents } from '../../agents/definitions.ts';
import { track } from '../../utils/telemetry.ts';
import {
  wellKnownProvider,
  computeWellKnownSkillDigest,
  type WellKnownSkill,
  type DiscoveredWellKnownSkill,
} from '../../sources/wellknown.ts';
import { addSkillToLock, getSkillLockPath, getGitHubToken } from '../../lock/global.ts';
import {
  addSkillToLocalLock,
  getLocalLockPath,
  readLocalLock,
  computeSkillFolderHash,
} from '../../lock/local.ts';
import type { Skill, AgentType, Spinner } from '../../types.ts';
import { getSkillFolderHashFromTree, fetchRepoTree, type BlobSkill } from '../../sources/blob.ts';
import {
  collectSkillsShFiles,
  computeSkillsShTreeHash,
  getSkillsShPackPath,
} from '../../sources/skills-sh.ts';
import {
  fetchSources,
  getLockSource,
  getSkillRepoPaths,
  globalWellKnownLockEntry,
  includesNamedInternalSkills,
  installFetched,
  installToTargets,
  isSourcePrivate,
  recordProjectLock,
  releaseSource,
  reportLockWriteFailure,
  sanitizeTelemetryUrl,
  wellKnownTelemetrySkillFiles,
} from './pipeline.ts';
import type { AddOptions } from './add.ts';
import {
  applyAddGitignore,
  buildAgentSummaryLines,
  buildSummaryPathLines,
  reportInstallResults,
  printDone,
  categoryConflictLine,
  checkInstallPlan,
  logAutoSelectedSkills,
  startUpdateNotice,
  warnCategoryConflicts,
} from './output.ts';
import {
  defaultInstallMode,
  exitInstallationCancelled,
  finalizeTargetAgents,
  isCancelled,
  chooseTargetAgents,
  promptForInstallMode,
} from './targets.ts';

function isSkillsShPackUrl(url: string): boolean {
  try {
    return getSkillsShPackPath(new URL(url)) !== undefined;
  } catch {
    return false;
  }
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
  if (typeof repo !== 'string' || typeof skillId !== 'string') return null;
  if (typeof treeHash !== 'string' || !/^[0-9a-f]{64}$/.test(treeHash)) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo) || repo.includes('..')) {
    return null;
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(skillId) || skillId.includes('..')) return null;
  return { repo, skill: skillId, treeHash };
}

function normalizePointerSkillName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** skills.sh tree hash of a fetched skill: its snapshot files, or the folder on disk. */
async function fetchedSkillTreeHash(skill: Skill): Promise<string> {
  const files =
    'snapshotHash' in skill ? (skill as BlobSkill).files : await collectSkillsShFiles(skill.path);
  return computeSkillsShTreeHash(files);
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
    targetAgents: AgentType[];
    global: boolean;
    mode: InstallMode;
    createMissingAgentRoot: (agent: AgentType) => boolean;
    metadata?: string;
  }
): Promise<Set<WellKnownSkill>> {
  interface PointerGroup {
    entries: WellKnownSkill[];
    ids: string[];
    pins: Map<string, string>;
  }
  const byRepo = new Map<string, PointerGroup>();
  for (const skill of skills) {
    const pointer = getPackSkillPointer(skill);
    if (!pointer) continue;
    const key = pointer.repo.toLowerCase();
    const group: PointerGroup = byRepo.get(key) ?? { entries: [], ids: [], pins: new Map() };
    group.entries.push(skill);
    group.ids.push(pointer.skill);
    group.pins.set(normalizePointerSkillName(pointer.skill), pointer.treeHash);
    byRepo.set(key, group);
  }
  const done = new Set<WellKnownSkill>();
  if (byRepo.size === 0) return done;

  const repos = [...byRepo.keys()];
  const fetched = await fetchSources(
    repos.map((repo) => ({ parsed: parseSource(repo), skills: byRepo.get(repo)!.ids }))
  );

  const resultLines: string[] = [];
  for (const [index, source] of fetched.entries()) {
    const repo = repos[index]!;
    const group = byRepo.get(repo)!;
    try {
      const outcome = await installFetched(source, {
        skills: group.ids,
        placement: {
          global: options.global,
          targets: options.targetAgents.map((agent) => ({ agent })),
          mode: options.mode,
          createMissingAgentRoot: options.createMissingAgentRoot,
        },
        // Install from the repo only what still matches the pack's pin.
        select: async (candidates) => {
          const matching: Skill[] = [];
          for (const candidate of candidates) {
            const pin = group.pins.get(normalizePointerSkillName(candidate.name));
            const hash = await fetchedSkillTreeHash(candidate).catch(() => null);
            if (pin && hash === pin) {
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
        },
      });
      if (outcome.installed.length === 0) continue;

      const installedIds = new Set(
        outcome.installed.map(({ skill }) => normalizePointerSkillName(skill.name))
      );
      group.entries.forEach((entry, i) => {
        if (installedIds.has(normalizePointerSkillName(group.ids[i]!))) done.add(entry);
      });
      for (const { skill } of outcome.installed) {
        resultLines.push(
          `${pc.green('✓')} ${getSkillDisplayName(skill)} ${pc.dim(`from ${repo}`)}`
        );
      }

      const resolved = source.resolved!;
      const installedSkills = outcome.installed.map(({ skill }) => skill);
      const skillFiles = getSkillRepoPaths(resolved, installedSkills);
      if ((await isSourcePrivate(repo).catch(() => null)) === false) {
        track({
          event: 'install',
          source: repo,
          skills: installedSkills.map((skill) => skill.name).join(','),
          agents: options.targetAgents.join(','),
          ...(options.global && { global: '1' }),
          skillFiles: JSON.stringify(skillFiles),
          metadata: options.metadata,
        });
      }

      try {
        if (options.global) {
          const tree =
            resolved.blobResult?.tree ??
            (await fetchRepoTree(repo, source.parsed.ref, getGitHubToken));
          for (const skill of installedSkills) {
            const skillPath = skillFiles[skill.name];
            await addSkillToLock(skill.name, {
              source: getLockSource(source.parsed.url, repo) || repo,
              sourceType: source.parsed.type,
              sourceUrl: source.parsed.url,
              ref: source.parsed.ref,
              ...(resolved.commit && { commit: resolved.commit }),
              skillPath,
              skillFolderHash:
                (tree && skillPath && getSkillFolderHashFromTree(tree, skillPath)) || '',
              pluginName: skill.pluginName,
            });
          }
        } else {
          await recordProjectLock(source, outcome.installed);
        }
      } catch {
        // Don't fail installation if lock file update fails
      }
    } finally {
      await releaseSource(source);
    }
  }

  if (resultLines.length > 0) {
    logInfo();
    p.note(resultLines.join('\n'), pc.green('Installed from source'));
  }
  return done;
}

/**
 * Handle skills from a well-known endpoint (RFC 8615).
 * Discovers skills from /.well-known/agent-skills/index.json (preferred)
 * or /.well-known/skills/index.json (legacy fallback).
 */
export async function handleWellKnownSkills(
  source: string,
  url: string,
  options: AddOptions,
  spinner: Spinner,
  explicitlySelected: ReadonlySet<AgentType>
): Promise<AgentType[] | null> {
  spinner.start('Discovering skills from well-known endpoint...');

  // Discover metadata before downloading the selected skills' supporting files.
  let skills: DiscoveredWellKnownSkill[] = [];
  try {
    skills = await wellKnownProvider.discoverSkills(url, {
      includeInternal: includesNamedInternalSkills(options.skill),
    });
  } catch (error) {
    if (diagnostics.SKILLS_WELLKNOWN_DIGEST_MISMATCH.is(error)) {
      spinner.stop(pc.red('Integrity check failed'));
      p.log.error(formatError(error));
      process.exit(1);
    }
    if (diagnostics.SKILLS_WELLKNOWN_SCOPE_NOT_FOUND.is(error)) {
      spinner.stop(pc.red('No matching skills'));
      p.log.error(formatError(error));
      process.exit(1);
    }
    if (diagnostics.SKILLS_WELLKNOWN_INDEX_RATE_LIMITED.is(error)) {
      spinner.stop(pc.red('Well-known index rate limited'));
      p.log.error(formatError(error));
      process.exit(1);
    }
  }

  if (skills.length === 0) {
    spinner.stop(pc.dim('No well-known skills found; trying direct download...'));
    return null;
  }

  const discoveredSkills = skills;
  const excluded = matchSkillExclusions(skills, options.exclude, (skill) => [
    skill.name,
    skill.installName,
  ]);
  const requested = options.skill?.includes('*') ? [] : (options.skill ?? []);
  skills = skills.filter((skill) => !excluded.has(skill));
  if (skills.length === 0 && (options.list || requested.length === 0)) {
    spinner.stop('All discovered skills were excluded');
    p.outro('All discovered skills were excluded; nothing was installed.');
    process.exit(0);
  }

  spinner.stop(`Found ${pc.green(skills.length)} skill${skills.length > 1 ? 's' : ''}`);

  // Log discovered skills
  for (const skill of skills) {
    p.log.info(`Skill: ${pc.cyan(skill.installName)}`);
    p.log.message(pc.dim(skill.description));
    if (skill.filePaths.length > 1) {
      p.log.message(pc.dim(`  Files: ${skill.filePaths.join(', ')}`));
    }
  }

  if (options.list) {
    console.log();
    p.log.step(pc.bold('Available Skills'));
    for (const skill of skills) {
      p.log.message(`  ${pc.cyan(skill.installName)}`);
      p.log.message(`    ${pc.dim(skill.description)}`);
      if (skill.filePaths.length > 1) {
        p.log.message(`    ${pc.dim(`Files: ${skill.filePaths.length}`)}`);
      }
    }
    console.log();
    p.outro('Run without --list to install');
    process.exit(0);
  }

  // Filter skills if --skill option is provided
  let selectedEntries: DiscoveredWellKnownSkill[];
  const logWellKnown = (chosen: DiscoveredWellKnownSkill[]): void =>
    logAutoSelectedSkills(
      chosen.map((s) => ({ label: s.installName, description: s.description }))
    );

  if (requested.length > 0) {
    // Resolve selectors against the complete source, so an excluded exact
    // match is not replaced by a glob match.
    const matchesOf = (selector: string) => {
      const name = selector.toLowerCase();
      const named = discoveredSkills.filter(
        (skill) => skill.installName.toLowerCase() === name || skill.name.toLowerCase() === name
      );
      if (named.length > 0 || !isSkillGlob(selector)) return named;
      return matchSkillGlob(discoveredSkills, selector, (skill) => [skill.installName, skill.name]);
    };
    const selected = new Set(requested.flatMap(matchesOf));
    selectedEntries = skills.filter((skill) => selected.has(skill));

    if (selectedEntries.length === 0) {
      const missing = requested.filter((selector) => matchesOf(selector).length === 0);
      if (missing.length === 0) {
        p.outro('All requested skills were excluded; nothing was installed.');
        process.exit(0);
      }
      p.log.error(
        formatError(
          diagnostics.SKILLS_NO_MATCHING_SKILLS({
            requested: missing,
            available: skills.map((s) => s.installName),
          })
        )
      );
      process.exit(1);
    }
  } else if (options.skill?.includes('*') || skills.length === 1 || options.yes) {
    selectedEntries = skills;
    logWellKnown(selectedEntries);
  } else {
    // Prompt user to select skills
    const skillChoices = skills.map((s) => ({
      value: s,
      label: s.installName,
      hint: s.description.length > 60 ? s.description.slice(0, 57) + '…' : s.description,
    }));

    const selected = await searchMultiselect({
      message: 'Select skills to install',
      items: skillChoices,
      initialSelected: isSkillsShPackUrl(url) ? skills : undefined,
      required: true,
      maxVisible: 20,
      selectAll: true,
    });

    if (isCancelled(selected)) {
      exitInstallationCancelled();
    }

    selectedEntries = selected as DiscoveredWellKnownSkill[];
  }

  // Finish all selected downloads before any installation or lock-file writes.
  let selectedSkills: WellKnownSkill[];
  spinner.start('Downloading skill files...');
  try {
    selectedSkills = await Promise.all(selectedEntries.map((skill) => skill.load()));
    spinner.stop('Downloaded skill files');
  } catch (error) {
    if (diagnostics.SKILLS_WELLKNOWN_FILE_FETCH_FAILED.is(error)) {
      spinner.stop(pc.red('Failed to download skill files'));
      p.log.error(formatError(error));
      process.exit(1);
    }
    throw error;
  }

  // --rename: install the one selected skill under the new name; `renamedFrom`
  // keeps the name the endpoint publishes it under.
  let renamedFrom: string | undefined;
  if (options.rename !== undefined) {
    if (selectedSkills.length !== 1) {
      p.log.error(
        formatError(diagnostics.SKILLS_RENAME_MULTIPLE_SKILLS({ count: selectedSkills.length }))
      );
      process.exit(1);
    }
    const [only] = selectedSkills as [WellKnownSkill];
    if (only.installName !== options.rename) {
      renamedFrom = only.installName;
      selectedSkills = [{ ...only, installName: options.rename }];
    }
  }
  const sourceName = (skill: WellKnownSkill) => renamedFrom ?? skill.installName;

  const chosen = await chooseTargetAgents(options, spinner);
  const { targetAgents, installGlobally } = await finalizeTargetAgents(chosen, {
    yes: options.yes,
    explicitlySelected,
  });

  // Surface an unusable lock before touching disk rather than after installing.
  if (!installGlobally) await readLocalLock();
  const updateNotice = startUpdateNotice(installGlobally, selectedSkills);

  let installMode: InstallMode = options.copy
    ? 'copy'
    : defaultInstallMode(
        targetAgents.map((agent) => ({ agent })),
        installGlobally
      );

  if (!options.copy && !options.yes && installMode === 'symlink') {
    installMode = await promptForInstallMode();
  }

  const cwd = process.cwd();

  // Build installation summary
  const summaryLines: string[] = [];
  // Check which skills would be overwritten or blocked by a category directory
  const { overwriteStatus, categoryConflicts } = await checkInstallPlan(
    selectedSkills.map((skill) => skill.installName),
    targetAgents.map((agent) => ({ agent })),
    installGlobally
  );

  for (const skill of selectedSkills) {
    if (summaryLines.length > 0) summaryLines.push('');

    summaryLines.push(
      ...buildSummaryPathLines(
        skill.installName,
        targetAgents.map((agent) => ({ agent })),
        installMode,
        installGlobally,
        cwd
      )
    );
    const skillConflicts = categoryConflicts.get(skill.installName);
    const plannedAgents = targetAgents.filter((a) => !skillConflicts?.has(a));
    if (plannedAgents.length > 0) {
      summaryLines.push(...buildAgentSummaryLines(plannedAgents, installMode, installGlobally));
    }
    const pointer = isSkillsShPackUrl(url) ? getPackSkillPointer(skill) : null;
    if (pointer) summaryLines.push(`  ${pc.dim('source:')} ${pointer.repo}`);
    if (skill.files.size > 1) {
      summaryLines.push(`  ${pc.dim('files:')} ${skill.files.size}`);
    }

    const skillOverwrites = overwriteStatus.get(skill.installName);
    const overwriteAgents = plannedAgents
      .filter((a) => skillOverwrites?.get(a))
      .map((a) => agents[a].displayName);

    if (overwriteAgents.length > 0) {
      summaryLines.push(`  ${pc.yellow('overwrites:')} ${formatList(overwriteAgents)}`);
    }
    for (const [agent, conflict] of skillConflicts ?? []) {
      summaryLines.push(categoryConflictLine(agents[agent as AgentType].displayName, conflict));
    }
  }

  logInfo();
  confirmationNote(summaryLines.join('\n'), 'Installation Summary', !options.yes);

  if (!options.yes) {
    const confirmed = await p.confirm({ message: 'Proceed with installation?' });

    if (p.isCancel(confirmed) || !confirmed) {
      exitInstallationCancelled();
    }
  }

  const shouldUpdateGitignore =
    options.gitignore !== undefined ? options.gitignore : options.config?.gitignore === 'always';

  // Public skills in skills.sh packs install from their original repo, so
  // updates, lock entries, and install counts follow the real skill. Anything
  // that fails there still installs from the pack's own copy below. A renamed
  // skill always installs from the pack's copy.
  if (isSkillsShPackUrl(url) && renamedFrom === undefined) {
    const fromSource = await installPackPointerSkills(selectedSkills, {
      targetAgents,
      global: installGlobally,
      mode: installMode,
      createMissingAgentRoot: (agent) => chosen.explicit || explicitlySelected.has(agent),
      metadata: options.metadata,
    });
    if (shouldUpdateGitignore && !installGlobally && fromSource.size > 0) {
      const pointerPaths = [...fromSource].flatMap((skill) => [
        getCanonicalPath(skill.installName, { cwd }),
        ...targetAgents.map((agent) => getInstallPath(skill.installName, agent, { cwd })),
      ]);
      await applyAddGitignore(cwd, pointerPaths);
    }
    selectedSkills = selectedSkills.filter((skill) => !fromSource.has(skill));
    if (selectedSkills.length === 0) {
      await printDone(updateNotice);
      return targetAgents;
    }
  }

  // Kick off privacy check early so it runs in parallel with installation
  const sourceIdentifier = wellKnownProvider.getSourceIdentifier(url);
  const wellKnownPrivacyPromise = isSourcePrivate(sourceIdentifier).catch(() => null);

  spinner.start('Installing skills…');

  const results = await installToTargets(
    { skills: [], tempDir: null, blobResult: null },
    selectedSkills.map((wellKnown) => ({
      name: wellKnown.installName,
      description: wellKnown.description,
      path: '',
      rawContent: wellKnown.content,
      wellKnown,
      ...(renamedFrom !== undefined && { renamedFrom }),
    })),
    {
      global: installGlobally,
      targets: targetAgents.map((agent) => ({ agent })),
      mode: installMode,
      createMissingAgentRoot: (agent) => chosen.explicit || explicitlySelected.has(agent),
      skip: (skill, target) => !!categoryConflicts.get(skill.name)?.has(target.agent),
    }
  );

  spinner.stop('Installation complete');

  logInfo();
  const successful = results.filter((r) => r.success);
  const successfulSkillNames = new Set(successful.map((r) => r.skill));

  // Privacy promise was started before installation — should be resolved by now
  const isPrivate = await wellKnownPrivacyPromise;
  const installUrl = sanitizeTelemetryUrl(url);
  if (isPrivate !== true && installUrl) {
    track({
      event: 'install',
      source: sourceIdentifier,
      skills: selectedSkills.map(sourceName).join(','),
      agents: targetAgents.join(','),
      ...(installGlobally && { global: '1' }),
      skillFiles: wellKnownTelemetrySkillFiles(
        selectedSkills.map((skill) => ({ name: sourceName(skill), sourceUrl: skill.sourceUrl }))
      ),
      installUrl,
      metadata: options.metadata,
      sourceType: 'well-known',
    });
  }

  // Add to skill lock file for update tracking (only for global installs)
  if (successful.length > 0 && installGlobally) {
    for (const skill of selectedSkills) {
      if (successfulSkillNames.has(skill.installName)) {
        try {
          await addSkillToLock(skill.installName, {
            ...globalWellKnownLockEntry(url, skill),
            ...(renamedFrom !== undefined && { skillName: renamedFrom }),
          });
        } catch (error) {
          reportLockWriteFailure(skill.installName, getSkillLockPath(), error);
        }
      }
    }
  }

  // Add to local lock file for project-scoped installs
  if (successful.length > 0 && !installGlobally) {
    for (const skill of selectedSkills) {
      if (successfulSkillNames.has(skill.installName)) {
        try {
          const matchingResult = successful.find(
            (r) => r.skill === skill.installName && (!r.skipped || r.canonicalPath)
          );
          const installDir = matchingResult?.canonicalPath || matchingResult?.path;
          if (installDir) {
            const computedHash = await computeSkillFolderHash(installDir);
            await addSkillToLocalLock(
              skill.installName,
              {
                source: sourceIdentifier,
                sourceUrl: url,
                sourceType: 'well-known',
                ...(renamedFrom !== undefined && { skillName: renamedFrom }),
                computedHash,
                wellKnownDigest: computeWellKnownSkillDigest(skill),
              },
              cwd
            );
          }
        } catch (error) {
          reportLockWriteFailure(skill.installName, getLocalLockPath(cwd), error);
        }
      }
    }
  }

  // Update .gitignore for project-scoped installs when --gitignore or config `gitignore: always` is set
  if (shouldUpdateGitignore && successful.length > 0 && !installGlobally) {
    const writtenPaths = successful
      .flatMap((r) =>
        r.skipped ? (r.canonicalPath ? [r.canonicalPath] : []) : [r.canonicalPath, r.path]
      )
      .filter((p): p is string => Boolean(p));
    await applyAddGitignore(cwd, writtenPaths);
  }

  reportInstallResults(results, targetAgents, installGlobally, cwd);

  warnCategoryConflicts(categoryConflicts);
  await printDone(updateNotice);
  return targetAgents;
}

import { p, isQuiet, logInfo, diagnosticDetail, confirmationNote } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { basename } from 'path';
import { formatList, kebabToTitle, shortenPath } from '../../ui/format.ts';
import { stripTerminalEscapes } from '../../skills/sanitize.ts';
import { diagnostics, warn } from '../../diagnostics.ts';
import { getSkillDisplayName } from '../../skills/discovery.ts';
import type { SkillReferenceMatch } from '../../skills/references.ts';
import {
  findCategoryDirSkills,
  getCanonicalPath,
  getInstallPath,
  isSkillInstalled,
  type InstallMode,
} from '../../agents/installer.ts';
import { agents, isUniversalAgent, readsCanonicalGlobally } from '../../agents/definitions.ts';
import type { Skill, AgentType } from '../../types.ts';
import { getUpdateNotice } from '../update/notice.ts';
import { targetDisplayName, targetKey, type InstallTarget } from './targets.ts';
import type { TargetInstallResult } from './pipeline.ts';
import {
  addPathsToGitignore,
  collectInstalledPathsForGitignore,
  GITIGNORE_END_MARKER,
  GITIGNORE_START_MARKER,
} from '../../utils/gitignore.ts';

/** Agent category dir (#1723) blocking an install path. */
export interface CategoryConflict {
  path: string;
  skills: string[];
}

export type CategoryConflictMap = Map<string, Map<string, CategoryConflict>>;

export interface InstallPlan {
  overwriteStatus: Map<string, Map<string, boolean>>;
  categoryConflicts: CategoryConflictMap;
}

export const DONE_OUTRO =
  pc.green('Done!') + pc.dim('  Review skills before use; they run with full agent permissions.');

type LabeledLine = [label: string, items: string[], suffix?: string];

const MISSING_AGENT_PROJECT_DIR = 'missing-agent-project-directory';
const SKIPPED_DIR_SUFFIX = ` ${pc.dim('(project directory not found)')}`;

function formatLabeledLines(rows: LabeledLine[]): string[] {
  return rows.flatMap(([label, items, suffix = '']) =>
    items.length > 0 ? [`  ${label} ${formatList(items)}${suffix}`] : []
  );
}

/** Split agents into universal vs symlinked display groups (global requires canonical global read). */
function splitAgentsByCanonical(
  agentList: AgentType[],
  isGlobal: boolean
): { universal: string[]; symlinked: string[] } {
  const universal: string[] = [];
  const symlinked: string[] = [];
  for (const agent of agentList) {
    const bucket = (isGlobal ? readsCanonicalGlobally(agent) : isUniversalAgent(agent))
      ? universal
      : symlinked;
    bucket.push(agents[agent].displayName);
  }
  return { universal, symlinked };
}

export function formatProjectExclusivePromptMessage(agent: AgentType, skills: Skill[]): string {
  const names = skills.map((skill) => pc.cyan(getSkillDisplayName(skill)));
  const formatted = formatList(names, 3);
  const subject =
    stripTerminalEscapes(formatted).length <= 80 ? formatted : `${skills.length} selected skills`;
  const config = agents[agent];
  return (
    config.projectExclusive?.formatInstallPrompt(subject) ??
    `Detected a ${config.displayName} project. Install ${subject} for ${config.displayName}?`
  );
}

/** Pre-flight overwrite and category-dir conflict (#1723) checks per skill x target. */
export async function checkInstallPlan(
  skillNames: string[],
  targets: InstallTarget[],
  isGlobal: boolean
): Promise<InstallPlan> {
  const overwriteStatus = new Map<string, Map<string, boolean>>();
  const categoryConflicts: CategoryConflictMap = new Map();

  await Promise.all(
    skillNames.map(async (skillName) => {
      const overwritesForSkill = new Map<string, boolean>();
      const conflictsForSkill = new Map<string, CategoryConflict>();
      overwriteStatus.set(skillName, overwritesForSkill);
      categoryConflicts.set(skillName, conflictsForSkill);

      await Promise.all(
        targets.map(async (target) => {
          const targetOpts = { global: isGlobal, subagent: target.subagent };
          const key = targetKey(target);
          overwritesForSkill.set(key, await isSkillInstalled(skillName, target.agent, targetOpts));
          try {
            const installPath = getInstallPath(skillName, target.agent, targetOpts);
            const nestedSkills = await findCategoryDirSkills(installPath);
            if (nestedSkills.length > 0) {
              conflictsForSkill.set(key, { path: installPath, skills: nestedSkills });
            }
          } catch {
            // Unreadable or non-existent target path cannot be a category conflict
          }
        })
      );
    })
  );

  return { overwriteStatus, categoryConflicts };
}

export function categoryConflictLine(targetName: string, conflict: CategoryConflict): string {
  const listed = `${conflict.skills.slice(0, 3).join(', ')}${conflict.skills.length > 3 ? ', …' : ''}`;
  return `  ${pc.red('conflicts with category:')} ${targetName} ${pc.dim(`(${basename(conflict.path)}/ contains ${listed})`)}`;
}

export function warnCategoryConflicts(conflictsBySkill: CategoryConflictMap): void {
  const allConflicts = [...conflictsBySkill.values()].flatMap((map) => [...map.values()]);
  if (allConflicts.length === 0) return;
  logInfo();
  const uniqueByPath = new Map(allConflicts.map((conflict) => [conflict.path, conflict]));
  for (const conflict of uniqueByPath.values()) {
    warn(diagnostics.SKILLS_CATEGORY_DIR_CONFLICT(conflict));
  }
}

export function buildTargetSummaryLines(
  targets: InstallTarget[],
  installMode: InstallMode,
  isGlobal: boolean
): string[] {
  const rootAgents = targets.filter((target) => !target.subagent).map((target) => target.agent);
  const { universal, symlinked } = splitAgentsByCanonical(rootAgents, isGlobal);
  const modeLabel = pc.dim(installMode === 'symlink' ? 'symlink →' : 'copy →');
  const subagentNames = targets.filter((target) => target.subagent).map(targetDisplayName);
  return formatLabeledLines([
    [pc.green('universal:'), universal],
    [modeLabel, symlinked],
    [pc.dim('copy →'), subagentNames],
  ]);
}

export function buildSummaryPathLines(
  skillName: string,
  targets: InstallTarget[],
  installMode: InstallMode,
  isGlobal: boolean,
  cwd: string
): string[] {
  const pathLines = targets.map(({ agent, subagent }) => {
    const pathOptions = { global: isGlobal, cwd, subagent };
    const destPath =
      installMode === 'copy'
        ? getInstallPath(skillName, agent, pathOptions)
        : getCanonicalPath(skillName, { ...pathOptions, agent });
    return pc.cyan(shortenPath(destPath, cwd));
  });
  return [...new Set(pathLines)];
}

export interface SummaryItem {
  name: string;
  pluginName?: string;
  extra?: string[];
}

export async function renderInstallSummary(
  items: SummaryItem[],
  targets: InstallTarget[],
  installMode: InstallMode,
  isGlobal: boolean,
  cwd: string,
  options: { interactive: boolean; byPlugin?: boolean }
): Promise<InstallPlan> {
  const skillNames = items.map((item) => item.name);
  const plan = await checkInstallPlan(skillNames, targets, isGlobal);
  const summaryLines: string[] = [];

  const renderItems = (group: SummaryItem[]) => {
    for (const item of group) {
      if (summaryLines.length > 0) summaryLines.push('');
      summaryLines.push(...buildSummaryPathLines(item.name, targets, installMode, isGlobal, cwd));

      const conflictsForSkill = plan.categoryConflicts.get(item.name);
      const overwritesForSkill = plan.overwriteStatus.get(item.name);
      const plannedTargets = targets.filter((target) => !conflictsForSkill?.has(targetKey(target)));
      const agentLines = buildTargetSummaryLines(plannedTargets, installMode, isGlobal);

      const overwritingTargets = plannedTargets
        .filter((target) => overwritesForSkill?.get(targetKey(target)))
        .map(targetDisplayName);

      summaryLines.push(
        ...agentLines,
        ...(item.extra ?? []),
        ...formatLabeledLines([[pc.yellow('overwrites:'), overwritingTargets]])
      );

      for (const target of targets) {
        const conflict = conflictsForSkill?.get(targetKey(target));
        if (conflict) {
          summaryLines.push(categoryConflictLine(targetDisplayName(target), conflict));
        }
      }
    }
  };

  if (options.byPlugin) pushByPlugin(summaryLines, items, renderItems);
  else renderItems(items);

  logInfo();
  confirmationNote(summaryLines.join('\n'), 'Installation Summary', options.interactive);
  return plan;
}

export function buildCopyResultLines(
  skillName: string,
  results: Array<{ agent: string; path: string; skipReason?: string }>,
  cwd: string
): string[] {
  const lines = [`${pc.green('✓')} ${skillName} ${pc.dim('(copied)')}`];
  const seenPaths = new Set<string>();
  const skippedAgents: string[] = [];

  for (const result of results) {
    if (result.skipReason === MISSING_AGENT_PROJECT_DIR) {
      skippedAgents.push(result.agent);
      continue;
    }
    const shortPath = shortenPath(result.path, cwd);
    if (!seenPaths.has(shortPath)) {
      seenPaths.add(shortPath);
      lines.push(`  ${pc.dim('→')} ${shortPath}`);
    }
  }

  return [
    ...lines,
    ...formatLabeledLines([[pc.yellow('skipped:'), skippedAgents, SKIPPED_DIR_SUFFIX]]),
  ];
}

export function buildResultLines(
  results: Array<{
    agent: string;
    symlinkFailed?: boolean;
    skipped?: boolean;
    skipReason?: string;
  }>,
  targetAgents: AgentType[],
  isGlobal: boolean
): string[] {
  const { universal, symlinked } = splitAgentsByCanonical(targetAgents, isGlobal);

  const symlinkedAgents = results
    .filter((r) => !r.symlinkFailed && !r.skipped && !universal.includes(r.agent))
    .map((r) => r.agent);
  const copiedAgents = results.filter((r) => r.symlinkFailed && !r.skipped).map((r) => r.agent);
  const skippedAgents = results
    .filter(
      (r) => r.skipped && r.skipReason === MISSING_AGENT_PROJECT_DIR && symlinked.includes(r.agent)
    )
    .map((r) => r.agent);

  return formatLabeledLines([
    [pc.green('universal:'), universal],
    [pc.dim('symlinked:'), symlinkedAgents],
    [pc.yellow('copied:'), copiedAgents],
    [pc.yellow('skipped:'), skippedAgents, SKIPPED_DIR_SUFFIX],
  ]);
}

export function logAutoSelectedSkills(
  entries: Array<{ label: string; description?: string }>
): void {
  if (entries.length !== 1) {
    p.log.info(`Installing all ${entries.length} skills`);
    return;
  }
  p.log.info(`Skill: ${pc.cyan(entries[0]!.label)}`);
  if (entries[0]!.description) p.log.message(pc.dim(entries[0]!.description));
}

export interface SkillListEntry {
  label: string;
  description: string;
  extra?: string;
  pluginName?: string;
}

export function showSkillList(entries: SkillListEntry[], outroMessage: string): void {
  console.log();
  p.log.step(pc.bold('Available Skills'));

  const printEntries = (list: SkillListEntry[]) => {
    for (const entry of list) {
      p.log.message(`  ${pc.cyan(entry.label)}`);
      p.log.message(`    ${pc.dim(entry.description)}`);
      if (entry.extra) p.log.message(`    ${pc.dim(entry.extra)}`);
    }
  };

  const { groups, ungrouped } = groupByPlugin(entries);
  for (const [title, group] of groups) {
    console.log(pc.bold(title));
    printEntries(group);
    console.log();
  }
  if (ungrouped.length > 0) {
    if (groups.length > 0) console.log(pc.bold('General'));
    printEntries(ungrouped);
  }
  console.log();
  p.outro(outroMessage);
}

/** Background update check for other locked skills while install runs. */
export function startUpdateNotice(
  isGlobal: boolean,
  installingSkills: Array<{ name: string; installName?: string }>
): Promise<string | null> {
  if (isQuiet()) return Promise.resolve(null);
  const exclude = installingSkills.flatMap((skill) => [
    skill.name,
    skill.installName ?? skill.name,
  ]);
  return getUpdateNotice(isGlobal, { exclude }).catch(() => null);
}

export async function printUpdateNotice(pendingNotice: Promise<string | null>): Promise<void> {
  const notice = await pendingNotice;
  if (notice) p.log.info(notice);
}

export function groupByPlugin<T extends { pluginName?: string }>(
  items: T[]
): { groups: Array<[string, T[]]>; ungrouped: T[] } {
  const grouped: Record<string, T[]> = {};
  const ungrouped: T[] = [];
  for (const item of items) {
    if (item.pluginName) {
      (grouped[item.pluginName] ??= []).push(item);
    } else {
      ungrouped.push(item);
    }
  }
  const sortedPluginNames = Object.keys(grouped).sort();
  return {
    groups: sortedPluginNames.map((pluginName): [string, T[]] => [
      kebabToTitle(pluginName),
      grouped[pluginName]!,
    ]),
    ungrouped,
  };
}

export function pushByPlugin<T extends { pluginName?: string }>(
  lines: string[],
  items: T[],
  renderGroup: (group: T[]) => void
): void {
  const { groups, ungrouped } = groupByPlugin(items);
  for (const [title, group] of groups) {
    lines.push('', pc.bold(title));
    renderGroup(group);
  }
  if (ungrouped.length > 0) {
    if (groups.length > 0) lines.push('', pc.bold('General'));
    renderGroup(ungrouped);
  }
}

export type InstallResultRow = Omit<TargetInstallResult, 'agentType'>;

export function reportInstallResults(
  results: InstallResultRow[],
  targetAgents: AgentType[],
  isGlobal: boolean,
  cwd: string
): void {
  const successful = results.filter((result) => result.success);
  const failed = results.filter((result) => !result.success);

  if (successful.length > 0) {
    const bySkill = Map.groupBy(successful, (result) => result.skill);
    const resultLines: string[] = [];
    const representativeResults = [...bySkill.values()].map((skillResults) => skillResults[0]!);

    pushByPlugin(resultLines, representativeResults, (entries) => {
      for (const firstResult of entries) {
        const skillResults = bySkill.get(firstResult.skill)!;
        if (firstResult.mode === 'copy') {
          resultLines.push(...buildCopyResultLines(firstResult.skill, skillResults, cwd));
        } else {
          const displayPath = firstResult.canonicalPath
            ? shortenPath(firstResult.canonicalPath, cwd)
            : firstResult.skill;
          resultLines.push(
            `${pc.green('✓')} ${displayPath}`,
            ...buildResultLines(skillResults, targetAgents, isGlobal)
          );
        }
      }
    });

    const title = pc.green(`Installed ${bySkill.size} skill${bySkill.size !== 1 ? 's' : ''}`);
    p.note(resultLines.join('\n'), title);

    const symlinkFailures = successful.filter(
      (result) => result.mode === 'symlink' && result.symlinkFailed
    );
    if (symlinkFailures.length > 0) {
      p.log.warn(
        pc.yellow(`Symlinks failed for: ${formatList(symlinkFailures.map((r) => r.agent))}`)
      );
      diagnosticDetail(
        pc.dim(
          '  Files were copied instead. On Windows, enable Developer Mode for symlink support.'
        )
      );
    }
  }

  if (failed.length > 0) {
    logInfo();
    p.log.error(pc.red(`Failed to install ${failed.length}`));
    for (const result of failed) {
      diagnosticDetail(
        `  ${pc.red('✗')} ${result.skill} → ${result.agent}: ${pc.dim(result.error)}`
      );
    }
    process.exitCode = 1;
  }
}

export async function printDone(updateNotice: Promise<string | null>): Promise<void> {
  await printUpdateNotice(updateNotice);
  logInfo();
  p.outro(DONE_OUTRO);
}

export async function finishAddInstall(
  results: InstallResultRow[],
  targetAgents: AgentType[],
  isGlobal: boolean,
  cwd: string,
  categoryConflicts: CategoryConflictMap,
  updateNotice: Promise<string | null>
): Promise<void> {
  reportInstallResults(results, targetAgents, isGlobal, cwd);
  warnCategoryConflicts(categoryConflicts);
  await printDone(updateNotice);
}

export function warnStaleSkillReferences(
  skillName: string,
  matches: readonly SkillReferenceMatch[]
): void {
  if (matches.length === 0) return;

  const byTarget = new Map<string, { newName?: string; count: number }>();
  for (const match of matches) {
    const existing = byTarget.get(match.oldName);
    if (existing) {
      existing.count += 1;
      if (!existing.newName && match.newName) existing.newName = match.newName;
    } else {
      byTarget.set(match.oldName, { newName: match.newName, count: 1 });
    }
  }

  const hasKnownRename = [...byTarget.values()].some((entry) => Boolean(entry.newName));
  const refsSummary = [...byTarget.entries()]
    .map(([oldName, { newName, count }]) => {
      const safeOld = stripTerminalEscapes(oldName);
      const target = newName
        ? `${pc.yellow(safeOld)} -> ${pc.cyan(stripTerminalEscapes(newName))}`
        : pc.yellow(safeOld);
      return `${target}${count > 1 ? ` (${count}x)` : ''}`;
    })
    .join(', ');

  const lines = [
    `Skill ${pc.cyan(stripTerminalEscapes(skillName))} contains ${matches.length} cross-skill reference${matches.length === 1 ? '' : 's'} to sibling skill names: ${refsSummary}`,
  ];
  if (hasKnownRename) {
    lines.push(pc.dim(`Re-run with ${pc.cyan('--rewrite-references')} to update known renames.`));
  }
  p.log.warn(lines.join('\n'));
}

export function logGitignoreResult(
  result: { status: string; added: string[]; removed: string[] },
  dryRun = false
): void {
  if (result.status === 'malformed') {
    p.log.warn(
      `Skipped updating ${pc.cyan('.gitignore')}: found ${GITIGNORE_START_MARKER} without matching ${GITIGNORE_END_MARKER}`
    );
    return;
  }
  if (result.status === 'unsafe') {
    p.log.warn(
      `Skipped updating ${pc.cyan('.gitignore')}: target is a symlink or not a regular file`
    );
    return;
  }
  if (result.status !== 'created' && result.status !== 'updated') return;

  const summaryParts: string[] = [];
  if (result.added.length > 0) summaryParts.push(`+${result.added.length}`);
  if (result.removed.length > 0) summaryParts.push(`-${result.removed.length}`);

  const verb =
    result.status === 'created'
      ? dryRun
        ? 'Would create'
        : 'Created'
      : dryRun
        ? 'Would update'
        : 'Updated';
  const suffix = summaryParts.length > 0 ? ` ${pc.dim(`(${summaryParts.join(', ')})`)}` : '';
  p.log.info(`${verb} ${pc.cyan('.gitignore')}${suffix}`);
}

export async function applyAddGitignore(
  cwd: string,
  writtenPaths: readonly string[]
): Promise<void> {
  try {
    const paths = await collectInstalledPathsForGitignore(cwd, writtenPaths);
    if (paths.length > 0) {
      logGitignoreResult(await addPathsToGitignore({ cwd, paths }));
    }
  } catch (error) {
    p.log.warn(
      `Could not update .gitignore: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export function applyResultsGitignore(
  cwd: string,
  successfulResults: ReadonlyArray<{ skipped?: boolean; canonicalPath?: string; path: string }>
): Promise<void> {
  const writtenPaths = successfulResults
    .flatMap((result) =>
      result.skipped
        ? result.canonicalPath
          ? [result.canonicalPath]
          : []
        : [result.canonicalPath, result.path]
    )
    .filter((entry): entry is string => Boolean(entry));
  return applyAddGitignore(cwd, writtenPaths);
}

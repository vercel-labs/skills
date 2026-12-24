import { lstat } from 'fs/promises';
import {
  p,
  isQuiet,
  isInClackFlow,
  logInfo,
  confirmationNote,
  formatRailSection,
} from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { basename, dirname } from 'path';
import {
  formatDisplayPath,
  formatList,
  kebabToTitle,
  pluralize,
  shortenPath,
} from '../../ui/format.ts';
import { stripTerminalEscapes } from '../../skills/sanitize.ts';
import { diagnostics, warn } from '../../diagnostics.ts';
import { getSkillDisplayName } from '../../skills/discovery.ts';
import {
  findCategoryDirSkills,
  getCanonicalPath,
  getInstallPath,
  getSkillInstallUnit,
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
  pc.green('Done!') + pc.dim(' Review skills before use; they run with full agent permissions.');

type LabeledLine = [
  label: string,
  color: (text: string) => string,
  items: string[],
  suffix?: string,
];

const MISSING_AGENT_PROJECT_DIR = 'missing-agent-project-directory';
const SKIPPED_DIR_SUFFIX = ` ${pc.dim('(project directory not found)')}`;

function formatLabeledLines(rows: LabeledLine[], maxShow = 3): string[] {
  return rows.flatMap(([label, color, items, suffix = '']) => {
    if (items.length === 0) return [];
    const countTag = items.length > maxShow ? pc.dim(` (${items.length})`) : '';
    return [`  ${color(label)}${countTag}${color(':')} ${formatList(items, maxShow)}${suffix}`];
  });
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

function installUnitName(item: SummaryItem | Skill, agent: AgentType): string {
  return 'path' in item ? getSkillInstallUnit(item, agent).name : item.name;
}

/** Pre-flight overwrite and category-dir conflict (#1723) checks per skill x target. */
export async function checkInstallPlan(
  skills: Array<SummaryItem | Skill>,
  targets: InstallTarget[],
  isGlobal: boolean,
  mode: InstallMode = 'symlink'
): Promise<InstallPlan> {
  const overwriteStatus = new Map<string, Map<string, boolean>>();
  const categoryConflicts: CategoryConflictMap = new Map();

  await Promise.all(
    skills.map(async (skill) => {
      const skillName = skill.name;
      const overwritesForSkill = new Map<string, boolean>();
      const conflictsForSkill = new Map<string, CategoryConflict>();
      overwriteStatus.set(skillName, overwritesForSkill);
      categoryConflicts.set(skillName, conflictsForSkill);

      await Promise.all(
        targets.map(async (target) => {
          const installName = installUnitName(skill, target.agent);
          const targetOpts = { global: isGlobal, subagent: target.subagent };
          const key = targetKey(target);
          const agentInstalled = await isSkillInstalled(installName, target.agent, targetOpts);
          let canonicalInstalled = false;
          if (!agentInstalled && mode !== 'copy') {
            try {
              await lstat(getCanonicalPath(installName, { ...targetOpts, agent: target.agent }));
              canonicalInstalled = true;
            } catch {
              canonicalInstalled = false;
            }
          }
          overwritesForSkill.set(key, agentInstalled || canonicalInstalled);
          try {
            const installPath = getInstallPath(installName, target.agent, targetOpts);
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
  if (!isInClackFlow()) logInfo();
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
  const modeLabel = installMode === 'symlink' ? 'symlink' : 'copy';
  const subagentNames = targets.filter((target) => target.subagent).map(targetDisplayName);
  return formatLabeledLines([
    ['universal', pc.green, universal],
    [modeLabel, pc.dim, symlinked],
    ['copy', pc.dim, subagentNames],
  ]);
}

export function buildSummaryPathLines(
  skillName: string,
  targets: InstallTarget[],
  installMode: InstallMode,
  isGlobal: boolean,
  cwd: string,
  canonicalDir?: string
): string[] {
  const pathLines = targets.map(({ agent, subagent }) => {
    const pathOptions = { global: isGlobal, cwd, subagent };
    const destPath =
      installMode === 'copy'
        ? getInstallPath(skillName, agent, pathOptions)
        : getCanonicalPath(skillName, { ...pathOptions, agent });
    if (canonicalDir && dirname(destPath) === canonicalDir) {
      return pc.cyan(basename(destPath));
    }
    return pc.cyan(shortenPath(destPath, cwd));
  });
  const unique = [...new Set(pathLines)];
  if (unique.length <= 4) return unique;
  return [...unique.slice(0, 3), pc.dim(`… +${unique.length - 3} more paths`)];
}

function commonLines(groups: string[][]): string[] | null {
  if (groups.length <= 1 || groups[0]!.length === 0) return null;
  const first = groups[0]!;
  return groups.every(
    (lines) => lines.length === first.length && lines.every((line, idx) => line === first[idx])
  )
    ? first
    : null;
}

function countOverwrittenSkills(plan: InstallPlan): number {
  let count = 0;
  for (const [skillName, statusByTarget] of plan.overwriteStatus) {
    const conflicts = plan.categoryConflicts.get(skillName);
    const hasOverwrite = [...statusByTarget.entries()].some(
      ([key, overwrites]) => overwrites && !conflicts?.has(key)
    );
    if (hasOverwrite) count += 1;
  }
  return count;
}

export function formatConfirmProceedMessage(plan: InstallPlan, hasFlaggedRisk = false): string {
  if (hasFlaggedRisk) {
    return 'Security findings flagged above. Proceed with installation anyway?';
  }
  const overwriteCount = countOverwrittenSkills(plan);
  if (overwriteCount > 0) {
    return `Proceed with installation? (${pluralize(overwriteCount, 'existing skill')} will be overwritten)`;
  }
  return 'Proceed with installation?';
}

export interface SummaryItem {
  name: string;
  pluginName?: string;
  extra?: string[];
}

export async function renderInstallSummary(
  items: Array<SummaryItem | Skill>,
  targets: InstallTarget[],
  installMode: InstallMode,
  isGlobal: boolean,
  cwd: string,
  options: { interactive: boolean; byPlugin?: boolean }
): Promise<InstallPlan> {
  const plan = await checkInstallPlan(items, targets, isGlobal, installMode);
  const summaryLines: string[] = [];

  const targetLinesByItem = new Map(
    items.map((item) => {
      const conflictsForSkill = plan.categoryConflicts.get(item.name);
      const plannedTargets = targets.filter((target) => !conflictsForSkill?.has(targetKey(target)));
      return [
        item,
        {
          plannedTargets,
          agentLines: buildTargetSummaryLines(plannedTargets, installMode, isGlobal),
        },
      ];
    })
  );

  const orderedItems = options.byPlugin
    ? (() => {
        const { groups, ungrouped } = groupByPlugin(items);
        return [...groups.flatMap(([, group]) => group), ...ungrouped];
      })()
    : items;

  const allAgentLines = orderedItems.map((item) => targetLinesByItem.get(item)!.agentLines);
  const sharedAgentLines =
    orderedItems.length === 1
      ? allAgentLines[0]!.length > 0 &&
        !plan.categoryConflicts.get(orderedItems[0]!.name)?.size &&
        ![...(plan.overwriteStatus.get(orderedItems[0]!.name)?.values() ?? [])].some(Boolean)
        ? allAgentLines[0]!
        : null
      : commonLines(allAgentLines);

  const itemDestPaths = (item: SummaryItem | Skill): string[] => {
    const dests = targets.map(({ agent, subagent }) => {
      const unitName = installUnitName(item, agent);
      const pathOptions = { global: isGlobal, cwd, subagent };
      return installMode === 'copy'
        ? getInstallPath(unitName, agent, pathOptions)
        : getCanonicalPath(unitName, { ...pathOptions, agent });
    });
    return [...new Set(dests)];
  };

  type TreeEntry = {
    item: SummaryItem;
    leafName: string;
    extraPaths: string[];
    pluginLabel?: string;
    detailLines: string[];
  };

  const byDir = new Map<string, TreeEntry[]>();
  for (const item of orderedItems) {
    const paths = itemDestPaths(item);
    const primaryPath = paths[0];
    const dirLabel = primaryPath ? formatDisplayPath(dirname(primaryPath), cwd) : '';
    const leafName = primaryPath ? basename(primaryPath) : item.name;
    const extraPaths = paths.slice(1).map((path) => formatDisplayPath(path, cwd));

    const conflictsForSkill = plan.categoryConflicts.get(item.name);
    const overwritesForSkill = plan.overwriteStatus.get(item.name);
    const { plannedTargets, agentLines } = targetLinesByItem.get(item)!;

    const overwritingTargets = plannedTargets
      .filter((target) => overwritesForSkill?.get(targetKey(target)))
      .map(targetDisplayName);

    const detailLines = [
      ...(sharedAgentLines ? [] : agentLines),
      ...('extra' in item && item.extra ? item.extra : []),
      ...formatLabeledLines([['overwrites', pc.yellow, overwritingTargets]]),
    ];

    for (const target of targets) {
      const conflict = conflictsForSkill?.get(targetKey(target));
      if (conflict) {
        detailLines.push(categoryConflictLine(targetDisplayName(target), conflict));
      }
    }

    const entry: TreeEntry = {
      item,
      leafName,
      extraPaths,
      ...(options.byPlugin && item.pluginName && { pluginLabel: kebabToTitle(item.pluginName) }),
      detailLines,
    };
    const bucket = byDir.get(dirLabel);
    if (bucket) bucket.push(entry);
    else byDir.set(dirLabel, [entry]);
  }

  let firstDir = true;
  for (const [dirLabel, entries] of byDir) {
    if (!firstDir) summaryLines.push('');
    firstDir = false;
    if (dirLabel) summaryLines.push(pc.dim(dirLabel));

    const hasPluginTags = entries.some((entry) => entry.pluginLabel);
    const maxLeafWidth = hasPluginTags
      ? Math.max(...entries.map((entry) => entry.leafName.length))
      : 0;

    for (const [index, entry] of entries.entries()) {
      if (index > 0 && (!sharedAgentLines || entry.detailLines.length > 0)) {
        summaryLines.push('');
      }
      const pluginSuffix = entry.pluginLabel
        ? `${' '.repeat(Math.max(2, maxLeafWidth - entry.leafName.length + 2))}${pc.dim(entry.pluginLabel)}`
        : '';
      summaryLines.push(`  ${pc.cyan(entry.leafName)}${pluginSuffix}`);

      if (entry.extraPaths.length > 0) {
        const shown =
          entry.extraPaths.length <= 3 ? entry.extraPaths : entry.extraPaths.slice(0, 2);
        for (const extraPath of shown) {
          summaryLines.push(`    ${pc.dim(`+ ${extraPath}`)}`);
        }
        if (entry.extraPaths.length > 3) {
          summaryLines.push(`    ${pc.dim(`… +${entry.extraPaths.length - 2} more paths`)}`);
        }
      }

      for (const line of entry.detailLines) {
        summaryLines.push(`  ${line}`);
      }
    }
  }

  if (sharedAgentLines) {
    summaryLines.push('', ...sharedAgentLines.map((line) => line.trimStart()));
  }

  confirmationNote(summaryLines.join('\n'), 'Installation Summary', options.interactive);
  return plan;
}

export function buildCopyResultLines(
  skillName: string,
  results: Array<{ agent: string; path: string; skipReason?: string }>,
  cwd: string
): string[] {
  const lines = [`${pc.green('✓')} ${skillName} ${pc.dim('(copied)')}`];
  const uniquePaths: string[] = [];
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
      uniquePaths.push(shortPath);
    }
  }

  const shownPaths = uniquePaths.length <= 4 ? uniquePaths : uniquePaths.slice(0, 3);
  for (const shortPath of shownPaths) {
    lines.push(`  ${pc.dim('→')} ${shortPath}`);
  }
  if (uniquePaths.length > 4) {
    lines.push(`  ${pc.dim(`… +${uniquePaths.length - 3} more paths`)}`);
  }

  return [
    ...lines,
    ...formatLabeledLines([['skipped', pc.yellow, skippedAgents, SKIPPED_DIR_SUFFIX]]),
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
  isGlobal: boolean,
  failedAgents?: ReadonlySet<string>
): string[] {
  const { universal, symlinked } = splitAgentsByCanonical(targetAgents, isGlobal);
  const installedUniversal = failedAgents
    ? universal.filter((name) => !failedAgents.has(name))
    : universal;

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
    ['universal', pc.green, installedUniversal],
    ['symlinked', pc.dim, symlinkedAgents],
    ['copied', pc.yellow, copiedAgents],
    ['skipped', pc.yellow, skippedAgents, SKIPPED_DIR_SUFFIX],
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
  pluginNames?: string[];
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

export function groupByPlugin<T extends { pluginName?: string; pluginNames?: string[] }>(
  items: T[]
): { groups: Array<[string, T[]]>; ungrouped: T[] } {
  const grouped: Record<string, T[]> = {};
  const ungrouped: T[] = [];
  for (const item of items) {
    const names = item.pluginNames?.length
      ? item.pluginNames
      : item.pluginName
        ? [item.pluginName]
        : [];
    if (names.length > 0) {
      for (const pluginName of names) {
        (grouped[pluginName] ??= []).push(item);
      }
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
    if (lines.length > 0) lines.push('');
    lines.push(pc.bold(title));
    renderGroup(group);
  }
  if (ungrouped.length > 0) {
    if (groups.length > 0) {
      if (lines.length > 0) lines.push('');
      lines.push(pc.bold('General'));
    }
    renderGroup(ungrouped);
  }
}

export type InstallResultRow = Omit<TargetInstallResult, 'agentType'> & { agentType?: AgentType };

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
    const failedBySkill = Map.groupBy(failed, (result) => result.skill);
    const resultLines: string[] = [];
    const representativeResults = [...bySkill.values()].map(
      (skillResults) => skillResults.find((result) => result.canonicalPath) ?? skillResults[0]!
    );

    const detailBySkill = new Map<string, string[]>();
    let allSymlink = true;
    for (const firstResult of representativeResults) {
      if (firstResult.mode === 'copy') {
        allSymlink = false;
        continue;
      }
      const skillResults = bySkill.get(firstResult.skill)!;
      const failedAgents = new Set(
        (failedBySkill.get(firstResult.skill) ?? []).map((r) => r.agent)
      );
      const canonicalGroups = Map.groupBy(skillResults, (r) => r.canonicalPath ?? '');
      if (canonicalGroups.size > 1) {
        const lines: string[] = [];
        for (const [canonical, group] of canonicalGroups) {
          const label = canonical ? formatDisplayPath(canonical, cwd) : firstResult.skill;
          const groupAgents = group
            .map((r) => r.agentType)
            .filter((a): a is AgentType => a !== undefined);
          lines.push(
            `${pc.dim('→')} ${label}`,
            ...buildResultLines(
              group,
              groupAgents.length > 0 ? groupAgents : targetAgents,
              isGlobal
            )
          );
        }
        detailBySkill.set(firstResult.skill, lines);
      } else {
        detailBySkill.set(
          firstResult.skill,
          buildResultLines(skillResults, targetAgents, isGlobal, failedAgents)
        );
      }
    }

    const sharedDetails = allSymlink
      ? commonLines(representativeResults.map((entry) => detailBySkill.get(entry.skill) ?? []))
      : null;

    const orderedResults = (() => {
      const { groups, ungrouped } = groupByPlugin(representativeResults);
      return [...groups.flatMap(([, group]) => group), ...ungrouped];
    })();

    const symlinkByDir = new Map<string, InstallResultRow[]>();
    const copyResults: InstallResultRow[] = [];

    for (const firstResult of orderedResults) {
      if (firstResult.mode === 'copy') {
        copyResults.push(firstResult);
        continue;
      }
      const dirLabel = firstResult.canonicalPath
        ? formatDisplayPath(dirname(firstResult.canonicalPath), cwd)
        : '';
      const bucket = symlinkByDir.get(dirLabel);
      if (bucket) bucket.push(firstResult);
      else symlinkByDir.set(dirLabel, [firstResult]);
    }

    for (const [dirLabel, entries] of symlinkByDir) {
      if (resultLines.length > 0) resultLines.push('');
      if (dirLabel) resultLines.push(pc.dim(dirLabel));

      const hasPluginTags = entries.some((entry) => entry.pluginName);
      const maxLeafWidth = hasPluginTags
        ? Math.max(
            ...entries.map((entry) =>
              entry.canonicalPath ? basename(entry.canonicalPath).length : entry.skill.length
            )
          )
        : 0;

      for (const [index, firstResult] of entries.entries()) {
        if (index > 0 && !sharedDetails) resultLines.push('');
        const leafName = firstResult.canonicalPath
          ? basename(firstResult.canonicalPath)
          : firstResult.skill;
        const pluginSuffix = firstResult.pluginName
          ? `${' '.repeat(Math.max(2, maxLeafWidth - leafName.length + 2))}${pc.dim(kebabToTitle(firstResult.pluginName))}`
          : '';
        resultLines.push(`  ${pc.green('✓')} ${leafName}${pluginSuffix}`);
        if (!sharedDetails) {
          for (const line of detailBySkill.get(firstResult.skill) ?? []) {
            resultLines.push(`  ${line}`);
          }
        }
      }
    }

    for (const firstResult of copyResults) {
      if (resultLines.length > 0) resultLines.push('');
      const skillResults = bySkill.get(firstResult.skill)!;
      resultLines.push(...buildCopyResultLines(firstResult.skill, skillResults, cwd));
    }

    if (sharedDetails) {
      resultLines.push('', ...sharedDetails.map((line) => line.trimStart()));
    }

    const title = pc.green(`Installed ${pluralize(bySkill.size, 'skill')}`);
    p.log.success(formatRailSection(title, resultLines.join('\n')));

    const symlinkFailureAgents = [
      ...new Set(
        successful
          .filter((result) => result.mode === 'symlink' && result.symlinkFailed)
          .map((result) => result.agent)
      ),
    ];
    if (symlinkFailureAgents.length > 0) {
      p.log.warn(
        `${pc.yellow(`Symlinks failed for: ${formatList(symlinkFailureAgents)}`)}\n${pc.dim(
          'Files were copied instead. On Windows, enable Developer Mode for symlink support.'
        )}`
      );
    }
  }

  if (failed.length > 0) {
    const failureDetails = failed.map(
      (result) => `${pc.red('✗')} ${result.skill} → ${result.agent}: ${pc.dim(result.error)}`
    );
    p.log.error([pc.red(`Failed to install ${failed.length}`), ...failureDetails].join('\n'));
    process.exitCode = 1;
  }
}

export async function printDone(updateNotice: Promise<string | null>): Promise<void> {
  await printUpdateNotice(updateNotice);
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

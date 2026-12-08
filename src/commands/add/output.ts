import { p, isQuiet, logInfo, diagnosticDetail } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { basename } from 'path';
import { formatList, kebabToTitle, shortenPath } from '../../ui/format.ts';
import { stripTerminalEscapes } from '../../skills/sanitize.ts';
import { diagnostics, warn } from '../../diagnostics.ts';
import { getSkillDisplayName } from '../../skills/discovery.ts';
import {
  getCanonicalPath,
  getInstallPath,
  findCategoryDirSkills,
  isSkillInstalled,
  type InstallMode,
} from '../../agents/installer.ts';
import { agents, isUniversalAgent, readsCanonicalGlobally } from '../../agents/definitions.ts';
import type { Skill, AgentType } from '../../types.ts';
import { getUpdateNotice } from '../update/notice.ts';
import { EVE_AGENT_LABEL, targetDisplayName, targetKey, type InstallTarget } from './targets.ts';
import {
  GITIGNORE_END_MARKER,
  GITIGNORE_START_MARKER,
  addPathsToGitignore,
  collectInstalledPathsForGitignore,
} from '../../utils/gitignore.ts';

function formatSkillPromptSubject(skills: Skill[]): string {
  const names = skills.map((skill) => pc.cyan(getSkillDisplayName(skill)));
  const namedSubject = formatList(names, 3);
  return stripTerminalEscapes(namedSubject).length <= 80
    ? namedSubject
    : `${skills.length} selected skills`;
}

export function formatEveInstallPromptMessage(skills: Skill[]): string {
  return `Detected an eve project. Install ${formatSkillPromptSubject(skills)} for your ${EVE_AGENT_LABEL} to use?`;
}

/**
 * Splits agents into universal and non-universal (symlinked) groups.
 * Returns display names for each group. On a global install an agent counts as
 * universal only if it reads the canonical directory; others get their own link.
 */
function splitAgentsByType(
  agentTypes: AgentType[],
  global: boolean
): {
  universal: string[];
  symlinked: string[];
} {
  const universal: string[] = [];
  const symlinked: string[] = [];

  for (const a of agentTypes) {
    if (global ? readsCanonicalGlobally(a) : isUniversalAgent(a)) {
      universal.push(agents[a].displayName);
    } else {
      symlinked.push(agents[a].displayName);
    }
  }

  return { universal, symlinked };
}

/**
 * Builds summary lines showing universal vs symlinked agents
 */
export function buildAgentSummaryLines(
  targetAgents: AgentType[],
  installMode: InstallMode,
  global: boolean
): string[] {
  const lines: string[] = [];
  const { universal, symlinked } = splitAgentsByType(targetAgents, global);

  if (installMode === 'symlink') {
    if (universal.length > 0) {
      lines.push(`  ${pc.green('universal:')} ${formatList(universal)}`);
    }
    if (symlinked.length > 0) {
      lines.push(`  ${pc.dim('symlink →')} ${formatList(symlinked)}`);
    }
  } else {
    // Copy mode - all agents get copies
    const allNames = targetAgents.map((a) => agents[a].displayName);
    lines.push(`  ${pc.dim('copy →')} ${formatList(allNames)}`);
  }

  return lines;
}

/** An agent category directory (#1723) at a planned install path, with its nested skills. */
export interface CategoryConflict {
  path: string;
  skills: string[];
}

/**
 * The category directory at `skillName`'s install path for `target`, if any.
 * Installing there would delete its nested skills, so the plan skips that target.
 */
async function findCategoryConflict(
  skillName: string,
  target: InstallTarget,
  global: boolean
): Promise<CategoryConflict | undefined> {
  let path: string;
  try {
    path = getInstallPath(skillName, target.agent, { global, eveSubagent: target.subagent });
  } catch {
    return undefined;
  }
  const skills = await findCategoryDirSkills(path);
  return skills.length > 0 ? { path, skills } : undefined;
}

/**
 * What installing each skill to each target would run into. Both maps are keyed
 * by skill name, then target key: whether a skill is already installed there
 * (it will be overwritten), and the category directory in the way, if any.
 */
export async function checkInstallPlan(
  skillNames: string[],
  targets: InstallTarget[],
  global: boolean
): Promise<{
  overwriteStatus: Map<string, Map<string, boolean>>;
  categoryConflicts: Map<string, Map<string, CategoryConflict>>;
}> {
  const checks = await Promise.all(
    skillNames.flatMap((skillName) =>
      targets.map(async (target) => ({
        skillName,
        key: targetKey(target),
        installed: await isSkillInstalled(skillName, target.agent, {
          global,
          eveSubagent: target.subagent,
        }),
        conflict: await findCategoryConflict(skillName, target, global),
      }))
    )
  );
  const overwriteStatus = new Map<string, Map<string, boolean>>();
  const categoryConflicts = new Map<string, Map<string, CategoryConflict>>();
  for (const { skillName, key, installed, conflict } of checks) {
    if (!overwriteStatus.has(skillName)) {
      overwriteStatus.set(skillName, new Map());
      categoryConflicts.set(skillName, new Map());
    }
    overwriteStatus.get(skillName)!.set(key, installed);
    if (conflict) categoryConflicts.get(skillName)!.set(key, conflict);
  }
  return { overwriteStatus, categoryConflicts };
}

export function categoryConflictLine(name: string, conflict: CategoryConflict): string {
  const shown = conflict.skills.slice(0, 3).join(', ') + (conflict.skills.length > 3 ? ', …' : '');
  const detail = `(${basename(conflict.path)}/ contains ${shown})`;
  return `  ${pc.red('conflicts with category:')} ${name} ${pc.dim(detail)}`;
}

/** After install: one warning (with the fix) per category directory that was skipped. */
export function warnCategoryConflicts(bySkill: Map<string, Map<string, CategoryConflict>>): void {
  const conflicts = [...bySkill.values()].flatMap((m) => [...m.values()]);
  if (conflicts.length === 0) return;
  logInfo();
  for (const conflict of new Map(conflicts.map((c) => [c.path, c])).values()) {
    warn(diagnostics.SKILLS_CATEGORY_DIR_CONFLICT(conflict));
  }
}

/**
 * Builds summary lines showing universal vs symlinked agents and Eve subagents.
 */
export function buildTargetSummaryLines(
  targets: InstallTarget[],
  installMode: InstallMode,
  global: boolean
): string[] {
  const lines: string[] = [];
  const rootAgents = targets.filter((t) => !t.subagent).map((t) => t.agent);
  const subagentNames = targets.filter((t) => t.subagent).map(targetDisplayName);
  const { universal, symlinked } = splitAgentsByType(rootAgents, global);

  if (universal.length > 0) {
    lines.push(`  ${pc.green('universal:')} ${formatList(universal)}`);
  }
  if (symlinked.length > 0) {
    const label = installMode === 'symlink' ? 'symlink →' : 'copy →';
    lines.push(`  ${pc.dim(label)} ${formatList(symlinked)}`);
  }
  if (subagentNames.length > 0) {
    lines.push(`  ${pc.dim('copy →')} ${formatList(subagentNames)}`);
  }

  return lines;
}

/**
 * Builds the path lines shown above the agent list in the installation summary.
 * Copy mode writes straight into each agent's own skills directory, while
 * symlink/link mode materializes at the canonical path. Shared paths collapse
 * to a single line.
 */
export function buildSummaryPathLines(
  skillName: string,
  targets: InstallTarget[],
  installMode: InstallMode,
  installGlobally: boolean,
  cwd: string
): string[] {
  const lines = new Set<string>();
  for (const { agent, subagent } of targets) {
    const dir =
      installMode === 'copy'
        ? getInstallPath(skillName, agent, { global: installGlobally, cwd, eveSubagent: subagent })
        : getCanonicalPath(skillName, {
            global: installGlobally,
            cwd,
            agent,
            eveSubagent: subagent,
          });
    lines.add(pc.cyan(shortenPath(dir, cwd)));
  }
  return [...lines];
}

/**
 * Builds result lines for a copied skill: one line per distinct path, then the
 * agents skipped because their project directory doesn't exist.
 */
export function buildCopyResultLines(
  skillName: string,
  results: Array<{ agent: string; path: string; skipReason?: string }>,
  cwd: string
): string[] {
  const lines = [`${pc.green('✓')} ${skillName} ${pc.dim('(copied)')}`];
  const shortPaths = new Set<string>();
  const skipped: string[] = [];
  for (const r of results) {
    if (r.skipReason === 'missing-agent-project-directory') {
      skipped.push(r.agent);
      continue;
    }
    const shortPath = shortenPath(r.path, cwd);
    if (!shortPaths.has(shortPath)) {
      shortPaths.add(shortPath);
      lines.push(`  ${pc.dim('→')} ${shortPath}`);
    }
  }
  if (skipped.length > 0) {
    lines.push(
      `  ${pc.yellow('skipped:')} ${formatList(skipped)} ${pc.dim('(project directory not found)')}`
    );
  }
  return lines;
}

/**
 * Builds result lines from installation results, splitting by universal vs symlinked
 */
export function buildResultLines(
  results: Array<{
    agent: string;
    symlinkFailed?: boolean;
    skipped?: boolean;
    skipReason?: string;
  }>,
  targetAgents: AgentType[],
  global: boolean
): string[] {
  const lines: string[] = [];

  // Split target agents by type
  const { universal, symlinked: symlinkAgents } = splitAgentsByType(targetAgents, global);

  // For symlink results, also track which ones actually succeeded vs failed
  // Exclude skipped agents (those whose config dir doesn't exist in the project)
  const successfulSymlinks = results
    .filter((r) => !r.symlinkFailed && !r.skipped && !universal.includes(r.agent))
    .map((r) => r.agent);
  const failedSymlinks = results.filter((r) => r.symlinkFailed && !r.skipped).map((r) => r.agent);
  const skippedSymlinks = results
    .filter(
      (r) =>
        r.skipped &&
        r.skipReason === 'missing-agent-project-directory' &&
        symlinkAgents.includes(r.agent)
    )
    .map((r) => r.agent);

  if (universal.length > 0) {
    lines.push(`  ${pc.green('universal:')} ${formatList(universal)}`);
  }
  if (successfulSymlinks.length > 0) {
    lines.push(`  ${pc.dim('symlinked:')} ${formatList(successfulSymlinks)}`);
  }
  if (failedSymlinks.length > 0) {
    lines.push(`  ${pc.yellow('copied:')} ${formatList(failedSymlinks)}`);
  }
  if (skippedSymlinks.length > 0) {
    lines.push(
      `  ${pc.yellow('skipped:')} ${formatList(skippedSymlinks)} ${pc.dim('(project directory not found)')}`
    );
  }

  return lines;
}

export function logAutoSelectedSkills(
  entries: Array<{ label: string; description?: string }>
): void {
  const only = entries.length === 1 ? entries[0]! : null;
  if (!only) {
    p.log.info(`Installing all ${entries.length} skills`);
    return;
  }
  p.log.info(`Skill: ${pc.cyan(only.label)}`);
  if (only.description) p.log.message(pc.dim(only.description));
}

/**
 * Start checking whether the other skills in the scope being installed into
 * have upstream updates. It runs while the install does; the skills being
 * installed are left out because their lock entries are about to be rewritten.
 */
export function startUpdateNotice(
  global: boolean,
  installing: Array<{ name: string; installName?: string }>
): Promise<string | null> {
  if (isQuiet()) return Promise.resolve(null);
  const exclude = installing.flatMap((skill) => [skill.name, skill.installName ?? skill.name]);
  return getUpdateNotice(global, { exclude }).catch(() => null);
}

export async function printUpdateNotice(pending: Promise<string | null>): Promise<void> {
  const notice = await pending;
  if (notice) p.log.info(notice);
}

/** Split items into titled plugin groups (sorted by plugin name) and the ungrouped rest. */
export function groupByPlugin<T extends { pluginName?: string }>(
  items: T[]
): { groups: Array<[title: string, items: T[]]>; ungrouped: T[] } {
  const grouped: Record<string, T[]> = {};
  const ungrouped: T[] = [];
  for (const item of items) {
    if (item.pluginName) (grouped[item.pluginName] ??= []).push(item);
    else ungrouped.push(item);
  }
  const groups = Object.keys(grouped)
    .sort()
    .map((name): [string, T[]] => [kebabToTitle(name), grouped[name]!]);
  return { groups, ungrouped };
}

/** Render items under a bold header per plugin group; the ungrouped rest goes under "General". */
export function pushByPlugin<T extends { pluginName?: string }>(
  lines: string[],
  items: T[],
  render: (items: T[]) => void
): void {
  const { groups, ungrouped } = groupByPlugin(items);
  for (const [title, group] of groups) {
    lines.push('', pc.bold(title));
    render(group);
  }
  if (ungrouped.length > 0) {
    if (groups.length > 0) lines.push('', pc.bold('General'));
    render(ungrouped);
  }
}

interface ReportedResult {
  skill: string;
  agent: string;
  success: boolean;
  path: string;
  canonicalPath?: string;
  mode: InstallMode;
  symlinkFailed?: boolean;
  skipped?: boolean;
  skipReason?: string;
  error?: string;
  pluginName?: string;
}

/** Print the "Installed N skills" note and any failures; failures set a non-zero exit code. */
export function reportInstallResults(
  results: ReportedResult[],
  targetAgents: AgentType[],
  global: boolean,
  cwd: string
): void {
  const successful = results.filter((r) => r.success);
  const failed = results.filter((r) => !r.success);

  if (successful.length > 0) {
    const bySkill = new Map<string, ReportedResult[]>();
    for (const r of successful) {
      const skillResults = bySkill.get(r.skill) || [];
      skillResults.push(r);
      bySkill.set(r.skill, skillResults);
    }

    const resultLines: string[] = [];
    // One entry per skill (its first result) drives the grouping.
    const firstResults = [...bySkill.values()].map((skillResults) => skillResults[0]!);
    pushByPlugin(resultLines, firstResults, (entries) => {
      for (const first of entries) {
        const skillResults = bySkill.get(first.skill)!;
        if (first.mode === 'copy') {
          // Copy mode: show skill name and list all agent paths
          resultLines.push(...buildCopyResultLines(first.skill, skillResults, cwd));
        } else {
          // Symlink mode: show canonical path and universal/symlinked agents
          const label = first.canonicalPath ? shortenPath(first.canonicalPath, cwd) : first.skill;
          resultLines.push(`${pc.green('✓')} ${label}`);
          resultLines.push(...buildResultLines(skillResults, targetAgents, global));
        }
      }
    });

    const skillCount = bySkill.size;
    const title = pc.green(`Installed ${skillCount} skill${skillCount !== 1 ? 's' : ''}`);
    p.note(resultLines.join('\n'), title);

    // Show symlink failure warning (only for symlink mode)
    const symlinkFailures = successful.filter((r) => r.mode === 'symlink' && r.symlinkFailed);
    if (symlinkFailures.length > 0) {
      const copiedAgents = symlinkFailures.map((r) => r.agent);
      p.log.warn(pc.yellow(`Symlinks failed for: ${formatList(copiedAgents)}`));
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
    for (const r of failed) {
      diagnosticDetail(`  ${pc.red('✗')} ${r.skill} → ${r.agent}: ${pc.dim(r.error)}`);
    }
    process.exitCode = 1;
  }
}

/** Print the pending update notice and the closing "Done!" line. */
export async function printDone(updateNotice: Promise<string | null>): Promise<void> {
  await printUpdateNotice(updateNotice);
  logInfo();
  p.outro(
    pc.green('Done!') + pc.dim('  Review skills before use; they run with full agent permissions.')
  );
}

/** Add project-scoped installed paths to `.gitignore` when `skills add --gitignore` is used. */
export async function applyAddGitignore(
  cwd: string,
  writtenPaths: readonly string[]
): Promise<void> {
  try {
    const paths = await collectInstalledPathsForGitignore(cwd, writtenPaths);
    if (paths.length === 0) return;

    const result = await addPathsToGitignore({ cwd, paths });
    if (result.status === 'malformed') {
      p.log.warn(
        `Skipped updating ${pc.cyan('.gitignore')}: found ${GITIGNORE_START_MARKER} without matching ${GITIGNORE_END_MARKER}`
      );
      return;
    }

    if (result.status === 'created' || result.status === 'updated') {
      const parts: string[] = [];
      if (result.added.length > 0) parts.push(`+${result.added.length}`);
      if (result.removed.length > 0) parts.push(`-${result.removed.length}`);
      const summary = parts.length > 0 ? ` ${pc.dim(`(${parts.join(', ')})`)}` : '';
      const verb = result.status === 'created' ? 'Created' : 'Updated';
      p.log.info(`${verb} ${pc.cyan('.gitignore')}${summary}`);
    }
  } catch (error) {
    p.log.warn(
      `Could not update .gitignore: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

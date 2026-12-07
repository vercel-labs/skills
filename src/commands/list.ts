import { formatList, kebabToTitle, shortenPath } from '../ui/format.ts';
import type { AgentType } from '../types.ts';
import { agents } from '../agents/definitions.ts';
import { diagnostics, formatError } from '../diagnostics.ts';
import { parseCliArgs, throwFirstError } from './args.ts';
import { listInstalledSkills, type InstalledSkill } from '../agents/installer.ts';
import { getSkillListState, type ListLockEntry } from '../skills/list-state.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { readSkillLock } from '../lock/global.ts';
import { readLocalLock } from '../lock/local.ts';
import type { SkillsConfig } from '../api/types.ts';
import { BOLD, CYAN, DIM, RESET, YELLOW } from '../ui/color.ts';

interface ListOptions {
  global?: boolean;
  agent?: string[];
  json?: boolean;
  noConfig?: boolean;
}

/** ` (renamed from <name>)` for a skill installed under another name, else empty. */
function renamedLabel(entry: ListLockEntry | undefined): string {
  return entry?.skillName
    ? ` ${DIM}(renamed from ${sanitizeMetadata(entry.skillName)})${RESET}`
    : '';
}

export function parseListOptions(args: string[]): ListOptions {
  const { values, errors } = parseCliArgs(args, {
    global: { type: 'boolean', short: 'g' },
    project: { type: 'boolean', short: 'p' },
    json: { type: 'boolean' },
    'no-config': { type: 'boolean' },
    agent: { type: 'list', short: 'a', value: 'an agent name' },
  });
  throwFirstError(errors);
  const global = values.global ? true : values.project ? false : undefined;
  return { global, json: values.json, agent: values.agent, noConfig: values['no-config'] };
}

/** Listing is read-only, so an unusable lock only costs source info. */
async function readLockOrWarn(
  read: () => Promise<{ skills: Record<string, ListLockEntry> }>
): Promise<Record<string, ListLockEntry>> {
  try {
    return (await read()).skills;
  } catch (error) {
    if (
      !diagnostics.SKILLS_INVALID_LOCAL_LOCK.is(error) &&
      !diagnostics.SKILLS_INVALID_GLOBAL_LOCK.is(error)
    ) {
      throw error;
    }
    console.error(`${YELLOW}Warning: ${formatError(error)}${RESET}`);
    return {};
  }
}

export async function runList(args: string[], config?: SkillsConfig): Promise<void> {
  const options = parseListOptions(args);

  // Default to project (or global when configured), overridden by -g / -p
  const scope = options.global !== undefined ? options.global : config?.scope === 'global';

  // Validate agent filter if provided
  let agentFilter: AgentType[] | undefined;
  if (options.agent && options.agent.length > 0) {
    const validAgents = Object.keys(agents);
    const invalidAgents = options.agent.filter((a) => !validAgents.includes(a));

    if (invalidAgents.length > 0) {
      console.log(
        formatError(
          diagnostics.SKILLS_INVALID_AGENTS({ invalid: invalidAgents, valid: validAgents })
        )
      );
      process.exit(1);
    }

    agentFilter = options.agent as AgentType[];
  }

  const installedSkills = await listInstalledSkills({
    global: scope,
    agentFilter,
  });

  const cwd = process.cwd();
  // Fetch lock entries to get source and plugin grouping info for the selected scope.
  const lockedSkills = await readLockOrWarn(scope ? readSkillLock : () => readLocalLock(cwd));
  const {
    getLockEntry,
    missing: missingSkills,
    statusOf,
  } = await getSkillListState(installedSkills, lockedSkills, cwd, agentFilter !== undefined);

  // JSON output mode: structured, no ANSI, untruncated agent lists
  if (options.json) {
    const jsonOutput = installedSkills.map((skill) => {
      const lockEntry = getLockEntry(skill.name);
      return {
        name: skill.name,
        path: skill.canonicalPath,
        scope: skill.scope,
        agents: skill.agents.map((a) => agents[a].displayName),
        source: lockEntry?.source ?? null,
        sourceUrl: lockEntry?.sourceUrl ?? null,
        sourceType: lockEntry?.sourceType ?? null,
        renamedFrom: lockEntry?.skillName ?? null,
        status: statusOf(skill),
      };
    });
    const missingOutput = missingSkills.map(([name, lockEntry]) => ({
      name,
      path: null,
      scope: scope ? 'global' : 'project',
      agents: [],
      source: lockEntry.source,
      sourceUrl: lockEntry.sourceUrl ?? null,
      sourceType: lockEntry.sourceType,
      renamedFrom: lockEntry.skillName ?? null,
      status: 'missing',
    }));
    console.log(JSON.stringify([...jsonOutput, ...missingOutput], null, 2));
    return;
  }

  const scopeLabel = scope ? 'Global' : 'Project';

  if (installedSkills.length === 0 && missingSkills.length === 0) {
    if (options.json) {
      console.log('[]');
      return;
    }
    console.log(`${DIM}No ${scopeLabel.toLowerCase()} skills found.${RESET}`);
    if (scope) {
      console.log(`${DIM}Try listing project skills without -g${RESET}`);
    } else {
      console.log(`${DIM}Try listing global skills with -g${RESET}`);
    }
    return;
  }

  function printSkill(
    skill: InstalledSkill,
    indent: boolean = false,
    maxNameLength: number = 0,
    maxPathLength: number = 0
  ): void {
    const prefix = indent ? '  ' : '';
    const shortPath = shortenPath(skill.canonicalPath, cwd);
    const agentNames = skill.agents.map((a) => agents[a].displayName);
    const agentInfo =
      skill.agents.length > 0 ? formatList(agentNames) : `${YELLOW}not linked${RESET}`;

    // Pad skill name and path for alignment
    const paddedName = sanitizeMetadata(skill.name).padEnd(maxNameLength);
    const paddedPath = shortPath.padEnd(maxPathLength);

    // Determine source from lock file
    const lockEntry = getLockEntry(skill.name);
    const source = lockEntry?.source ?? null;
    const sourceLabel = source
      ? sanitizeMetadata(source) + renamedLabel(lockEntry)
      : `${YELLOW}untracked${RESET}`;
    const modifiedLabel =
      statusOf(skill) === 'modified'
        ? `  ${YELLOW}modified${RESET} ${DIM}(differs from the lock)${RESET}`
        : '';

    console.log(`${prefix}${CYAN}${paddedName}${RESET} ${DIM}${paddedPath}${RESET}`);
    console.log(
      `${prefix}  ${DIM}Agents:${RESET} ${agentInfo}  ${DIM}Source:${RESET} ${sourceLabel}${modifiedLabel}`
    );
  }

  console.log(`${BOLD}${scopeLabel} Skills${RESET}`);
  console.log();

  // Group skills by plugin
  const groupedSkills: Record<string, InstalledSkill[]> = Object.create(null);
  const ungroupedSkills: InstalledSkill[] = [];

  for (const skill of installedSkills) {
    const lockEntry = getLockEntry(skill.name);
    if (lockEntry?.pluginName) {
      const group = lockEntry.pluginName;
      if (!groupedSkills[group]) {
        groupedSkills[group] = [];
      }
      groupedSkills[group].push(skill);
    } else {
      ungroupedSkills.push(skill);
    }
  }

  /** Print skills aligned to the longest name and path among them. */
  const printSkills = (skills: InstalledSkill[], indent: boolean) => {
    const maxNameLength = Math.max(0, ...skills.map((s) => sanitizeMetadata(s.name).length));
    const maxPathLength = Math.max(
      0,
      ...skills.map((s) => shortenPath(s.canonicalPath, cwd).length)
    );
    for (const skill of skills) printSkill(skill, indent, maxNameLength, maxPathLength);
    console.log();
  };

  // Groups sorted alphabetically, then the ungrouped rest; a flat list when nothing is grouped.
  const sortedGroups = Object.keys(groupedSkills).sort();
  for (const group of sortedGroups) {
    console.log(`${BOLD}${kebabToTitle(group)}${RESET}`);
    printSkills(groupedSkills[group]!, true);
  }
  if (sortedGroups.length === 0) {
    printSkills(installedSkills, false);
  } else if (ungroupedSkills.length > 0) {
    console.log(`${BOLD}General${RESET}`);
    printSkills(ungroupedSkills, true);
  }

  if (missingSkills.length > 0) {
    console.log(`${BOLD}Missing${RESET} ${DIM}(in the lock file, not on disk)${RESET}`);
    for (const [name, entry] of missingSkills) {
      console.log(
        `  ${CYAN}${sanitizeMetadata(name)}${RESET}  ${DIM}Source:${RESET} ${sanitizeMetadata(entry.source)}${renamedLabel(entry)}`
      );
    }
    console.log();
  }
}

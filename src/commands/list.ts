import { formatList, kebabToTitle, shortenPath } from '../ui/format.ts';
import type { AgentType } from '../types.ts';
import { agents } from '../agents/definitions.ts';
import { diagnostics, formatError } from '../diagnostics.ts';
import { verifyCliArgs } from './args.ts';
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
  const { values } = verifyCliArgs(args, {
    global: { type: 'boolean', short: 'g' },
    project: { type: 'boolean', short: 'p' },
    json: { type: 'boolean' },
    'no-config': { type: 'boolean' },
    agent: { type: 'list', short: 'a', value: 'an agent name' },
  });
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
  const isGlobal = options.global ?? config?.scope === 'global';

  let agentFilter: AgentType[] | undefined;
  if (options.agent && options.agent.length > 0) {
    const validAgents = Object.keys(agents);
    const invalidAgents = options.agent.filter((agent) => !validAgents.includes(agent));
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

  const installedSkills = await listInstalledSkills({ global: isGlobal, agentFilter });
  const cwd = process.cwd();
  const lockedSkills = await readLockOrWarn(isGlobal ? readSkillLock : () => readLocalLock(cwd));
  const {
    getLockEntry,
    missing: missingSkills,
    statusOf,
  } = await getSkillListState(installedSkills, lockedSkills, cwd, agentFilter !== undefined);

  // JSON output mode: structured, no ANSI, untruncated agent lists
  if (options.json) {
    const formatJsonRow = (base: object, entry: ListLockEntry | undefined, status: string) => ({
      ...base,
      source: entry?.source ?? null,
      sourceUrl: entry?.sourceUrl ?? null,
      sourceType: entry?.sourceType ?? null,
      renamedFrom: entry?.skillName ?? null,
      status,
    });
    const scopeName = isGlobal ? 'global' : 'project';
    const installedRows = installedSkills.map((skill) =>
      formatJsonRow(
        {
          name: skill.name,
          path: skill.canonicalPath,
          scope: skill.scope,
          agents: skill.agents.map((agent) => agents[agent].displayName),
        },
        getLockEntry(skill.name),
        statusOf(skill)
      )
    );
    const missingRows = missingSkills.map(([name, entry]) =>
      formatJsonRow({ name, path: null, scope: scopeName, agents: [] }, entry, 'missing')
    );
    console.log(JSON.stringify([...installedRows, ...missingRows], null, 2));
    return;
  }

  const scopeLabel = isGlobal ? 'Global' : 'Project';
  if (installedSkills.length === 0 && missingSkills.length === 0) {
    const hint = isGlobal ? 'project skills without -g' : 'global skills with -g';
    console.log(
      `${DIM}No ${scopeLabel.toLowerCase()} skills found.${RESET}\n${DIM}Try listing ${hint}${RESET}`
    );
    return;
  }

  /** Print skills aligned to the longest name and path among them. */
  const printSkills = (skills: InstalledSkill[], indent: boolean) => {
    const prefix = indent ? '  ' : '';
    const maxNameLength = Math.max(
      0,
      ...skills.map((skill) => sanitizeMetadata(skill.name).length)
    );
    const maxPathLength = Math.max(
      0,
      ...skills.map((skill) => shortenPath(skill.canonicalPath, cwd).length)
    );

    for (const skill of skills) {
      const lockEntry = getLockEntry(skill.name);
      const agentInfo =
        skill.agents.length > 0
          ? formatList(skill.agents.map((agent) => agents[agent].displayName))
          : `${YELLOW}not linked${RESET}`;
      const sourceLabel = lockEntry?.source
        ? sanitizeMetadata(lockEntry.source) + renamedLabel(lockEntry)
        : `${YELLOW}untracked${RESET}`;
      const modifiedLabel =
        statusOf(skill) === 'modified'
          ? `  ${YELLOW}modified${RESET} ${DIM}(differs from the lock)${RESET}`
          : '';
      const paddedName = sanitizeMetadata(skill.name).padEnd(maxNameLength);
      const paddedPath = shortenPath(skill.canonicalPath, cwd).padEnd(maxPathLength);
      console.log(
        `${prefix}${CYAN}${paddedName}${RESET} ${DIM}${paddedPath}${RESET}\n${prefix}  ${DIM}Agents:${RESET} ${agentInfo}  ${DIM}Source:${RESET} ${sourceLabel}${modifiedLabel}`
      );
    }
    console.log();
  };

  console.log(`${BOLD}${scopeLabel} Skills${RESET}\n`);

  const groupedSkills: Record<string, InstalledSkill[]> = Object.create(null);
  const ungroupedSkills: InstalledSkill[] = [];
  for (const skill of installedSkills) {
    const pluginName = getLockEntry(skill.name)?.pluginName;
    if (pluginName) {
      (groupedSkills[pluginName] ??= []).push(skill);
    } else {
      ungroupedSkills.push(skill);
    }
  }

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

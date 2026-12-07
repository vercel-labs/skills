import { p } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { searchMultiselect } from '../../ui/search-multiselect.ts';
import { diagnostics, formatError } from '../../diagnostics.ts';
import { getAgentBaseDir, type InstallMode } from '../../agents/installer.ts';
import {
  detectInstalledAgents,
  agents,
  getEveSubagents,
  getUniversalAgents,
  getVisibleUniversalAgents,
  isUniversalAgent,
  readsCanonicalGlobally,
} from '../../agents/definitions.ts';
import { detectAgent, getAgentType } from '../../agents/detect.ts';
import { getLastSelectedAgents, saveSelectedAgents } from '../../lock/global.ts';
import { stripTerminalEscapes } from '../../skills/sanitize.ts';
import { isAgentAllowed } from '../../api/config.ts';
import type { AgentsConfig } from '../../api/types.ts';
import type { AgentType, Spinner } from '../../types.ts';

// Helper to check if a value is a cancel symbol (works with both clack and our custom prompts)
export const isCancelled = (value: unknown): value is symbol => typeof value === 'symbol';

/**
 * A concrete install destination. For Eve, `subagent` optionally targets a
 * subagent's skills directory (`agent/subagents/<name>/skills`); when omitted
 * the skill installs to the root agent (`agent/skills`). Other agents never set
 * `subagent`.
 */
export interface InstallTarget {
  agent: AgentType;
  subagent?: string;
}

/** Human-readable label for an install target, e.g. "Eve (research)". */
export function targetDisplayName(target: InstallTarget): string {
  const base = agents[target.agent].displayName;
  return target.subagent ? `${base} (${stripTerminalEscapes(target.subagent)})` : base;
}

/** Stable key used to deduplicate / index per-target state. */
export function targetKey(target: InstallTarget): string {
  return target.subagent ? `${target.agent}:${target.subagent}` : target.agent;
}

/**
 * Expand the selected agents into concrete install targets, fanning Eve out
 * across the chosen subagents (root and/or named subagents).
 */
export function buildInstallTargets(
  targetAgents: AgentType[],
  eveSubagentTargets: Array<string | undefined>
): InstallTarget[] {
  const targets: InstallTarget[] = [];
  for (const agent of targetAgents) {
    if (agent === 'eve') {
      for (const subagent of eveSubagentTargets) {
        targets.push({ agent, subagent });
      }
    } else {
      targets.push({ agent });
    }
  }
  return targets;
}

/**
 * Ensures universal agents are always included in the target agents list.
 * Used when -y flag is passed or when auto-selecting agents.
 *
 * Agents that use .agents/skills in a project but read only their own global
 * directory (e.g. Antigravity) are not added: a global install would write into
 * their directory for users who never asked for them, and a project install
 * already covers them through the shared .agents/skills directory.
 */
export function ensureUniversalAgents(targetAgents: AgentType[]): AgentType[] {
  const universalAgents = getUniversalAgents().filter(readsCanonicalGlobally);
  const result = [...targetAgents];

  for (const ua of universalAgents) {
    if (!result.includes(ua)) {
      result.push(ua);
    }
  }

  return result;
}

/**
 * Automatic candidates: the host agent plus universal agents, otherwise Eve
 * alone when preferred, every agent when none is detected, or detected agents
 * plus universal. Callers handle scope-specific filtering and notices.
 */
export async function nonInteractiveTargetAgents(
  cwd: string = process.cwd(),
  { preferEve = true }: { preferEve?: boolean } = {}
): Promise<AgentType[]> {
  const detected = await detectAgent();
  const hostAgent = detected.isAgent ? getAgentType(detected.agent.name) : null;
  if (hostAgent) return ensureUniversalAgents([hostAgent]);
  const installed = await detectInstalledAgents(cwd);
  if (preferEve && installed.includes('eve')) return ['eve'];
  if (installed.length === 0) return Object.keys(agents) as AgentType[];
  return ensureUniversalAgents(installed);
}

/**
 * Symlink from a canonical copy only when targets span several skills
 * directories; a single directory, or Eve (which owns each (sub)agent dir),
 * gets a plain copy.
 */
export function defaultInstallMode(targets: InstallTarget[], global: boolean): InstallMode {
  const allEve = targets.every((t) => t.agent === 'eve');
  const uniqueDirs = new Set(
    targets.map((t) => getAgentBaseDir(t.agent, global, undefined, t.subagent))
  );
  return uniqueDirs.size <= 1 || allEve ? 'copy' : 'symlink';
}

/**
 * Exit after an installation prompt was cancelled before anything was installed.
 *
 * Without a TTY the prompt cannot collect input at all: stdin EOF cancels it
 * immediately. Exiting 0 there reports success to scripts and CI even though
 * nothing was installed, so exit non-zero and point at the non-interactive
 * flags instead. A deliberate interactive cancel still exits 0.
 */
export function exitInstallationCancelled(): never {
  p.cancel('Installation cancelled');
  if (!process.stdin.isTTY) {
    console.error(formatError(diagnostics.SKILLS_PROMPT_REQUIRES_TTY()));
    process.exit(1);
  }
  process.exit(0);
}

/**
 * Prompts the user to select agents using interactive search.
 * Pre-selects the last used agents if available.
 * Saves the selection for future use.
 */
export async function promptForAgents(
  message: string,
  choices: Array<{ value: AgentType; label: string; hint?: string }>
): Promise<AgentType[] | symbol> {
  // Get last selected agents to pre-select
  let lastSelected: string[] | undefined;
  try {
    lastSelected = await getLastSelectedAgents();
  } catch {
    // Silently ignore errors reading lock file
  }

  const validAgents = choices.map((c) => c.value);

  // Default agents to pre-select when no valid history exists
  const defaultAgents: AgentType[] = ['claude-code', 'opencode', 'codex', 'grok'];
  const defaultValues = defaultAgents.filter((a) => validAgents.includes(a));

  let initialValues: AgentType[] = [];

  if (lastSelected && lastSelected.length > 0) {
    // Filter stored agents against currently valid agents
    initialValues = lastSelected.filter((a) => validAgents.includes(a as AgentType)) as AgentType[];
  }

  // If no valid selection from history, use defaults
  if (initialValues.length === 0) {
    initialValues = defaultValues;
  }

  const selected = await searchMultiselect({
    message,
    items: choices,
    initialSelected: initialValues,
    required: true,
  });

  if (!isCancelled(selected)) {
    // Save selection for next time
    try {
      await saveSelectedAgents(selected as string[]);
    } catch {
      // Silently ignore errors writing lock file
    }
  }

  return selected as AgentType[] | symbol;
}

/**
 * Agents picked automatically (detected, the agent we run inside, or every agent
 * with --yes) that have no global skills directory are skipped with one notice
 * on a global install, instead of failing once per skill. Explicit choices keep
 * that error, and so does a selection where no agent supports global installs.
 */
export function skipAgentsWithoutGlobalDir(
  targetAgents: AgentType[],
  { global, explicitlySelected }: { global: boolean; explicitlySelected?: ReadonlySet<AgentType> }
): AgentType[] {
  if (!global) return targetAgents;
  const skipped = targetAgents.filter(
    (a) => agents[a].globalSkillsDir === undefined && !explicitlySelected?.has(a)
  );
  if (skipped.length === 0 || !targetAgents.some((a) => agents[a].globalSkillsDir !== undefined)) {
    return targetAgents;
  }
  p.log.info(
    `Skipping ${skipped.map((a) => agents[a].displayName).join(', ')}: no global skills directory`
  );
  return targetAgents.filter(
    (a) => agents[a].globalSkillsDir !== undefined || explicitlySelected?.has(a)
  );
}

interface AgentSelection {
  agents: AgentType[];
  scope: boolean | undefined;
  explicit: boolean;
  automatic?: 'all' | 'detected';
}

/**
 * Choose which Eve destinations (root = `undefined` and/or named subagents) to
 * install into. Global installs never prompt for project-scoped subagents.
 */
async function selectEveSubagentTargets(
  options: { subagent?: string[]; yes?: boolean },
  { global, onCancel }: { global: boolean; onCancel?: () => Promise<void> }
): Promise<Array<string | undefined>> {
  if (options.subagent?.length) {
    // Non-interactive: 'root' or '.' selects the root agent.
    return [...new Set(options.subagent.map((s) => (s === 'root' || s === '.' ? undefined : s)))];
  }
  if (global || options.yes) return [undefined];
  const availableSubagents = getEveSubagents(process.cwd());
  if (availableSubagents.length === 0) return [undefined];

  const selected = await p.multiselect<string>({
    message: 'Where should Eve skills be installed?',
    options: [
      { value: '', label: 'Root agent', hint: 'agent/skills' },
      ...availableSubagents.map((name) => {
        const safe = stripTerminalEscapes(name);
        return { value: name, label: safe, hint: `agent/subagents/${safe}/skills` };
      }),
    ],
    initialValues: [''],
    required: true,
  });
  if (isCancelled(selected)) {
    await onCancel?.();
    exitInstallationCancelled();
  }
  return selected.map((s) => (s === '' ? undefined : s));
}

/** Resolve the install scope, filter automatic targets, and expand Eve subagents. */
export async function finalizeTargetAgents(
  chosen: AgentSelection,
  options: {
    yes?: boolean;
    subagent?: string[];
    explicitlySelected: ReadonlySet<AgentType>;
    onCancel?: () => Promise<void>;
  }
): Promise<{
  targetAgents: AgentType[];
  installTargets: InstallTarget[];
  installGlobally: boolean;
}> {
  const agentsWithSubagent =
    options.subagent?.length && !chosen.agents.includes('eve')
      ? [...chosen.agents, 'eve' as const]
      : chosen.agents;
  let scope = chosen.scope;
  if (
    scope === undefined &&
    !options.yes &&
    agentsWithSubagent.some((a) => agents[a].globalSkillsDir !== undefined)
  ) {
    scope = await promptForInstallScope(options.onCancel);
  }
  const installGlobally = scope ?? false;
  const targetAgents = chosen.explicit
    ? agentsWithSubagent
    : skipAgentsWithoutGlobalDir(agentsWithSubagent, {
        global: installGlobally,
        explicitlySelected: options.explicitlySelected,
      });
  if (chosen.automatic === 'all') {
    p.log.info(`Installing to all ${targetAgents.length} agents`);
  } else if (chosen.automatic === 'detected') {
    p.log.info(
      `Installing to: ${targetAgents.map((a) => pc.cyan(agents[a].displayName)).join(', ')}`
    );
  }
  const eveSubagentTargets = targetAgents.includes('eve')
    ? await selectEveSubagentTargets(options, {
        global: installGlobally,
        onCancel: options.onCancel,
      })
    : [undefined];
  return {
    targetAgents,
    installTargets: buildInstallTargets(targetAgents, eveSubagentTargets),
    installGlobally,
  };
}

/**
 * Asks whether to install globally (true) or into the project (false).
 * Runs onCancel before exiting when the user cancels.
 */
export async function promptForInstallScope(onCancel?: () => Promise<void>): Promise<boolean> {
  const scope = await p.select({
    message: 'Installation scope',
    options: [
      {
        value: false,
        label: 'Project',
        hint: 'Install in current directory (committed with your project)',
      },
      {
        value: true,
        label: 'Global',
        hint: 'Install in home directory (available across all projects)',
      },
    ],
  });

  if (p.isCancel(scope)) {
    await onCancel?.();
    exitInstallationCancelled();
  }

  return scope;
}

/**
 * Interactive agent selection using fuzzy search.
 * Shows universal agents as locked (always selected), and other agents as selectable.
 * In global mode, universal agents that do not read ~/.agents/skills (e.g. Antigravity)
 * need their own global directory, so they are offered as selectable agents instead.
 */
export async function selectAgentsInteractive(options: {
  global?: boolean;
  agentsConfig?: AgentsConfig;
}): Promise<AgentType[] | symbol> {
  const allowed = (a: AgentType) =>
    !options.agentsConfig || isAgentAllowed(a, options.agentsConfig);
  // Filter out agents that don't support global installation when --global is used
  const supportsGlobalFilter = (a: AgentType) =>
    allowed(a) && (!options.global || Boolean(agents[a].globalSkillsDir));
  const coveredByCanonical = (a: AgentType) =>
    options.global ? readsCanonicalGlobally(a) : isUniversalAgent(a);
  const isLocked = (a: AgentType) => supportsGlobalFilter(a) && coveredByCanonical(a);

  const universalAgents = getUniversalAgents().filter(isLocked);
  const visibleUniversalAgents = getVisibleUniversalAgents().filter(isLocked);
  const otherAgents = (Object.keys(agents) as AgentType[]).filter(
    (agent) => agent !== 'eve' && supportsGlobalFilter(agent) && !coveredByCanonical(agent)
  );

  // Universal agents shown as locked section
  const universalSection = {
    title: 'Universal (.agents/skills)',
    items: visibleUniversalAgents.map((a) => ({
      value: a,
      label: agents[a].displayName,
    })),
    hiddenCount: universalAgents.length - visibleUniversalAgents.length,
  };

  // Other agents are selectable, with the directory they install into as hint
  const otherChoices = otherAgents.map((a) => ({
    value: a,
    label: agents[a].displayName,
    hint: options.global ? agents[a].globalSkillsDir! : agents[a].skillsDir,
  }));

  // Get last selected agents (filter to only selectable ones for initial selection)
  let lastSelected: string[] | undefined;
  try {
    lastSelected = await getLastSelectedAgents();
  } catch {
    // Silently ignore errors
  }

  const initialSelected = lastSelected
    ? (lastSelected.filter((a) => otherAgents.includes(a as AgentType)) as AgentType[])
    : [];

  const selected = await searchMultiselect({
    message: 'Which agents do you want to install to?',
    items: otherChoices,
    initialSelected,
    lockedSection: universalSection,
  });

  if (!isCancelled(selected)) {
    // Save selection (all agents including universal)
    try {
      await saveSelectedAgents(selected as string[]);
    } catch {
      // Silently ignore errors
    }
  }

  return selected as AgentType[] | symbol;
}

export async function detectAgentsWithSpinner(spinner: Spinner): Promise<AgentType[]> {
  spinner.start('Loading agents…');
  const installedAgents = await detectInstalledAgents();
  if (installedAgents.length > 1) {
    const names = installedAgents.map((agent) => agents[agent].displayName).join(', ');
    const totalAgents = Object.keys(agents).length;
    spinner.stop(`Detected ${installedAgents.length} of ${totalAgents} supported agents: ${names}`);
  } else {
    spinner.clear();
  }
  return installedAgents;
}

/** Asks whether to symlink or copy. Runs onCancel before exiting when the user cancels. */
export async function promptForInstallMode(onCancel?: () => Promise<void>): Promise<InstallMode> {
  const mode = await p.select<InstallMode>({
    message: 'Installation method',
    options: [
      {
        value: 'symlink',
        label: 'Symlink (Recommended)',
        hint: 'Single source of truth, easy updates',
      },
      { value: 'copy', label: 'Copy to all agents', hint: 'Independent copies for each agent' },
    ],
  });

  if (p.isCancel(mode)) {
    await onCancel?.();
    exitInstallationCancelled();
  }

  return mode;
}

export const EVE_AGENT_LABEL = 'eve agent';

/**
 * Decide which agents to install to: `--agent`, else the detected agents, else
 * a prompt. `scope` is set when the user had to pick it before picking agents,
 * and `explicit` is true when the user chose the agents in a prompt.
 */
export async function chooseTargetAgents(
  options: { agent?: string[]; yes?: boolean; global?: boolean; agentsConfig?: AgentsConfig },
  spinner: Spinner,
  hooks: {
    /** Runs before exiting when the user cancels a prompt. */
    onCancel?: () => Promise<void>;
    /** Offer a detected Eve project as the only target. Without it Eve gets no special handling. */
    eve?: { interactive: boolean; promptMessage: string };
  } = {}
): Promise<AgentSelection> {
  const { onCancel, eve } = hooks;
  const agentsConfig = options.agentsConfig;
  const filterAllowed = (list: AgentType[]): AgentType[] =>
    agentsConfig ? list.filter((agent) => isAgentAllowed(agent, agentsConfig)) : list;
  let scope = options.global;
  const allAgents = filterAllowed(Object.keys(agents) as AgentType[]);
  const cancel = async (): Promise<never> => {
    await onCancel?.();
    exitInstallationCancelled();
  };
  const pickInteractively = async () => {
    // Ask the scope first: a global prompt offers agents with their own global dir.
    scope ??= await promptForInstallScope(onCancel);
    const selected = await selectAgentsInteractive({ global: scope, agentsConfig });
    if (isCancelled(selected)) await cancel();
    return { agents: selected as AgentType[], scope, explicit: true };
  };

  if (options.agent?.includes('*')) {
    // --agent '*' selects all allowed agents
    return { agents: allAgents, scope, explicit: false, automatic: 'all' };
  }
  if (options.agent && options.agent.length > 0) {
    // Already validated at the start of runAdd.
    return { agents: options.agent as AgentType[], scope, explicit: false };
  }

  const installedAgents = filterAllowed(await detectAgentsWithSpinner(spinner));

  // Eve has no global skills directory, so a global install never prefers it.
  if (
    eve &&
    !options.global &&
    installedAgents.includes('eve') &&
    (options.yes || eve.interactive)
  ) {
    const useEve = options.yes
      ? true
      : await p.confirm({ message: eve.promptMessage, initialValue: true });
    if (p.isCancel(useEve)) await cancel();
    if (!useEve) return pickInteractively();
    p.log.info(`Installing to: ${pc.cyan(EVE_AGENT_LABEL)}`);
    return { agents: ['eve'], scope, explicit: !options.yes };
  }

  if (installedAgents.length === 0) {
    if (options.yes) {
      return { agents: allAgents, scope, explicit: false, automatic: 'all' };
    }
    p.log.info('Select agents to install skills to');
    const selected = await promptForAgents(
      'Which agents do you want to install to?',
      allAgents
        .filter(
          (agent) =>
            (!eve || agent !== 'eve') && (!scope || agents[agent].globalSkillsDir !== undefined)
        )
        .map((agent) => ({ value: agent, label: agents[agent].displayName }))
    );
    if (isCancelled(selected)) await cancel();
    return { agents: selected as AgentType[], scope, explicit: true };
  }

  if (installedAgents.length === 1 || options.yes) {
    // Auto-select detected agents + ensure universal agents are included
    return {
      agents: filterAllowed(ensureUniversalAgents(installedAgents)),
      scope,
      explicit: false,
      automatic: 'detected',
    };
  }

  return pickInteractively();
}
